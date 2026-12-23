import { describe, expect, it } from "vitest";
import type { TrackProfile } from "../db/repo/trackProfilesRepo";
import { assessCandidateScene } from "./candidateScene";

const profile: TrackProfile = {
  track_id: "a", language: "instrumental", vocal: "instrumental", genres: [], mood: [],
  scenes: ["雨天"], energy_check: "low", era: null, one_liner: "", annotated_at: 0, model: "dj-v1",
};

describe("relative scene evidence", () => {
  it("uses a compatible annotated neighbor even when DSP is missing", () => {
    const result = assessCandidateScene(["深夜"], profile);
    expect(result.scene).toBe("nearby");
    expect(result.evidence).not.toContain("声学特征相容");
  });

  it("does not use a nearby label to mask measured conflicting energy", () => {
    const result = assessCandidateScene(["深夜"], profile, {
      track_id: "a", analysis_version: 2, bpm: 140, energy: 0.4, valence: null,
      acoustics: {
        coverage: "single", rhythm_bpm: 140, rhythm_strength: 0.8, dynamic_range: null,
        segments: { intro: null, middle: null, tail: null },
      },
    });
    expect(result.scene).toBe("conflict");
  });
});
