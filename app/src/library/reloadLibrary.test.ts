import { describe, it, expect, vi, beforeEach } from "vitest";

const stopPlaybackMock = vi.fn();
vi.mock("../audio/player", () => ({
  stopPlayback: (...args: unknown[]) => stopPlaybackMock(...args),
}));

const executeMock = vi.fn();
vi.mock("../db/client", () => ({
  getDb: async () => ({ execute: (...args: unknown[]) => executeMock(...args) }),
}));

const importLibraryMock = vi.fn();
vi.mock("./libraryScan", () => ({
  importLibrary: (...args: unknown[]) => importLibraryMock(...args),
}));

const getSecretMock = vi.fn();
vi.mock("../settings/secrets", () => ({
  SECRET_KEYS: { libraryRootPath: "library.rootPath" },
  getSecret: (...args: unknown[]) => getSecretMock(...args),
}));

import { reloadLibrary } from "./reloadLibrary";

beforeEach(() => {
  stopPlaybackMock.mockReset();
  executeMock.mockReset();
  importLibraryMock.mockReset();
  getSecretMock.mockReset();
});

describe("reloadLibrary", () => {
  it("returns no-root when the library path secret is unset", async () => {
    getSecretMock.mockResolvedValueOnce(null);
    const result = await reloadLibrary();
    expect(result.kind).toBe("no-root");
    expect(executeMock).not.toHaveBeenCalled();
    expect(importLibraryMock).not.toHaveBeenCalled();
  });

  it("reconciles the configured directory without wiping the index or stopping playback", async () => {
    getSecretMock.mockResolvedValueOnce("/Users/x/Music");
    importLibraryMock.mockResolvedValueOnce({ imported: 7, pruned: 2 });
    const progress: string[] = [];
    const result = await reloadLibrary((p) => progress.push(p.kind));
    expect(result).toEqual({ kind: "done", imported: 7, pruned: 2 });
    expect(stopPlaybackMock).not.toHaveBeenCalled();
    expect(executeMock).not.toHaveBeenCalled();
    expect(importLibraryMock).toHaveBeenCalledWith("/Users/x/Music");
    expect(progress).toEqual(["starting", "scanning", "done"]);
  });

  it("reports a failed or empty walk and never clears previous data", async () => {
    getSecretMock.mockResolvedValue("/lib");
    importLibraryMock.mockRejectedValueOnce("曲库扫描不完整")
      .mockResolvedValueOnce({ imported: 0, pruned: 0, empty: true });
    expect(await reloadLibrary()).toEqual({ kind: "failed", message: "曲库扫描不完整" });
    expect(await reloadLibrary()).toEqual({ kind: "empty" });
    expect(executeMock).not.toHaveBeenCalled();
    expect(stopPlaybackMock).not.toHaveBeenCalled();
  });

  it("reports a keychain failure without touching the library", async () => {
    getSecretMock.mockRejectedValueOnce(new Error("locked"));
    expect(await reloadLibrary()).toEqual({ kind: "failed", message: "locked" });
    expect(importLibraryMock).not.toHaveBeenCalled();
  });
});
