import type { LibraryTrack } from "../types";
import {
  normalizeMusicCredit, playbackIdentity, sameRecording,
  type PlaybackEvent, type PlaybackIdentity,
} from "./playbackHistory";

export type RankedCandidate = {
  track: LibraryTrack;
  score: number;
  scene: "unrestricted" | "exact" | "nearby" | "acoustic" | "unknown" | "conflict";
  evidence?: string;
};

export type SelectionReason =
  | "fresh" | "scene-match" | "nearby-scene" | "cooldown-exhausted"
  | "unknown-scene" | "unknown-scene-repeat" | "no-compatible-candidates";

export type RecommendationSelection = {
  choices: RankedCandidate[];
  reason: SelectionReason;
  available: number;
  poolSize: number;
  hourlyUniqueRecordings: number;
};

type Options = {
  draw: number;
  limit: number;
  /** Show rundowns may use other tracks in the same tier after the first pick. */
  includeLowerScores?: boolean;
  exclude?: readonly PlaybackIdentity[];
};

const SCORE_BAND = 0.12;
const SAME_ARTIST_WEIGHT = 0.45;

export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

export function countDistinctRecordings(identities: readonly PlaybackIdentity[]): number {
  const distinct: PlaybackIdentity[] = [];
  for (const identity of identities) {
    if (!distinct.some((other) => sameRecording(identity, other))) distinct.push(identity);
  }
  return distinct.length;
}

type Entry = { candidate: RankedCandidate; identity: PlaybackIdentity; lastPlayed: number | null };

function uniqueEntries(entries: Entry[]): Entry[] {
  const ids = new Set<string>();
  const paths = new Set<string>();
  const credits = new Map<string, PlaybackIdentity[]>();
  return entries.filter(({ identity }) => {
    if (ids.has(identity.trackId) || (identity.path && paths.has(identity.path))) return false;
    ids.add(identity.trackId);
    if (identity.path) paths.add(identity.path);
    const title = normalizeMusicCredit(identity.title);
    const artist = normalizeMusicCredit(identity.artist);
    if (!title || !artist) return true;
    const key = JSON.stringify([title, artist]);
    const copies = credits.get(key);
    if (copies?.some((copy) => sameRecording(identity, copy))) return false;
    if (copies) copies.push(identity);
    else credits.set(key, [identity]);
    return true;
  });
}

function orderFresh(
  entries: Entry[], opts: Options, latestArtist: string,
): RankedCandidate[] {
  const sorted = uniqueEntries(entries.sort((a, b) => b.candidate.score - a.candidate.score));
  if (sorted.length === 0 || opts.limit <= 0) return [];
  const best = sorted[0].candidate.score;
  const band = sorted.filter((e) => best - e.candidate.score <= SCORE_BAND);
  const weights = band.map((e) => {
    const sameArtist = latestArtist && latestArtist === normalizeMusicCredit(e.identity.artist);
    const quality = Math.exp((e.candidate.score - best) / SCORE_BAND);
    return quality * (sameArtist ? SAME_ARTIST_WEIGHT : 1);
  });
  let cursor = opts.draw * weights.reduce((sum, w) => sum + w, 0);
  const picked = band[weights.findIndex((w) => (cursor -= w) < 0)] ?? band[band.length - 1];
  const others = (opts.includeLowerScores ? sorted : band).filter((entry) => entry !== picked);
  return [picked, ...others.slice(0, opts.limit - 1)].map((e) => e.candidate);
}

/** Scene and cooldown are pool selection rules, not points the score can outbid. */
export function chooseRecommendations(
  ranked: readonly RankedCandidate[],
  recent: readonly PlaybackEvent[],
  opts: Options,
): RecommendationSelection {
  const entries: Entry[] = [];
  for (const candidate of ranked) {
    const identity = playbackIdentity(candidate.track);
    if (opts.exclude?.some((other) => sameRecording(identity, other))) continue;
    let lastPlayed: number | null = null;
    for (const event of recent) {
      if (sameRecording(identity, event.identity) &&
          (lastPlayed === null || lastPlayed < event.startedAt)) lastPlayed = event.startedAt;
    }
    entries.push({ candidate, identity, lastPlayed });
  }
  const latest = recent.reduce<PlaybackEvent | null>(
    (current, event) => current && current.startedAt > event.startedAt ? current : event, null,
  );
  const latestArtist = normalizeMusicCredit(latest?.identity.artist);
  const stats = {
    available: entries.length,
    hourlyUniqueRecordings: countDistinctRecordings(recent.map((event) => event.identity)),
  };
  const fresh = entries.filter((e) => e.lastPlayed === null);
  const buckets: Array<[SelectionReason, Entry[]]> = [
    ["scene-match", fresh.filter((e) => e.candidate.scene === "exact")],
    ["fresh", fresh.filter((e) => e.candidate.scene === "unrestricted")],
    ["nearby-scene", fresh.filter((e) => e.candidate.scene === "nearby" || e.candidate.scene === "acoustic")],
  ];
  for (const [reason, pool] of buckets) {
    if (pool.length) return { ...stats, reason, poolSize: pool.length, choices: orderFresh(pool, opts, latestArtist) };
  }

  const repeats = entries.filter((e) => e.lastPlayed !== null && e.candidate.scene !== "conflict");
  const compatible = repeats.filter((e) => e.candidate.scene !== "unknown");
  const chooseOldest = (pool: Entry[], reason: SelectionReason): RecommendationSelection => ({
    ...stats, reason, poolSize: pool.length,
    choices: pool.sort((a, b) =>
      a.lastPlayed! - b.lastPlayed! || b.candidate.score - a.candidate.score,
    ).slice(0, 1).map((e) => e.candidate),
  });
  if (compatible.length) return chooseOldest(compatible, "cooldown-exhausted");

  // Missing tags are not conflicting tags. Allow an exploratory choice only
  // when there isn't a better-supported track, and surface the uncertainty.
  const unknown = fresh.filter((e) => e.candidate.scene === "unknown");
  if (unknown.length) {
    return { ...stats, reason: "unknown-scene", poolSize: unknown.length, choices: orderFresh(unknown, opts, latestArtist) };
  }
  if (repeats.length) return chooseOldest(repeats, "unknown-scene-repeat");
  return { ...stats, reason: "no-compatible-candidates", poolSize: 0, choices: [] };
}
