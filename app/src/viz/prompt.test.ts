import { describe, expect, it } from "vitest";
import { buildVisualUserPrompt, THEME_SCENE_GUIDE, VIZ_PROMPT_VERSION, VIZ_SYSTEM_PROMPT } from "./prompt";

describe("viz prompt", () => {
  it("asks for SceneSpec JSON retints, not freeform Three.js HTML", () => {
    expect(VIZ_PROMPT_VERSION).toMatch(/v8/);
    expect(VIZ_SYSTEM_PROMPT).toMatch(/SceneSpec/);
    expect(VIZ_SYSTEM_PROMPT).toMatch(/不要 HTML|不要.*HTML|禁止输出 HTML/);
    expect(VIZ_SYSTEM_PROMPT).toMatch(/#RRGGBB|六位十六进制/);
    expect(VIZ_SYSTEM_PROMPT).toMatch(/theme/);
  });

  it("embeds theme guide and baseline SceneSpec in the user brief", () => {
    const user = buildVisualUserPrompt({
      title: "Test",
      artist: "A",
      pad: { p: 0.2, a: -0.1, d: 0 },
      theme: "still-lake",
      energy: "low",
    });
    expect(user).toContain("themeSlot: still-lake");
    expect(user).toContain(THEME_SCENE_GUIDE["still-lake"]);
    expect(user).toContain("baseline SceneSpec");
    expect(user).toContain('"theme": "still-lake"');
    expect(user).toMatch(/只输出/);
  });
});
