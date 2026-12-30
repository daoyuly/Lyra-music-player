import { describe, it, expect, vi, beforeEach } from "vitest";
import { CompanionAgent } from "../agents/CompanionAgent";
import { ListeningMeter, type ListeningSnapshot } from "./listeningMeter";
import { Orchestrator } from "./Orchestrator";
import { mockRankedLibrary } from "./mockRankedLibrary";
import type { CurrentEmotion, LibraryTrack, DialogueTurn, SoulState } from "../types";
import { PLAYBACK_COOLDOWN_MS, playbackIdentity, type PlaybackEvent } from "./playbackHistory";
import type { RankedCandidate } from "./recommendationPolicy";
import * as memoryContext from "../memory/context";
import { EMPTY_MEMORY } from "../memory/parser";
import * as sharedMemoryRepo from "../db/repo/sharedMemoryRepo";
import * as appendSalientMod from "../memory/appendSalient";

// ── Mocks for salient moment wiring ──────────────────────────────────────────
vi.mock("../db/repo/sharedMemoryRepo", () => ({
  insertSharedMemory: vi.fn(async () => {}),
  listRecent: vi.fn(async () => []),
}));

vi.mock("../memory/appendSalient", () => ({
  appendSalientMomentToMemoryMd: vi.fn(async () => {}),
}));

// ── Mock tray bridge (no Tauri runtime in tests) ──────────────────────────────
vi.mock("../tray/trayBridge", () => ({
  setBreathing: vi.fn(async () => {}),
}));

import { setBreathing } from "../tray/trayBridge";

function makeDeps(overrides: Partial<any> = {}) {
  const emotion = {
    analyze: vi.fn(async () => ({
      pad: { p: -0.3, a: -0.2, d: 0 },
      labels: ["疲惫"],
      confidence: 0.7,
      source: "emotion-agent-inferred",
    }) as CurrentEmotion),
  };
  const companion = {
    choose: vi.fn(async () => ({
      song_id: "t1",
      target_profile: "x",
      rationale: "y",
      needed_shift: "接住" as const,
    })),
  };
  const track: LibraryTrack = { id: "t1", path: "/x.mp3", origin: "local", added_at: 0, title: "T1" };
  const mocked = overrides.library ?? { prefilter: vi.fn(async () => [track]) };
  const library = mocked.rankCandidates ? mocked : mockRankedLibrary(mocked.prefilter);
  const soul: SoulState = {
    agent_id: "lyra_001",
    created_at: "2026-07-06",
    musical_taste_base: {
      aesthetic_axes: {
        restraint_vs_expression: 0,
        narrative_vs_atmospheric: 0,
        polished_vs_raw: 0,
        novelty_seeking: 0.5,
      },
      affinity_genres: [],
      aversion_signals: [],
      backbone: "",
    },
    dynamic_mood: { current_pad: { p: 0, a: 0, d: 0 }, attention_to_user: 0.85, recent_bias: "" },
    shared_memory: [],
    evolution_log: [],
    proactive_budget: {
      daily_limit: 3,
      sulk_until: null,
      kind_budgets: { morning: 1, care: 1, anniversary: 1, share: 1, rhythm: 2 },
    },
  };
  const soulStore = { load: vi.fn(async () => soul), apply: vi.fn(async () => {}) };
  const turnRepo = { insertTurn: vi.fn(async () => {}) };
  const audio = { playFile: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  let turnNumber = 0;
  return {
    emotion,
    companion,
    soulStore,
    turnRepo,
    audio,
    clock: () => 1730_000_000_000,
    idGen: () => `turn-${++turnNumber}`,
    ...overrides,
    library,
  };
}

beforeEach(() => {
  // Reset memory context to empty before each test so tests are isolated
  memoryContext.setMemoryContext(EMPTY_MEMORY);
  vi.mocked(sharedMemoryRepo.insertSharedMemory).mockReset();
  vi.mocked(sharedMemoryRepo.insertSharedMemory).mockResolvedValue(undefined);
  vi.mocked(appendSalientMod.appendSalientMomentToMemoryMd).mockReset();
  vi.mocked(appendSalientMod.appendSalientMomentToMemoryMd).mockResolvedValue(undefined);
  vi.mocked(setBreathing).mockClear();
});

describe("Orchestrator.onUserInput happy path", () => {
  it("emits thinking then playing", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    const seen: string[] = [];
    orc.subscribe((s) => seen.push(s.kind));
    await orc.onUserInput("最近有点累");
    expect(seen).toEqual(["thinking", "playing"]);
  });

  it("calls emotion, then companion, then plays audio", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("最近有点累");
    expect(deps.emotion.analyze).toHaveBeenCalledOnce();
    expect(deps.companion.choose).toHaveBeenCalledOnce();
    expect(deps.audio.playFile).toHaveBeenCalledWith("/x.mp3", null);
  });

  it("inserts a DialogueTurn with all the right fields", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("最近有点累");
    expect(deps.turnRepo.insertTurn).toHaveBeenCalledOnce();
    const turn = (deps.turnRepo.insertTurn.mock.calls[0] as unknown[])[0] as DialogueTurn;
    expect(turn.id).toMatch(/^turn-\d+$/);
    expect(turn.timestamp).toBe(1730_000_000_000);
    expect(turn.user_utterance).toEqual({ modality: "text", content: "最近有点累" });
    expect(turn.agent_response.song_id).toBe("t1");
    expect(turn.agent_response.rationale).toBe("y");
    expect(turn.current_emotion.labels).toContain("疲惫");
  });

  it("threads livingPortrait and topFacts from MemoryContext into companion.choose", async () => {
    const portrait = "她偏爱深夜的宁静，古典钢琴是她的庇护所。";
    const fact = {
      tags: ["#时段:深夜"],
      conclusion: "慢速古典钢琴",
      confidence: 0.87,
      n: 9,
      lastVerifiedISO: "2026-07-07",
    };
    memoryContext.setMemoryContext({
      ...EMPTY_MEMORY,
      facts: [{ ...fact, tags: ["#活动:运动"], n: 500, conclusion: "摇滚" }, fact],
      livingPortrait: { paragraphs: [portrait] },
    }, 1);

    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("凌晨来一首歌");

    expect(deps.companion.choose).toHaveBeenCalledOnce();
    const chooseArg = (deps.companion.choose as any).mock.calls[0][0];
    expect(chooseArg.livingPortrait).toBe(portrait);
    expect(chooseArg.topFacts).toHaveLength(1);
    expect(chooseArg.topFacts[0].conclusion).toBe("慢速古典钢琴");
  });
});

