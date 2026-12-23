import { VIZ_PROMPT_VERSION } from "./prompt";
import type { ThemeSlot } from "./themeSlot";

const MAX_ENTRIES = 32;

type Entry = { html: string; at: number };

const store = new Map<string, Entry>();

export function vizCacheKey(songId: string, theme: ThemeSlot): string {
  return `${songId}::${theme}::${VIZ_PROMPT_VERSION}`;
}

export function getCachedViz(key: string): string | null {
  const hit = store.get(key);
  if (!hit) return null;
  // Refresh LRU order
  store.delete(key);
  store.set(key, hit);
  return hit.html;
}

export function setCachedViz(key: string, html: string): void {
  if (store.has(key)) store.delete(key);
  store.set(key, { html, at: Date.now() });
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/** Test helper */
export function clearVizCache(): void {
  store.clear();
}
