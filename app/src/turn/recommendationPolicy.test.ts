import { describe, expect, it } from "vitest";
import type { LibraryTrack } from "../types";
import { playbackIdentity, type PlaybackEvent } from "./playbackHistory";
import {
  chooseRecommendations,
  seededRandom,
  type RankedCandidate,
} from "./recommendationPolicy";

function candidate(
  id: string, scene: RankedCandidate["scene"], score: number,
  extra: Partial<LibraryTrack> = {},
): RankedCandidate {
  return {
    track: { id, path: `/${id}.mp3`, added_at: 0, origin: "local", ...extra },
    scene, score,
  };
}

function played(c: RankedCandidate, startedAt: number): PlaybackEvent {
  return { turnId: `play-${c.track.id}`, startedAt, identity: playbackIdentity(c.track) };
}

describe("recommendation policy", () => {
  const exact = candidate("exact", "exact", 0.3);
  const near = candidate("near", "nearby", 0.7);
  const weak = candidate("weak", "acoustic", 0.65);
  const off = candidate("off", "conflict", 1);
  const unknown = candidate("unknown", "unknown", 0.9);
  const tracks = [off, unknown, near, weak, exact];

  it("chooses a fresh scene match even when a conflicting track has the best base score", () => {
    const result = chooseRecommendations(tracks, [], { draw: 0, limit: 5 });
    expect(result.reason).toBe("scene-match");
    expect(result.choices.map((c) => c.track.id)).toEqual(["exact"]);
  });

  it("expands to fresh nearby or acoustically compatible tracks before repeating", () => {
    const result = chooseRecommendations(tracks, [played(exact, 21)], { draw: 0, limit: 5 });
    expect(result.reason).toBe("nearby-scene");
    expect(result.choices.map((c) => c.track.id)).toEqual(["near", "weak"]);
  });

  it("when the compatible pool is exhausted, picks the least recently played compatible recording", () => {
    const result = chooseRecommendations(tracks, [played(near, 17), played(weak, 25), played(exact, 22)], {
      draw: 0, limit: 5,
    });
    expect(result.reason).toBe("cooldown-exhausted");
    expect(result.choices.map((c) => c.track.id)).toEqual(["near"]);
  });

  it("keeps an unknown track eligible without treating it as proven compatible", () => {
    const result = chooseRecommendations([off, unknown], [], { draw: 0, limit: 5 });
    expect(result.reason).toBe("unknown-scene");
    expect(result.choices).toEqual([unknown]);
    expect(chooseRecommendations([off], [], { draw: 0, limit: 5 }).choices).toEqual([]);
  });

  it("varies equally good picks while respecting the score band", () => {
    const pool = [
      ...Array.from({ length: 10 }, (_, i) => candidate(`good${i}`, "unrestricted", 0.9)),
      candidate("bad", "unrestricted", 0.4),
    ];
    const picks = (seed: number) => {
      const rand = seededRandom(seed);
      return Array.from({ length: 20 }, () =>
        chooseRecommendations(pool, [], { draw: rand(), limit: 1 }).choices[0].track.id,
      );
    };
    expect(picks(42)).toEqual(picks(42));
    expect(new Set(picks(42)).size).toBeGreaterThan(3);
    expect(picks(42)).not.toContain("bad");
  });

  it("downweights consecutive artists without blocking them", () => {
    const first = candidate("first", "unrestricted", 1, { artist: "The Trio" });
    const same = candidate("same", "unrestricted", 1, { artist: "the trio" });
    const other = candidate("other", "unrestricted", 1, { artist: "Different" });
    const history = [played(first, 22)];
    expect(chooseRecommendations([same, other], history, { draw: 0.4, limit: 1 }).choices).toEqual([other]);
    expect(chooseRecommendations([same], history, { draw: 0.4, limit: 1 }).choices).toEqual([same]);
  });

  it("treats a renamed duplicate as recent and excludes recordings already planned in the show", () => {
    const meta = { title: "Rain", artist: "The Trio", duration_ms: 180_000 };
    const first = candidate("first", "exact", 0.9, meta);
    const copy = candidate("copy", "exact", 1, { ...meta, title: "Ｒａｉｎ", duration_ms: 181_000 });
    const fresh = candidate("fresh", "exact", 0.8);
    expect(chooseRecommendations([copy, fresh], [played(first, 22)], {
      draw: 0, limit: 5,
    }).choices).toEqual([fresh]);
    const result = chooseRecommendations([copy, first, fresh], [], {
      draw: 0, limit: 5, exclude: [playbackIdentity(first.track)],
    });
    expect(result.choices).toEqual([fresh]);
  });

  it("does not give a song extra lottery weight because there are two files", () => {
    const meta = { title: "Rain", artist: "The Trio", duration_ms: 180_000 };
    const original = candidate("first", "exact", 1, meta);
    const copy = candidate("copy", "exact", 1, meta);
    const other = candidate("other", "exact", 1);
    expect(chooseRecommendations([original, copy, other], [], {
      draw: 0.55, limit: 1,
    }).choices).toEqual([other]);
  });
});