describe("Orchestrator recommendation policy", () => {
  const song = (id: string, extra: Partial<LibraryTrack> = {}): LibraryTrack => ({
    id, path: `/${id}.mp3`, origin: "local", added_at: 0, ...extra,
  });
  const exact = song("exact", { title: "Rain", artist: "Clouds", duration_ms: 180_000 });
  const copy = song("copy", { title: "Ｒａｉｎ", artist: "clouds", duration_ms: 181_500 });
  const near = song("near");
  const unrelated = song("unrelated");
  const ranked: RankedCandidate[] = [
    { track: unrelated, scene: "conflict", score: 1 },
    { track: near, scene: "nearby", score: 0.8, evidence: "相近场景" },
    { track: copy, scene: "exact", score: 0.5 },
  ];
  const chooseFirst = async (input: { candidates: LibraryTrack[] }) => ({
    song_id: input.candidates[0].id, rationale: "test", target_profile: "test", needed_shift: "陪着",
  });
  const now = 60_000_000;

  it.each(["", "   ", '{"song_id":'])("continues locally after a truncated companion response %j", async content => {
    const chat = vi.fn(async () => ({
      model: "glm-5.3-flash", content, usage: { input_tokens: 1869, output_tokens: 3000 },
    }));
    const record = vi.fn(async () => {});
    const deps = makeDeps({
      clock: () => now,
      companion: new CompanionAgent({ provider: { id: "zhipu", chat } }),
      library: { rankCandidates: async () => ranked },
      playbackHistoryRepo: { record, listSince: async () => [
        { turnId: "old", startedAt: now - 1000, identity: playbackIdentity(exact) },
      ] },
    });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("来点雨天音乐");
    expect(chat).toHaveBeenCalledOnce();
    expect(orc.getState().kind).toBe("playing");
    expect(deps.audio.playFile).toHaveBeenCalledWith("/near.mp3", null);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      identity: expect.objectContaining({ trackId: near.id }),
    }));
  });

  it("uses persisted playback to exclude a renamed copy on restart and passes scene evidence to Companion", async () => {
    const stored = new Map<string, PlaybackEvent>();
    const playbackHistoryRepo = {
      record: async (event: PlaybackEvent) => { stored.set(event.turnId, event); },
      listSince: async (since: number) => [...stored.values()].filter((e) => e.startedAt > since),
    };
    const first = makeDeps({
      clock: () => now,
      library: { rankCandidates: vi.fn(async () => [{ track: exact, scene: "exact", score: 1 }]) },
      companion: { choose: chooseFirst },
      playbackHistoryRepo,
    });
    await new Orchestrator(first as any).onUserInput("一直放适合雨天的歌");
    const choose = vi.fn(chooseFirst);
    const fresh = makeDeps({
      clock: () => now + 1000, idGen: () => "restart",
      library: { rankCandidates: vi.fn(async () => ranked) },
      companion: { choose }, playbackHistoryRepo,
    });
    await new Orchestrator(fresh as any).onUserInput("一直放适合雨天的歌");
    expect(fresh.audio.playFile).toHaveBeenLastCalledWith("/near.mp3", null);
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({
      candidates: [near], candidateEvidence: new Map([["near", "相近场景"]]),
    }));
  });

  it("rechecks the clock after prefetch so an expired exact match wins over a fresh adjacent one", async () => {
    let wallClock = now;
    const history = [{
      turnId: "old", startedAt: now - PLAYBACK_COOLDOWN_MS + 1000,
      identity: playbackIdentity(exact),
    }];
    const starter = song("starter");
    const rankCandidates = vi.fn(async (...args: unknown[]): Promise<RankedCandidate[]> =>
      args[5] === "intent-emotion" ? ranked : [{ track: starter, scene: "exact", score: 1 }],
    );
    const deps = makeDeps({
      clock: () => wallClock, library: { rankCandidates }, companion: { choose: chooseFirst },
      playbackHistoryRepo: { record: async () => {}, listSince: async () => history },
    });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("一直听雨天音乐");
    expect(rankCandidates).toHaveBeenCalledTimes(2);
    wallClock += 1000; // the original recording is now exactly six hours old
    await orc.onSongComplete();
    expect(rankCandidates).toHaveBeenCalledTimes(2); // uses the prefetched ranking, not a prefetched pick
    expect(deps.audio.playFile).toHaveBeenLastCalledWith("/copy.mp3", 181_500);
  });

  it("does not consume the next recommendation for a stale native completion id", async () => {
    const playFile = vi.fn(async () => 101);
    const deps = makeDeps({ audio: { playFile, stop: vi.fn(async () => {}) } });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("start");
    await orc.onSongComplete(100);
    expect(playFile).toHaveBeenCalledOnce();
    await orc.onSongComplete(101);
    expect(playFile).toHaveBeenCalledTimes(2);
  });

  it("keeps successful continuation playable when dialogue writes fail", async () => {
    let playbackId = 0;
    const playFile = vi.fn(async () => ++playbackId);
    const locked = (): Promise<void> => Promise.reject(new Error("locked"));
    const deps = makeDeps({
      audio: { playFile, stop: vi.fn(async () => {}) },
      turnRepo: {
        insertTurn: vi.fn(locked).mockResolvedValueOnce(undefined),
        updateTurn: vi.fn(locked),
      },
    });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("start");
    await orc.onSongComplete(1);
    expect(orc.getState().kind).toBe("playing");
    await orc.onSongComplete(2);
    expect(playFile).toHaveBeenCalledTimes(3);
    expect(orc.getState().kind).toBe("playing");
  });

  it("rejects a model's out-of-pool replay but honors an explicit replay command", async () => {
    const choose = vi.fn(chooseFirst).mockImplementationOnce(chooseFirst).mockResolvedValueOnce({
      song_id: exact.id, rationale: "try repeating", target_profile: "test", needed_shift: "陪着",
      verbal_intent: "repeat",
    } as Awaited<ReturnType<typeof chooseFirst>>);
    const rankCandidates = vi.fn(async (): Promise<RankedCandidate[]> => [
      { track: exact, scene: "exact", score: 1 },
      { track: near, scene: "nearby", score: 0.5 },
    ]);
    const deps = makeDeps({ companion: { choose }, library: { rankCandidates } });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("一直放雨天的歌");
    await orc.onUserInput("换一个");
    expect(deps.audio.playFile).toHaveBeenLastCalledWith("/near.mp3", null);
    await orc.onUserInput("请再来一遍刚才那首");
    expect(deps.audio.playFile).toHaveBeenLastCalledWith("/near.mp3", null);
    expect(choose).toHaveBeenCalledTimes(2);
  });
});

describe("Orchestrator.onUserInput error paths", () => {
  it("does not save a playback start when the audio backend rejects", async () => {
    const record = vi.fn(async () => {});
    const deps = makeDeps({
      playbackHistoryRepo: { record, listSince: async () => [] },
      audio: { playFile: vi.fn(async () => { throw new Error("file missing"); }) },
    });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("start");
    expect(orc.getState().kind).toBe("error");
    expect(record).not.toHaveBeenCalled();
  });

  it("only logs the successful audio start, at its observed start time", async () => {
    let now = 100;
    const record = vi.fn(async () => {});
    const deps = makeDeps({
      clock: () => now,
      playbackHistoryRepo: { record, listSince: async () => [] },
      audio: { playFile: vi.fn(async () => { now = 200; }) },
    });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("start");
    expect(record).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ startedAt: 200, identity: expect.objectContaining({ trackId: "t1" }) }),
    );
  });

  it("emits error when library is empty", async () => {
    const deps = makeDeps({ library: { prefilter: vi.fn(async () => []) } });
    const orc = new Orchestrator(deps as any);
    let last: any = null;
    orc.subscribe((s) => (last = s));
    await orc.onUserInput("hi");
    expect(last.kind).toBe("error");
    expect(last.message).toMatch(/library/i);
  });

  it("emits error when emotion agent throws", async () => {
    const deps = makeDeps({
      emotion: { analyze: vi.fn(async () => { throw new Error("nope"); }) },
    });
    const orc = new Orchestrator(deps as any);
    let last: any = null;
    orc.subscribe((s) => (last = s));
    await orc.onUserInput("hi");
    expect(last.kind).toBe("error");
  });
});

