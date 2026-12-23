/**
 * library/shiftRanker.ts — Rank candidate songs by shift affinity
 *
 * Given a shift type (接住/点燃/陪着/打断) and user's current PAD,
 * score and re-rank candidate songs so the best matches come first.
 *
 * Uses measured tempo and energy when available, with metadata fallback.
 */

import type { PAD } from "../types";
import type { LibraryFeatures } from "../db/repo/libraryFeaturesRepo";

export type Shift = "接住" | "点燃" | "陪着" | "打断";

/** Minimal track shape shiftRanker needs. Compatible with LibraryTrack and
 *  Pick subsets (candidates from CompanionInput lack metadata but that's ok). */
export type RankableTrack = {
  id: string;
  title?: string;
  metadata?: Record<string, unknown>;
};

/**
 * Resolve bpm/mood/genre/tags from either features DB or metadata fallback.
 * Metadata may have
 * mood/genre/tags strings from tag scans.
 */
function resolveFeatures(track: RankableTrack, features?: LibraryFeatures | null) {
  const meta = track.metadata ?? {};

  // BPM: prefer real feature, then metadata, then default
  const bpm =
    (features?.bpm ?? null) !== null
      ? features!.bpm!
      : typeof meta.bpm === "number"
        ? meta.bpm
        : 120;

  const energy = features?.acoustics?.coverage === "missing" ? null : features?.energy ?? null;

  // Metadata-based heuristics for mood/genre/tags (features lack these)
  const mood = typeof meta.mood === "string" ? meta.mood : "neutral";
  const genre = typeof meta.genre === "string" ? meta.genre : "unknown";
  const tags = Array.isArray(meta.tags) ? meta.tags : [];

  return { bpm, energy, mood, genre, tags };
}

/**
 * Compute a shift-affinity score for a single track.
 * Higher score = better match for the given shift.
 *
 * @param track - Candidate track
 * @param shift - Target shift type
 * @param pad - User's current PAD
 * @param features - Optional LibraryFeatures for measured tempo and energy
 * @returns Score in range [0, 100]
 */
export function scoreTrackForShift(
  track: RankableTrack,
  shift: Shift,
  pad: PAD,
  features?: LibraryFeatures | null,
): number {
  let score = 50; // Base score (neutral)

  const { bpm, energy, mood, genre, tags } = resolveFeatures(track, features);

  // 接住 (comfort): low energy, acoustic, calming moods
  if (shift === "接住") {
    if (bpm < 90) score += 15; // Slow songs are comforting
    if (mood === "calm" || mood === "melancholic" || mood === "introspective") score += 15;
    if (genre === "folk" || genre === "acoustic" || genre === "piano") score += 10;
    if (tags.includes("acoustic") || tags.includes("slow")) score += 10;
    // Negative: avoid high energy
    if (bpm > 140) score -= 20;
    if (mood === "energetic" || mood === "aggressive") score -= 15;
  }

  // 点燃 (energize): high energy, upbeat, motivating
  if (shift === "点燃") {
    if (bpm > 120) score += 15; // Fast tempo energizes
    if (mood === "energetic" || mood === "uplifting" || mood === "aggressive") score += 15;
    if (genre === "electronic" || genre === "rock" || genre === "pop") score += 10;
    if (tags.includes("energetic") || tags.includes("fast") || tags.includes("uplifting"))
      score += 10;
    // Negative: avoid slow/sad
    if (bpm < 80) score -= 15;
    if (mood === "melancholic" || mood === "sad") score -= 15;
  }

  // 陪着 (accompany): balanced, medium tempo, neutral mood
  if (shift === "陪着") {
    if (bpm >= 90 && bpm <= 130) score += 15; // Medium tempo
    if (mood === "neutral" || mood === "calm" || mood === "uplifting") score += 10;
    if (genre === "indie" || genre === "alternative" || genre === "soul") score += 8;
    // Less preference for extremes
    if (bpm < 70 || bpm > 150) score -= 8;
  }

  // 打断 (interrupt): unexpected, unique, contrast with current state
  if (shift === "打断") {
    // Prefer music that contrasts with current PAD
    if (pad.a < -0.2 && (mood === "energetic" || bpm > 130)) score += 15; // Contrast to low arousal
    if (pad.p < -0.2 && (mood === "uplifting" || mood === "energetic")) score += 12; // Contrast to low pleasure
    // Prefer unusual genres/tags
    if (
      genre === "experimental" ||
      genre === "ambient" ||
      genre === "noise" ||
      tags.includes("unconventional")
    )
      score += 12;
    // Avoid safe/generic
    if (genre === "pop" || genre === "mainstream") score -= 8;
  }

  // Measured energy can inform arousal, not pleasure.
  if (energy !== null && Number.isFinite(energy)) {
    if (shift === "接住" && energy < 0.4) score += 10; // Low energy = comforting
    if (shift === "点燃" && energy > 0.65) score += 12; // High energy = energizing
    if (shift === "陪着" && energy >= 0.35 && energy <= 0.7) score += 8; // Balanced
    if (shift === "打断" && pad.a < 0 && energy > 0.6) score += 10; // Contrast bump
  }
  // Ensure score stays in bounds
  return Math.max(0, Math.min(100, score));
}

/**
 * Rank candidates by shift affinity.
 * Returns a new array sorted by score (highest first).
 *
 * @param candidates - List of candidate tracks
 * @param shift - Target shift type
 * @param pad - User's current PAD for context
 * @param featuresById - Optional map of track_id → LibraryFeatures for measured tempo and energy
 * @returns Re-ranked candidates
 */
export function rankByShift<T extends RankableTrack>(
  candidates: T[],
  shift: Shift,
  pad: PAD,
  featuresById?: Map<string, LibraryFeatures>,
): T[] {
  const scored = candidates.map((track) => ({
    track,
    score: scoreTrackForShift(track, shift, pad, featuresById?.get(track.id) ?? null),
  }));

  // Sort by score descending
  scored.sort((a, b) => b.score - a.score);

  return scored.map((item) => item.track);
}

/**
 * Get a human-readable explanation for a track's score.
 * (Useful for debugging/tracing)
 */
export function explainScore(
  track: RankableTrack,
  shift: Shift,
  pad: PAD,
): string {
  const score = scoreTrackForShift(track, shift, pad);
  const meta = track.metadata ?? {};
  const bpm = typeof meta.bpm === "number" ? meta.bpm : "?";
  const mood = typeof meta.mood === "string" ? meta.mood : "?";

  return `${track.title || track.id} @ ${score}/100 (bpm=${bpm}, mood=${mood}, shift=${shift})`;
}
