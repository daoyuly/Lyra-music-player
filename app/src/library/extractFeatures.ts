import { invoke } from "@tauri-apps/api/core";
import { listPendingAnalysis, upsert } from "../db/repo/libraryFeaturesRepo";
import type { LibraryTrack } from "../types";

/** Must match the version returned by the Rust extractor. */
export const AUDIO_ANALYSIS_VERSION = 2;

export type AcousticSegment = {
  rms: number;
  relative_energy: number | null;
  bpm: number | null;
  rhythm_strength: number | null;
};

export type AcousticAnalysis = {
  coverage: "missing" | "single" | "partial" | "full";
  segments: Record<"intro" | "middle" | "tail", AcousticSegment | null>;
  dynamic_range: number | null;
  rhythm_bpm: number | null;
  rhythm_strength: number | null;
};

export type AudioFeatures = {
  energy: number;
  /** Legacy field name: spectral brightness, not emotional pleasure. */
  valence: number;
  /** 0 means the tempo could not be established. */
  bpm: number;
  duration_ms: number;
  analysis_version: number;
  acoustics: AcousticAnalysis;
};

export async function extractFeatures(
  path: string,
): Promise<AudioFeatures | null> {
  try {
    return await invoke<AudioFeatures>("audio_extract_features", { path });
  } catch {
    return null;
  }
}

/** Persist each local analysis independently; failed tracks stay eligible for refill. */
export async function extractFeaturesForTracks(
  tracks: readonly Pick<LibraryTrack, "id" | "path">[],
): Promise<number> {
  let extracted = 0;
  for (const track of tracks) {
    try {
      const f = await extractFeatures(track.path);
      if (!f?.acoustics || f.analysis_version !== AUDIO_ANALYSIS_VERSION) continue;
      await upsert({
        track_id: track.id,
        bpm: f.bpm > 0 ? f.bpm : null,
        energy: f.energy,
        valence: f.valence,
        analysis_version: f.analysis_version,
        acoustics: f.acoustics,
      });
      extracted++;
    } catch {
      // Best effort: preserve any older row and try again on the next refill.
    }
  }
  return extracted;
}

let pendingRefill: Promise<{ started: number; succeeded: number; failed: number }> | null = null;

/** Reuse the versioned local pass when startup and Settings refill overlap. */
export function refillLocalAnalysis(): Promise<{ started: number; succeeded: number; failed: number }> {
  if (!pendingRefill) {
    pendingRefill = (async () => {
      const tracks = await listPendingAnalysis(AUDIO_ANALYSIS_VERSION);
      const succeeded = await extractFeaturesForTracks(tracks);
      return { started: tracks.length, succeeded, failed: tracks.length - succeeded };
    })().finally(() => { pendingRefill = null; });
  }
  return pendingRefill;
}
