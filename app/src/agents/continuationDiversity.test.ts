import { expect, it } from "vitest";
import { LibraryAgent } from "./LibraryAgent";
import { HOUR_MS, playbackIdentity, type PlaybackEvent } from "../turn/playbackHistory";
import { chooseRecommendations, seededRandom } from "../turn/recommendationPolicy";

// A compressed energy distribution with several loud duplicate files used to
// concentrate nearly every automatic pick on the same few untagged tracks.
it("keeps an all-day automatic queue diverse despite loud copies and stable mood", async () => {
  const tracks = Array.from({ length: 2008 }, (_, i) => ({
    id: String(i), path: '/music/' + i + '.mp3', origin: "local" as const, added_at: 0,
    content_hash: String(i < 2000 ? i : 2000 + (i % 4)),
  }));
  const features = new Map(tracks.map((t, i) => [t.id, {
    track_id: t.id, energy: i < 2000 ? 0.02 + i * 0.0001 : 0.51, bpm: 110, valence: null,
  }]));
  const agent = new LibraryAgent({
    repo: { listAll: async () => tracks }, features: { getBatch: async () => features },
    lyrics: { getBatch: async () => new Map() }, makeProvider: async () => null,
  });
  const ranked = await agent.rankCandidates("延续", { p: -0.1, a: 0.1, d: 0.05 },
    Infinity, undefined, undefined, "intent-emotion");
  const history: PlaybackEvent[] = [];
  const random = seededRandom(42);
  const last = new Map<string, number>();
  for (let i = 0; i < 360; i++) {
    const now = i * 4 * 60_000;
    const result = chooseRecommendations(ranked, history, { now, limit: 1, draw: random() });
    expect(result.drawPoolSize).toBeGreaterThanOrEqual(50);
    const identity = playbackIdentity(result.choices[0].track);
    const hash = identity.contentHash!;
    expect(now - (last.get(hash) ?? -Infinity)).toBeGreaterThanOrEqual(6 * HOUR_MS);
    last.set(hash, now);
    history.push({ turnId: String(i), startedAt: now, identity });
  }
  expect(1 - last.size / history.length).toBeLessThan(0.05);
}, 15000);
