import { describe, expect, it } from "vitest";
import { pickThemeSlot } from "./themeSlot";

describe("pickThemeSlot", () => {
  it("honors explicit rain scene keywords", () => {
    expect(
      pickThemeSlot({ pad: { p: 0, a: 0, d: 0 }, scenes: ["小雨"] }),
    ).toBe("gentle-rain");
  });

  it("maps low-arousal negative valence to night mist", () => {
    expect(pickThemeSlot({ pad: { p: -0.5, a: -0.5, d: 0 } })).toBe("night-mist");
  });

  it("maps warm high pleasure to warm dusk", () => {
    expect(pickThemeSlot({ pad: { p: 0.6, a: 0, d: 0 } })).toBe("warm-dusk");
  });
});
