import { THREE_CDN } from "./prepareHtml";

const BANNED = [
  /\bfetch\s*\(/i,
  /\bXMLHttpRequest\b/i,
  /\bWebSocket\b/i,
  /\beval\s*\(/i,
  /\bnew\s+Function\b/i,
  /\bimport\s*\(/i,
  /\blocalStorage\b/i,
  /\bindexedDB\b/i,
  /\bdocument\.cookie\b/i,
];

const SCRIPT_SRC_RE = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;

export type SanitizeResult =
  | { ok: true; html: string }
  | { ok: false; reason: string };

/** Strip markdown fences and leading chatter; keep the HTML document. */
export function extractHtmlDocument(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const fenced = trimmed.match(/```(?:html)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : trimmed).trim();

  const start = body.search(/<!DOCTYPE\s+html|<html[\s>]/i);
  if (start < 0) return null;
  const doc = body.slice(start).trim();
  if (!/<\/html>/i.test(doc)) return null;
  return doc;
}

function allowedScriptSrc(src: string): boolean {
  try {
    const u = new URL(src);
    if (u.protocol !== "https:") return false;
    if (src === THREE_CDN) return true;
    return (
      u.hostname === "cdn.jsdelivr.net" &&
      /\/npm\/three@0\.160\.0\//.test(u.pathname) &&
      u.pathname.endsWith("three.min.js")
    );
  } catch {
    return false;
  }
}

/**
 * Validate LLM HTML before it enters the sandboxed iframe.
 * Does not rewrite — reject on contract violations.
 */
export function sanitizeVizHtml(raw: string): SanitizeResult {
  const html = extractHtmlDocument(raw);
  if (!html) return { ok: false, reason: "missing html document" };
  if (html.length > 240_000) return { ok: false, reason: "html too large" };

  for (const re of BANNED) {
    if (re.test(html)) return { ok: false, reason: `banned pattern ${re}` };
  }

  let sawThree = false;
  for (const match of html.matchAll(SCRIPT_SRC_RE)) {
    const src = match[1] ?? "";
    if (!allowedScriptSrc(src)) {
      return { ok: false, reason: `disallowed script src: ${src}` };
    }
    if (src.includes("three@0.160.0")) sawThree = true;
  }
  if (!sawThree) return { ok: false, reason: "missing pinned three.js CDN" };

  if (!/__lyraViz/.test(html)) {
    return { ok: false, reason: "missing window.__lyraViz hook" };
  }

  return { ok: true, html };
}
