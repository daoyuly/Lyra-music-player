import { describe, expect, it } from "vitest";
import { THREE_CDN } from "./prepareHtml";
import { extractHtmlDocument, sanitizeVizHtml } from "./sanitize";

function validDoc(extraScript = ""): string {
  return `<!DOCTYPE html>
<html><head></head><body>
<script src="${THREE_CDN}"></script>
<script>
window.__lyraViz = { setAudio() {}, dispose() {} };
${extraScript}
</script>
</body></html>`;
}

describe("sanitizeVizHtml", () => {
  it("accepts a contracted three.js document", () => {
    const result = sanitizeVizHtml(validDoc());
    expect(result.ok).toBe(true);
  });

  it("strips markdown fences", () => {
    const fenced = "```html\n" + validDoc() + "\n```";
    expect(extractHtmlDocument(fenced)?.startsWith("<!DOCTYPE")).toBe(true);
    expect(sanitizeVizHtml(fenced).ok).toBe(true);
  });

  it("rejects fetch and foreign script hosts", () => {
    expect(sanitizeVizHtml(validDoc("fetch('/x')")).ok).toBe(false);
    const bad = validDoc().replace(THREE_CDN, "https://evil.example/three.js");
    expect(sanitizeVizHtml(bad).ok).toBe(false);
  });

  it("rejects documents without __lyraViz", () => {
    const html = validDoc().replace("__lyraViz", "__other");
    expect(sanitizeVizHtml(html).ok).toBe(false);
  });
});
