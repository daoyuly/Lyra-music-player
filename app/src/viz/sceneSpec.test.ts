import { describe, expect, it } from "vitest";
import {
  defaultSceneSpec,
  extractJsonObject,
  mergeSceneSpec,
  parseSceneSpec,
} from "./sceneSpec";

describe("sceneSpec", () => {
  it("provides theme defaults with a non-black sky", () => {
    const night = defaultSceneSpec("night-mist", { p: -0.2, a: -0.4, d: 0 }, "low");
    expect(night.palette.skyTop).not.toBe("#000000");
    expect(night.props.moon).toBe(true);
    expect(night.tempo).toBeLessThanOrEqual(0.2);
  });

  it("forces local theme and clamps out-of-range values", () => {
    const merged = mergeSceneSpec(
      "still-lake",
      { p: 0, a: 0, d: 0 },
      {
        theme: "warm-dusk",
        palette: { skyTop: "red", skyBot: "#112233" },
        camera: { orbitSpeed: 9, fov: 10 },
        tempo: 99,
      },
      "mid",
    );
    expect(merged.theme).toBe("still-lake");
    expect(merged.palette.skyBot).toBe("#112233");
    expect(merged.palette.skyTop).toMatch(/^#/);
    expect(merged.camera.orbitSpeed).toBeLessThanOrEqual(0.05);
    expect(merged.camera.fov).toBeGreaterThanOrEqual(40);
    expect(merged.tempo).toBeLessThanOrEqual(0.32);
  });

  it("parses fenced JSON from model output", () => {
    const raw = "```json\n{\"palette\":{\"skyTop\":\"#abcdef\"},\"tempo\":0.2}\n```";
    expect(extractJsonObject(raw)).toEqual({
      palette: { skyTop: "#abcdef" },
      tempo: 0.2,
    });
    const spec = parseSceneSpec(raw, "river-breeze", { p: 0.2, a: 0.1, d: 0 }, "high");
    expect(spec?.theme).toBe("river-breeze");
    expect(spec?.palette.skyTop).toBe("#abcdef");
  });
});
