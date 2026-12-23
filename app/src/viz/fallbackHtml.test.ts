import { describe, expect, it } from "vitest";
import { buildFallbackHtml } from "./fallbackHtml";

describe("buildFallbackHtml", () => {
  it("exposes the audio hook, stays offline, and paints an opaque scene", () => {
    const html = buildFallbackHtml("gentle-rain", { p: 0.2, a: -0.1, d: 0 });
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("__lyraViz");
    expect(html).toContain("background:");
    expect(html).not.toContain("cdn.jsdelivr.net");
    expect(html).not.toMatch(/\bfetch\s*\(/);
  });
});