describe("Orchestrator T7: reaction capture", () => {
  it("onSkip folds skip event into current turn", async () => {
    const deps = makeDeps();
    const updateTurn = vi.fn(async () => {});
    deps.turnRepo = { insertTurn: deps.turnRepo.insertTurn, updateTurn } as any;
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("来一首歌");
    // Verify we're in playing state with a currentTurn
    expect(orc.getState().kind).toBe("playing");

    await orc.onSkip();

    // On next input, finalise previous turn — updateTurn should be called
    await orc.onUserInput("再来一首");
    expect(updateTurn).toHaveBeenCalled();
    const updatedTurn = (updateTurn.mock.calls[0] as unknown as [DialogueTurn])[0];
    expect(updatedTurn.user_reaction.behavioral.skipped).toBe(true);
  });

  it("verbal from next input is attributed to previous turn", async () => {
    const deps = makeDeps();
    const updateTurn = vi.fn(async () => {});
    deps.turnRepo = { insertTurn: deps.turnRepo.insertTurn, updateTurn } as any;
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("来一首歌");
    // No skip or complete — just provide verbal via next input
    await orc.onUserInput("这首歌真好听");

    expect(updateTurn).toHaveBeenCalled();
    const updatedTurn = (updateTurn.mock.calls[0] as unknown as [DialogueTurn])[0];
    expect(updatedTurn.user_reaction.verbal).toBeDefined();
    expect(updatedTurn.user_reaction.verbal?.content).toBe("这首歌真好听");
  });

  it("soul dynamic_mood updates after next turn (soulStore.apply called)", async () => {
    const deps = makeDeps();
    const updateTurn = vi.fn(async () => {});
    deps.turnRepo = { insertTurn: deps.turnRepo.insertTurn, updateTurn } as any;
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("来一首歌");
    await orc.onSongComplete();

    // Second input triggers soul.apply with delta
    await orc.onUserInput("好的，再来一首");

    expect(deps.soulStore.apply).toHaveBeenCalled();
    const delta = (deps.soulStore.apply as any).mock.calls[0][0];
    // delta should be a PAD object
    expect(typeof delta.p).toBe("number");
    expect(typeof delta.a).toBe("number");
    expect(typeof delta.d).toBe("number");
  });

  it("onListenProgress accumulates max ms on current turn", async () => {
    const deps = makeDeps();
    const updateTurn = vi.fn(async () => {});
    deps.turnRepo = { insertTurn: deps.turnRepo.insertTurn, updateTurn } as any;
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("来一首歌");
    orc.onListenProgress(5000);
    orc.onListenProgress(12000);
    orc.onListenProgress(8000);

    await orc.onUserInput("继续");

    expect(updateTurn).toHaveBeenCalled();
    const updatedTurn = (updateTurn.mock.calls[0] as unknown as [DialogueTurn])[0];
    expect(updatedTurn.user_reaction.behavioral.listen_duration_ms).toBe(12000);
  });
});

describe("Orchestrator.fulfillProactive", () => {
  const morningIntent = (): import("../proactive/types").ProactiveIntent => ({
    id: "i1",
    createdAt: 1000,
    validUntil: 1000 + 30 * 60_000,
    kind: "morning",
    urgency: 0.5,
    hint: "早上第一次打开",
  });

  it("prefilters + chooses then emits proactive-pending without playing audio", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    const seen: string[] = [];
    orc.subscribe((s) => seen.push(s.kind));

    await orc.fulfillProactive(morningIntent());

    expect(deps.library.prefilter).toHaveBeenCalledOnce();
    expect(deps.companion.choose).toHaveBeenCalledOnce();
    expect(deps.audio.playFile).not.toHaveBeenCalled();
    expect(seen).toEqual(["proactive-pending"]);
    const state = orc.getState();
    expect(state.kind).toBe("proactive-pending");
    if (state.kind === "proactive-pending") {
      expect(state.song.id).toBe("t1");
      expect(state.rationale).toBe("y");
      expect(state.intent.kind).toBe("morning");
    }
  });

  it("no-ops when library is empty", async () => {
    const deps = makeDeps();
    (deps.library as any).prefilter = vi.fn(async () => []);
    const orc = new Orchestrator(deps as any);

    await orc.fulfillProactive(morningIntent());

    expect(deps.companion.choose).not.toHaveBeenCalled();
    expect(orc.getState().kind).toBe("idle");
  });

  it("no-ops when already playing", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("来首歌");
    expect(orc.getState().kind).toBe("playing");
    deps.library.prefilter.mockClear();
    deps.companion.choose.mockClear();

    await orc.fulfillProactive(morningIntent());

    expect(deps.library.prefilter).not.toHaveBeenCalled();
    expect(deps.companion.choose).not.toHaveBeenCalled();
    expect(orc.getState().kind).toBe("playing");
  });
});

describe("Orchestrator T2: proactive-pending state", () => {
  it("startProactiveIntent emits proactive-pending WITHOUT playing audio", () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    const seen: string[] = [];
    orc.subscribe((s) => seen.push(s.kind));

    const track: import("../types").LibraryTrack = {
      id: "t1",
      path: "/x.mp3",
      origin: "local",
      added_at: 0,
      title: "T1",
    };
    const intent: import("../proactive/types").ProactiveIntent = {
      id: "i1",
      createdAt: 1000,
      validUntil: 1000 + 30 * 60_000,
      kind: "morning",
      urgency: 0.5,
      hint: "早上第一次打开",
    };

    orc.startProactiveIntent(intent, track, "morning greeting");

    expect(seen).toEqual(["proactive-pending"]);
    expect(deps.audio.playFile).not.toHaveBeenCalled();

    const state = orc.getState();
    expect(state.kind).toBe("proactive-pending");
    if (state.kind === "proactive-pending") {
      expect(state.intent).toBe(intent);
      expect(state.song).toBe(track);
      expect(state.rationale).toBe("morning greeting");
    }
  });

  it("onUserInput after proactive-pending commits the pending turn then processes utterance", async () => {
    const deps = makeDeps();
    const updateTurn = vi.fn(async () => {});
    deps.turnRepo = { insertTurn: deps.turnRepo.insertTurn, updateTurn } as any;
    const orc = new Orchestrator(deps as any);

    const track: import("../types").LibraryTrack = {
      id: "t1",
      path: "/x.mp3",
      origin: "local",
      added_at: 0,
      title: "T1",
    };
    const intent: import("../proactive/types").ProactiveIntent = {
      id: "i1",
      createdAt: 1000,
      validUntil: 1000 + 30 * 60_000,
      kind: "morning",
      urgency: 0.5,
      hint: "早上第一次打开",
    };

    orc.startProactiveIntent(intent, track, "morning greeting");
    expect(orc.getState().kind).toBe("proactive-pending");

    await orc.onUserInput("好的");

    // Should have inserted the proactive-pending turn + the new user turn
    expect(deps.turnRepo.insertTurn).toHaveBeenCalledTimes(2);
    // First call: the proactive-pending turn with modality "proactive-open"
    const firstTurn = (deps.turnRepo.insertTurn.mock.calls[0] as unknown[])[0] as import("../types").DialogueTurn;
    expect(firstTurn.user_utterance.modality).toBe("proactive-open");
    expect(firstTurn.agent_response.song_id).toBe("t1");

    // Should end in playing state
    expect(orc.getState().kind).toBe("playing");
    // Audio should have been called once (for the new utterance turn)
    expect(deps.audio.playFile).toHaveBeenCalledOnce();
  });

  it("onUserInput from idle state (no proactive-pending) still works normally", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    const seen: string[] = [];
    orc.subscribe((s) => seen.push(s.kind));

    await orc.onUserInput("来首歌");
    expect(seen).toEqual(["thinking", "playing"]);
    expect(deps.turnRepo.insertTurn).toHaveBeenCalledOnce();
    expect(deps.audio.playFile).toHaveBeenCalledOnce();
  });

  it("onUserInput after proactive-pending calls setBreathing(false) to stop animation", async () => {
    const deps = makeDeps();
    const updateTurn = vi.fn(async () => {});
    deps.turnRepo = { insertTurn: deps.turnRepo.insertTurn, updateTurn } as any;
    const orc = new Orchestrator(deps as any);

    const track: import("../types").LibraryTrack = {
      id: "t1",
      path: "/x.mp3",
      origin: "local",
      added_at: 0,
      title: "T1",
    };
    const intent: import("../proactive/types").ProactiveIntent = {
      id: "i1",
      createdAt: 1000,
      validUntil: 1000 + 30 * 60_000,
      kind: "morning",
      urgency: 0.5,
      hint: "早上第一次打开",
    };

    orc.startProactiveIntent(intent, track, "morning greeting");
    await orc.onUserInput("好的");

    expect(setBreathing).toHaveBeenCalledWith(false);
  });

  it("onUserInput from idle does NOT call setBreathing", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("来首歌");

    expect(setBreathing).not.toHaveBeenCalled();
  });
});

