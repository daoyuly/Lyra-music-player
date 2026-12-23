import { describe, expect, it } from "vitest";
import { THREE_CDN } from "./prepareHtml";
import { buildSceneHtml, buildSceneRuntimeHtml } from "./sceneHtml";
import { defaultSceneSpec } from "./sceneSpec";
import { sanitizeVizHtml } from "./sanitize";

describe("sceneHtml", () => {
  it("emits a persistent runtime that accepts lyra-spec messages", () => {
    const html = buildSceneRuntimeHtml();
    expect(html).toContain(THREE_CDN);
    expect(html).toContain("__lyraViz");
    expect(html).toContain("lyra-spec");
    expect(html).toContain("lyra-viz-ready");
    expect(sanitizeVizHtml(html).ok).toBe(true);
  });

  it("buildSceneHtml still bakes an initial spec for standalone docs", () => {
    const spec = defaultSceneSpec("gentle-rain", { p: 0, a: -0.1, d: 0 }, "low");
    const html = buildSceneHtml(spec);
    expect(html).toContain('"rain":true');
    expect(html).toContain("setSpec");
    expect(sanitizeVizHtml(html).ok).toBe(true);
  });
});
