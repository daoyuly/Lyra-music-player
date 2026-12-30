import { describe, expect, it } from "vitest";
import type { LibraryTrack } from "../types";
import { HOUR_MS, playbackIdentity, type PlaybackEvent } from "./playbackHistory";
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
    const result = chooseRecommendations([off, near, weak, exact], [played(near, 17), played(weak, 25), played(exact, 22)], {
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

  const now = 300 * HOUR_MS;
  const pick = { now, draw: 0, limit: 1 };
  it("uses a six-hour boundary without inflating one-hour stats or treating future starts as plays", () => {
    const history = [played(exact, now - 6 * HOUR_MS), played(near, now + 1)];
    const result = chooseRecommendations(tracks, history, pick);
    expect(result.choices).toEqual([exact]);
    expect(result.hourlyUniqueRecordings).toBe(0);
    expect(chooseRecommendations(tracks, history, { ...pick, now: now - 1 }).choices).toEqual([near]);
  });

  it("explores an unknown recording before looping a scene, but never selects a conflict", () => {
    const history = [played(exact, now), played(near, now - 1), played(weak, now - 2)];
    expect(chooseRecommendations(tracks, history, pick)).toMatchObject({
      choices: [unknown], reason: "unknown-scene",
    });
    expect(chooseRecommendations(tracks, [...history, played(unknown, now - 10)], pick).choices).toEqual([weak]);
    expect(chooseRecommendations([off, exact, unknown], [...history, played(unknown, now - 10)], pick).choices).toEqual([unknown]);
  });

  it("widens the draw beyond a very sharp peak and samples all shortlist slots without replacement", () => {
    const pool = Array.from({ length: 100 }, (_, i) => candidate(String(i), "unrestricted", i ? 0.8 - i / 1000 : 1));
    const result = chooseRecommendations(pool, [], { ...pick, limit: 8, draw: 0.85 });
    expect(result.drawPoolSize).toBe(50);
    expect(result.drawScoreRange?.[0]).toBeCloseTo(0.751);
    expect(result.drawScoreRange?.[1]).toBe(1);
    expect(new Set(result.choices).size).toBe(8);
    expect(result.choices[0]).not.toEqual(pool[0]);
    const other = chooseRecommendations(pool, [], { ...pick, limit: 8, draw: 0.86 });
    expect(result.choices.slice(1)).not.toEqual(other.choices.slice(1));
  });

  it("deprioritizes plays inside 24h and repeated plays over the last week, then forgets them", () => {
    const favorite = candidate("fav", "unrestricted", 1);
    const discovery = candidate("new", "unrestricted", 0.91);
    const pool = [favorite, discovery];
    const choose = (...hours: number[]) => chooseRecommendations(pool,
      hours.map(h => played(favorite, now - h * HOUR_MS)), pick).choices[0];
    expect(choose(7)).toEqual(discovery);
    expect(choose(24)).toEqual(favorite);
    expect(choose(24, 50, 70)).toEqual(discovery);
    expect(choose(24, 168, 190)).toEqual(favorite);
  });

  it("collapses equal hashes with missing metadata across draws, exclusions and play history", () => {
    const a = candidate("a", "unrestricted", 1, { content_hash: "sha" });
    const b = candidate("b", "unrestricted", 1, { content_hash: "sha" });
    const c = candidate("c", "unrestricted", 1);
    const result = chooseRecommendations([a, b, c], [], { ...pick, limit: 3 });
    expect(result.drawPoolSize).toBe(2);
    expect(result.choices).toEqual([a, c]);
    expect(chooseRecommendations([b, c], [], { ...pick, exclude: [playbackIdentity(a.track)] }).choices).toEqual([c]);
    const history = chooseRecommendations([b, c], [played(a, now), played(b, now - 1)], pick);
    expect(history.hourlyUniqueRecordings).toBe(1);
    expect(history.choices).toEqual([c]);
  });
});
