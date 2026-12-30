import type { LibraryTrack } from "../types";
import {
  HOUR_MS, PLAYBACK_COOLDOWN_MS, PLAYBACK_HISTORY_MS,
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
  drawPoolSize?: number;
  /** Raw score bounds before history penalties, [min, max]. */
  drawScoreRange?: [number, number];
};

type Options = {
  draw: number;
  now?: number;
  limit: number;
  /** Show rundowns may use other tracks in the same tier after the first pick. */
  includeLowerScores?: boolean;
  exclude?: readonly PlaybackIdentity[];
};

const MIN_DRAW_POOL = 50;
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

// The week-long history can contain thousands of plays. Only compare recordings
// sharing a possible identity key, and still verify version/length via sameRecording.
function identityKeys(identity: PlaybackIdentity): string[] {
  const keys = ["id:" + identity.trackId];
  if (identity.path) keys.push("path:" + identity.path);
  if (identity.contentHash) keys.push("hash:" + identity.contentHash);
  const title = normalizeMusicCredit(identity.title);
  const artist = normalizeMusicCredit(identity.artist);
  if (title && artist) keys.push("credit:" + JSON.stringify([title, artist]));
  return keys;
}

class RecordingIndex<T extends { identity: PlaybackIdentity }> {
  private readonly rows = new Map<string, T[]>();

  add(row: T): void {
    for (const key of identityKeys(row.identity)) {
      const bucket = this.rows.get(key);
      if (bucket) bucket.push(row);
      else this.rows.set(key, [row]);
    }
  }

  matches(identity: PlaybackIdentity): Set<T> {
    const matches = new Set<T>();
    for (const key of identityKeys(identity)) {
      const bucket = this.rows.get(key);
      if (!bucket) continue;
      for (const row of bucket) {
        if (!matches.has(row) && sameRecording(identity, row.identity)) matches.add(row);
      }
    }
    return matches;
  }
}

function distinct<T extends { identity: PlaybackIdentity }>(rows: T[]): T[] {
  const seen = new RecordingIndex<T>();
  return rows.filter(row => {
    if (seen.matches(row.identity).size) return false;
    seen.add(row);
    return true;
  });
}

export function countDistinctRecordings(identities: readonly PlaybackIdentity[]): number {
  return distinct(identities.map(identity => ({ identity }))).length;
}

type Entry = {
  candidate: RankedCandidate;
  identity: PlaybackIdentity;
  lastPlayed: number | null;
  adjusted: number;
};

function orderFresh(entries: Entry[], opts: Options, latestArtist: string) {
  const sorted = distinct(entries.sort((a, b) => b.adjusted - a.adjusted));
  const best = sorted[0].adjusted;
  // Widen a narrow peak, keeping ties at the cutoff. A tiny library still
  // respects the normal quality band instead of drawing from its whole tail.
  const cutoff = Math.min(best - SCORE_BAND, sorted[MIN_DRAW_POOL - 1]?.adjusted ?? best);
  const band = sorted.filter(e => e.adjusted >= cutoff);
  const scores = band.map(e => e.candidate.score);
  const drawScoreRange: [number, number] = [
    scores.reduce((a, b) => Math.min(a, b)), scores.reduce((a, b) => Math.max(a, b)),
  ];
  const drawPoolSize = band.length;
  const choices: RankedCandidate[] = [];
  const weights = band.map(e => {
    const sameArtist = latestArtist && latestArtist === normalizeMusicCredit(e.identity.artist);
    return Math.exp((e.adjusted - best) / SCORE_BAND) * (sameArtist ? SAME_ARTIST_WEIGHT : 1);
  });
  // Derive additional draws from the first to preserve reproducibility and
  // keep the orchestrator's random stream independent of the requested limit.
  const random = seededRandom(Math.floor(opts.draw * 0x1_0000_0000));
  while (band.length && choices.length < opts.limit) {
    let cursor = (choices.length ? random() : opts.draw) * weights.reduce((sum, w) => sum + w, 0);
    const index = weights.findIndex(w => (cursor -= w) < 0);
    choices.push(band.splice(index, 1)[0].candidate);
    weights.splice(index, 1);
  }
  if (opts.includeLowerScores && choices.length < opts.limit) {
    choices.push(...sorted.slice(drawPoolSize, opts.limit).map(e => e.candidate));
  }
  return { choices, drawPoolSize, drawScoreRange };
}

