import { describe, expect, it } from "vitest";
import { LibraryAgent } from "./LibraryAgent";
import type { LibraryTrack } from "../types";
import type { LibraryFeatures } from "../db/repo/libraryFeaturesRepo";
import type { TrackProfile } from "../db/repo/trackProfilesRepo";
import type { ActiveIntent } from "../db/repo/activeIntentRepo";
import type { SceneKey } from "../library/sceneTaxonomy";
import { chooseRecommendations, seededRandom } from "../turn/recommendationPolicy";

// Hand-curated scene fixtures, not a listening study. The gold labels describe
// the recordings independently of DJ labels, which may be absent or aliased.
type Fixture = {
  id: string;
  gold: SceneKey[];
  dj?: string;
  energy: number;
  bpm: number | null;
  dynamics: number;
};
const fixtures: Fixture[] = [
  { id: "piano-rain", gold: ["雨天", "深夜", "专注"], dj: "雨夜", energy: 0.1, bpm: null, dynamics: 0.14 },
  { id: "glassy-nocturne", gold: ["雨天", "深夜", "专注"], dj: "rainy night", energy: 0.12, bpm: null, dynamics: 0.12 },
  { id: "soft-jazz", gold: ["雨天", "深夜"], dj: "雨中", energy: 0.13, bpm: 80, dynamics: 0.24 },
  { id: "ambient-drizzle", gold: ["雨天", "深夜", "专注"], dj: "rain", energy: 0.09, bpm: null, dynamics: 0.1 },
  { id: "rain-strings", gold: ["雨天", "深夜"], dj: "rainy day", energy: 0.11, bpm: null, dynamics: 0.18 },
  { id: "binaural-pad", gold: ["专注"], dj: "focus", energy: 0.1, bpm: null, dynamics: 0.05 },
  { id: "piano-study", gold: ["专注", "深夜"], dj: "study", energy: 0.12, bpm: 70, dynamics: 0.18 },
  { id: "background-keys", gold: ["专注"], dj: "reading", energy: 0.15, bpm: 75, dynamics: 0.11 },
  { id: "instrumental-lofi", gold: ["专注"], dj: "工作", energy: 0.15, bpm: 92, dynamics: 0.12 },
  { id: "desk-violin", gold: ["专注"], dj: "学习", energy: 0.13, bpm: 95, dynamics: 0.21 },
  { id: "interval-breakbeat", gold: ["运动"], dj: "workout", energy: 0.35, bpm: 140, dynamics: 0.18 },
  { id: "gym-house", gold: ["运动", "驾驶"], dj: "gym", energy: 0.33, bpm: 125, dynamics: 0.13 },
  { id: "run-dnb", gold: ["运动"], dj: "running", energy: 0.38, bpm: 165, dynamics: 0.19 },
  { id: "training-pop", gold: ["运动", "驾驶"], dj: "exercise", energy: 0.36, bpm: 130, dynamics: 0.18 },
  { id: "sprint-rock", gold: ["运动"], dj: "健身", energy: 0.34, bpm: 145, dynamics: 0.2 },
  { id: "road-folk", gold: ["驾驶"], dj: "road trip", energy: 0.25, bpm: 100, dynamics: 0.62 },
  { id: "studio-speech", gold: [], energy: 0.48, bpm: null, dynamics: 0.8 },
  { id: "unknown", gold: [], energy: 0, bpm: null, dynamics: 0 },
];