describe("Orchestrator T8: emotion prediction channel (auto-advance)", () => {
  it("uses predicted_pad when elapsed_min is in [3, horizon_min]", async () => {
    // Turn timestamp = 1730_000_000_000; clock for autoAdvance = timestamp + 10 min
    const turnTs = 1730_000_000_000;
    const advanceTs = turnTs + 10 * 60_000; // 10 min later → within horizon 30
    let now = turnTs;
    const clockFn = () => now;

    const emotionWithPrediction: CurrentEmotion = {
      pad: { p: 0.1, a: 0.2, d: 0.0 },
      labels: ["平静"],
      confidence: 0.8,
      source: "emotion-agent-inferred",
      predicted_trajectory: { horizon_min: 30, predicted_pad: { p: -0.7, a: -0.8, d: -0.2 } },
    };
    const deps = makeDeps({
      clock: clockFn,
      emotion: { analyze: vi.fn(async () => emotionWithPrediction) },
    });
    const updateTurn = vi.fn(async () => {});
    deps.turnRepo = { insertTurn: deps.turnRepo.insertTurn, updateTurn } as any;
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("我准备去睡觉了");
    // Now trigger auto-advance (song complete)
    now = advanceTs;
    await orc.onSongComplete();

    // The second insertTurn call (auto-advance turn) should use predicted_pad
    expect(deps.turnRepo.insertTurn).toHaveBeenCalledTimes(2);
    const autoTurn = (deps.turnRepo.insertTurn.mock.calls[1] as unknown[])[0] as DialogueTurn;
    expect(autoTurn.current_emotion.pad).toEqual({ p: -0.7, a: -0.8, d: -0.2 });
    // predicted_trajectory should NOT be carried forward
    expect(autoTurn.current_emotion.predicted_trajectory).toBeUndefined();
  });

  it("falls back to endedEmotion.pad when elapsed_min < 3", async () => {
    const turnTs = 1730_000_000_000;
    const advanceTs = turnTs + 1 * 60_000; // only 1 min — below window
    let now = turnTs;
    const clockFn = () => now;

    const emotionWithPrediction: CurrentEmotion = {
      pad: { p: 0.1, a: 0.2, d: 0.0 },
      labels: ["平静"],
      confidence: 0.8,
      source: "emotion-agent-inferred",
      predicted_trajectory: { horizon_min: 30, predicted_pad: { p: -0.7, a: -0.8, d: -0.2 } },
    };
    const deps = makeDeps({
      clock: clockFn,
      emotion: { analyze: vi.fn(async () => emotionWithPrediction) },
    });
    const updateTurn = vi.fn(async () => {});
    deps.turnRepo = { insertTurn: deps.turnRepo.insertTurn, updateTurn } as any;
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("准备睡觉");
    now = advanceTs;
    await orc.onSongComplete();

    const autoTurn = (deps.turnRepo.insertTurn.mock.calls[1] as unknown[])[0] as DialogueTurn;
    // Should use original pad, not predicted_pad
    expect(autoTurn.current_emotion.pad).toEqual({ p: 0.1, a: 0.2, d: 0.0 });
  });

  it("auto-advance without predicted_trajectory uses endedEmotion verbatim", async () => {
    const deps = makeDeps();
    const updateTurn = vi.fn(async () => {});
    deps.turnRepo = { insertTurn: deps.turnRepo.insertTurn, updateTurn } as any;
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("随便来首歌");
    await orc.onSongComplete();

    expect(deps.turnRepo.insertTurn).toHaveBeenCalledTimes(2);
    const autoTurn = (deps.turnRepo.insertTurn.mock.calls[1] as unknown[])[0] as DialogueTurn;
    // Default mock emotion pad
    expect(autoTurn.current_emotion.pad).toEqual({ p: -0.3, a: -0.2, d: 0 });
    expect(autoTurn.current_emotion.predicted_trajectory).toBeUndefined();
  });

  // Regression: without a session queue the same emotion + same pseudoTarget
  // yields the same top-ranked song every time. Auto-advance must walk to the
  // next song in the ranked list.
  it("auto-advance does not replay the song that just finished", async () => {
    const t1: LibraryTrack = { id: "t1", path: "/a.mp3", origin: "local", added_at: 0, title: "T1" };
    const t2: LibraryTrack = { id: "t2", path: "/b.mp3", origin: "local", added_at: 0, title: "T2" };
    const prefilter = vi.fn(
      async (
        _target: unknown,
        _pad: unknown,
        _limit: unknown,
        exclude?: ReadonlySet<string>,
      ) => {
        const all = [t1, t2];
        return exclude ? all.filter((t) => !exclude.has(t.id)) : all;
      },
    );
    const choose = vi.fn(async (input: { candidates: LibraryTrack[] }) => ({
      song_id: input.candidates[0].id,
      target_profile: "x",
      rationale: "y",
      needed_shift: "接住" as const,
    }));
    const deps = makeDeps({
      library: { prefilter },
      companion: { choose },
    });
    const orc = new Orchestrator(deps as any);

    // First turn → t1 (first candidate)
    await orc.onUserInput("start");
    expect(deps.audio.playFile).toHaveBeenLastCalledWith("/a.mp3", null);

    // Song completes → auto-advance walks to the next ranked song
    await orc.onSongComplete();

    const secondCall = prefilter.mock.calls[1] as unknown[];
    expect(secondCall[5]).toBe("intent-emotion");
    expect(deps.audio.playFile).toHaveBeenLastCalledWith("/b.mp3", null);
  });

  // Regression: re-picking the current #1 after each song oscillates inside
  // the top of the list. The session queue plays further down before anyone
  // returns.
  it("auto-advance keeps walking the ranked list", async () => {
    const t1: LibraryTrack = { id: "t1", path: "/a.mp3", origin: "local", added_at: 0, title: "T1" };
    const t2: LibraryTrack = { id: "t2", path: "/b.mp3", origin: "local", added_at: 0, title: "T2" };
    const t3: LibraryTrack = { id: "t3", path: "/c.mp3", origin: "local", added_at: 0, title: "T3" };
    const prefilter = vi.fn(
      async (
        _target: unknown,
        _pad: unknown,
        _limit: unknown,
        exclude?: ReadonlySet<string>,
      ) => {
        const all = [t1, t2, t3];
        return exclude ? all.filter((t) => !exclude.has(t.id)) : all;
      },
    );
    // Companion always picks the first candidate — deterministic on purpose,
    // so without exclusion we would loop on t1.
    const choose = vi.fn(async (input: { candidates: LibraryTrack[] }) => ({
      song_id: input.candidates[0].id,
      target_profile: "x",
      rationale: "y",
      needed_shift: "接住" as const,
    }));
    const deps = makeDeps({
      library: { prefilter },
      companion: { choose },
    });
    const orc = new Orchestrator(deps as any);

    // Turn 1 → t1
    await orc.onUserInput("start");
    expect(deps.audio.playFile).toHaveBeenLastCalledWith("/a.mp3", null);

    // Complete → auto-advance excludes {t1}, picks t2
    await orc.onSongComplete();
    expect(deps.audio.playFile).toHaveBeenLastCalledWith("/b.mp3", null);

    // Complete again → still walking, so t3, not back to t1
    await orc.onSongComplete();
    expect(deps.audio.playFile).toHaveBeenLastCalledWith("/c.mp3", null);
  });

  it("plays 30 different recordings in an hour when the catalog has enough tracks", async () => {
    let now = 60_000_000;
    const tracks: LibraryTrack[] = Array.from({ length: 30 }, (_, i) => ({
      id: `t${i}`,
      path: `/${i}.mp3`,
      origin: "local",
      added_at: 0,
      title: `T${i}`,
    }));
    const prefilter = vi.fn(async () => tracks);
    const choose = vi.fn(async () => ({
      song_id: "t0",
      target_profile: "x",
      rationale: "y",
      needed_shift: "接住" as const,
    }));
    const deps = makeDeps({
      clock: () => now,
      library: { prefilter },
      companion: { choose },
    });
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("start");
    expect(deps.audio.playFile).toHaveBeenLastCalledWith("/0.mp3", null);

    const advanced: string[] = [];
    for (let n = 0; n < 29; n++) {
      now += 2 * 60_000;
      await orc.onSongComplete();
      const path = (deps.audio.playFile as any).mock.calls.at(-1)[0] as string;
      advanced.push(path);
    }

    expect(new Set(advanced).size).toBe(29);
    expect(advanced[0]).toBe("/1.mp3");
    expect(advanced[28]).toBe("/29.mp3");
    expect(advanced).not.toContain("/0.mp3");
    expect(choose).toHaveBeenCalledOnce();

    const autoCall = prefilter.mock.calls[1] as unknown[];
    expect(autoCall[2]).toBeGreaterThanOrEqual(30);
    expect(autoCall[5]).toBe("intent-emotion");
  });

  it("replays the oldest song only after the rest of the pool has played", async () => {
    const tracks: LibraryTrack[] = [
      { id: "t0", path: "/0.mp3", origin: "local", added_at: 0, title: "T0" },
      { id: "t1", path: "/1.mp3", origin: "local", added_at: 0, title: "T1" },
      { id: "t2", path: "/2.mp3", origin: "local", added_at: 0, title: "T2" },
    ];
    const prefilter = vi.fn(async () => tracks);
    const choose = vi.fn(async () => ({
      song_id: "t0",
      target_profile: "x",
      rationale: "y",
      needed_shift: "接住" as const,
    }));
    const deps = makeDeps({
      library: { prefilter },
      companion: { choose },
    });
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("start");
    await orc.onSongComplete();
    await orc.onSongComplete();
    await orc.onSongComplete();

    const paths = (deps.audio.playFile as any).mock.calls.map((c: unknown[]) => c[0]);
    expect(paths).toEqual(["/0.mp3", "/1.mp3", "/2.mp3", "/0.mp3"]);
  });

  it("ranks the next song while the current one is still playing", async () => {
    const tracks: LibraryTrack[] = [
      { id: "t0", path: "/0.mp3", origin: "local", added_at: 0, title: "T0" },
      { id: "t1", path: "/1.mp3", origin: "local", added_at: 0, title: "T1" },
    ];
    let rankStarted = false;
    const prefilter = vi.fn(async (...args: unknown[]) => {
      if (args[5] === "intent-emotion") rankStarted = true;
      return tracks;
    });
    const choose = vi.fn(async () => ({
      song_id: "t0",
      target_profile: "x",
      rationale: "y",
      needed_shift: "接住" as const,
    }));
    const deps = makeDeps({ library: { prefilter }, companion: { choose } });
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("start");

    expect(deps.audio.playFile).toHaveBeenCalledOnce();
    expect(rankStarted).toBe(true);
  });

  it("starts the prepared next song before saving the finished turn", async () => {
    const tracks: LibraryTrack[] = [
      { id: "t0", path: "/0.mp3", origin: "local", added_at: 0, title: "T0" },
      { id: "t1", path: "/1.mp3", origin: "local", added_at: 0, title: "T1" },
    ];
    const marks: string[] = [];
    const prefilter = vi.fn(async () => tracks);
    const choose = vi.fn(async () => ({
      song_id: "t0",
      target_profile: "x",
      rationale: "y",
      needed_shift: "接住" as const,
    }));
    const deps = makeDeps({
      library: { prefilter },
      companion: { choose },
      audio: {
        playFile: vi.fn(async (path: string) => {
          marks.push(`play:${path}`);
        }),
        stop: vi.fn(async () => {}),
      },
    });
    const updateTurn = vi.fn(async () => {
      marks.push("finalize");
    });
    deps.turnRepo = { insertTurn: deps.turnRepo.insertTurn, updateTurn } as any;
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("start");
    await orc.onSongComplete();

    expect(marks).toEqual(["play:/0.mp3", "play:/1.mp3", "finalize"]);
    expect(updateTurn).toHaveBeenCalledOnce();
  });
});

