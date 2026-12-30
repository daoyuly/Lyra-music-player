import { setAllowed } from "../privacy/consent";
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";

const selectHashes = vi.fn();
const updateHashes = vi.fn();
vi.mock("../db/client", () => ({
  getDb: async () => ({ select: selectHashes, execute: updateHashes }),
}));

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const findByPathMock = vi.fn();
const insertTrackMock = vi.fn();
const listAllMock = vi.fn();
const pruneMissingTracksMock = vi.fn();
vi.mock("../db/repo/libraryRepo", () => ({
  findByPath: (...args: unknown[]) => findByPathMock(...args),
  insertTrack: (...args: unknown[]) => insertTrackMock(...args),
  listAll: (...args: unknown[]) => listAllMock(...args),
  pruneMissingTracks: (...args: unknown[]) => pruneMissingTracksMock(...args),
}));

// Sprint 10: neutralize the lyrics-embedding dynamic import so
// extractLyricsForTracks stays deterministic across tests.
vi.mock("../providers/embeddingProvider", () => ({
  createEmbeddingProvider: vi.fn(async () => null),
}));

const upsertFeaturesMock = vi.fn();
const annotateProfilesMock = vi.fn();
vi.mock("../db/repo/libraryFeaturesRepo", () => ({
  upsert: (...args: unknown[]) => upsertFeaturesMock(...args),
}));
vi.mock("./annotateProfiles", () => ({
  annotateProfilesForTracks: (...args: unknown[]) => annotateProfilesMock(...args),
}));

import { createEmbeddingProvider } from "../providers/embeddingProvider";
import { backfillContentHashes, scanLibrary, importLibrary, extractLyricsForTracks } from "./libraryScan";
import type { LibraryTrack } from "../types";

afterEach(async () => {
  await setAllowed("dj", false);
  await setAllowed("embedding", false);
});

beforeEach(() => {
  vi.mocked(createEmbeddingProvider).mockClear();
  selectHashes.mockReset().mockResolvedValue([]);
  updateHashes.mockReset().mockResolvedValue({});
  invokeMock.mockReset();
  findByPathMock.mockReset();
  insertTrackMock.mockReset();
  listAllMock.mockReset();
  listAllMock.mockResolvedValue([]);
  pruneMissingTracksMock.mockReset();
  pruneMissingTracksMock.mockImplementation(async (rows: unknown[]) => rows.length);
  upsertFeaturesMock.mockReset();
  annotateProfilesMock.mockReset();
  annotateProfilesMock.mockResolvedValue(0);
});

