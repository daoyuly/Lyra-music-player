import type { LibraryTrack, PAD } from "../types";
import * as libraryRepo from "../db/repo/libraryRepo";
import * as featuresRepo from "../db/repo/libraryFeaturesRepo";
import * as lyricsRepo from "../db/repo/lyricsEmbeddingsRepo";
import type { LibraryFeatures } from "../db/repo/libraryFeaturesRepo";
import type { LyricsEmbedding } from "../db/repo/lyricsEmbeddingsRepo";
import type { TrackProfile } from "../db/repo/trackProfilesRepo";
import type { ActiveIntent } from "../db/repo/activeIntentRepo";
import { createEmbeddingProvider } from "../providers/embeddingProvider";
import type { EmbeddingProvider } from "../providers/embeddingProvider";
import type { TargetProfile } from "./types";
import { padToBpm } from "./padToBpm";
import { assessCandidateScene } from "../library/candidateScene";
import { normalizeScenes } from "../library/sceneTaxonomy";
import { songDisplayTitle } from "../library/display";
import { getRelevantFacts } from "../memory/context";
import type { RankedCandidate } from "../turn/recommendationPolicy";

export type LibraryRepoLike = { listAll(): Promise<LibraryTrack[]> };
export type FeaturesRepoLike = {
  getBatch(ids: string[]): Promise<Map<string, LibraryFeatures>>;
};
export type LyricsRepoLike = {
  getBatch(ids: string[]): Promise<Map<string, LyricsEmbedding>>;
};
export type ProfilesRepoLike = {
  getBatch(ids: string[]): Promise<Map<string, TrackProfile>>;
};
export type ProviderFactory = () => Promise<EmbeddingProvider | null>;

const DEFAULT_LIMIT = 30;

/** Playback ranking. `blended` keeps the historical keyword / lyric / BPM mix.
 *  `intent-emotion` sorts by listening intent, then emotion fit. Keyword,
 *  lyric similarity, and BPM only break ties so a small lyrical cluster
 *  cannot pin the queue to a handful of songs. */
export type PrefilterRank = "blended" | "intent-emotion";

/** Ceiling of intentMatchBoost (language 0.5 + genre 0.25 + scene 0.15). */
const INTENT_BOOST_MAX = 0.9;
/** Intent is an order of magnitude above emotion so a constraint match
 *  always outranks a closer mood on a non-matching track. */
const INTENT_AXIS = 10;
/** Tie-breakers stay inside this band, smaller than a meaningful emotion gap. */
const INTENT_EMOTION_TIE = 0.02;

/** Weights when all four signals are present. sem leads (lyrics-embedding
 *  match is sharpest), pad + bpm mid, kw a small tie-breaker. Missing
 *  signals drop out and remaining weights renormalize in combineWeighted. */
const WEIGHTS = { kw: 0.15, pad: 0.25, sem: 0.4, bpm: 0.2 } as const;
type SignalKey = keyof typeof WEIGHTS;