describe("Orchestrator T6: salient moment wiring", () => {
  it("significant turn triggers repo insert + memory.md append", async () => {
    const salientModule = await import("../moments/salient");
    const fakeMoment = {
      timestampISO: "2026-07-07T02:30:00.000Z",
      songTitle: "《T1》",
      narrative: "《T1》完整听完，沉默正向。",
      tags: ["#时段:深夜"],
    };
    const detectSpy = vi.spyOn(salientModule, "detectSalientMoment").mockReturnValue(fakeMoment);

    const deps = makeDeps();
    const updateTurn = vi.fn(async () => {});
    deps.turnRepo = { insertTurn: deps.turnRepo.insertTurn, updateTurn } as any;
    const orc = new Orchestrator(deps as any);

    // First input: establish a playing turn + current song
    await orc.onUserInput("来一首歌");
    // Second input: finalises previous turn → detectSalientMoment returns fakeMoment
    await orc.onUserInput("继续");

    expect(vi.mocked(sharedMemoryRepo.insertSharedMemory)).toHaveBeenCalledOnce();
    expect(vi.mocked(sharedMemoryRepo.insertSharedMemory)).toHaveBeenCalledWith(fakeMoment);
    expect(vi.mocked(appendSalientMod.appendSalientMomentToMemoryMd)).toHaveBeenCalledOnce();
    expect(vi.mocked(appendSalientMod.appendSalientMomentToMemoryMd)).toHaveBeenCalledWith(fakeMoment);

    detectSpy.mockRestore();
  });

  it("non-significant turn does NOT call repo insert or memory.md append", async () => {
    const salientModule = await import("../moments/salient");
    const detectSpy = vi.spyOn(salientModule, "detectSalientMoment").mockReturnValue(null);

    const deps = makeDeps();
    const updateTurn = vi.fn(async () => {});
    deps.turnRepo = { insertTurn: deps.turnRepo.insertTurn, updateTurn } as any;
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("来一首歌");
    await orc.onUserInput("继续");

    expect(vi.mocked(sharedMemoryRepo.insertSharedMemory)).not.toHaveBeenCalled();
    expect(vi.mocked(appendSalientMod.appendSalientMomentToMemoryMd)).not.toHaveBeenCalled();

    detectSpy.mockRestore();
  });
});

