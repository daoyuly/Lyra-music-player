import type { DialogueTurn, LibraryTrack, PAD, CurrentEmotion } from "../types";
import type { EmotionAgent } from "../agents/EmotionAgent";
import type { CompanionAgent } from "../agents/CompanionAgent";
import type { EndReason, ListeningMeter, StartSource } from "./listeningMeter";
import { namedRequest, type LibraryAgent, type PrefilterRank } from "../agents/LibraryAgent";
import type { SoulState } from "../types";
import { foldReactionEvents, computeEmotionDelta } from "./reactionCapture";
import type { ReactionEvent } from "./reactionCapture";
import { libraryContentRevision } from "../library/libraryScan";
import { getMemoryContext, memoryRevision } from "../memory/context";
import { detectSalientMoment } from "../moments/salient";
import { currentTagsFor } from "./currentTags";
import { insertSharedMemory } from "../db/repo/sharedMemoryRepo";
import { appendSalientMomentToMemoryMd } from "../memory/appendSalient";
import type { ProactiveIntent } from "../proactive/types";
import { setBreathing } from "../tray/trayBridge";
import type { PerceptionBias } from "../perception/PerceptionAgent";
import type { EventBus } from "../perception/events";
// ── Pi migration prep imports (Phase 1) ──────────────────────────────────────
import type { ToolContextFactory } from "./toolContextFactory";
import type { TurnCancellationManager } from "./turnCancellation";
import type { AgentRunSink } from "./agentRunSink";
import { parseIntent } from "../agents/intentParser";
import { inferLocalEmotion } from "../agents/localEmotion";
import { inferShift } from "../agents/shiftLogic";
import type { ActiveIntent } from "../db/repo/activeIntentRepo";
import * as productEventsRepo from "../db/repo/productEventsRepo";
import {
  classifyError,
  formatErrorDetail,
  logLyraError,
  userFacingErrorMessage,
} from "../lib/formatError";
import { lyraLog } from "../lib/lyraLog";
import { writeTrace } from "../reasoning/writeTrace";
import { parseShowCommand } from "../show/parseShowCommand";
import { formatShowClock } from "../show/context";
import { formatShowScript, type ShowBeat, type ShowLine } from "../show/rundown";
import type { ShowBrief } from "../show/ShowAgent";
import { PlaybackHistory, playbackIdentity, type PlaybackHistoryRepo } from "./playbackHistory";
import {
  chooseRecommendations, seededRandom, type RankedCandidate, type RecommendationSelection,
} from "./recommendationPolicy";

/** How long the two hosts' lines stay on screen before the song starts. */
export const SHOW_TALK_BEFORE_PLAY_MS = 3200;

/** Refresh ranked metadata during long sessions (new imports and analysis can finish meanwhile). */
const PREPARED_RANK_MAX_AGE_MS = 10 * 60_000;

export type SoulStoreLike = {
  load(): Promise<SoulState>;
  apply?: (delta: PAD) => Promise<SoulState>;
};

type SoulStore = SoulStoreLike;

export type OrchestratorState =
  | { kind: "idle" }
  | { kind: "thinking"; user_utterance: string }
  | { kind: "playing"; turn: DialogueTurn; song: LibraryTrack; aside?: string }
  | { kind: "error"; message: string }
  | { kind: "proactive-pending"; intent: ProactiveIntent; song: LibraryTrack; rationale: string }
  | {
      kind: "show-talk";
      guestName: string;
      lines: ShowLine[];
      song: LibraryTrack;
      beatIndex: number;
      beatCount: number;
      pad: PAD;
      note?: string;
    };

export type OrchestratorDeps = {
  emotion: EmotionAgent;
  companion: CompanionAgent;
  library: Pick<LibraryAgent, "rankCandidates"> & Partial<Pick<LibraryAgent, "rankLocalCandidates">>;
  modelAvailable?: boolean;
  consentSignal?: (scope: "caption" | "show" | "proactive") => AbortSignal;
  soulStore: SoulStore;
  turnRepo: {
    insertTurn(t: DialogueTurn): Promise<void>;
    updateTurn?(t: DialogueTurn): Promise<void>;
    setRationale?(id: string, rationale: string): Promise<void>;
    setTurnLatency?(id: string, ms: number): Promise<void>;
  };
  audio: {
    // Rust returns a playback id for filtering stale "audio-complete" events.
    // `durationMs` is a hint used by Rust to arm a duration-based safety
    // net so auto-advance still fires on tracks where Sink::empty() never
    // flips. Null/undefined skips it.
    playFile(path: string, durationMs?: number | null): Promise<number | void>;
    stop(): Promise<void>;
  };
  playbackHistoryRepo?: PlaybackHistoryRepo;
  meter?: ListeningMeter;
  /** Optional perception event bus — if provided, Orchestrator emits
   * input_submit / skip / complete events for the aggregator. */
  eventBus?: EventBus;
  /** Sprint 17: optional persister for shift-feedback records. If provided,
   *  every skip/complete writes a ShiftFeedback row for ReflectAgent. */
  shiftFeedbackRepo?: {
    insert(f: import("../perception/shiftFeedback").ShiftFeedback): Promise<void>;
  };
  /** Sprint 19: optional library features repo. If provided, CompanionAgent
   *  receives real bpm/energy/valence for shift-based ranking. */
  libraryFeaturesRepo?: {
    getBatch(ids: string[]): Promise<Map<string, import("../db/repo/libraryFeaturesRepo").LibraryFeatures>>;
  };
  /** Sticky listening intent store (persists across app restarts). */
  activeIntentRepo?: {
    load(): Promise<ActiveIntent | null>;
    save(intent: ActiveIntent): Promise<void>;
    clear(): Promise<void>;
  };
  /** Writes a two-host rundown. Absent in tests that never start a show. */
  showAgent?: { write(brief: ShowBrief): Promise<ShowBeat[]> };
  /** Rewrites host lines with song context and a rotating color. Optional. */
  showBoundary?: {
    color(input: {
      topic: string;
      beats: ShowBeat[];
      songs: ShowBrief["candidates"];
      toneOffset?: number;
    }): Promise<ShowBeat[]>;
  };
  /** Speaks the current beat. When absent, the beat waits on a timer. */
  showVoice?: {
    speak(lines: ShowLine[]): Promise<void>;
    cancel(): void;
  };
  /** Cached weather line, or null when location/weather is unknown. */
  readWeather?: () => Promise<string | null>;
  /** DJ agent track profiles for candidate display + intent filtering. */
  trackProfilesRepo?: {
    getBatch(
      ids: string[],
    ): Promise<Map<string, import("../db/repo/trackProfilesRepo").TrackProfile>>;
  };
  clock?: () => number;
  idGen?: () => string;
  recommendationSeed?: number;
  // ── Pi migration prep hooks (Phase 1) ──────────────────────────────────────
  // These three deps are optional throughout Phase 1 (pi Agent not yet wired).
  // Phase 2 (EmotionAgent migration) will make them required in the pi path.
  // Passing them in Phase 1 is a no-op at runtime — they are accepted but not
  // yet called. This lets callers begin constructing and injecting them before
  // any behavioural change occurs.
  //
  // Wiring sequence (Phase 2, onUserInput):
  //   turnCancellation.abortAndStart(newTurnId)   → AbortSignal for pi Agent
  //   toolContextFactory.build(newTurnId)          → ToolContext for pi Agent
  //   new Agent({...})
  //   agent.subscribe(e => agentRunSink.record(runId, e))
  //   await agent.prompt(...)
  //   agentRunSink.end(runId, "ok" | "aborted_by_user")
  //   turnCancellation.finish(newTurnId)
  /** Factory that produces a per-turn ToolContext for pi Agent tool calls. */
  toolContextFactory?: ToolContextFactory;
  /** Manages the AbortController lifecycle across concurrent pi Agent turns. */
  turnCancellation?: TurnCancellationManager;
  /** Sink that records pi Agent event streams to agent_runs + EventBus. */
  agentRunSink?: AgentRunSink;
};

const ZERO_PAD: PAD = { p: 0, a: 0, d: 0 };

// A matching track alone is not evidence of accepting a proactive offer:
// with a one-track library even a new, unrelated request may choose it.
const ACCEPT_OFFER = /^(?:好[的啊呀吧]?|可以|行|嗯|听听看|放吧|就这首|来吧|yes|ok(?:ay)?)[!！。.]?$/i;

