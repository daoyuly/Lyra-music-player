import type { LibraryTrack } from "../types";
import type { LibraryAgent } from "../agents/LibraryAgent";
import type { RankedCandidate } from "./recommendationPolicy";

type RankArgs = Parameters<LibraryAgent["rankCandidates"]>;

/** Preserve explicit fixture order without depending on the production RNG. */
export function mockRankedLibrary<T extends (...args: RankArgs) => Promise<LibraryTrack[]>>(prefilter: T) {
  return {
    prefilter,
    async rankCandidates(...args: RankArgs): Promise<RankedCandidate[]> {
      return (await this.prefilter(...args)).map((track, i) => ({
        track, score: -i, scene: "unrestricted",
      }));
    },
  };
}
