import { describe, expect, it } from "vitest";
import { getSceneEvidence, normalizeScenes } from "./sceneTaxonomy";
import type { LibraryFeatures } from "../db/repo/libraryFeaturesRepo";
import type { TrackProfile } from "../db/repo/trackProfilesRepo";

const profile: TrackProfile = {
  track_id: "t",
  language: "instrumental",
  genres: [],
  mood: [],
  scenes: ["雨夜", "drive"],
  era: null,
  vocal: "instrumental",
  energy_check: "mid",
  one_liner: "",
  annotated_at: 0,
  model: "dj-v1",
};

const features: LibraryFeatures = {
  track_id: "t",
  bpm: 132,
  energy: 0.3,
  valence: 0.99,
  analysis_version: 2,
  acoustics: {
    coverage: "single",
    segments: { intro: { rms: 0.3, relative_energy: null, bpm: 132, rhythm_strength: 0.8 }, middle: null, tail: null },
    dynamic_range: null,
    rhythm_bpm: 132,
    rhythm_strength: 0.8,
  },
};

describe("scene taxonomy and evidence", () => {
  it("normalizes legacy labels without making rain and night equivalent", () => {
    expect(normalizeScenes([" 夜裡 ", "rainy night", "健身", "Study", "不明"])).toEqual([
      "深夜", "雨天", "运动", "专注",
    ]);
    expect(normalizeScenes(["雨天"])).toEqual(["雨天"]);
    expect(normalizeScenes(["深夜"])).toEqual(["深夜"]);
  });

  it("keeps per-scene annotations separate from acoustic inference and unknowns", () => {
    expect(getSceneEvidence(["雨天", "深夜", "驾驶", "运动", "专注"], profile, features)).toEqual([
      { scene: "雨天", source: "annotation" },
      { scene: "深夜", source: "annotation" },
      { scene: "驾驶", source: "annotation" },
      { scene: "运动", source: "weak" },
      { scene: "专注", source: "unknown" },
    ]);
  });

  it("uses measurable rhythm without a profile, but doesn't infer from legacy brightness or rain", () => {
    expect(getSceneEvidence(["运动", "雨天"], null, features)).toEqual([
      { scene: "运动", source: "weak" },
      { scene: "雨天", source: "unknown" },
    ]);
    expect(getSceneEvidence(["运动", "深夜"], null, { ...features, acoustics: null })).toEqual([
      { scene: "运动", source: "unknown" },
      { scene: "深夜", source: "unknown" },
    ]);
  });
});
