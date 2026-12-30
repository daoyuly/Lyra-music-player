import type { LibraryTrack } from "../types";

export const HOUR_MS = 60 * 60 * 1000;
export const PLAYBACK_COOLDOWN_MS = 6 * HOUR_MS;
export const PLAYBACK_HISTORY_MS = 7 * 24 * HOUR_MS;
const DURATION_TOLERANCE_MS = 2_000;
const VERSION_MARKER = /\b(?:live|remix|mix|remaster(?:ed)?|acoustic|demo|instrumental|cover|karaoke|extended|radio edit)\b|现场|現場|翻唱|混音|重制|重製|伴奏|纯音乐版|純音樂版/u;

export type PlaybackIdentity = {
  trackId: string;
  contentHash?: string | null;
  path: string | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  durationMs: number | null;
};

export type PlaybackEvent = {
  turnId: string;
  startedAt: number;
  identity: PlaybackIdentity;
};

export type PlaybackHistoryRepo = {
  record(event: PlaybackEvent): Promise<void>;
  listSince(cutoff: number): Promise<PlaybackEvent[]>;
};

export function playbackIdentity(track: LibraryTrack): PlaybackIdentity {
  return {
    trackId: track.id,
    contentHash: track.content_hash ?? null,
    path: track.path,
    title: track.title ?? null,
    artist: track.artist ?? null,
    album: track.album ?? null,
    durationMs: track.duration_ms ?? null,
  };
}

export function normalizeMusicCredit(value: string | null | undefined): string {
  return value?.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ") ?? "";
}

/** Match recordings, not compositions. Do not remove version labels from titles. */
export function sameRecording(a: PlaybackIdentity, b: PlaybackIdentity): boolean {
  if (a.contentHash && a.contentHash === b.contentHash) return true;
  if (a.trackId === b.trackId || (a.path && a.path === b.path)) return true;
  const title = normalizeMusicCredit(a.title);
  const artist = normalizeMusicCredit(a.artist);
  if (!title || !artist || title !== normalizeMusicCredit(b.title) ||
      artist !== normalizeMusicCredit(b.artist)) return false;
  if (a.durationMs == null || b.durationMs == null ||
      !Number.isFinite(a.durationMs) || !Number.isFinite(b.durationMs) ||
      a.durationMs <= 0 || b.durationMs <= 0 ||
      Math.abs(a.durationMs - b.durationMs) > DURATION_TOLERANCE_MS) return false;
  const aAlbum = normalizeMusicCredit(a.album);
  const bAlbum = normalizeMusicCredit(b.album);
  return aAlbum === bAlbum ||
    (!VERSION_MARKER.test(aAlbum) && !VERSION_MARKER.test(bAlbum));
}

export class PlaybackHistory {
  private readonly memory = new Map<string, PlaybackEvent>();
  private readonly pending = new Map<string, PlaybackEvent>();
  private readonly writing = new Set<string>();

  constructor(private readonly repo?: PlaybackHistoryRepo) {}

  /** Call after the audio backend starts a new playback, never for a preview. */
  async recordStart(turnId: string, track: LibraryTrack, startedAt: number): Promise<void> {
    if (this.memory.has(turnId)) return;
    const event = { turnId, startedAt, identity: playbackIdentity(track) };
    this.memory.set(turnId, event);
    if (this.repo) {
      this.pending.set(turnId, event);
      await this.persist(event);
    }
  }

  async recentAt(now: number): Promise<PlaybackEvent[]> {
    const cutoff = now - PLAYBACK_HISTORY_MS;
    for (const [id, event] of this.memory) {
      if (event.startedAt <= cutoff) {
        this.memory.delete(id);
        this.pending.delete(id);
      }
    }
    // Retry without delaying selection or losing the event if SQLite is locked.
    for (const event of this.pending.values()) void this.persist(event);
    const stored = await this.repo?.listSince(cutoff).catch(() => []);
    // Merge after the query so a play started while it was in flight is included.
    const merged = new Map(stored?.map((e) => [e.turnId, e]));
    // A background scan may have filled the hash after this in-memory start.
    for (const [id, event] of this.memory) {
      if (!merged.get(id)?.identity.contentHash) merged.set(id, event);
    }
    return [...merged.values()].filter((e) => e.startedAt > cutoff && e.startedAt <= now);
  }

  private async persist(event: PlaybackEvent): Promise<void> {
    if (!this.repo || this.writing.has(event.turnId)) return;
    this.writing.add(event.turnId);
    try {
      await this.repo.record(event);
      this.pending.delete(event.turnId);
    } catch (error) {
      console.warn("[lyra] could not save playback start:", error);
    } finally {
      this.writing.delete(event.turnId);
    }
  }
}
