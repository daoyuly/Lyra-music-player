import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  ensureFullBleedScene,
  escapeForInlineScript,
  prepareSceneHtml,
  resetThreeSourceCache,
  THREE_CDN,
} from "./prepareHtml";

describe("ensureFullBleedScene", () => {
  it("injects a full-bleed shell into </head>", () => {
    const out = ensureFullBleedScene(
      "<!DOCTYPE html><html><head><title>x</title></head><body></body></html>",
    );
    expect(out).toContain("data-lyra-viz-shell");
    expect(out).toContain("overflow:hidden");
    expect(out).not.toContain("background:transparent!important");
  });
});

describe("prepareSceneHtml", () => {
  beforeEach(() => {
    resetThreeSourceCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetThreeSourceCache();
  });

  it("leaves Canvas2D fallback alone (no three fetch)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const html =
      "<!DOCTYPE html><html><head></head><body><canvas></canvas><script>window.__lyraViz={}</script></body></html>";
    const out = await prepareSceneHtml(html);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(out).toContain("data-lyra-viz-shell");
    expect(out).not.toContain("THREE");
  });

  it("inlines local three over the CDN script tag", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        text: async () => "/*THREE_INLINE*/ && foo</script>bar",
      })),
    );
    const html = `<!DOCTYPE html><html><head></head><body>
<script src="${THREE_CDN}"></script>
<script>window.__lyraViz={}; const x = THREE.Scene;</script>
</body></html>`;
    const out = await prepareSceneHtml(html);
    expect(out).toContain("/*THREE_INLINE*/");
    expect(out).toContain("<\\/script>");
    expect(out).not.toContain(THREE_CDN);
  });

  it("does not interpret $& inside three.js as a replace substitution", async () => {
    const threeBody = "ht=$&&!!s.transmissionMap,ut=$&&!!s.thicknessMap";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        text: async () => threeBody,
      })),
    );
    const html = `<!DOCTYPE html><html><head></head><body>
<script src="${THREE_CDN}"></script>
</body></html>`;
    const out = await prepareSceneHtml(html);
    expect(out).toContain(threeBody);
    // A string replacer would splice the matched CDN tag into the middle.
    expect(out).not.toMatch(/ht=<script[^>]*three@/);
  });

  it("escapes early script closers for inline JS", () => {
    expect(escapeForInlineScript("a</script>b")).toBe("a<\\/script>b");
  });
});