describe("libraryScan", () => {
  it("scanLibrary calls library_scan command with path", async () => {
    invokeMock.mockResolvedValueOnce([]);
    await scanLibrary("/Users/x/Music");
    expect(invokeMock).toHaveBeenCalledWith("library_scan", { path: "/Users/x/Music" });
  });

  it("importLibrary inserts only NEW tracks (dedupes by path via findByPath)", async () => {
    invokeMock.mockResolvedValueOnce([
      { path: "/a.mp3", title: "A", artist: "AA", album: null, duration_ms: 100 },
      { path: "/b.mp3", title: "B", artist: "BB", album: null, duration_ms: 200 },
      { path: "/c.mp3", title: "C", artist: "CC", album: null, duration_ms: 300 },
    ]);
    findByPathMock.mockImplementation((p: string) =>
      p === "/b.mp3" ? Promise.resolve({ id: "existing" }) : Promise.resolve(null),
    );
    insertTrackMock.mockResolvedValue(undefined);
    const result = await importLibrary("/lib");
    expect(result.imported).toBe(2); // a and c are new; b already existed
    expect(result.pruned).toBe(0);
    expect(insertTrackMock).toHaveBeenCalledTimes(2);
    const insertedPaths = insertTrackMock.mock.calls.map((c) => c[0].path).sort();
    expect(insertedPaths).toEqual(["/a.mp3", "/c.mp3"]);
    const inserted = insertTrackMock.mock.calls.map((c) => c[0]);
    for (const t of inserted) {
      expect(t.origin).toBe("local");
      expect(typeof t.id).toBe("string");
      expect(t.id.length).toBeGreaterThan(0);
      expect(typeof t.added_at).toBe("number");
    }
  });

  it("importLibrary prunes a row whose path is under rootPath but not in the fresh scan", async () => {
    // Scan finds /lib/a.mp3 (still there) but not /lib/gone.mp3 — that row
    // used to live under the same root and is now stale. Prune it.
    invokeMock.mockResolvedValueOnce([
      { path: "/lib/a.mp3", title: "A", artist: null, album: null, duration_ms: 100 },
    ]);
    invokeMock.mockResolvedValueOnce(["/lib/gone.mp3"]);
    findByPathMock.mockResolvedValue({ id: "existing-a" });
    listAllMock.mockResolvedValueOnce([
      { id: "existing-a", path: "/lib/a.mp3", origin: "local", added_at: 0 },
      { id: "gone-b", path: "/lib/gone.mp3", origin: "local", added_at: 0 },
    ]);
    const result = await importLibrary("/lib");
    expect(result.imported).toBe(0);
    expect(result.pruned).toBe(1);
    expect(pruneMissingTracksMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("library_confirm_missing", {
      root: "/lib", paths: ["/lib/gone.mp3"],
    });
    expect(pruneMissingTracksMock).toHaveBeenCalledWith([
      expect.objectContaining({ id: "gone-b", path: "/lib/gone.mp3" }),
    ]);
  });

  it("importLibrary does NOT prune when the fresh scan returned zero tracks (safety guard)", async () => {
    // Empty scan usually means the folder is unreachable, not that every file
    // vanished. Nuking the library in that case would be catastrophic.
    invokeMock.mockResolvedValueOnce([]);
    listAllMock.mockResolvedValueOnce([
      { id: "orphan-1", path: "/lib/song.mp3", origin: "local", added_at: 0 },
    ]);
    const result = await importLibrary("/lib");
    expect(result.imported).toBe(0);
    expect(result.pruned).toBe(0);
    expect(pruneMissingTracksMock).not.toHaveBeenCalled();
  });

  it("importLibrary spares rows outside the current rootPath (no cross-root prune)", async () => {
    // A row under /other-lib is not the current scan's concern — it might
    // come back the next time the user points at that root.
    invokeMock.mockResolvedValueOnce([
      { path: "/lib/keep.mp3", title: "K", artist: null, album: null, duration_ms: 100 },
    ]);
    findByPathMock.mockResolvedValue({ id: "keep" });
    listAllMock.mockResolvedValueOnce([
      { id: "keep", path: "/lib/keep.mp3", origin: "local", added_at: 0 },
      { id: "generated", path: "/lib/generated.mp3", origin: "generated", added_at: 0 },
      { id: "elsewhere", path: "/other-lib/song.mp3", origin: "local", added_at: 0 },
      // /lib matched as prefix would be a false positive without the
      // trailing-slash guard; make sure that guard actually holds:
      { id: "prefix-collision", path: "/library/collision.mp3", origin: "local", added_at: 0 },
    ]);
    const result = await importLibrary("/lib");
    expect(result.imported).toBe(0);
    expect(result.pruned).toBe(0);
    expect(pruneMissingTracksMock).not.toHaveBeenCalled();
  });

  it("keeps A and B on partial traversal and cleanly retries with both folders readable", async () => {
    const old = [
      { id: "a", path: "/lib/A/a.wav", origin: "local" },
      { id: "b", path: "/lib/B/b.wav", origin: "local" },
    ];
    invokeMock.mockRejectedValueOnce("曲库扫描不完整，已保留原索引，请检查权限后重试。B");
    await expect(importLibrary("/lib")).rejects.toContain("扫描不完整");
    expect(listAllMock).not.toHaveBeenCalled();
    invokeMock.mockResolvedValueOnce(old);
    findByPathMock.mockImplementation((path: string) => old.find(t => t.path === path));
    listAllMock.mockResolvedValueOnce(old);
    expect(await importLibrary("/lib")).toEqual({ imported: 0, pruned: 0 });
    expect(insertTrackMock).not.toHaveBeenCalled();
    expect(pruneMissingTracksMock).not.toHaveBeenCalled();
  });

  it("does not prune if the batch fails verification after scanning", async () => {
    invokeMock.mockResolvedValueOnce([{ path: "/lib/a.mp3" }])
      .mockRejectedValueOnce(new Error("volume disconnected"));
    findByPathMock.mockResolvedValue({ id: "a" });
    listAllMock.mockResolvedValueOnce([{ id: "b", origin: "local", path: "/lib/b.mp3" }]);
    await expect(importLibrary("/lib")).rejects.toThrow("volume disconnected");
    expect(pruneMissingTracksMock).not.toHaveBeenCalled();
  });

  it("limits deletion to confirmed absences even when the filesystem changes", async () => {
    invokeMock.mockResolvedValueOnce([{ path: "/lib/a.mp3" }])
      .mockResolvedValueOnce(["/lib/b.mp3", "/other/reported.mp3"]);
    findByPathMock.mockResolvedValue({ id: "a" });
    const b = { id: "b", origin: "local", path: "/lib/b.mp3" };
    listAllMock.mockResolvedValueOnce([b, { id: "c", origin: "local", path: "/lib/restored.mp3" }]);
    expect(await importLibrary("/lib")).toEqual({ imported: 0, pruned: 1 });
    expect(pruneMissingTracksMock).toHaveBeenCalledWith([b]);
  });

  it("does not reconcile the old index after a failed insert", async () => {
    invokeMock.mockResolvedValueOnce([{ path: "/lib/new.mp3" }]);
    insertTrackMock.mockRejectedValueOnce(new Error("disk full"));
    await expect(importLibrary("/lib")).rejects.toThrow("disk full");
    expect(pruneMissingTracksMock).not.toHaveBeenCalled();
  });

  it("extractLyricsForTracks returns 0 when no provider", async () => {
    await setAllowed("embedding", true);
    const tracks: LibraryTrack[] = [
      { id: "t1", path: "/a.mp3", origin: "local", added_at: 0 },
    ];
    const n = await extractLyricsForTracks(tracks);
    expect(createEmbeddingProvider).toHaveBeenCalledOnce();
    expect(n).toBe(0);
  });

  it("does not revive old cloud tasks when consent is revoked and granted again mid-scan", async () => {
    await setAllowed("dj", true);
    await setAllowed("embedding", true);
    let resume!: () => void;
    const scan = new Promise<void>(resolve => { resume = resolve; });
    invokeMock.mockImplementationOnce(async () => {
      await scan;
      return [{ path: "/lib/song.wav" }];
    });
    const pending = importLibrary("/lib", { awaitFeatures: true });
    for (const scope of ["dj", "embedding"] as const) {
      await setAllowed(scope, false);
      await setAllowed(scope, true);
    }
    resume();
    expect(await pending).toMatchObject({ imported: 1 });
    expect(annotateProfilesMock).not.toHaveBeenCalled();
    expect(createEmbeddingProvider).not.toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith("audio_extract_features", { path: "/lib/song.wav" });
  });

  it("persists local features before submitting optional DJ annotation without blocking import", async () => {
    await setAllowed("dj", true);
    let finishWrite!: () => void;
    let startWrite!: () => void;
    let startAnnotation!: () => void;
    const writing = new Promise<void>((resolve) => { startWrite = resolve; });
    const annotating = new Promise<void>((resolve) => { startAnnotation = resolve; });
    upsertFeaturesMock.mockImplementationOnce(() => {
      startWrite();
      return new Promise<void>((resolve) => { finishWrite = resolve; });
    });
    annotateProfilesMock.mockImplementationOnce(async () => { startAnnotation(); return 0; });
    invokeMock.mockResolvedValueOnce([
      { path: "/lib/audio.mp3", title: null, artist: null, album: null, duration_ms: null },
    ]).mockResolvedValueOnce({
      bpm: 0, energy: 0, valence: 0, duration_ms: 0,
      analysis_version: 2, acoustics: { coverage: "missing" },
    });
    findByPathMock.mockResolvedValue(null);
    expect(await importLibrary("/lib")).toEqual({ imported: 1, pruned: 0 });
    await writing;
    try {
      expect(annotateProfilesMock).not.toHaveBeenCalled();
      expect(upsertFeaturesMock).toHaveBeenCalledWith(
        expect.objectContaining({ analysis_version: 2, acoustics: { coverage: "missing" } }),
      );
    } finally {
      finishWrite();
    }
    await annotating;
    expect(annotateProfilesMock).toHaveBeenCalledOnce();
  });
});


describe("content hash backfill", () => {
  it("prioritizes likely copies, skips unchanged files and retries unreadable files later", async () => {
    selectHashes.mockResolvedValueOnce([
      { id: "a", path: "/a.mp3", content_hash: null },
      { id: "b", path: "/b.mp3", content_hash: "old", content_stamp: "10:1" },
      { id: "c", path: "/c.mp3", content_hash: "ok", content_stamp: "10:2" },
      { id: "d", path: "/d.mp3", content_hash: null },
    ]);
    invokeMock.mockResolvedValueOnce(["20:1", "10:2", "10:2", null]).mockResolvedValueOnce(["new", null]);
    await backfillContentHashes();
    expect(invokeMock).toHaveBeenCalledWith("library_content_hashes", { paths: ["/b.mp3", "/a.mp3"] });
    expect(updateHashes).toHaveBeenCalledWith(expect.stringContaining("UPDATE library_tracks"), ["b", "/b.mp3", "10:2", "new"]);
  });

  it("batches a new library and avoids a write for failed files", async () => {
    selectHashes.mockResolvedValueOnce(Array.from({ length: 17 }, (_, i) => ({ id: String(i), path: "/" + i + ".mp3" })));
    invokeMock.mockResolvedValueOnce(Array(17).fill("1:2")).mockResolvedValueOnce(Array(16).fill("hash")).mockResolvedValueOnce([null]);
    await backfillContentHashes();
    expect(invokeMock).toHaveBeenCalledTimes(3);
    expect(updateHashes).toHaveBeenCalledOnce();
    expect(updateHashes.mock.calls[0][1]).toHaveLength(64);
  });
});

describe("import coordination", () => {
  it("shares a scan, rejects conflicting roots and deduplicates a retry after partial insertion", async () => {
    const rows = new Map<string, LibraryTrack>();
    invokeMock.mockImplementation(async cmd => cmd === "library_scan"
      ? { tracks: [{ path: "/lib/a.wav" }, { path: "/lib/b.wav" }], unsupported: 0, undecodable: 0 }
      : null);
    findByPathMock.mockImplementation(async path => rows.get(path));
    let fail = true;
    insertTrackMock.mockImplementation(async track => {
      if (fail && rows.size) throw new Error("disk full");
      rows.set(track.path, track);
    });
    const first = importLibrary("/lib");
    expect(importLibrary("/lib")).toBe(first);
    await expect(importLibrary("/other")).rejects.toThrow("正在导入");
    await expect(first).rejects.toThrow("disk full");
    expect(rows.size).toBe(1);
    fail = false;
    expect(await importLibrary("/lib")).toEqual({ imported: 1, pruned: 0 });
    expect(rows.size).toBe(2);
    expect(insertTrackMock.mock.calls.filter(([t]) => t.path === "/lib/a.wav")).toHaveLength(1);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "library_scan")).toHaveLength(2);
  });
});