/** Scene and cooldown are pool selection rules, not points the score can outbid. */
export function chooseRecommendations(
  ranked: readonly RankedCandidate[],
  recent: readonly PlaybackEvent[],
  opts: Options,
): RecommendationSelection {
  const now = opts.now ?? recent.reduce((t, e) => Math.max(t, e.startedAt), 0);
  const history = new RecordingIndex<PlaybackEvent>();
  const hourly: PlaybackIdentity[] = [];
  let latest: PlaybackEvent | undefined;
  for (const event of recent) {
    if (event.startedAt <= now - PLAYBACK_HISTORY_MS || event.startedAt > now) continue;
    history.add(event);
    if (event.startedAt > now - HOUR_MS) hourly.push(event.identity);
    if (!latest || event.startedAt >= latest.startedAt) latest = event;
  }
  const excluded = new RecordingIndex<{ identity: PlaybackIdentity }>();
  for (const identity of opts.exclude ?? []) excluded.add({ identity });
  const fresh: Entry[] = [];
  const repeats: Entry[] = [];
  let available = 0;
  for (const candidate of ranked) {
    const identity = playbackIdentity(candidate.track);
    if (opts.exclude?.length && excluded.matches(identity).size) continue;
    available++;
    if (candidate.scene === "conflict") continue;
    const plays = history.matches(identity);
    let lastPlayed: number | null = null;
    for (const play of plays) {
      if (lastPlayed === null || play.startedAt > lastPlayed) lastPlayed = play.startedAt;
    }
    // One play costs half a score band, with diminishing returns. A play in
    // the last day costs another 1.5 bands, promoting week-unheard tracks.
    const penalty = SCORE_BAND * (0.5 * Math.log2(1 + plays.size) +
      (lastPlayed !== null && lastPlayed > now - 24 * HOUR_MS ? 1.5 : 0));
    const pool = lastPlayed !== null && lastPlayed > now - PLAYBACK_COOLDOWN_MS ? repeats : fresh;
    pool.push({ candidate, identity, lastPlayed, adjusted: candidate.score - penalty });
  }
  const latestArtist = normalizeMusicCredit(latest?.identity.artist);
  const stats = { available, hourlyUniqueRecordings: countDistinctRecordings(hourly) };
  const buckets: Array<[SelectionReason, Entry[]]> = [
    ["scene-match", fresh.filter(e => e.candidate.scene === "exact")],
    ["fresh", fresh.filter(e => e.candidate.scene === "unrestricted")],
    ["nearby-scene", fresh.filter(e => e.candidate.scene === "nearby" || e.candidate.scene === "acoustic")],
    ["unknown-scene", fresh.filter(e => e.candidate.scene === "unknown")],
  ];
  for (const [reason, pool] of buckets) {
    if (pool.length) return { ...stats, reason, poolSize: pool.length, ...orderFresh(pool, opts, latestArtist) };
  }

  if (!repeats.length || opts.limit <= 0) {
    return { ...stats, reason: "no-compatible-candidates", poolSize: 0, drawPoolSize: 0, choices: [] };
  }
  // The last recording is only replayable if there is no other non-conflict option.
  const alternatives = repeats.filter(e => !latest || !sameRecording(e.identity, latest.identity));
  const eligible = alternatives.length ? alternatives : repeats;
  const known = eligible.filter(e => e.candidate.scene !== "unknown");
  const pool = known.length ? known : eligible;
  const [oldest] = pool.sort((a, b) => a.lastPlayed! - b.lastPlayed! || b.adjusted - a.adjusted);
  return {
    ...stats, reason: known.length ? "cooldown-exhausted" : "unknown-scene-repeat",
    poolSize: pool.length, drawPoolSize: 1, choices: [oldest.candidate],
    drawScoreRange: [oldest.candidate.score, oldest.candidate.score],
  };
}