const tracks: LibraryTrack[] = fixtures.map(({ id }) => ({
  id, path: `/${id}.wav`, origin: "local", added_at: 0, title: id,
}));
const profiles = new Map<string, TrackProfile>(fixtures.flatMap(({ id, dj }) => dj ? [[id, {
  track_id: id, language: "instrumental", vocal: "instrumental", genres: [], mood: [], scenes: [dj],
  era: null, energy_check: "mid", one_liner: "", annotated_at: 0, model: "dj-v1",
}]] : []));
const features = new Map<string, LibraryFeatures>(fixtures.map(({ id, energy, bpm, dynamics }) => [id, {
  track_id: id, energy, valence: 0.45, bpm, analysis_version: 2,
  acoustics: {
    coverage: energy ? "full" : "missing",
    segments: { intro: null, middle: null, tail: null },
    dynamic_range: energy ? dynamics : null,
    rhythm_bpm: bpm,
    rhythm_strength: bpm ? 0.8 : null,
  },
}]));
const noApi = () => Promise.resolve(null);
const makeLibrary = (withProfiles: boolean) => new LibraryAgent({
  repo: { listAll: async () => tracks },
  features: { getBatch: async () => features },
  profiles: { getBatch: async () => withProfiles ? profiles : new Map() },
  lyrics: { getBatch: async () => new Map() },
  makeProvider: noApi,
});
const pad = { p: 0, a: 0, d: 0 };
const intentFor = (scene: SceneKey): ActiveIntent => ({
  rawText: `播放${scene}的歌`, source: "user-explicit", createdAt: 0, turnId: "fixture",
  persistence: "sticky", constraints: { scenes: [scene] },
});
const hits = (ids: string[], scene: SceneKey) => ids.filter((id) =>
  fixtures.some((row) => row.id === id && row.gold.includes(scene)),
).length;

describe("recommendation evaluation / curated scene relevance", () => {
  it.each(["雨天", "专注", "运动"] as const)("improves or sustains fixed-slot P@5 for %s", async (scene) => {
    const library = makeLibrary(true);
    const intent = intentFor(scene);
    const baseline = await library.prefilter(intent.rawText, pad, 5, undefined, intent, "intent-emotion");
    const ranked = await library.rankCandidates(intent.rawText, pad, Infinity, undefined, intent, "intent-emotion");
    const next = chooseRecommendations(ranked, [], {
      limit: 5, draw: seededRandom(42)(), includeLowerScores: true,
    });
    const oldHits = hits(baseline.map((t) => t.id), scene);
    const newHits = hits(next.choices.map((c) => c.track.id), scene);
    console.info(`[${scene}] P@5 ${oldHits}/5 → ${newHits}/5; tier=${next.reason}, pool=${next.poolSize}`);
    expect(newHits).toBe(5);
    expect(newHits).toBeGreaterThanOrEqual(oldHits);
  });

  it("uses local audio without lyrics or a provider, but never describes it as a DJ annotation", async () => {
    const library = makeLibrary(false);
    const intent = intentFor("专注");
    const ranked = await library.rankCandidates(intent.rawText, pad, Infinity, undefined, intent);
    const next = chooseRecommendations(ranked, [], {
      limit: 5, draw: seededRandom(42)(), includeLowerScores: true,
    });
    expect(next.reason).toBe("nearby-scene");
    expect(next.choices.every((c) => c.scene === "acoustic")).toBe(true);
    expect(hits(next.choices.map((c) => c.track.id), "专注")).toBeGreaterThanOrEqual(3);
    expect(ranked.find((c) => c.track.id === "unknown")?.scene).toBe("unknown");
  });

  it("doesn't broaden a known language constraint when the only matching track is excluded", async () => {
    const a = tracks[0], b = tracks[1];
    const library = new LibraryAgent({
      repo: { listAll: async () => [a, b] },
      profiles: { getBatch: async () => new Map([
        [a.id, { ...profiles.get(a.id)!, language: "yue" }],
        [b.id, { ...profiles.get(b.id)!, language: "cmn" }],
      ]) },
      makeProvider: noApi,
    });
    const intent = { ...intentFor("雨天"), constraints: { scenes: ["雨天"], languages: ["yue"] } };
    expect(await library.rankCandidates("粤语", pad, Infinity, new Set([a.id]), intent)).toEqual([]);
    const unannotated = new LibraryAgent({ repo: { listAll: async () => [a] }, makeProvider: noApi });
    expect(await unannotated.rankCandidates("粤语", pad, Infinity, undefined, intent)).toEqual([]);
  });
});
