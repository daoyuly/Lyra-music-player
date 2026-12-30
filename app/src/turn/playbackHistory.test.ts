import { describe, expect, it, vi } from "vitest";
import type { LibraryTrack } from "../types";
import {
  PLAYBACK_HISTORY_MS,
  PlaybackHistory,
  playbackIdentity,
  sameRecording,
  type PlaybackEvent,
} from "./playbackHistory";

const now = 17_000_000;

function track(id: string, extra: Partial<LibraryTrack> = {}): LibraryTrack {
  return {
    id, path: `/music/${id}.flac`, origin: "local", added_at: 0,
    title: "Rain Dance", artist: "The Trio", album: "Night", duration_ms: 200_000,
    ...extra,
  };
}

describe("playback identity", () => {
  it("matches byte-identical copies without any metadata", () => {
    const bare = { title: undefined, artist: undefined, content_hash: "a".repeat(64) };
    const a = playbackIdentity(track("a", bare));
    expect(sameRecording(a, playbackIdentity(track("b", bare)))).toBe(true);
    expect(sameRecording(a, playbackIdentity(track("c", { ...bare, content_hash: undefined })))).toBe(false);
  });

  it("recognizes credible duplicates and exact paths after reimport", () => {
    const first = playbackIdentity(track("a"));
    expect(sameRecording(first, playbackIdentity(track("b", {
      title: "Ｒａｉｎ   Ｄａｎｃｅ", artist: "the trio", album: "A Compilation",
      duration_ms: 201_000,
    })))).toBe(true);
    expect(sameRecording(first, playbackIdentity(track("new", {
      path: "/music/a.flac", title: undefined, artist: undefined,
    })))).toBe(true);
  });

  it("does not merge other artists, versions or records with inadequate metadata", () => {
    const first = playbackIdentity(track("a"));
    for (const extra of [
      { artist: "Another Trio" },
      { title: "Rain Dance (Remix)" },
      { album: "Live at the Hall" },
      { duration_ms: 207_000 },
      { duration_ms: undefined },
      { artist: undefined },
    ]) {
      expect(sameRecording(first, playbackIdentity(track("b", extra)))).toBe(false);
    }
  });
});

describe("playback history", () => {
  it("recovers starts after restart and includes no events exactly seven days old", async () => {
    const a = track("a");
    const store = new Map<string, PlaybackEvent>();
    const repo = {
      record: async (e: PlaybackEvent) => { store.set(e.turnId, e); },
      listSince: async (cutoff: number) => [...store.values()].filter((e) => e.startedAt > cutoff),
    };
    const first = new PlaybackHistory(repo);
    await first.recordStart("play-1", a, now);
    const second = new PlaybackHistory(repo);
    expect(await second.recentAt(now + PLAYBACK_HISTORY_MS - 1)).toEqual([
      { turnId: "play-1", startedAt: now, identity: playbackIdentity(a) },
    ]);
    expect(await second.recentAt(now + PLAYBACK_HISTORY_MS)).toEqual([]);
  });

  it("uses the backfilled hash when memory predates the scan", async () => {
    const identity = playbackIdentity(track("a", { content_hash: "new-hash" }));
    const history = new PlaybackHistory({
      listSince: async () => [{ turnId: "p", startedAt: now, identity }],
      record: async () => {},
    });
    await history.recordStart("p", track("a"), now);
    expect((await history.recentAt(now))[0].identity.contentHash).toBe("new-hash");
  });

  it("keeps successful starts in memory and retries failed persistence", async () => {
    const record = vi.fn<[PlaybackEvent], Promise<void>>()
      .mockRejectedValueOnce(new Error("locked"))
      .mockResolvedValue(undefined);
    const listSince = vi.fn(async () => { throw new Error("locked"); });
    const history = new PlaybackHistory({ record, listSince });
    await history.recordStart("play-1", track("a"), now);
    const recent = await history.recentAt(now);
    expect(recent.map((e) => e.turnId)).toEqual(["play-1"]);
    expect(record).toHaveBeenCalledTimes(2);
  });

  it("is idempotent for a single play, but records intentional later starts", async () => {
    const history = new PlaybackHistory();
    await history.recordStart("play-1", track("a"), now);
    await history.recordStart("play-1", track("a"), now + 200);
    await history.recordStart("play-2", track("a"), now + 500);
    expect((await history.recentAt(now + 600)).map((e) => e.startedAt)).toEqual([now, now + 500]);
  });
});