describe("Orchestrator Sprint 4: perception bias blending", () => {
  it("without setPerceptionBias, companion.choose receives emotion.pad verbatim", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("hi");
    const chooseArg = (deps.companion.choose as any).mock.calls[0][0];
    expect(chooseArg.currentEmotion.pad).toEqual({ p: -0.3, a: -0.2, d: 0 });
  });

  it("setPerceptionBias(bias) blends pad_bias * confidence into next onUserInput", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    orc.setPerceptionBias({
      pad_bias: { p: 0.4, a: -0.2, d: 0.1 },
      confidence: 0.5,
      reason: "test",
    });
    await orc.onUserInput("hi");
    const chooseArg = (deps.companion.choose as any).mock.calls[0][0];
    // Base pad = -0.3, -0.2, 0; bias scaled = 0.2, -0.1, 0.05
    expect(chooseArg.currentEmotion.pad.p).toBeCloseTo(-0.1, 5);
    expect(chooseArg.currentEmotion.pad.a).toBeCloseTo(-0.3, 5);
    expect(chooseArg.currentEmotion.pad.d).toBeCloseTo(0.05, 5);
  });

  it("blended pad is clamped to [-1, 1]", async () => {
    const deps = makeDeps({
      emotion: {
        analyze: vi.fn(async () => ({
          pad: { p: 0.9, a: 0.9, d: -0.9 },
          labels: [],
          confidence: 0.5,
          source: "emotion-agent-inferred",
        }) as CurrentEmotion),
      },
    });
    const orc = new Orchestrator(deps as any);
    orc.setPerceptionBias({
      pad_bias: { p: 1, a: 1, d: -1 },
      confidence: 1,
      reason: "extreme",
    });
    await orc.onUserInput("hi");
    const chooseArg = (deps.companion.choose as any).mock.calls[0][0];
    expect(chooseArg.currentEmotion.pad.p).toBe(1);
    expect(chooseArg.currentEmotion.pad.a).toBe(1);
    expect(chooseArg.currentEmotion.pad.d).toBe(-1);
  });

  it("setPerceptionBias(null) clears an earlier bias", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    orc.setPerceptionBias({
      pad_bias: { p: 0.4, a: 0, d: 0 },
      confidence: 0.5,
      reason: "x",
    });
    orc.setPerceptionBias(null);
    await orc.onUserInput("hi");
    const chooseArg = (deps.companion.choose as any).mock.calls[0][0];
    expect(chooseArg.currentEmotion.pad).toEqual({ p: -0.3, a: -0.2, d: 0 });
  });

  it("emits input_submit / skip / complete on optional eventBus", async () => {
    const emitted: any[] = [];
    const eventBus = { emit: (e: any) => emitted.push(e) };
    const deps = makeDeps({ eventBus });
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("hello world");
    await orc.onSkip();
    // Reset state for a fresh song we can complete
    await orc.onUserInput("more");
    await orc.onSongComplete();

    const kinds = emitted.map((e) => e.kind);
    expect(kinds).toContain("input_submit");
    expect(kinds).toContain("skip");
    expect(kinds).toContain("complete");

    const inputEv = emitted.find((e) => e.kind === "input_submit");
    expect(inputEv.charCount).toBe("hello world".length);
  });
});

describe("Orchestrator Sprint 15: perception signals for CompanionAgent", () => {
  it("companion.choose receives default signals when setPerceptionSignals not called", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("hi");
    const chooseArg = (deps.companion.choose as any).mock.calls[0][0];
    expect(chooseArg.skipRatio).toBe(0);
    expect(chooseArg.isBlurred).toBe(false);
    expect(chooseArg.inputHesitation).toBe("none");
  });

  it("setPerceptionSignals is passed to companion.choose on next onUserInput", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    orc.setPerceptionSignals({
      skipRatio: 0.7,
      isBlurred: true,
      inputHesitation: "many",
    });
    await orc.onUserInput("hi");
    const chooseArg = (deps.companion.choose as any).mock.calls[0][0];
    expect(chooseArg.skipRatio).toBe(0.7);
    expect(chooseArg.isBlurred).toBe(true);
    expect(chooseArg.inputHesitation).toBe("many");
  });

  it("emotionTimelineSummary is omitted when memory context has no timeline", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("hi");
    const chooseArg = (deps.companion.choose as any).mock.calls[0][0];
    expect(chooseArg.emotionTimelineSummary).toBeUndefined();
  });
});

describe("Orchestrator Sprint 17: shift feedback persistence", () => {
  it("does nothing when shiftFeedbackRepo is not provided", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("hi");
    // No repo, so nothing to assert on. Just ensure onSkip doesn't throw.
    await expect(orc.onSkip()).resolves.toBeUndefined();
  });

  it("writes a skip feedback record when onSkip is called after onUserInput", async () => {
    const insertMock: any = vi.fn(async (_: unknown) => {});
    const deps = makeDeps({ shiftFeedbackRepo: { insert: insertMock } });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("hi");
    await orc.onSkip();
    expect(insertMock).toHaveBeenCalledOnce();
    const record = insertMock.mock.calls[0][0];
    expect(record.userAction).toBe("skip");
    expect(record.recommendedShift).toBeTruthy();
    expect(record.padAtTime).toBeDefined();
    expect(record.turnId).toBeTruthy();
  });

  it("writes a complete feedback record when onSongComplete is called", async () => {
    const insertMock: any = vi.fn(async (_: unknown) => {});
    const deps = makeDeps({ shiftFeedbackRepo: { insert: insertMock } });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("hi");
    await orc.onSongComplete();
    expect(insertMock).toHaveBeenCalled();
    const record = insertMock.mock.calls[0][0];
    expect(record.userAction).toBe("complete");
  });

  it("swallows repo errors so playback flow is not broken", async () => {
    const insertMock = vi.fn(async () => {
      throw new Error("db down");
    });
    const deps = makeDeps({ shiftFeedbackRepo: { insert: insertMock } });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("hi");
    await expect(orc.onSkip()).resolves.toBeUndefined();
  });
});