describe("Windows library paths", () => {
  it.each([
    ["c:/music", String.raw`\\?\C:\Music`],
    [String.raw`\\NAS\Share\音乐`, String.raw`\\?\UNC\NAS\Share\音乐`],
  ])("reconciles %s against native canonical paths and preserves sibling folders", async (chosen, root) => {
    const track = root + "\\光 #1.wav";
    const removed = root + "\\gone.wav";
    const sibling = root + "Copy\\elsewhere.wav";
    const stored = { id: "one", path: track, origin: "local", added_at: 1 };
    invokeMock.mockResolvedValueOnce({
      canonical_root: root, tracks: [{ path: track }], unsupported: 0, undecodable: 0,
    }).mockResolvedValueOnce([removed]);
    findByPathMock.mockResolvedValue(stored);
    listAllMock.mockResolvedValue([stored, { ...stored, id: "two", path: removed }, { ...stored, id: "three", path: sibling }]);
    expect(await importLibrary(chosen)).toEqual({ imported: 0, pruned: 1 });
    expect(findByPathMock).toHaveBeenCalledWith(track);
    expect(insertTrackMock).not.toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith("library_confirm_missing", { root: chosen, paths: [removed] });
    expect(pruneMissingTracksMock).toHaveBeenCalledWith([expect.objectContaining({ path: removed })]);
  });

  it("shows access-denied feedback for localized Win32 errors", async () => {
    const { scanError } = await import("./libraryScanFeedback");
    expect(scanError("Access is denied. (os error 5)")).toContain("没有读取权限");
    expect(scanError("Zugriff verweigert (os error 5)")).toContain("没有读取权限");
  });
});
