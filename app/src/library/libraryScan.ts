import { consentSignal } from "../privacy/consent";
import type { EmptyReason } from "./libraryScanFeedback";
import { getDb } from "../db/client";
import { invoke } from "@tauri-apps/api/core";
import {
  pruneMissingTracks,
  findByPath,
  insertTrack,
  listAll,
} from "../db/repo/libraryRepo";
import { extractFeaturesForTracks } from "./extractFeatures";
import type { LibraryTrack } from "../types";

export { extractFeaturesForTracks } from "./extractFeatures";

export type ScannedTrack = {
  path: string;
  title: string | null;
  artist: string | null;
  album: string | null;
  duration_ms: number | null;
};

type ScanReport = { canonical_root?: string; tracks: ScannedTrack[]; unsupported: number; undecodable: number };

async function scanReport(rootPath: string): Promise<ScanReport> {
  const result = await invoke<ScanReport | ScannedTrack[]>("library_scan", { path: rootPath });
  // Older native shells return only the track array.
  return Array.isArray(result) ? { tracks: result, unsupported: 0, undecodable: 0 } : result;
}

export async function scanLibrary(rootPath: string): Promise<ScannedTrack[]> {
  return (await scanReport(rootPath)).tracks;
}

type HashRow = { id: string; path: string; content_hash: string | null; content_stamp: string | null };
type HashJob = { id: string; path: string; stamp: string; size: string };
const HASH_BATCH = 16;
// A new batch invalidates cached candidate identities without cancelling playback.
let contentRevision = 0;
export function libraryContentRevision(): number { return contentRevision; }

async function updateContentHashes(): Promise<void> {
  const db = await getDb();
  const tracks = await db.select<HashRow[]>(
    `SELECT id, path, content_hash, content_stamp FROM library_tracks
     WHERE origin = 'local'
     ORDER BY (SELECT MAX(started_at) FROM playback_events WHERE track_id = library_tracks.id) DESC,
              added_at DESC`,
  );
  if (!tracks.length) return;

  // Stat first so restarts do not reread the entire music collection.
  // Files with the same byte length can be duplicates; process them first.
  const sizes = new Map<string, number>();
  const jobs: HashJob[] = [];
  for (let start = 0; start < tracks.length; start += 512) {
    const batch = tracks.slice(start, start + 512);
    const stamps = await invoke<(string | null)[]>("library_content_stamps", {
      paths: batch.map(t => t.path),
    });
    batch.forEach((track, i) => {
      const stamp = stamps[i];
      if (!stamp) return;
      const size = stamp.split(":")[0];
      sizes.set(size, (sizes.get(size) ?? 0) + 1);
      if (!track.content_hash || stamp !== track.content_stamp) {
        jobs.push({ id: track.id, path: track.path, stamp, size });
      }
    });
  }
  const priority = (job: HashJob) => Number((sizes.get(job.size) ?? 0) > 1);
  jobs.sort((a, b) => priority(b) - priority(a));
  for (let start = 0; start < jobs.length; start += HASH_BATCH) {
    const batch = jobs.slice(start, start + HASH_BATCH);
    const hashes = await invoke<(string | null)[]>("library_content_hashes", {
      paths: batch.map(t => t.path),
    });
    const updates = batch.flatMap(({ id, path, stamp }, i) =>
      hashes[i] ? [[id, path, stamp, hashes[i]]] : [],
    );
    if (!updates.length) continue;
    // Matching both id and path protects against concurrent delete/reimport.
    // Migration 015 also updates previously unhashed playback snapshots.
    await db.execute(
      `WITH batch(id, path, stamp, hash) AS (VALUES ${updates.map(() => "(?,?,?,?)").join(",")})
       UPDATE library_tracks SET content_hash = batch.hash, content_stamp = batch.stamp
       FROM batch WHERE library_tracks.id = batch.id AND library_tracks.path = batch.path`,
      updates.flat(),
    );
    contentRevision++;
  }
}

// Serialize scans so a later import cannot be missed by an earlier startup pass.
let hashQueue = Promise.resolve();
export function backfillContentHashes(): Promise<void> {
  const task = hashQueue.then(updateContentHashes);
  hashQueue = task.catch(() => {});
  return task;
}

function hashCode(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}

function trackId(path: string, at: number): string {
  return `track-${at}-${Math.abs(hashCode(path))}`;
}

/** Sprint 10: run lyrics embedding pass. Sequential (concurrency 1) mirrors
 *  extractFeaturesForTracks. Missing lyrics / missing provider / network
 *  failure per-track → skip, keep going. Returns count embedded. */
export async function extractLyricsForTracks(
  tracks: LibraryTrack[],
  grant = consentSignal("embedding"),
): Promise<number> {
  if (grant.aborted) return 0;
  const { computeLyricsEmbedding } = await import("./computeLyricsEmbedding");
  const { createEmbeddingProvider } = await import(
    "../providers/embeddingProvider"
  );
  if (grant.aborted) return 0;
  const provider = await createEmbeddingProvider();
  if (!provider) return 0;
  let n = 0;
  for (const t of tracks) {
    if (grant.aborted) break;
    if (await computeLyricsEmbedding(t.id, t.path, provider)) n++;
  }
  return n;
}