const PREVIOUS_SONG = "(?:上一首|前一首|(?:刚才|剛才|刚刚|剛剛)那首|这首|這首)(?:歌)?";
const REPLAY_COMMAND = new RegExp(
  `^(?:(?:重播|重放|重新(?:播放|播|放|听|聽))(?:${PREVIOUS_SONG})?|` +
  `再(?:来|來|播|放|听|聽)(?:一遍|一次)(?:${PREVIOUS_SONG})?|` +
  `再(?:播|放|听|聽)(?:一下)?${PREVIOUS_SONG}(?:一遍|一次)?|` +
  `replay|repeat (?:this|the last) song|play (?:it|that song) again)(?:吧|谢谢|謝謝)?$`, "i",
);

function explicitlyRepeats(text: string): boolean {
  return text.split(/[，,。；;!?！？.]/u).some((clause) =>
    REPLAY_COMMAND.test(clause.trim().replace(
      /^(?:(?:请|請|帮我|幫我|麻烦|麻煩|能不能|可不可以|我想|please)\s*)+/i, "",
    )),
  );
}

export class Orchestrator {
  private state: OrchestratorState = { kind: "idle" };
  private subs = new Set<(s: OrchestratorState) => void>();
  private deps: OrchestratorDeps;

  /** The turn that is currently playing, accumulating reaction events. */
  private currentTurn: DialogueTurn | null = null;
  /** The song that is currently playing (paired with currentTurn). */
  private currentSong: LibraryTrack | null = null;
  /** Does not change when a turn is finalised or an unplayed preview is shown. */
  private lastStartedSong: LibraryTrack | null = null;
  private playbackId: number | void = undefined;
  private audioCommands: Promise<void> = Promise.resolve();
  private readonly playbackHistory: PlaybackHistory;
  /** Pending reaction events for the current turn. */
  private pendingEvents: ReactionEvent[] = [];
  /** Latest perception bias — blended into onUserInput emotion when set. */
  private perceptionBias: PerceptionBias | null = null;
  /** Sprint 15: latest behavioral signals for CompanionAgent shift inference. */
  private perceptionSignals: {
    skipRatio: number;
    isBlurred: boolean;
    inputHesitation: "none" | "some" | "many";
  } = { skipRatio: 0, isBlurred: false, inputHesitation: "none" };
  /** Guard against concurrent fulfillProactive calls. */
  private proactiveInFlight = false;
  /** Sprint 17: track shift recommendation + start time for the current song. */
  private currentShiftMeta: {
    turnId: string;
    shift: "接住" | "点燃" | "陪着" | "打断";
    padAtTime: PAD;
    startedAt: number;
    listenedMs?: number;
  } | null = null;
  private readonly random: () => number;
  /** Rank in the background, but apply the cooldown at the actual selection time. */
  private preparedRanking: { key: string; ranked: RankedCandidate[]; at: number } | null = null;
  private rankingEpoch = 0;
  private explainingTurn: DialogueTurn | null = null;
  private prepareTask: Promise<void> | null = null;
  /** Sticky listening intent (e.g. 粤语). Loaded lazily from activeIntentRepo. */
  private activeIntent: ActiveIntent | null = null;
  private activeIntentLoaded = false;
  /** Scope of the automatic music that follows an exhausted show, not a saved user preference. */
  private showContinuationIntent: ActiveIntent | null = null;
  private startingShowEpoch: number | null = null;
  private showRevision = 0;
  private showRewriteTask: Promise<void> | null = null;
  /** Starts the current show beat after the lines have been readable. */
  private showPlayTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped when speech is cancelled so a late speak() cannot start the song. */
  private showSpeakGen = 0;
  private startingShowBeat: ShowBeat | null = null;
  /** Live two-host show. Null when the listener is in ordinary chat. */
  private show: {
    rundown: { topic: string; guestName: string; beats: ShowBeat[] };
    beatIndex: number;
    songs: Map<string, LibraryTrack>;
    emotion: CurrentEmotion;
    intent: ActiveIntent;
    closed: Promise<void>;
    close(): void;
  } | null = null;

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
    this.playbackHistory = new PlaybackHistory(deps.playbackHistoryRepo);
    this.random = seededRandom(deps.recommendationSeed ?? Math.floor(Math.random() * 0x1_0000_0000));
    // Phase 2/3a: wire agentRunSink into pi-capable agents so their pi paths
    // can record telemetry without requiring callers to reconstruct them.
    if (deps.agentRunSink) {
      deps.emotion.setAgentRunSink(deps.agentRunSink);
      deps.companion.setAgentRunSink?.(deps.agentRunSink);
    }
  }

  /**
   * Store the latest PerceptionBias derived by the App-level PerceptionAgent.
   * Pass `null` to clear. onUserInput consumes this to blend PAD before
   * running companion song selection.
   */
  setPerceptionBias(bias: PerceptionBias | null): void {
    this.perceptionBias = bias;
  }

  /**
   * Sprint 15: update behavioral signals derived from the perception loop.
   * CompanionAgent uses these for shift inference on next choose().
   */
  setPerceptionSignals(signals: {
    skipRatio: number;
    isBlurred: boolean;
    inputHesitation: "none" | "some" | "many";
  }): void {
    this.perceptionSignals = signals;
  }

  isInShow(): boolean {
    return this.show !== null;
  }

  getState(): OrchestratorState {
    return this.state;
  }

  subscribe(cb: (s: OrchestratorState) => void): () => void {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  }

  private emit(s: OrchestratorState): void {
    this.state = s;
    for (const cb of this.subs) cb(s);
  }

  private queueAudio<T>(operation: () => Promise<T>): Promise<T> {
    const command = this.audioCommands.then(operation);
    this.audioCommands = command.then(() => {}, () => {});
    return command;
  }

  private startAudio(
    turn: DialogueTurn, song: LibraryTrack, ownsPlayback: () => boolean, source: StartSource,
  ): Promise<boolean> {
    return this.queueAudio(async () => {
      if (!ownsPlayback()) return false;
      let id;
      try {
        id = await this.deps.audio.playFile(song.path, song.duration_ms ?? null);
      } catch (cause) {
        throw new Error("无法播放，请换曲或重新选择目录", { cause });
      }
      void this.playbackHistory.recordStart(turn.id, song, (this.deps.clock ?? Date.now)());
      if (!ownsPlayback()) {
        // Native playback may have started before cancellation reached us. No
        // newer audio command has run yet, so only this stale start is stopped.
        await this.deps.audio.stop().catch(() => {});
        return false;
      }
      if (typeof id === "number") this.deps.meter?.start(id, turn.id, song, source);
      this.playbackId = id;
      this.lastStartedSong = song;
      return true;
    });
  }

  async checkpointListening(): Promise<void> {
    await this.deps.meter?.checkpoint();
  }

  private async finishListening(reason: EndReason): Promise<void> {
    const snapshot = await this.deps.meter?.checkpoint(reason);
    if (!snapshot || snapshot.turnId !== this.currentTurn?.id) return;
    this.onListenProgress(snapshot.listenedMs);
    if (this.currentShiftMeta?.turnId === snapshot.turnId) {
      this.currentShiftMeta.listenedMs = snapshot.listenedMs;
    }
  }

  private stopAudio(): Promise<void> {
    this.playbackId = undefined;
    return this.queueAudio(() => this.deps.audio.stop());
  }

  private continuationIntent(): ActiveIntent | null {
    return this.showContinuationIntent ?? this.activeIntent;
  }

  /** Coarse mood + sticky intent. Tiny PAD drift needn't force another library scan. */
  private sessionRankKeyFor(emotion: import("../types").CurrentEmotion): string {
    const bucket = (v: number) => Math.round(v * 2) / 2;
    const intent = this.continuationIntent();
    const c = intent?.constraints;
    return [
      memoryRevision(),
      libraryContentRevision(),
      bucket(emotion.pad.p),
      bucket(emotion.pad.a),
      bucket(emotion.pad.d),
      emotion.labels.join(","),
      intent?.rawText ?? "",
      (c?.languages ?? []).join(","),
      (c?.genres ?? []).join(","),
      (c?.scenes ?? []).join(","),
      (c?.artists ?? []).join(","),
    ].join("|");
  }

  /** Cancel in-flight playback work for a new command. Rescans only change the cache key. */
  invalidateLibraryRanking(): void {
    this.explainingTurn = null;
    this.rankingEpoch++;
    this.preparedRanking = null;
    this.prepareTask = null;
  }

  private async rankContinuation(
    target: string,
    emotion: import("../types").CurrentEmotion,
    key: string,
  ): Promise<RankedCandidate[] | null> {
    const epoch = this.rankingEpoch;
    const { library } = this.deps;
    const ranked = await (library.rankLocalCandidates ?? library.rankCandidates).call(library,
      target,
      emotion.pad,
      Infinity,
      undefined,
      this.continuationIntent() ?? undefined,
      "intent-emotion",
    );
    if (epoch !== this.rankingEpoch) return null;
    this.preparedRanking = { key, ranked, at: (this.deps.clock ?? Date.now)() };
    return ranked;
  }

  private getPreparedRanking(key: string, at: number): RankedCandidate[] | null {
    const cache = this.preparedRanking;
    return cache && cache.key === key && at - cache.at < PREPARED_RANK_MAX_AGE_MS ? cache.ranked : null;
  }

  private continuationTarget(emotion: import("../types").CurrentEmotion): string {
    return `${emotion.labels.join(" ")} 延续 ${this.continuationIntent()?.rawText ?? ""}`.trim();
  }

  /** Emotion the next song should follow once this turn ends. Uses the
   *  predicted pad only when the song's own length lands inside the window,
   *  so the choice made during playback matches the choice at completion. */
  private emotionForContinuation(
    emotion: import("../types").CurrentEmotion,
    startedAt: number,
    atMs: number,
  ): import("../types").CurrentEmotion {
    const elapsedMin = (atMs - startedAt) / 60_000;
    const pt = emotion.predicted_trajectory;
    if (pt !== undefined && elapsedMin >= 3 && elapsedMin <= pt.horizon_min) {
      return {
        pad: pt.predicted_pad,
        labels: emotion.labels,
        confidence: emotion.confidence,
        source: "emotion-agent-inferred",
      };
    }
    return emotion;
  }

  /** Pick the following song while the current one is audible. */
  private schedulePrepareNext(): void {
    const emotion = this.currentTurn?.current_emotion;
    const startedAt = this.currentTurn?.timestamp;
    if (!emotion || startedAt === undefined) return;
    const durationMs = this.currentSong?.duration_ms ?? 0;
    const atEnd = startedAt + durationMs;
    const task = this.prepareNextSong(emotion, startedAt, atEnd).catch((err) => {
      console.warn("[lyra] prepare next song failed:", err);
    });
    this.prepareTask = task;
    void task.finally(() => {
      if (this.prepareTask === task) this.prepareTask = null;
    });
  }

  private async prepareNextSong(
    emotion: import("../types").CurrentEmotion,
    startedAt: number,
    atMs: number,
  ): Promise<void> {
    const nextEmotion = this.emotionForContinuation(emotion, startedAt, atMs);
    const target = this.continuationTarget(nextEmotion);
    const key = this.sessionRankKeyFor(nextEmotion);
    if (!this.getPreparedRanking(key, atMs)) {
      await this.rankContinuation(target, nextEmotion, key);
    }
  }

  private async takeNextRankedSong(
    target: string,
    emotion: import("../types").CurrentEmotion,
  ): Promise<RecommendationSelection | null> {
    const epoch = this.rankingEpoch;
    const key = this.sessionRankKeyFor(emotion);
    const now = (this.deps.clock ?? Date.now)();
    const ranked = this.getPreparedRanking(key, now) ?? await this.rankContinuation(target, emotion, key);
    if (!ranked || epoch !== this.rankingEpoch) return null;
    const selectedAt = (this.deps.clock ?? Date.now)();
    const recent = await this.playbackHistory.recentAt(selectedAt);
    if (epoch !== this.rankingEpoch) return null;
    return chooseRecommendations(ranked, recent, { now: selectedAt, draw: this.random(), limit: 1 });
  }

  private async recommend(
    target: string,
    pad: PAD,
    intent: ActiveIntent | undefined,
    workflow: "dialogue" | "proactive" | "show",
    used: readonly LibraryTrack[] = [],
  ): Promise<RecommendationSelection> {
    const rankBy: PrefilterRank = "blended";
    const { library } = this.deps;
    const local = workflow === "dialogue" && library.rankLocalCandidates;
    const ranked = local
      ? await local.call(library, target, pad, Infinity, undefined, intent, "blended")
      : await library.rankCandidates(target, pad, Infinity, undefined, intent, rankBy);
    const selectedAt = (this.deps.clock ?? Date.now)();
    const recent = await this.playbackHistory.recentAt(selectedAt);
    const result = chooseRecommendations(ranked, recent, {
      now: selectedAt,
      draw: this.random(),
      limit: local ? 1 : workflow === "show" ? 30 : 8,
      includeLowerScores: workflow === "show",
      exclude: used.map(playbackIdentity),
    });
    this.reportRecommendation(workflow, result);
    return result;
  }

  private reportRecommendation(
    workflow: "auto" | "dialogue" | "proactive" | "show", result: RecommendationSelection,
  ): void {
    void productEventsRepo.record("recommendation_selection", {
      workflow,
      reason: result.reason,
      available: result.available,
      pool_size: result.poolSize,
      draw_pool_size: result.drawPoolSize,
      draw_score_range: result.drawScoreRange,
      unique_recordings_last_hour: result.hourlyUniqueRecordings,
    }).catch(() => {});
  }

  private showIntent(topic: string): ActiveIntent {
    return {
      rawText: topic,
      constraints: parseIntent(topic).constraints,
      persistence: "once", source: "user-explicit", createdAt: 0, turnId: "",
    };
  }

  /** Hydrate sticky intent from DB once per Orchestrator lifetime. */
  private async ensureActiveIntentLoaded(): Promise<void> {
    if (this.activeIntentLoaded) return;
    this.activeIntentLoaded = true;
    const repo = this.deps.activeIntentRepo;
    if (!repo) return;
    try {
      this.activeIntent = await repo.load();
    } catch (e) {
      console.warn("[lyra] activeIntentRepo.load failed:", e);
      this.activeIntent = null;
    }
  }

  getActiveIntent(): ActiveIntent | null {
    return this.activeIntent;
  }

  /** Persist or clear sticky intent. Fire-and-forget safe for callers. */
  async setActiveIntent(intent: ActiveIntent | null): Promise<void> {
    this.activeIntentLoaded = true;
    this.activeIntent = intent;
    const repo = this.deps.activeIntentRepo;
    if (!repo) return;
    try {
      if (intent) await repo.save(intent);
      else await repo.clear();
    } catch (e) {
      console.warn("[lyra] activeIntentRepo persist failed:", e);
    }
  }

  /**
   * Apply deterministic IntentParser result to the sticky-intent slot.
   * clear → wipe; hit with constraints → upsert; miss → keep prior.
   */
  private async applyParsedIntent(
    text: string,
    turnId: string,
    now: number,
  ): Promise<void> {
    await this.ensureActiveIntentLoaded();
    const parsed = parseIntent(text);
    if (!parsed.hit) return;

    if (parsed.clear) {
      await this.setActiveIntent(null);
      void productEventsRepo
        .record("active_intent_cleared", { via: "intent_parser", text })
        .catch(() => {});
      return;
    }

    const next: ActiveIntent = {
      rawText: text.trim(),
      constraints: parsed.constraints,
      persistence: parsed.persistence,
      source: "user-explicit",
      createdAt: now,
      turnId,
    };
    await this.setActiveIntent(next);
    void productEventsRepo
      .record("active_intent_set", {
        via: "intent_parser",
        persistence: next.persistence,
        languages: next.constraints.languages ?? [],
        genres: next.constraints.genres ?? [],
      })
      .catch(() => {});
  }

  /** Build pseudoTarget, always appending sticky intent rawText when present. */
  private buildPseudoTarget(
    userUtterance: string,
    emotionLabels: string[],
  ): string {
    const intentText = this.activeIntent?.rawText?.trim() ?? "";
    const base = `${userUtterance} ${emotionLabels.join(" ")}`.trim();
    if (!intentText) return base.trim();
    // Avoid duplicating when the utterance itself already is the intent text
    if (base.includes(intentText)) return base.trim();
    return `${base} ${intentText}`.trim();
  }

  /** Finalise the previous turn: fold events, optionally apply verbal, update soul, persist.
   *  Clears the live turn first so a continuation can start playing while this write finishes. */
  private async finalisePreviousTurn(verbalText?: string, postPad?: PAD): Promise<void> {
    if (!this.currentTurn) return;

    let events = [...this.pendingEvents];
    const hasVerbal = this.currentTurn.user_reaction.verbal !== undefined
      || events.some((e) => e.kind === "verbal_next");
    if (verbalText !== undefined && !hasVerbal) {
      events.push({
        kind: "verbal_next",
        content: verbalText,
        parsed_valence: "neutral",
      });
    }
    const folded = foldReactionEvents(this.currentTurn, events);
    const song = this.currentSong;
    this.currentTurn = null;
    this.currentSong = null;
    this.pendingEvents = [];
    await this.persistFinishedTurn(folded, song, postPad);
  }

  /** Write a turn that has already left the live slot. Does not touch currentTurn. */
  private async persistFinishedTurn(
    folded: DialogueTurn,
    song: LibraryTrack | null,
    postPad?: PAD,
  ): Promise<void> {
    const { soulStore, turnRepo } = this.deps;

    if (postPad !== undefined && soulStore.apply) {
      await soulStore.load();
      const prePad = folded.current_emotion.pad;
      const delta = computeEmotionDelta(prePad, postPad);
      await soulStore.apply(delta);
    }

    const finalTurn: DialogueTurn = postPad !== undefined
      ? {
          ...folded,
          emotion_delta: computeEmotionDelta(folded.current_emotion.pad, postPad),
        }
      : folded;

    if (turnRepo.updateTurn) {
      await turnRepo.updateTurn(finalTurn);
    }

    if (song) {
      try {
        const moment = detectSalientMoment({
          turn: finalTurn,
          song,
          currentTags: currentTagsFor(new Date()),
        });
        if (moment) {
          try {
            await insertSharedMemory(moment);
          } catch (e) {
            console.warn("[lyra] sharedMemoryRepo.insertSharedMemory failed:", e);
          }
          try {
            await appendSalientMomentToMemoryMd(moment);
          } catch (e) {
            console.warn("[lyra] appendSalientMomentToMemoryMd failed:", e);
          }
        }
      } catch (e) {
        console.warn("[lyra] detectSalientMoment failed:", e);
      }
    }
  }

  /** Run a dialogue recommendation after the caller has finalised the previous turn. */
  private async runTurnWithEmotion(
    emotion: import("../types").CurrentEmotion,
    userUtterance: string,
    modality: "text" | "voice",
    epoch: number,
    t0: number,
    accepted?: { song: LibraryTrack; rationale: string },
  ): Promise<void> {
    const { companion, soulStore, turnRepo } = this.deps;
    const clock = this.deps.clock ?? Date.now;
    const idGen = this.deps.idGen ?? (() => crypto.randomUUID());

    const local = !!this.deps.library.rankLocalCandidates;
    let explainAfterStart = false;
    let evidence: string | undefined;
    await this.ensureActiveIntentLoaded();
    const ownsPlayback = () => this.rankingEpoch === epoch;
    if (!ownsPlayback()) return;
    const pseudoTarget = this.buildPseudoTarget(
      userUtterance,
      emotion.labels,
    );

    let song: LibraryTrack;
    let chosen: {
      song_id: string;
      rationale: string;
      target_profile: string;
      needed_shift: "接住" | "点燃" | "陪着" | "打断";
      verbal_intent?: "switch" | "repeat" | "adjust_calmer" | "adjust_livelier" | "similar" | "clear_intent" | null;
    };

    const lastSong = this.lastStartedSong;
    if (accepted) {
      song = accepted.song;
      chosen = {
        song_id: song.id, rationale: accepted.rationale, target_profile: pseudoTarget,
        needed_shift: "陪着",
      };
    } else if (lastSong && explicitlyRepeats(userUtterance)) {
      song = lastSong;
      chosen = {
        song_id: song.id, target_profile: "重播上一首", rationale: "再听一遍。",
        needed_shift: "陪着", verbal_intent: "repeat",
      };
    } else {
      const selection = await this.recommend(
        local ? userUtterance : pseudoTarget,
        emotion.pad,
        this.activeIntent ?? undefined,
        "dialogue",
      );
      if (!ownsPlayback()) return;
      const candidates = selection.choices.map((candidate) => candidate.track);
      if (candidates.length === 0) {
        this.emit({
          kind: "error",
          message: this.activeIntent
            ? "曲库里暂时没有符合当前场景或语种的歌"
            : "library is empty; add music in Settings",
        });
        return;
      }

      if (local) {
        song = candidates[0];
        const signals = this.perceptionSignals;
        evidence = selection.choices[0].evidence;
        chosen = {
          song_id: song.id, target_profile: pseudoTarget,
          rationale: "先听听这首。",
          needed_shift: inferShift(emotion.pad, emotion.confidence, signals.isBlurred,
            signals.skipRatio, signals.inputHesitation),
        };
        explainAfterStart = this.deps.modelAvailable !== false && typeof companion.explain === "function";
      } else {
        // Compatibility for rankers that only support model-assisted selection.
        const soul = await soulStore.load();
        const ctx = await this.buildCompanionContext(candidates.map((c) => c.id), pseudoTarget);
        if (!ownsPlayback()) return;
        chosen = await companion.choose({
          userUtterance,
          currentEmotion: emotion,
          soul,
          candidates,
          handoff: "user-spoke",
          ...(lastSong ? { lastSong } : {}),
          candidateEvidence: new Map(selection.choices.map((c) => [c.track.id, c.evidence ?? ""])),
          ...ctx,
        });
        if (!ownsPlayback()) return;

        // Companion LLM may clear sticky intent when IntentParser missed the cue.
        if (chosen.verbal_intent === "clear_intent") {
          await this.setActiveIntent(null);
          void productEventsRepo
            .record("active_intent_cleared", { via: "companion_verbal_intent" })
            .catch(() => {});
        }

        song = candidates.find((c) => c.id === chosen.song_id) ?? candidates[0];
        if (song.id !== chosen.song_id) {
          chosen = { ...chosen, song_id: song.id, rationale: "从当前符合条件的曲目里挑了一首。" };
        }
      }
    }

    const turnId = idGen();
    const turnTs = clock();
    // Sprint 17: capture shift meta so skip/complete can persist feedback
    const shiftMeta = {
      turnId,
      shift: chosen.needed_shift,
      padAtTime: emotion.pad,
      startedAt: turnTs,
    };

    const turn: DialogueTurn = {
      id: turnId,
      timestamp: turnTs,
      current_emotion: emotion,
      user_utterance: { modality, content: userUtterance },
      agent_response: {
        song_id: chosen.song_id,
        rationale: chosen.rationale,
        target_profile: chosen.target_profile,
      },
      user_reaction: {
        behavioral: {
          listen_duration_ms: 0,
          completed: false,
          skipped: false,
          repeated: 0,
          volume_delta: 0,
        },
        silence_positive: false,
      },
      emotion_delta: ZERO_PAD,
    };

    if (!ownsPlayback()) return;
    await turnRepo.insertTurn(turn);
    const source = accepted ? "accepted"
      : lastSong && explicitlyRepeats(userUtterance) ? "replay"
      : namedRequest(userUtterance)?.(song) ? "named" : "request";
    if (!await this.startAudio(turn, song, ownsPlayback, source) || !ownsPlayback()) return;

    // Sprint 11: fire-and-forget latency write. The chained UPDATE isn't in
    // the critical path — user sees the song already; we just record the
    // observation.
    const turn_latency_ms = Math.round(performance.now() - t0);
    if (turnRepo.setTurnLatency) {
      void turnRepo.setTurnLatency(turn.id, turn_latency_ms).catch(() => {});
    }

    this.currentShiftMeta = shiftMeta;
    this.currentTurn = turn;
    this.currentSong = song;
    this.pendingEvents = [];
    // Consume once-intent after the first successful play.
    if (this.activeIntent?.persistence === "once") {
      void this.setActiveIntent(null);
    }

    this.explainingTurn = explainAfterStart ? turn : null;
    this.emit({ kind: "playing", turn, song });
    this.schedulePrepareNext();
    if (explainAfterStart) {
      void this.explainPlayingSong(turn, song, evidence).catch(error => {
        lyraLog("companion", "warn", "Local recommendation retained", { code: classifyError(error) });
      }).finally(() => {
        if (this.explainingTurn === turn) this.explainingTurn = null;
      });
    }
  }

  private async explainPlayingSong(turn: DialogueTurn, song: LibraryTrack, evidence?: string): Promise<void> {
    // Completion clears this token before awaiting the next ranking. A late
    // note must not replace the turn while playback ownership is being checked.
    const grant = this.deps.consentSignal?.("caption");
    if (grant?.aborted) return;
    const current = () => !grant?.aborted && this.explainingTurn === turn && this.currentTurn === turn;
    if (!current()) return;
    const profiles = await this.deps.trackProfilesRepo?.getBatch([song.id]).catch(() => undefined);
    if (!current()) return;
    const rationale = (await this.deps.companion.explain({
      userUtterance: turn.user_utterance.content,
      candidates: [song],
      candidateProfiles: profiles,
      candidateEvidence: new Map([[song.id, evidence ?? ""]]),
    })).trim();
    if (!rationale || !current() || this.state.kind !== "playing") return;
    const updated = { ...turn, agent_response: { ...turn.agent_response, rationale } };
    this.currentTurn = updated;
    this.emit({ ...this.state, turn: updated });
    await this.deps.turnRepo.setRationale?.(turn.id, rationale);
  }

  /**
   * Install a proactive-pending state without playing audio. The song will
   * only start when the user interacts (types or clicks). Does NOT call
   * audio.playFile — presentation only.
   */
  startProactiveIntent(
    intent: ProactiveIntent,
    song: LibraryTrack,
    rationale: string,
  ): void {
    void productEventsRepo.record("proactive_offered", { kind: intent.kind }).catch(() => {});
    this.emit({ kind: "proactive-pending", intent, song, rationale });
  }

  /**
   * Select a song for a proactive intent and enter `proactive-pending`.
   * Does NOT play audio. No-ops when busy, library empty, or selection fails.
   */
  async fulfillProactive(intent: ProactiveIntent): Promise<void> {
    const grant = this.deps.consentSignal?.("proactive");
    if (this.deps.modelAvailable === false || grant?.aborted) return;
    const stateAtStart = this.state;
    const kind = this.state.kind;
    if (
      kind === "thinking" ||
      kind === "playing" ||
      kind === "proactive-pending" ||
      kind === "show-talk" ||
      this.proactiveInFlight
    ) {
      console.debug(
        `[lyra] fulfillProactive skipped: busy state=${kind} inFlight=${this.proactiveInFlight} kind=${intent.kind}`,
      );
      return;
    }

    this.proactiveInFlight = true;
    try {
      const { companion, soulStore } = this.deps;

      const soul = await soulStore.load();
      const pad = soul.dynamic_mood.current_pad;
      const pseudoTarget = [
        intent.targetProfile,
        intent.hint,
        intent.seed?.songHint,
      ]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join(" ")
        .trim();

      await this.ensureActiveIntentLoaded();
      const selection = await this.recommend(
        pseudoTarget || intent.hint, pad, this.activeIntent ?? this.showIntent(pseudoTarget), "proactive",
      );
      const candidates = selection.choices.map((candidate) => candidate.track);
      if (candidates.length === 0) {
        console.debug("[lyra] fulfillProactive skipped: empty library");
        return;
      }

      const emotion: CurrentEmotion = {
        pad,
        labels: [],
        confidence: 0.2,
        source: "emotion-agent-inferred",
      };
      const ctx = await this.buildCompanionContext(candidates.map((c) => c.id), pseudoTarget);
      if (grant?.aborted) return;
      const chosen = await companion.choose({
        userUtterance: "",
        currentEmotion: emotion,
        soul,
        candidates,
        handoff: "cold-open",
        candidateEvidence: new Map(selection.choices.map((c) => [c.track.id, c.evidence ?? ""])),
        ...ctx,
      });
      const song = candidates.find((c) => c.id === chosen.song_id);
      if (!song) {
        console.warn(`[lyra] fulfillProactive: companion chose missing song_id=${chosen.song_id}`);
        return;
      }
      if (!grant?.aborted && this.state === stateAtStart) this.startProactiveIntent(intent, song, chosen.rationale);
    } catch (err) {
      console.warn("[lyra] fulfillProactive failed:", err);
    } finally {
      this.proactiveInFlight = false;
    }
  }

  async onUserInput(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      if (this.state.kind === "show-talk") await this.playCurrentShowBeat();
      return;
    }
    const showCmd = parseShowCommand(trimmed);
    if (showCmd?.kind === "off") {
      this.endShow();
      return;
    }
    if (showCmd?.kind === "start") {
      await this.startShow(showCmd.topic, showCmd.guestName);
      return;
    }
    if (this.show && (this.state.kind === "show-talk" || this.state.kind === "playing" || this.state.kind === "thinking")) {
      const task = this.rewriteShowTail(trimmed);
      this.showRewriteTask = task;
      try {
        await task;
      } finally {
        if (this.showRewriteTask === task) this.showRewriteTask = null;
      }
      return;
    }

    const emotionAgent = this.deps.emotion;
    this.invalidateLibraryRanking();
    const epoch = this.rankingEpoch;
    this.startingShowEpoch = null;
    this.showContinuationIntent = null;
    this.show?.close();
    this.show = null;

    // If we have a proactive-pending intent, commit it as a real turn first
    // (backdated with modality "proactive-open"), then process the utterance.
    const currentState = this.state;
    if (currentState.kind === "proactive-pending") {
      // User is consuming the proactive intent — stop the breathing animation
      setBreathing(false).catch(() => {/* best-effort; tray unavailable in tests */});

      const { song, rationale } = currentState;
      const clock = this.deps.clock ?? Date.now;
      const idGen = this.deps.idGen ?? (() => crypto.randomUUID());
      const { soulStore, turnRepo } = this.deps;

      try {
        const soul = await soulStore.load();
        const pendingTurn: DialogueTurn = {
          id: idGen(),
          timestamp: clock(),
          current_emotion: {
            pad: soul.dynamic_mood.current_pad,
            labels: [],
            confidence: 0,
            source: "emotion-agent-inferred" as const,
          },
          user_utterance: { modality: "proactive-open", content: "" },
          agent_response: { song_id: song.id, rationale },
          user_reaction: {
            behavioral: {
              listen_duration_ms: 0,
              completed: false,
              skipped: false,
              repeated: 0,
              volume_delta: 0,
            },
            silence_positive: false,
          },
          emotion_delta: ZERO_PAD,
        };
        await turnRepo.insertTurn(pendingTurn);
        if (epoch !== this.rankingEpoch) return;
        // Set as current turn (no audio yet — user consumed it by typing)
        this.currentTurn = pendingTurn;
        this.currentSong = song;
        this.pendingEvents = [];
      } catch (err) {
        console.warn("[lyra] failed to commit proactive-pending turn:", err);
      }
    }
    if (epoch !== this.rankingEpoch) return;

    // Clear sulk on any user input (user is actively engaging)
    // (SulkStore instance is not held here; callers wire clearSulk separately
    //  via the proactive engine's recordOutcome path — this is the Orchestrator's
    //  responsibility boundary in v0.2.)

    this.emit({ kind: "thinking", user_utterance: text });

    // Emit input_submit event for perception aggregator (best-effort, optional).
    try {
      const clock = this.deps.clock ?? Date.now;
      this.deps.eventBus?.emit({
        kind: "input_submit",
        at: clock(),
        charCount: text.length,
      });
    } catch {
      /* bus errors are non-fatal */
    }

    const clock = this.deps.clock ?? Date.now;
    const idGen = this.deps.idGen ?? (() => crypto.randomUUID());
    const diagId = idGen().slice(0, 8);
    const t0 = performance.now();
    let phase: "intent" | "emotion" | "finalize" | "companion" = "intent";

    lyraLog("turn", "info", "start", {
      diagId,
      utteranceLen: text.length,
    });

    try {
      // Sticky intent must be applied BEFORE emotion/prefilter so the same
      // turn's candidate pool already reflects "一直播放粤语歌曲".
      lyraLog("turn", "info", "phase", { diagId, phase: "intent" });
      await this.applyParsedIntent(text, idGen(), clock());
      if (epoch !== this.rankingEpoch) return;

      phase = "emotion";
      lyraLog("turn", "info", "phase", { diagId, phase: "emotion" });
      const emotion = this.deps.library.rankLocalCandidates
        ? inferLocalEmotion(text, this.currentTurn?.current_emotion.pad ?? ZERO_PAD)
        : await emotionAgent.analyze({ userUtterance: text });
      if (epoch !== this.rankingEpoch) return;
      const blended = blendEmotionWithBias(emotion, this.perceptionBias);

      phase = "finalize";
      lyraLog("turn", "info", "phase", { diagId, phase: "finalize" });
      if (this.playbackId !== undefined) {
        await this.finishListening("skip");
        if (epoch !== this.rankingEpoch) return;
        this.pendingEvents.push({ kind: "skip" });
        this.recordShiftFeedback("skip");
        await this.stopAudio();
        if (epoch !== this.rankingEpoch) return;
      }
      await this.finalisePreviousTurn(text, blended.pad);
      if (epoch !== this.rankingEpoch) return;

      phase = "companion";
      lyraLog("turn", "info", "phase", { diagId, phase: "companion" });
      await this.runTurnWithEmotion(blended, text, "text", epoch, t0,
        currentState.kind === "proactive-pending" && ACCEPT_OFFER.test(trimmed) ? currentState : undefined);

      lyraLog("turn", "info", "ok", {
        diagId,
        ms: Math.round(performance.now() - t0),
      });
    } catch (err) {
      const code = classifyError(err);
      const detail = formatErrorDetail(err);
      const ms = Math.round(performance.now() - t0);
      logLyraError("orchestrator error", err, {
        diagId,
        phase,
        code,
        utteranceLen: text.length,
        ms,
      });
      lyraLog("turn", "error", "failed", { diagId, phase, code, ms });
      // Persist so DataExplorer can show failures that never produced a response.
      writeTrace({
        agent_kind: phase === "companion" ? "companion" : "emotion",
        prompt_text: text,
        raw_response: "",
        parsed_json: {
          __turn_error__: true,
          code,
          phase,
          diagId,
          message: detail.message,
          name: detail.name,
        },
        duration_ms: ms,
      });
      if (epoch === this.rankingEpoch) this.emit({ kind: "error", message: userFacingErrorMessage(err) });
    }
  }

  /** Record listen progress — keeps running maximum of ms listened. */
  onListenProgress(ms: number): void {
    this.pendingEvents.push({ kind: "listen_progress", ms });
  }

  /** Sprint 20: assemble the perception/memory/feature context that both
   *  companion.choose call sites need. Keeps the two paths in sync. */
  private async buildCompanionContext(
    candidateIds: string[],
    query: string,
  ): Promise<{
    livingPortrait: string | undefined;
    topFacts: import("../memory/types").Fact[] | undefined;
    skipRatio: number;
    isBlurred: boolean;
    inputHesitation: "none" | "some" | "many";
    emotionTimelineSummary: string | undefined;
    candidateFeatures:
      | Map<string, import("../db/repo/libraryFeaturesRepo").LibraryFeatures>
      | undefined;
    candidateProfiles:
      | Map<string, import("../db/repo/trackProfilesRepo").TrackProfile>
      | undefined;
    activeIntent: ActiveIntent | null;
  }> {
    await this.ensureActiveIntentLoaded();
    const { livingPortrait, topFacts, emotionTimeline } = getMemoryContext(query);
    const candidateFeatures = await (this.deps.libraryFeaturesRepo
      ?.getBatch(candidateIds)
      .catch(() => undefined));
    const candidateProfiles = await (this.deps.trackProfilesRepo
      ?.getBatch(candidateIds)
      .catch(() => undefined));
    return {
      livingPortrait,
      topFacts,
      skipRatio: this.perceptionSignals.skipRatio,
      isBlurred: this.perceptionSignals.isBlurred,
      inputHesitation: this.perceptionSignals.inputHesitation,
      emotionTimelineSummary: emotionTimeline
        ? `${emotionTimeline.window} 窗口: pleasure ${emotionTimeline.pleasureTrend}, arousal ${emotionTimeline.arousalTrend}, volatility ${(emotionTimeline.volatility * 100).toFixed(0)}%`
        : undefined,
      candidateFeatures,
      candidateProfiles,
      activeIntent: this.activeIntent,
    };
  }

  /** Sprint 17: persist a ShiftFeedback row based on currentShiftMeta. */
  private recordShiftFeedback(userAction: "complete" | "skip" | "proactive_dismiss"): void {
    const meta = this.currentShiftMeta;
    const repo = this.deps.shiftFeedbackRepo;
    if (!meta || !repo) return;
    const clock = this.deps.clock ?? Date.now;
    const now = clock();
    void repo
      .insert({
        turnId: meta.turnId,
        recommendedShift: meta.shift,
        userAction,
        padAtTime: meta.padAtTime,
        timeToActionMs: meta.listenedMs ?? Math.max(0, now - meta.startedAt),
        timestamp: now,
      })
      .catch((err) => console.warn("[lyra] shiftFeedback insert failed:", err));
  }

  /** User skipped the song. Fold skip event into current turn. */
  async onSkip(): Promise<void> {
    this.invalidateLibraryRanking();
    const epoch = this.rankingEpoch;
    this.playbackId = undefined;
    if (this.deps.meter) {
      await this.finishListening("skip");
      if (epoch !== this.rankingEpoch) return;
    }
    // Emit perception skip event (best-effort, optional bus).
    try {
      const clock = this.deps.clock ?? Date.now;
      this.deps.eventBus?.emit({
        kind: "skip",
        at: clock(),
        turnId: this.currentTurn?.id ?? "",
      });
    } catch {
      /* bus errors are non-fatal */
    }

    this.recordShiftFeedback("skip");

    this.pendingEvents.push({ kind: "skip" });
    // Fold immediately so currentTurn reflects skip
    if (this.currentTurn) {
      this.currentTurn = foldReactionEvents(this.currentTurn, this.pendingEvents);
      this.pendingEvents = [];
    }
    await this.stopAudio();
  }

  /**
   * Song played to completion. The next track was chosen while this one was
   * still playing, so it starts before the finished turn is saved.
   * Nothing auto-advances if there's no `currentTurn` (stale event).
   */
  async onSongComplete(playbackId?: number): Promise<void> {
    if (playbackId !== undefined && playbackId !== this.playbackId) return;
    if (this.state.kind !== "playing" || !this.currentTurn) return;
    this.playbackId = undefined;
    this.explainingTurn = null;
    const playingTurn = this.currentTurn;
    const epoch = this.rankingEpoch;
    const ownsPlayback = () => epoch === this.rankingEpoch && this.currentTurn === playingTurn;
    if (this.deps.meter) {
      await this.finishListening("completed");
      if (!ownsPlayback()) return;
    }
    const completedShow = this.show;

    if (completedShow) {
      const waitForRewrite = async () => {
        while (ownsPlayback() && this.show === completedShow && this.showRewriteTask) {
          const task = this.showRewriteTask;
          await Promise.race([task, completedShow.closed]);
          if (this.showRewriteTask === task) break;
        }
      };
      if (this.showRewriteTask) await waitForRewrite();
      if (!ownsPlayback()) return;
      if (this.show === completedShow && completedShow.beatIndex + 1 >= completedShow.rundown.beats.length) {
        await Promise.race([this.extendShow(), completedShow.closed]);
        if (this.showRewriteTask) await waitForRewrite();
      }
      if (!ownsPlayback()) return;
      if (this.show === completedShow &&
          completedShow.beatIndex + 1 < completedShow.rundown.beats.length) {
        await this.advanceShowToNextTalk();
        return;
      }
      if (this.show === completedShow && Object.keys(completedShow.intent.constraints).length > 0) {
        this.showContinuationIntent = completedShow.intent;
      }
    }
    if (!ownsPlayback()) return;
    this.show?.close();
    this.show = null;

    // Emit perception complete event (best-effort, optional bus).
    try {
      const clockFn = this.deps.clock ?? Date.now;
      this.deps.eventBus?.emit({
        kind: "complete",
        at: clockFn(),
        turnId: this.currentTurn.id,
      });
    } catch {
      /* bus errors are non-fatal */
    }

    this.recordShiftFeedback("complete");

    this.pendingEvents.push({ kind: "complete" });
    const endedTurn = foldReactionEvents(this.currentTurn, this.pendingEvents);
    const endedSong = this.currentSong;
    const endedEmotion = endedTurn.current_emotion;
    const turnTimestamp = endedTurn.timestamp;

    try {
      if (this.prepareTask) await this.prepareTask;

      const clock = this.deps.clock ?? Date.now;
      const now = clock();
      const baseEmotion = this.emotionForContinuation(endedEmotion, turnTimestamp, now);
      const pseudoTarget = this.continuationTarget(baseEmotion);
      if (!ownsPlayback()) return;
      const selection = await this.takeNextRankedSong(pseudoTarget, baseEmotion);
      if (!selection || !ownsPlayback()) return;
      this.reportRecommendation("auto", selection);
      const song = selection.choices[0]?.track;
      if (!song) {
        this.currentTurn = null;
        this.currentSong = null;
        this.pendingEvents = [];
        this.emit({
          kind: "error",
          message: this.continuationIntent()
            ? "曲库里暂时没有符合当前场景或语种的歌"
            : "library is empty; add music in Settings",
        });
        await this.persistFinishedTurn(endedTurn, endedSong, endedEmotion.pad);
        return;
      }

      const { turnRepo } = this.deps;
      const idGen = this.deps.idGen ?? (() => crypto.randomUUID());
      const turnId = idGen();
      const neededShift = inferShift(
        baseEmotion.pad,
        baseEmotion.confidence,
        this.perceptionSignals.isBlurred,
        this.perceptionSignals.skipRatio,
        this.perceptionSignals.inputHesitation,
      );
      const turn: DialogueTurn = {
        id: turnId,
        timestamp: now,
        current_emotion: baseEmotion,
        user_utterance: { modality: "proactive-open", content: "" },
        agent_response: {
          song_id: song.id,
          rationale: "顺着此刻的意图和情绪，往下听。",
          target_profile: pseudoTarget,
        },
        user_reaction: {
          behavioral: {
            listen_duration_ms: 0,
            completed: false,
            skipped: false,
            repeated: 0,
            volume_delta: 0,
          },
          silence_positive: false,
        },
        emotion_delta: ZERO_PAD,
      };

      if (!await this.startAudio(turn, song, ownsPlayback, "continuation") || !ownsPlayback()) return;

      this.currentShiftMeta = {
        turnId,
        shift: neededShift,
        padAtTime: baseEmotion.pad,
        startedAt: now,
      };
      this.currentTurn = turn;
      this.currentSong = song;
      this.pendingEvents = [];
      if (this.activeIntent?.persistence === "once") {
        void this.setActiveIntent(null);
      }
      this.emit({ kind: "playing", turn, song });

      this.schedulePrepareNext();
      await this.persistFinishedTurn(endedTurn, endedSong, endedEmotion.pad).catch((error) =>
        console.warn("[lyra] could not finish previous turn:", error),
      );
      await turnRepo.insertTurn(turn).catch((error) =>
        console.warn("[lyra] could not save continuation turn:", error),
      );
    } catch (err) {
      const code = classifyError(err);
      const detail = formatErrorDetail(err);
      logLyraError("auto-advance error", err, {
        phase: "onSongComplete",
        code,
      });
      lyraLog("turn", "error", "auto-advance failed", { code });
      writeTrace({
        agent_kind: "companion",
        prompt_text: "(auto-advance)",
        raw_response: "",
        parsed_json: {
          __turn_error__: true,
          code,
          phase: "onSongComplete",
          message: detail.message,
          name: detail.name,
        },
      });
      if (ownsPlayback()) {
        this.currentTurn = null;
        this.currentSong = null;
        this.pendingEvents = [];
        this.emit({ kind: "error", message: userFacingErrorMessage(err) });
        await this.persistFinishedTurn(endedTurn, endedSong, endedEmotion.pad).catch(() => {});
      }
    }
  }

  private clearShowPlayTimer(): void {
    if (this.showPlayTimer !== null) {
      clearTimeout(this.showPlayTimer);
      this.showPlayTimer = null;
    }
  }

  private cancelShowSpeech(): void {
    this.showSpeakGen += 1;
    this.clearShowPlayTimer();
    this.deps.showVoice?.cancel();
  }

  private armShowPlayTimer(): void {
    this.clearShowPlayTimer();
    if (this.state.kind !== "show-talk") return;
    this.showPlayTimer = setTimeout(() => {
      this.showPlayTimer = null;
      void this.playCurrentShowBeat();
    }, SHOW_TALK_BEFORE_PLAY_MS);
  }

  private armShowPlay(): void {
    this.clearShowPlayTimer();
    if (this.state.kind !== "show-talk") return;
    const voice = this.deps.showVoice;
    if (voice) {
      const gen = this.showSpeakGen;
      const lines = this.state.lines;
      void voice.speak(lines).then(
        () => {
          if (gen !== this.showSpeakGen || this.state.kind !== "show-talk") return;
          void this.playCurrentShowBeat();
        },
        () => {
          if (gen !== this.showSpeakGen || this.state.kind !== "show-talk") return;
          this.armShowPlayTimer();
        },
      );
      return;
    }
    this.armShowPlayTimer();
  }

  private endShow(): void {
    this.cancelShowSpeech();
    const had = this.show !== null || this.startingShowEpoch === this.rankingEpoch;
    this.show?.close();
    this.show = null;
    this.startingShowEpoch = null;
    this.showContinuationIntent = null;
    this.showRevision++;
    this.showRewriteTask = null;
    if (!had) return;
    if (this.state.kind === "show-talk" || this.state.kind === "thinking") {
      this.invalidateLibraryRanking();
      this.emit({ kind: "idle" });
      return;
    }
    if (this.state.kind === "playing") {
      this.emit({
        kind: "playing",
        turn: this.state.turn,
        song: this.state.song,
        aside: "这期到这里。后面我自己接着放。",
      });
    }
  }

  private async startShow(topic: string, guestName: string): Promise<void> {
    const trimmed = topic.trim();
    const grant = this.deps.consentSignal?.("show");
    if (!trimmed || !this.deps.showAgent || grant?.aborted) {
      const message = !trimmed ? "给这期一个题目"
        : this.deps.modelAvailable === false ? "请先在设置中配置模型，再开始节目。"
        : grant?.aborted ? "请先在设置中授权节目。" : "节目还没接上";
      // Rejected show commands leave playback, keyboard controls and auto-advance intact.
      this.emit(this.state.kind === "playing"
        ? { ...this.state, aside: message }
        : { kind: "error", message });
      return;
    }

    this.cancelShowSpeech();
    this.invalidateLibraryRanking();
    const epoch = this.rankingEpoch;
    const ownsStart = () => this.rankingEpoch === epoch && this.startingShowEpoch === epoch;
    this.show?.close();
    this.show = null;
    this.showContinuationIntent = null;
    this.showRewriteTask = null;
    this.startingShowEpoch = epoch;
    const onRevoke = () => this.endShow();
    grant?.addEventListener("abort", onRevoke, { once: true });
    let sessionStarted = false;
    this.emit({ kind: "thinking", user_utterance: `/show ${trimmed}` });

    try {
      if (this.deps.meter) {
        await this.finishListening("stop");
        if (!ownsStart()) return;
      }
      await this.stopAudio().catch(() => {});
      if (!ownsStart()) return;
      await this.finalisePreviousTurn(trimmed);
      if (!ownsStart()) return;
      const emotion = await this.deps.emotion.analyze({ userUtterance: trimmed });
      if (!ownsStart()) return;
      const blended = blendEmotionWithBias(emotion, this.perceptionBias);
      const intent = this.showIntent(trimmed);
      const selection = await this.recommend(trimmed, blended.pad, intent, "show");
      if (!ownsStart()) return;
      const candidates = selection.choices.map((candidate) => candidate.track);
      if (candidates.length === 0) {
        this.emit({ kind: "error", message: "library is empty; add music in Settings" });
        return;
      }
      const beats = await this.writeShowBeats(trimmed, guestName, blended, candidates);
      if (!ownsStart()) return;
      if (beats.length === 0) {
        this.emit({ kind: "error", message: "这期没有能放的歌" });
        return;
      }
      let close!: () => void;
      const closed = new Promise<void>((resolve) => { close = resolve; });
      this.show = {
        rundown: { topic: trimmed, guestName, beats },
        beatIndex: 0,
        songs: new Map(candidates.map((song) => [song.id, song])),
        emotion: blended,
        intent,
        closed,
        close,
      };
      sessionStarted = true;
      void closed.then(() => grant?.removeEventListener("abort", onRevoke));
      this.emitShowTalk();
    } catch (err) {
      if (ownsStart()) this.emit({ kind: "error", message: userFacingErrorMessage(err) });
    } finally {
      if (!sessionStarted) grant?.removeEventListener("abort", onRevoke);
      if (this.startingShowEpoch === epoch) this.startingShowEpoch = null;
    }
  }

  private async rewriteShowTail(steer: string): Promise<void> {
    const session = this.show;
    if (!session || !this.deps.showAgent) return;
    const playing = this.state.kind === "playing" ? this.state : null;
    const revision = ++this.showRevision;
    const index = session.beatIndex;
    const ownsRewrite = () => this.show === session && this.showRevision === revision && session.beatIndex === index;
    const from = playing ? index + 1 : index;
    const kept = session.rundown.beats.slice(0, from);
    const used = kept.flatMap((beat) => {
      const song = session.songs.get(beat.song_id);
      return song ? [song] : [];
    });
    if (!playing) {
      this.cancelShowSpeech();
      this.emit({ kind: "thinking", user_utterance: steer });
    }
    try {
      const parsed = parseIntent(steer);
      const intent = {
        ...session.intent,
        constraints: parsed.clear ? {} : { ...session.intent.constraints, ...parsed.constraints },
      };
      const selection = await this.recommend(
        `${session.rundown.topic} ${steer}`,
        session.emotion.pad,
        intent,
        "show",
        used,
      );
      if (!ownsRewrite()) return;
      const fresh = selection.choices.map((candidate) => candidate.track);
      if (fresh.length === 0) {
        this.restoreShowSurface(playing, "后面没有别的歌了");
        return;
      }
      const beats = await this.writeShowBeats(
        session.rundown.topic,
        session.rundown.guestName,
        session.emotion,
        fresh,
        steer,
        false,
        kept.length,
      );
      if (!ownsRewrite()) return;
      if (beats.length === 0) {
        this.restoreShowSurface(playing, "这句我没接住，节目还在");
        return;
      }
      for (const song of fresh) session.songs.set(song.id, song);
      session.rundown.beats = [...kept, ...beats];
      session.intent = intent;
      if (playing) {
        this.emit({
          kind: "playing",
          turn: playing.turn,
          song: playing.song,
          aside: "后半段按你刚才的话改了。",
        });
        return;
      }
      session.beatIndex = from;
      this.emitShowTalk();
    } catch (err) {
      if (ownsRewrite()) this.restoreShowSurface(playing, userFacingErrorMessage(err));
    }
  }

  private restoreShowSurface(
    playing: Extract<OrchestratorState, { kind: "playing" }> | null,
    note: string,
  ): void {
    if (playing) {
      this.emit({ kind: "playing", turn: playing.turn, song: playing.song, aside: note });
      return;
    }
    this.emitShowTalk(note);
  }

  /** Append another segment if its rundown is still current. */
  private async extendShow(): Promise<void> {
    const session = this.show;
    if (!session || !this.deps.showAgent) return;
    const revision = this.showRevision;
    const used = session.rundown.beats.flatMap((beat) => {
      const song = session.songs.get(beat.song_id);
      return song ? [song] : [];
    });
    try {
      const selection = await this.recommend(
        session.rundown.topic,
        session.emotion.pad,
        session.intent,
        "show",
        used,
      );
      if (this.show !== session || this.showRevision !== revision) return;
      const fresh = selection.choices.map((candidate) => candidate.track);
      if (fresh.length === 0) return;
      const beats = await this.writeShowBeats(
        session.rundown.topic,
        session.rundown.guestName,
        session.emotion,
        fresh,
        undefined,
        true,
        session.rundown.beats.length,
      );
      if (this.show !== session || this.showRevision !== revision || beats.length === 0) return;
      for (const song of fresh) session.songs.set(song.id, song);
      session.rundown.beats = [...session.rundown.beats, ...beats];
    } catch (err) {
      console.warn("[lyra] show extend failed:", err);
    }
  }

  private async writeShowBeats(
    topic: string,
    guestName: string,
    emotion: CurrentEmotion,
    candidates: LibraryTrack[],
    steer?: string,
    continuing = false,
    toneOffset = 0,
  ): Promise<ShowBeat[]> {
    const grant = this.deps.consentSignal?.("show");
    const ctx = await this.buildCompanionContext(candidates.map((song) => song.id), [topic, steer].join(" "));
    const clock = this.deps.clock ?? Date.now;
    const weather = (await this.deps.readWeather?.()) ?? null;
    const songs = candidates.map((song) => this.showCandidate(song, ctx.candidateProfiles));
    grant?.throwIfAborted();
    const beats = await this.deps.showAgent!.write({
      topic,
      guestName,
      ...(steer ? { steer } : {}),
      ...(continuing ? { continuing: true } : {}),
      when: formatShowClock(new Date(clock())),
      weather,
      emotionLabels: emotion.labels,
      pad: emotion.pad,
      ...(ctx.livingPortrait ? { livingPortrait: ctx.livingPortrait } : {}),
      facts: (ctx.topFacts ?? []).map((fact) => ({
        tags: fact.tags,
        conclusion: fact.conclusion,
      })),
      candidates: songs,
    });
    grant?.throwIfAborted();
    if (beats.length === 0 || !this.deps.showBoundary) return beats;
    try {
      return await this.deps.showBoundary.color({ topic, beats, songs, toneOffset });
    } catch (err) {
      console.warn("[lyra] show boundary failed:", err);
      return beats;
    }
  }

  private showCandidate(
    song: LibraryTrack,
    profiles: Map<string, import("../db/repo/trackProfilesRepo").TrackProfile> | undefined,
  ): ShowBrief["candidates"][number] {
    const profile = profiles?.get(song.id);
    return {
      id: song.id,
      title: song.title ?? "",
      artist: song.artist ?? "",
      ...(profile?.language ? { language: profile.language } : {}),
      ...(profile?.one_liner ? { oneLiner: profile.one_liner } : {}),
      ...(profile?.genres?.length ? { genres: profile.genres.slice(0, 3) } : {}),
      ...(profile?.mood?.length ? { mood: profile.mood.slice(0, 3) } : {}),
      ...(profile?.scenes?.length ? { scenes: profile.scenes.slice(0, 3) } : {}),
      ...(profile?.era ? { era: profile.era } : {}),
      ...(profile?.energy_check ? { energy: profile.energy_check } : {}),
    };
  }

  private emitShowTalk(note?: string): void {
    const session = this.show;
    if (!session) return;
    const beat = session.rundown.beats[session.beatIndex];
    const song = beat ? session.songs.get(beat.song_id) : undefined;
    if (!beat || !song) {
      this.emit({ kind: "error", message: "这期没有能放的歌" });
      return;
    }
    this.emit({
      kind: "show-talk",
      guestName: session.rundown.guestName,
      lines: beat.lines,
      song,
      beatIndex: session.beatIndex,
      beatCount: session.rundown.beats.length,
      pad: session.emotion.pad,
      ...(note ? { note } : {}),
    });
    this.armShowPlay();
  }

  private async playCurrentShowBeat(): Promise<void> {
    const session = this.show;
    if (!session || this.state.kind !== "show-talk") return;
    const beat = session.rundown.beats[session.beatIndex];
    if (!beat || this.startingShowBeat === beat) return;
    const song = session.songs.get(beat.song_id);
    if (!song) {
      this.emit({ kind: "error", message: "这期没有能放的歌" });
      return;
    }
    this.cancelShowSpeech();
    const talk = this.state;
    const epoch = this.rankingEpoch;
    const ownsPlayback = () => this.show === session && this.state === talk &&
      epoch === this.rankingEpoch && session.rundown.beats[session.beatIndex] === beat;
    const clock = this.deps.clock ?? Date.now;
    const idGen = this.deps.idGen ?? (() => crypto.randomUUID());
    const turn: DialogueTurn = {
      id: idGen(),
      timestamp: clock(),
      current_emotion: session.emotion,
      user_utterance: { modality: "text", content: session.rundown.topic },
      agent_response: {
        song_id: song.id,
        rationale: formatShowScript(beat.lines, session.rundown.guestName),
        target_profile: session.rundown.topic,
      },
      user_reaction: {
        behavioral: {
          listen_duration_ms: 0,
          completed: false,
          skipped: false,
          repeated: 0,
          volume_delta: 0,
        },
        silence_positive: false,
      },
      emotion_delta: ZERO_PAD,
    };
    this.startingShowBeat = beat;
    try {
      await this.deps.turnRepo.insertTurn(turn);
      if (!await this.startAudio(turn, song, ownsPlayback, session.beatIndex === 0 ? "show" : "continuation") || !ownsPlayback()) return;
    } catch (error) {
      if (ownsPlayback()) this.emit({ kind: "error", message: userFacingErrorMessage(error) });
      return;
    } finally {
      if (this.startingShowBeat === beat) this.startingShowBeat = null;
    }
    this.currentShiftMeta = {
      turnId: turn.id,
      shift: "陪着",
      padAtTime: session.emotion.pad,
      startedAt: turn.timestamp,
    };
    this.currentTurn = turn;
    this.currentSong = song;
    this.pendingEvents = [];
    this.emit({ kind: "playing", turn, song });
  }

  private async advanceShowToNextTalk(): Promise<void> {
    if (!this.currentTurn || !this.show) return;
    try {
      const clockFn = this.deps.clock ?? Date.now;
      this.deps.eventBus?.emit({
        kind: "complete",
        at: clockFn(),
        turnId: this.currentTurn.id,
      });
    } catch {
      /* bus errors are non-fatal */
    }
    this.recordShiftFeedback("complete");
    this.pendingEvents.push({ kind: "complete" });
    const endedTurn = foldReactionEvents(this.currentTurn, this.pendingEvents);
    const endedSong = this.currentSong;
    const endedPad = endedTurn.current_emotion.pad;
    this.pendingEvents = [];
    this.currentTurn = null;
    this.currentSong = null;
    this.show.beatIndex += 1;
    this.emitShowTalk();
    await this.persistFinishedTurn(endedTurn, endedSong, endedPad);
  }
}

/**
 * Blend the user-utterance-derived emotion with a PerceptionBias.
 * The bias's pad values are scaled by its confidence before being added,
 * then clamped to [-1, 1]. When no bias is present, returns emotion as-is.
 */
export function blendEmotionWithBias(
  emotion: CurrentEmotion,
  bias: PerceptionBias | null,
): CurrentEmotion {
  if (!bias) return emotion;
  return {
    ...emotion,
    pad: {
      p: clampPad(emotion.pad.p + bias.pad_bias.p * bias.confidence),
      a: clampPad(emotion.pad.a + bias.pad_bias.a * bias.confidence),
      d: clampPad(emotion.pad.d + bias.pad_bias.d * bias.confidence),
    },
  };
}

function clampPad(v: number): number {
  return Math.max(-1, Math.min(1, v));
}