describe("Orchestrator Sprint 19: libraryFeatures for CompanionAgent", () => {
  it("passes candidateFeatures to companion.choose when libraryFeaturesRepo is provided", async () => {
    const featuresMap = new Map([
      ["t1", { track_id: "t1", bpm: 120, energy: 0.5, valence: 0.4 }],
    ]);
    const getBatchMock: any = vi.fn(async (_: string[]) => featuresMap);
    const deps = makeDeps({ libraryFeaturesRepo: { getBatch: getBatchMock } });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("hi");
    expect(getBatchMock).toHaveBeenCalledOnce();
    const chooseArg = (deps.companion.choose as any).mock.calls[0][0];
    expect(chooseArg.candidateFeatures).toBe(featuresMap);
  });

  it("passes candidateFeatures=undefined when libraryFeaturesRepo is not provided", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("hi");
    const chooseArg = (deps.companion.choose as any).mock.calls[0][0];
    expect(chooseArg.candidateFeatures).toBeUndefined();
  });

  it("swallows getBatch errors and proceeds without features", async () => {
    const getBatchMock: any = vi.fn(async () => {
      throw new Error("db down");
    });
    const deps = makeDeps({ libraryFeaturesRepo: { getBatch: getBatchMock } });
    const orc = new Orchestrator(deps as any);
    await expect(orc.onUserInput("hi")).resolves.toBeUndefined();
    const chooseArg = (deps.companion.choose as any).mock.calls[0][0];
    expect(chooseArg.candidateFeatures).toBeUndefined();
  });
});

describe("Orchestrator ActiveIntent (sticky listening intent)", () => {
  it("persists sticky Cantonese intent and appends it to auto-advance pseudoTarget", async () => {
    const save = vi.fn(async () => {});
    const load = vi.fn(async () => null);
    const clear = vi.fn(async () => {});
    const prefilter = vi.fn(async () => [
      { id: "t1", path: "/x.mp3", origin: "local", added_at: 0, title: "T1" },
    ]);
    const deps = makeDeps({
      library: { prefilter },
      activeIntentRepo: { load, save, clear },
      companion: {
        choose: vi.fn(async () => ({
          song_id: "t1",
          target_profile: "粤语",
          rationale: "y",
          needed_shift: "接住" as const,
        })),
      },
    });
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("一直播放粤语歌曲");
    expect(save).toHaveBeenCalledOnce();
    expect(orc.getActiveIntent()?.constraints.languages).toEqual(["yue"]);
    expect(orc.getActiveIntent()?.persistence).toBe("sticky");

    // First prefilter target should include the utterance
    expect(String((prefilter.mock.calls[0] as unknown[])[0])).toContain("粤语");

    await orc.onSongComplete();
    // Auto-advance ranks by intent + emotion and still carries the sticky text
    const autoCall = prefilter.mock.calls[1] as unknown[];
    expect(String(autoCall[0])).toContain("一直播放粤语歌曲");
    expect((autoCall[4] as { constraints: { languages: string[] } }).constraints.languages).toEqual(["yue"]);
    expect(autoCall[5]).toBe("intent-emotion");
    expect(deps.companion.choose).toHaveBeenCalledOnce();
  });

  it("clears sticky intent on cancel phrases", async () => {
    const save = vi.fn(async () => {});
    const clear = vi.fn(async () => {});
    const deps = makeDeps({
      activeIntentRepo: {
        load: vi.fn(async () => ({
          rawText: "一直播放粤语歌曲",
          constraints: { languages: ["yue"] },
          persistence: "sticky",
          source: "user-explicit",
          createdAt: 1,
          turnId: "old",
        })),
        save,
        clear,
      },
    });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("别放粤语了，随便来点");
    expect(clear).toHaveBeenCalled();
    expect(orc.getActiveIntent()).toBeNull();
  });

  // Regression: with only one annotated Cantonese track, the old hard-filter
  // threshold (≥3) left Mandarin in the session queue — so「一直播放粤语」
  // played Yue once, then drifted on auto-advance.
  it("auto-advance stays on sticky language when only one annotated match exists", async () => {
    const { LibraryAgent } = await import("../agents/LibraryAgent");
    const yue: LibraryTrack = { id: "y1", path: "/yue.mp3", origin: "local", added_at: 0, title: "富士山下", artist: "陈奕迅" };
    const cmn: LibraryTrack = { id: "m1", path: "/cmn.mp3", origin: "local", added_at: 0, title: "晴天", artist: "周杰伦" };
    const library = new LibraryAgent({
      repo: { listAll: async () => [yue, cmn] },
      profiles: {
        getBatch: async () =>
          new Map([
            ["y1", { track_id: "y1", language: "yue" as const, genres: [], mood: [], scenes: [], era: null, vocal: "male" as const, energy_check: "mid" as const, one_liner: "", annotated_at: 0, model: "dj-v1" }],
            ["m1", { track_id: "m1", language: "cmn" as const, genres: [], mood: [], scenes: [], era: null, vocal: "male" as const, energy_check: "mid" as const, one_liner: "", annotated_at: 0, model: "dj-v1" }],
          ]),
      },
      features: { getBatch: async () => new Map() },
      lyrics: { getBatch: async () => new Map() },
      makeProvider: async () => null,
    });
    const deps = makeDeps({
      library,
      activeIntentRepo: { load: vi.fn(async () => null), save: vi.fn(async () => {}), clear: vi.fn(async () => {}) },
      companion: {
        choose: vi.fn(async (input: { candidates: LibraryTrack[] }) => ({
          song_id: input.candidates[0].id,
          target_profile: "粤语",
          rationale: "y",
          needed_shift: "接住" as const,
        })),
      },
    });
    const orc = new Orchestrator(deps as any);

    await orc.onUserInput("一直播放粤语音乐");
    expect(deps.audio.playFile).toHaveBeenLastCalledWith("/yue.mp3", null);

    await orc.onSongComplete();
    // Only one Yue track — sticky language must replay it, not drift to Mandarin.
    expect(deps.audio.playFile).toHaveBeenLastCalledWith("/yue.mp3", null);
  });

  it("stores target_profile on DialogueTurn.agent_response", async () => {
    const deps = makeDeps();
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("hi");
    const turn = (deps.turnRepo.insertTurn.mock.calls[0] as unknown[])[0] as DialogueTurn;
    expect(turn.agent_response.target_profile).toBe("x");
  });
});