function tokenize(target: string): string[] {
  return target
    .toLowerCase()
    .split(/[\s,，。.！!?？:：;；\-—()（）\[\]"']+/u)
    .filter((s) => s.length > 1);
}

function keywordScore(track: LibraryTrack, tokens: string[]): number {
  // Use an untagged file's name as a local search hint only. A hyphen does
  // not reliably identify the performer, and directory names are private.
  const filename = track.origin === "local" && (!track.title?.trim() || !track.artist?.trim())
    ? songDisplayTitle({ path: track.path }) : "";
  const hay = [track.title, track.artist, track.album, filename]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  let score = 0;
  for (const t of tokens) if (hay.includes(t)) score++;
  return score;
}

// Keep the rest of the catalog eligible for cooldown and scene fallback.
// A two-point gap is well outside the policy's 0.12-wide random draw band.
export function namedRequest(target: string, intent?: ActiveIntent) {
  const normalize = (s: string) => s.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");
  const text = normalize(target);
  if (!text || NEGATIVE_PREFERENCE.test(text)) return undefined;
  const named = text.match(/《([^》]+)》/)?.[1]?.trim();
  const request = text.replace(/^(?:请|麻烦)?(?:帮我|给我|我)?(?:想听|播放|听听|听|放|来|play\s+)?(?:一首|首|点)?\s*/u, "")
    .replace(/(?:的歌(?:曲)?|的音乐|吧|[!?。])+$/u, "").trim();
  const artists = intent?.constraints.artists?.map(normalize);
  return (track: LibraryTrack): number => {
    const artist = normalize(track.artist ?? "");
    const title = normalize(track.title ?? "");
    const credits = new Set([artist, title]);
    if ((!artist || !title) && track.origin === "local") {
      // Untagged exports often look like "0457-Coldplay - Magic.mp3".
      const filename = normalize(songDisplayTitle({ path: track.path }));
      for (const part of filename.replace(/^\d+[.、_ -]+/u, "").split(/\s*[-–—]\s*/u)) credits.add(part);
    }
    let strength = 0;
    for (const value of credits) {
      if (!value) continue;
      if (value === named || value === request || value === text || (value === artist && artists?.includes(value))) strength += 2;
      else if (value.length >= 2 && (request.endsWith("的" + value) || request.startsWith(value + "的"))) strength++;
    }
    return 2 * strength;
  };
}

/** RMS energy often occupies only a small part of [0, 1]. Match arousal
 * against the empirical distribution of eligible recordings instead. */
function energyPercentiles(tracks: LibraryTrack[], features: Map<string, LibraryFeatures>) {
  const seen = new Set<string>();
  const values: number[] = [];
  for (const track of tracks) {
    const feature = features.get(track.id);
    if (feature?.energy == null || !Number.isFinite(feature.energy) ||
        feature.acoustics?.coverage === "missing") continue;
    if (track.content_hash) {
      if (seen.has(track.content_hash)) continue;
      seen.add(track.content_hash);
    }
    values.push(feature.energy);
  }
  values.sort((a, b) => a - b);
  const percentiles = new Map<number, number>();
  // Ties share the midpoint of their rank interval, including a flat library.
  for (let i = 0; i < values.length;) {
    let end = i + 1;
    while (end < values.length && values[end] === values[i]) end++;
    percentiles.set(values[i], (i + end) / (2 * values.length));
    i = end;
  }
  return percentiles;
}

function normaliseKeyword(score: number, maxHits: number): number {
  return maxHits === 0 ? 0 : score / maxHits;
}

function padDistance(pad: PAD, f: LibraryFeatures): number {
  if (f.energy === null || f.valence === null) return 1;
  const targetA = (pad.a + 1) / 2;
  const targetP = (pad.p + 1) / 2;
  return (Math.abs(targetA - f.energy) + Math.abs(targetP - f.valence)) / 2;
}

/** BPM proximity in [0, 1]. Returns undefined for null bpm so
 *  combineWeighted renormalizes over the remaining signals.
 *
 *  Cross-track fairness note: once any track in the candidate set has a
 *  non-null bpm, the anyBpm gate opens and this signal enters scoring.
 *  Tracks without bpm renormalise over 3 signals (kw/pad/sem) — effectively
 *  neutral on the bpm axis. Tracks WITH bpm get scored and can drop below
 *  a bpm-less rival if the tempo mismatch is large. This is intentional
 *  (bpm is real information, absence is missing information), not a bug. */
function bpmScore(
  trackBpm: number | null | undefined,
  targetBpm: number,
  tolerance: number,
): number | undefined {
  if (trackBpm == null) return undefined;
  const dist = Math.abs(trackBpm - targetBpm);
  return 1 - Math.min(dist / tolerance, 1);
}

function cosineDistance(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 1;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 1;
  return 1 - dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Weighted average, automatically renormalized over signals that are present. */
function combineWeighted(scores: Partial<Record<SignalKey, number>>): number {
  const entries = (Object.entries(scores) as [SignalKey, number][]).filter(
    ([, v]) => v !== undefined,
  );
  if (entries.length === 0) return 0;
  const total = entries.reduce((s, [k]) => s + WEIGHTS[k], 0);
  return entries.reduce((s, [k, v]) => s + v * WEIGHTS[k], 0) / total;
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Soft/hard match against ActiveIntent using DJ track profiles. */
function intentMatchBoost(
  profile: TrackProfile | undefined,
  intent: ActiveIntent | undefined,
  includeScene: boolean,
): number {
  if (!intent || !profile) return 0;
  let boost = 0;
  const langs = intent.constraints.languages;
  if (langs && langs.length > 0) {
    if (langs.includes(profile.language)) boost += 0.5;
  }
  const genres = intent.constraints.genres;
  if (genres && genres.length > 0) {
    const hay = profile.genres.join(" ").toLowerCase();
    if (genres.some((g) => hay.includes(g.toLowerCase()))) boost += 0.25;
  }
  const scenes = includeScene ? intent.constraints.scenes : undefined;
  if (scenes?.length) {
    const rawLabels = profile.scenes.join(" ").toLowerCase();
    if (scenes.some((s) => rawLabels.includes(s.toLowerCase()))) boost += 0.15;
  }
  return boost;
}

function matchesHardLanguage(
  profile: TrackProfile | undefined,
  languages: string[],
): boolean {
  if (!profile) return false;
  return languages.includes(profile.language);
}

// Match locally so preferences never become part of the embedding request.
// A single bounded bonus keeps ties inside the recommendation policy's score band.
const NEGATIVE_PREFERENCE = /不(?:太|再|怎么|想|要|爱)?(?:喜欢|爱|想|要|听|放|播|喜)|别放|别播|别来|讨厌|厌恶|避免|排斥|反感|拒绝|少听|跳过|避开|排除|除了|\b(?:avoid|dislike|no|not|without|skip)\b/i;

function preferenceScorer(target: string) {
  if (NEGATIVE_PREFERENCE.test(target)) return undefined;
  const preferences = getRelevantFacts(target)
    .filter(f => !NEGATIVE_PREFERENCE.test(f.conclusion))
    .map(f => ({ text: f.conclusion.normalize("NFKC").toLowerCase(), confidence: Math.min(1, f.confidence) }));
  return (track: LibraryTrack, profile?: TrackProfile): number => {
    if (!preferences.length) return 0;
    const terms = [track.artist, track.title, ...(profile?.genres ?? []), ...(profile?.mood ?? [])]
      .map(term => term?.normalize("NFKC").toLowerCase().trim() ?? "")
      .filter(term => term.length >= 2);
    let best = 0;
    for (const { text, confidence } of preferences) {
      if (terms.some(term => text.includes(term))) best = Math.max(best, confidence);
    }
    return best * 0.08;
  };
}

export class LibraryAgent {
  private repo: LibraryRepoLike;
  private features: FeaturesRepoLike;
  private lyrics: LyricsRepoLike;
  private profiles: ProfilesRepoLike;
  private makeProvider: ProviderFactory;

  constructor(
    opts: {
      repo?: LibraryRepoLike;
      features?: FeaturesRepoLike;
      lyrics?: LyricsRepoLike;
      profiles?: ProfilesRepoLike;
      makeProvider?: ProviderFactory;
    } = {},
  ) {
    this.repo = opts.repo ?? { listAll: libraryRepo.listAll };
    this.features = opts.features ?? { getBatch: featuresRepo.getBatch };
    this.lyrics = opts.lyrics ?? { getBatch: lyricsRepo.getBatch };
    // Default stub avoids getDb in unit tests; createOrchestrator injects the real repo.
    this.profiles =
      opts.profiles ?? { getBatch: async () => new Map<string, TrackProfile>() };
    this.makeProvider = opts.makeProvider ?? createEmbeddingProvider;
  }

  async prefilter(
    target: TargetProfile,
    currentPAD: PAD,
    limit = DEFAULT_LIMIT,
    excludeIds?: ReadonlySet<string>,
    intent?: ActiveIntent,
    rankBy: PrefilterRank = "blended",
  ): Promise<LibraryTrack[]> {
    const ranked = await this.rank(target, currentPAD, excludeIds, intent, rankBy, false);
    return ranked.slice(0, limit).map((candidate) => candidate.track);
  }

  /** Expose the evidence separately so a high base score cannot override scene fit. */
  async rankCandidates(
    target: TargetProfile,
    currentPAD: PAD,
    limit = Infinity,
    excludeIds?: ReadonlySet<string>,
    intent?: ActiveIntent,
    rankBy: PrefilterRank = "blended",
  ): Promise<RankedCandidate[]> {
    const ranked = await this.rank(target, currentPAD, excludeIds, intent, rankBy, true);
    return ranked.slice(0, limit);
  }

  /** Playback fast path: no provider resolution, remote embedding, or lyric vectors. */
  async rankLocalCandidates(
    target: TargetProfile,
    currentPAD: PAD,
    limit = Infinity,
    excludeIds?: ReadonlySet<string>,
    intent?: ActiveIntent,
    rankBy: PrefilterRank = "blended",
  ): Promise<RankedCandidate[]> {
    const ranked = await this.rank(target, currentPAD, excludeIds, intent, rankBy, true, true);
    return ranked.slice(0, limit);
  }

  private async rank(
    target: TargetProfile,
    currentPAD: PAD,
    excludeIds: ReadonlySet<string> | undefined,
    intent: ActiveIntent | undefined,
    rankBy: PrefilterRank,
    recommendation: boolean,
    localOnly = false,
  ): Promise<RankedCandidate[]> {
    const tokens = tokenize(target);
    const allRaw = await this.repo.listAll();
    const isAllowedId = (t: LibraryTrack) => !excludeIds?.has(t.id);
    let all = recommendation ? allRaw : allRaw.filter(isAllowedId);
    if (all.length === 0) return [];

    const ids = all.map((t) => t.id);
    const profilesByTrack = await this.profiles
      .getBatch(ids)
      .catch(() => new Map<string, TrackProfile>());

    // Hard language filter when ActiveIntent demands a language and at least
    // one annotated match exists. Requiring 3+ matches used to let Mandarin
    // leak into the sticky-粤语 session queue after the first Cantonese song.
    // Zero matches still fall through to soft boost so an unannotated library
    // can play something.
    const wantLangs = intent?.constraints.languages;
    if (wantLangs && wantLangs.length > 0) {
      const hard = all.filter((t) =>
        matchesHardLanguage(profilesByTrack.get(t.id), wantLangs),
      );
      if (hard.length > 0 || recommendation) {
        // A scene or cooldown fallback must never relax an explicit language.
        all = hard;
      }
    }
    if (recommendation) all = all.filter(isAllowedId);
    if (all.length === 0) return [];

    const provider = localOnly ? null : await this.makeProvider().catch(() => null);
    const scoredIds = all.map((t) => t.id);
    const [featuresByTrack, lyricsByTrack, targetVec] = await Promise.all([
      this.features.getBatch(scoredIds).catch(() => new Map<string, LibraryFeatures>()),
      localOnly ? new Map<string, LyricsEmbedding>() : this.lyrics.getBatch(scoredIds).catch(() => new Map<string, LyricsEmbedding>()),
      provider
        ? provider.embed(target).catch(() => null)
        : Promise.resolve(null),
    ]);

    const named = localOnly && rankBy === "blended" ? namedRequest(target, intent) : undefined;
    const rawKeyword = all.map((t) => keywordScore(t, tokens));
    const maxHits = rawKeyword.reduce((max, hits) => Math.max(max, hits), 0);
    const anyKeyword = maxHits > 0;
    // "any features" means at least one row has a usable (non-null) axis.
    // A features table full of all-null rows must NOT count — otherwise the
    // scored path yields identical zeros for every track and JS stable sort
    // degrades to insertion order (deterministic same-N-forever).
    let anyFeatures = false;
    let anyBpm = false;
    for (const f of featuresByTrack.values()) {
      if (f.energy !== null || f.valence !== null) anyFeatures = true;
      if (f.bpm !== null && f.bpm !== undefined) anyBpm = true;
      if (anyFeatures && anyBpm) break;
    }
    const anySem = targetVec !== null && lyricsByTrack.size > 0;
    const bpmTarget = padToBpm(currentPAD);
    const anyIntentBoost = Boolean(intent) && profilesByTrack.size > 0;

    // Intent-emotion order must stay deterministic. Shuffling ties would
    // reshuffle the session queue every time the mood bucket is rebuilt.
    if (
      !recommendation && rankBy !== "intent-emotion" &&
      !anyKeyword &&
      !anyFeatures &&
      !anySem &&
      !anyBpm &&
      !anyIntentBoost
    ) {
      return shuffle(all).map((track) => ({ track, score: 0, scene: "unrestricted" }));
    }

    const requestedScenes = recommendation ? normalizeScenes(intent?.constraints.scenes) : [];
    const preference = recommendation ? preferenceScorer(target) : undefined;
    const energyRanks = recommendation && (localOnly || rankBy === "intent-emotion")
      ? energyPercentiles(all, featuresByTrack) : undefined;
    const scored = all.map((t, i): RankedCandidate => {
      const scores: Partial<Record<SignalKey, number>> = {};
      if (anyKeyword) scores.kw = normaliseKeyword(rawKeyword[i], maxHits);
      const feats = featuresByTrack.get(t.id);
      if (recommendation && feats?.energy != null && Number.isFinite(feats.energy) && feats.acoustics?.coverage !== "missing") {
        // `valence` in existing rows is spectral brightness, not perceived pleasure.
        const energy = energyRanks?.get(feats.energy) ?? feats.energy;
        scores.pad = 1 - Math.abs((currentPAD.a + 1) / 2 - energy);
      } else if (!recommendation && feats && (feats.energy !== null || feats.valence !== null)) {
        scores.pad = 1 - padDistance(currentPAD, feats);
      }
      if (anyBpm) {
        const s = bpmScore(feats?.bpm, bpmTarget.targetBpm, bpmTarget.tolerance);
        if (s !== undefined) scores.bpm = s;
      }
      const lyrEmb = lyricsByTrack.get(t.id);
      if (
        targetVec &&
        lyrEmb &&
        lyrEmb.embedding.length === targetVec.length
      ) {
        scores.sem = 1 - cosineDistance(targetVec, lyrEmb.embedding);
      }
      const profile = profilesByTrack.get(t.id);
      const memoryBonus = preference?.(t, profile) ?? 0;
      const scene = assessCandidateScene(requestedScenes, profile, feats);
      const boost = intentMatchBoost(profile, intent, !recommendation);
      if (rankBy === "intent-emotion") {
        const emotion = scores.pad ?? 0.5;
        const tie = combineWeighted({
          ...(scores.kw !== undefined ? { kw: scores.kw } : {}),
          ...(scores.sem !== undefined ? { sem: scores.sem } : {}),
          ...(scores.bpm !== undefined ? { bpm: scores.bpm } : {}),
        });
        const intentAxis = intent ? (boost / INTENT_BOOST_MAX) * INTENT_AXIS : 0;
        return { track: t, score: intentAxis + emotion + memoryBonus + tie * INTENT_EMOTION_TIE, ...scene };
      }
      const base = combineWeighted(scores);
      return { track: t, score: base + boost + memoryBonus + (named?.(t) ?? 0), ...scene };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored;
  }
}
