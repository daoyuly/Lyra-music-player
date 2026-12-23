import type { PAD } from "../types";

/** Fixed scene vocabulary — model must not invent new themes. */
export const THEME_SLOTS = [
  "distant-mountain",
  "empty-court",
  "night-mist",
  "gentle-rain",
  "river-breeze",
  "warm-dusk",
  "ink-cloud",
  "still-lake",
] as const;

export type ThemeSlot = (typeof THEME_SLOTS)[number];

export type ThemeHints = {
  pad: PAD;
  energy?: "low" | "mid" | "high";
  moods?: string[];
  scenes?: string[];
};

/**
 * Pick one of the fixed theme slots from PAD + optional track profile hints.
 * Local decision — keeps remote HTML generation on a short aesthetic leash.
 */
export function pickThemeSlot(hints: ThemeHints): ThemeSlot {
  const scenes = (hints.scenes ?? []).map((s) => s.toLowerCase());
  const moods = (hints.moods ?? []).map((m) => m.toLowerCase());
  const joined = [...scenes, ...moods].join(" ");

  if (/雨|rain|drizzle/.test(joined)) return "gentle-rain";
  if (/夜|night|midnight|月/.test(joined)) return "night-mist";
  if (/河|江|lake|水|river/.test(joined)) return "river-breeze";
  if (/山|mountain|峰/.test(joined)) return "distant-mountain";
  if (/庭|院|court|空/.test(joined)) return "empty-court";

  const { p, a } = hints.pad;
  const energy = hints.energy ?? (a > 0.35 ? "high" : a < -0.2 ? "low" : "mid");

  if (a < -0.35 && p < 0) return "night-mist";
  if (a < -0.2 && p >= 0) return "still-lake";
  if (energy === "high" && p > 0.2) return "river-breeze";
  if (p > 0.35) return "warm-dusk";
  if (p < -0.25) return "ink-cloud";
  if (energy === "low") return "empty-court";
  return "distant-mountain";
}