describe("local playback and asynchronous notes", () => {
  function setup(explain: (input: unknown) => Promise<string>, available = true) {
    const songs = ["a", "b", "c"].map(id => ({
      id, origin: "local" as const, path: "/" + id + ".mp3", added_at: 0, title: id,
    }));
    const rankLocalCandidates = vi.fn(async () => songs.map((track, index) =>
      ({ track, scene: "unrestricted", score: 1 - index * 0.3 })));
    const setRationale = vi.fn(async () => {});
    const companion = { choose: vi.fn(), explain: vi.fn(explain) };
    const deps = makeDeps({
      modelAvailable: available,
      library: { rankLocalCandidates, rankCandidates: vi.fn() },
      companion,
      turnRepo: { insertTurn: vi.fn(async () => {}), setRationale },
    });
    const orc = new Orchestrator(deps as any);
    return { deps: { ...deps, companion }, orc, setRationale };
  }

  it("starts audio before explanation, then updates just the active note", async () => {
    let finish!: (text: string) => void;
    const note = new Promise<string>(resolve => { finish = resolve; });
    const { deps, orc, setRationale } = setup(() => note);
    await orc.onUserInput("有点累");
    expect(orc.getState().kind).toBe("playing");
    expect(deps.audio.playFile).toHaveBeenCalledOnce();
    expect(deps.emotion.analyze).not.toHaveBeenCalled();
    expect(deps.companion.choose).not.toHaveBeenCalled();
    expect(deps.library.rankCandidates).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(deps.companion.explain).toHaveBeenCalledOnce());
    expect(deps.audio.playFile.mock.invocationCallOrder[0]).toBeLessThan(deps.companion.explain.mock.invocationCallOrder[0]);
    const before = orc.getState();
    if (before.kind !== "playing") throw new Error("not playing");
    finish("放慢一点。");
    await vi.waitFor(() => expect(setRationale).toHaveBeenCalledWith(before.turn.id, "放慢一点。"));
    expect(orc.getState()).toMatchObject({ kind: "playing", turn: { agent_response: { rationale: "放慢一点。" } } });
    expect(deps.audio.playFile).toHaveBeenCalledOnce();
  });

  it.each(["skip", "complete", "next"])("discards late notes after %s", async action => {
    let finish!: (text: string) => void;
    const note = new Promise<string>(resolve => { finish = resolve; });
    let count = 0;
    const { deps, orc, setRationale } = setup(async () => ++count === 1 ? note : "");
    await orc.onUserInput("来首歌");
    await vi.waitFor(() => expect(count).toBe(1));
    if (action === "skip") await orc.onSkip();
    if (action === "complete") await orc.onSongComplete();
    if (action === "next") await orc.onUserInput("换一首");
    finish("不该出现");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(setRationale).not.toHaveBeenCalled();
    expect(JSON.stringify(orc.getState())).not.toContain("不该出现");
    if (action === "complete") {
      expect(deps.audio.playFile).toHaveBeenCalledTimes(2);
      expect(count).toBe(1);
      expect(deps.library.rankCandidates).not.toHaveBeenCalled();
    }
  });

  it.each([true, false])("keeps playing without a successful model, configured=%s", async available => {
    const { deps, orc, setRationale } = setup(async () => { throw new Error("offline"); }, available);
    await orc.onUserInput("放首歌");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deps.companion.explain).toHaveBeenCalledTimes(available ? 1 : 0);
    expect(orc.getState().kind).toBe("playing");
    expect(setRationale).not.toHaveBeenCalled();
    await orc.onUserInput("再来一遍");
    expect(deps.audio.playFile.mock.calls[1]).toEqual(deps.audio.playFile.mock.calls[0]);
    expect(deps.companion.explain).toHaveBeenCalledTimes(available ? 1 : 0);
  });
});

describe("rendered listening time in the playback lifecycle", () => {
  it("records one actual start per turn, counts a user switch and ignores stale or duplicate ends", async () => {
    const save = vi.fn(async (_row: ListeningSnapshot) => {});
    let id = 0;
    let ms = 0;
    const meter = new ListeningMeter(async () => ({ id, ms }), save);
    const feedback = vi.fn(async () => {});
    const updateTurn = vi.fn(async (_t: DialogueTurn) => {});
    const deps = makeDeps({
      audio: { playFile: vi.fn(async () => ++id), stop: vi.fn(async () => {}) },
      turnRepo: { insertTurn: vi.fn(async () => {}), updateTurn }, meter, shiftFeedbackRepo: { insert: feedback },
    });
    const orc = new Orchestrator(deps as any);
    await orc.onUserInput("播放《T1》");
    ms = 15000;
    await orc.checkpointListening();
    ms = 25000;
    await orc.onUserInput("换一首");
    expect(feedback).toHaveBeenCalledWith(expect.objectContaining({ userAction: "skip", timeToActionMs: 25000 }));
    expect(updateTurn.mock.calls[0][0].user_reaction.behavioral).toMatchObject({
      listen_duration_ms: 25000, skipped: true, completed: false,
    });
    await orc.onSongComplete(1);
    ms = 12345;
    await Promise.all([orc.onSongComplete(2), orc.onSongComplete(2)]);
    expect(id).toBe(3);
    expect(updateTurn.mock.calls[1][0].user_reaction.behavioral).toMatchObject({
      listen_duration_ms: 12345, completed: true, skipped: false,
    });
    await orc.onUserInput("再来一遍");
    await vi.waitFor(() => expect(save.mock.calls[save.mock.calls.length - 1]?.[0].source).toBe("replay"));
    const starts = save.mock.calls.map(([r]) => r).filter(r => r.listenedMs === 0 && !r.reason);
    expect(starts.map(row => row.source)).toEqual(["named", "request", "continuation", "replay"]);
    expect(starts[2].sessionId).toBe(starts[1].turnId);
    expect(new Set(starts.map(row => row.turnId)).size).toBe(4);
  });

  it.each([["好的", "accepted", "offered"], ["换一首", "request", "t1"]])(
    "separates a reply of %s from an unplayed offer", async (text, source, track) => {
      const save = vi.fn(async (_row: ListeningSnapshot) => {});
      const meter = new ListeningMeter(async () => null, save);
      const deps = makeDeps({ meter, audio: { playFile: async () => 1, stop: vi.fn() } });
      const orc = new Orchestrator(deps as any);
      orc.startProactiveIntent({ kind: "morning" } as any,
        { id: "offered", origin: "local", path: "/offer.mp3", added_at: 0 }, "morning");
      await orc.onUserInput(text);
      expect(save).toHaveBeenCalledOnce();
      expect(save.mock.calls[0][0].source).toBe(source);
      expect(orc.getState()).toMatchObject({ kind: "playing", song: { id: track } });
    },
  );

  it("does not let a delayed skip checkpoint stop a newer song", async () => {
    let release!: (progress: { id: number; ms: number }) => void;
    const pending = new Promise<{ id: number; ms: number }>(resolve => { release = resolve; });
    const save = vi.fn(async (_row: ListeningSnapshot) => {});
    const meter = new ListeningMeter(() => pending, save);
    let id = 0;
    const audio = { playFile: async () => ++id, stop: vi.fn(async () => {}) };
    const orc = new Orchestrator(makeDeps({ audio, meter }) as any);
    await orc.onUserInput("来一首");
    const oldSkip = orc.onSkip();
    await orc.onUserInput("下一首");
    expect(id).toBe(2);
    release({ id: 1, ms: 6000 });
    await oldSkip;
    await vi.waitFor(() => expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ listenedMs: 6000, reason: "skip" }),
    ));
    expect(audio.stop).not.toHaveBeenCalled();
    expect(orc.getState().kind).toBe("playing");
  });

  it("does not credit previews, failed playback or prepared candidates", async () => {
    const save = vi.fn(async () => {});
    const meter = new ListeningMeter(async () => null, save);
    const deps = makeDeps({
      audio: { playFile: vi.fn(async () => { throw new Error("bad file"); }), stop: vi.fn() },
      meter,
    });
    const orc = new Orchestrator(deps as any);
    orc.startProactiveIntent({ kind: "morning" } as any,
      { id: "t1", origin: "local", path: "/x.mp3", added_at: 0 }, "morning");
    await orc.checkpointListening();
    await orc.onUserInput("来首歌");
    expect(orc.getState().kind).toBe("error");
    expect(save).not.toHaveBeenCalled();
  });
});
