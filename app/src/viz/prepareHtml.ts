/** Local Three.js UMD (pinned). Inlined into the scene document so Tauri CSP cannot block CDN. */
export const THREE_CDN =
  "https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js";

const THREE_SCRIPT_SRC_RE =
  /<script\b[^>]*\bsrc\s*=\s*["'][^"']*three(?:@[\d.]+)?[^"']*["'][^>]*>\s*<\/script>/gi;

let threeSourcePromise: Promise<string> | null = null;

function loadLocalThree(): Promise<string> {
  if (!threeSourcePromise) {
    threeSourcePromise = fetch("/vendor/three.min.js").then(async (res) => {
      if (!res.ok) {
        throw new Error(`failed to load local three.js (${res.status})`);
      }
      return await res.text();
    });
  }
  return threeSourcePromise;
}

/**
 * Keep inlined JS from prematurely closing the <script> element.
 * (Host must still prefer blob: URLs over iframe srcDoc — srcDoc attribute
 * decoding of `&` also corrupts minified libraries like three.js.)
 */
export function escapeForInlineScript(js: string): string {
  return js.replace(/<\/(script)/gi, "<\\/$1");
}

function inlineScriptTag(js: string): string {
  return `<script>${escapeForInlineScript(js)}</script>`;
}

/**
 * Ensure the generated scene document fills the iframe as a full-bleed world.
 */
export function ensureFullBleedScene(html: string): string {
  const inject =
    '<style data-lyra-viz-shell>' +
    "html,body{margin:0;width:100%;height:100%;overflow:hidden}" +
    "canvas{display:block;width:100%;height:100%}" +
    "</style>";
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${inject}</head>`);
  }
  if (/<html[\s>]/i.test(html)) {
    return html.replace(/<html([^>]*)>/i, `<html$1><head>${inject}</head>`);
  }
  return `${inject}${html}`;
}

/**
 * Rewrite the remote Three.js <script src> into an inline <script> using the
 * vendored build. Required under Tauri CSP (`script-src 'self'`).
 */
export async function prepareSceneHtml(html: string): Promise<string> {
  const shell = ensureFullBleedScene(html);
  // Canvas2D fallback has no Three.js — don't bloat or wait on vendor fetch.
  if (!/three@0\.160\.0/i.test(shell) && !/\bTHREE\./.test(shell)) {
    return shell;
  }
  const three = await loadLocalThree();
  const tag = inlineScriptTag(three);
  // IMPORTANT: use function replacers. three.min.js contains `$&` / `$'` /
  // `$`` which String.replace treats as special substitution patterns. A
  // string replacer would splice the matched `<script src>…</script>` into
  // the middle of the library; the remainder then renders as visible text.
  if (THREE_SCRIPT_SRC_RE.test(shell)) {
    THREE_SCRIPT_SRC_RE.lastIndex = 0;
    return shell.replace(THREE_SCRIPT_SRC_RE, () => tag);
  }
  // Model forgot the script tag but uses THREE — prepend local build.
  if (/<body[^>]*>/i.test(shell)) {
    return shell.replace(/<body([^>]*)>/i, (_m, attrs: string) => `<body${attrs}>${tag}`);
  }
  return `${tag}${shell}`;
}

/** @deprecated */
export const ensureTransparentShell = ensureFullBleedScene;

/** Test helper */
export function resetThreeSourceCache(): void {
  threeSourcePromise = null;
}
