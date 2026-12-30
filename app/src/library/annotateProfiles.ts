import { consentSignal } from "../privacy/consent";
// annotateProfiles — DJ agent batch annotation for import + Settings refill

import type { LibraryTrack } from "../types";
import { DjAgent, DJ_MODEL_ID, extractLyricsExcerpt } from "../agents/DjAgent";
import * as trackProfilesRepo from "../db/repo/trackProfilesRepo";
import * as featuresRepo from "../db/repo/libraryFeaturesRepo";
import { getTrack } from "../db/repo/libraryRepo";
import { routeProvider } from "../agents/route";
import { AUDIO_ANALYSIS_VERSION, refillLocalAnalysis } from "./extractFeatures";

/** Annotate a list of tracks sequentially (concurrency 1). Per-track failure
 *  never blocks the rest. Returns success count. */
export async function annotateProfilesForTracks(
  tracks: LibraryTrack[],
  opts: { agent?: DjAgent } = {},
): Promise<number> {
  const grant = consentSignal("dj");
  if (grant.aborted || tracks.length === 0) return 0;
  let agent = opts.agent;
  if (!agent) {
    try {
      agent = new DjAgent({ provider: routeProvider("emotion") });
    } catch {
      return 0; // no provider configured
    }
  }

  let n = 0;
  for (const t of tracks) {
    if (grant.aborted) break;
    try {
      const [features, lyrics] = await Promise.all([
        featuresRepo.getByTrackId(t.id).catch(() => null),
        extractLyricsExcerpt(t.path),
      ]);
      if (grant.aborted) break;
      const profile = await agent.annotate({
        track: t,
        features,
        lyricsExcerpt: lyrics,
      });
      if (grant.aborted) break;
      if (profile.model !== DJ_MODEL_ID) continue;
      await trackProfilesRepo.upsert(profile);
      n++;
    } catch (e) {
      console.warn(`[lyra] DJ annotate failed for ${t.id}:`, e);
    }
  }
  return n;
}

/** Settings refill: local analysis runs first, even with no DJ provider. */
export async function profilesRefill(
  opts: { agent?: DjAgent } = {},
): Promise<{
  started: number;
  succeeded: number;
  failed: number;
  audio: { started: number; succeeded: number; failed: number };
}> {
  const grant = consentSignal("dj");
  const audio = await refillLocalAnalysis();
  if (grant.aborted) return { started: 0, succeeded: 0, failed: 0, audio };
  let agent: DjAgent;
  try {
    agent = opts.agent ?? new DjAgent({ provider: routeProvider("emotion") });
  } catch {
    return { started: 0, succeeded: 0, failed: 0, audio };
  }
  const ids = await trackProfilesRepo.listMissing(DJ_MODEL_ID, AUDIO_ANALYSIS_VERSION);
  const tracks: LibraryTrack[] = [];
  for (const id of ids) {
    if (grant.aborted) break;
    const t = await getTrack(id).catch(() => null);
    if (t) tracks.push(t);
  }
  const succeeded = grant.aborted ? 0 : await annotateProfilesForTracks(tracks, { agent });
  return { started: ids.length, succeeded, failed: ids.length - succeeded, audio };
}