export type ImportOptions = {
  /** Await feature extraction before returning. Off by default so imports
   *  stay snappy; tests turn it on for determinism. */
  awaitFeatures?: boolean;
};

export type ImportResult = {
  imported: number;
  pruned: number;
  empty?: boolean;
  reason?: EmptyReason;
};

// The native scanner returns canonical roots and tracks in the same namespace.
// Preserve Windows verbatim paths (including UNC) and case-sensitive names.
function directoryPrefix(root: string): string {
  const separator = root.startsWith("/") ? "/" : "\\";
  return root.endsWith(separator) ? root : root + separator;
}

export type ImportProgress =
  | { phase: "scanning" }
  | { phase: "empty"; reason: EmptyReason }
  | { phase: "failed"; error: unknown }
  | { phase: "indexing" | "analyzing" | "complete" | "partial";
      ready: number; imported: number; skipped: number };

const listeners = new Set<(progress: ImportProgress) => void>();
export function observeImport(listener: (progress: ImportProgress) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

let active: { path: string; task: Promise<ImportResult> } | undefined;
let latestScan = 0;

export function importLibrary(rootPath: string, opts: ImportOptions = {}): Promise<ImportResult> {
  if (active) {
    if (rootPath === active.path) return active.task;
    return Promise.reject(new Error("另一处曲库正在导入，请稍后重试。"));
  }
  const id = ++latestScan;
  const emit = (progress: ImportProgress) => {
    // Older background jobs can finish while the user scans another directory.
    if (id === latestScan) listeners.forEach(listener => listener(progress));
  };
  const task = runImport(rootPath, opts, emit).catch(error => {
    emit({ phase: "failed", error });
    throw error;
  }).finally(() => { active = undefined; });
  active = { path: rootPath, task };
  emit({ phase: "scanning" });
  return task;
}

async function runImport(
  rootPath: string, opts: ImportOptions, emit: (progress: ImportProgress) => void,
): Promise<ImportResult> {
  // A later opt-in must never revive work queued under an earlier grant.
  const djGrant = consentSignal("dj");
  const embeddingGrant = consentSignal("embedding");
  const {
    canonical_root: canonicalRoot = rootPath, tracks: scanned, unsupported, undecodable: skipped,
  } = await scanReport(rootPath);
  if (scanned.length === 0) {
    const reason = skipped ? "undecodable" : unsupported ? "unsupported" : "empty";
    emit({ phase: "empty", reason });
    return { imported: 0, pruned: 0, empty: true, reason };
  }
  let ready = 0;
  const newTracks: LibraryTrack[] = [];
  const now = Date.now();
  async function index(s: ScannedTrack) {
    if (await findByPath(s.path)) return;
    const track: LibraryTrack = {
      id: trackId(s.path, now),
      path: s.path,
      origin: "local",
      title: s.title ?? undefined,
      artist: s.artist ?? undefined,
      album: s.album ?? undefined,
      duration_ms: s.duration_ms ?? undefined,
      added_at: now,
    };
    await insertTrack(track);
    newTracks.push(track);
    contentRevision++;
  }
  for (const s of scanned) {
    await index(s);
    ready++;
    if (ready === 1 || ready % 25 === 0) {
      emit({ phase: "indexing", ready, imported: newTracks.length, skipped });
    }
  }

  // A rejected walk or failed insert never reaches reconciliation.
  const scannedPaths = new Set(scanned.map(s => s.path));
  const rootPrefix = directoryPrefix(canonicalRoot);
  const absent = (await listAll()).filter(t =>
    t.origin === "local" && t.path.startsWith(rootPrefix) && !scannedPaths.has(t.path),
  );
  let pruned = 0;
  if (absent.length) {
    const missing = new Set(await invoke<string[]>("library_confirm_missing", {
      root: rootPath, paths: absent.map(t => t.path),
    }));
    pruned = await pruneMissingTracks(absent.filter(t => missing.has(t.path)));
  }
  if (pruned) contentRevision++;
  const counts = { ready, imported: newTracks.length, skipped };
  emit({ phase: "analyzing", ...counts });
  const hashes = backfillContentHashes();
  const features = extractFeaturesForTracks(newTracks);
  void Promise.allSettled([hashes, features]).then(([hash, audio]) => {
    const partial = hash.status === "rejected" || audio.status === "rejected"
      || audio.value < newTracks.length;
    emit({ phase: partial ? "partial" : "complete", ...counts });
  });

  // Local acoustic evidence must be persisted before the optional DJ pass.
  if (newTracks.length > 0) {
    const pd = features.then(async () => {
      if (djGrant.aborted) return 0;
      const { annotateProfilesForTracks } = await import("./annotateProfiles");
      return djGrant.aborted ? 0 : annotateProfilesForTracks(newTracks);
    });
    const pl = extractLyricsForTracks(newTracks, embeddingGrant);
    if (opts.awaitFeatures) await Promise.all([pd, pl]);
    else {
      void pl.catch(() => {});
      void pd.catch(() => {});
    }
  }
  return { imported: newTracks.length, pruned };
}
