import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { Orchestrator, SHOW_TALK_BEFORE_PLAY_MS } from "./Orchestrator";
import { mockRankedLibrary } from "./mockRankedLibrary";
import type { CurrentEmotion, LibraryTrack } from "../types";
import type { ShowBrief } from "../show/ShowAgent";
import * as memoryContext from "../memory/context";
import { EMPTY_MEMORY } from "../memory/parser";

vi.mock("../db/repo/sharedMemoryRepo", () => ({
  insertSharedMemory: vi.fn(async () => {}),
  listRecent: vi.fn(async () => []),
}));

vi.mock("../memory/appendSalient", () => ({
  appendSalientMomentToMemoryMd: vi.fn(async () => {}),
}));

vi.mock("../tray/trayBridge", () => ({
  setBreathing: vi.fn(async () => {}),
}));

const emotion: CurrentEmotion = {
  pad: { p: -0.2, a: -0.3, d: 0.1 },
  labels: ["沉静"],
  confidence: 0.8,
  source: "emotion-agent-inferred",
};

function track(id: string, title: string): LibraryTrack {
  return { id, path: `/${id}.mp3`, origin: "local", added_at: 0, title };
}

function duo(songId: string) {
  return {
    song_id: songId,
    lines: [
      { speaker: "lyra" as const, text: "雨还在下。" },
      { speaker: "guest" as const, text: "先放这首。" },
    ],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  memoryContext.setMemoryContext(EMPTY_MEMORY);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("Orchestrator show", () => {
  it("does not publish an in-flight automatic playback over a newly requested show", async () => {
    const a = track("a", "对话"), b = track("b", "旧续播"), c = track("c", "新节目");
    const entered = deferred<void>();
    const nativeStart = deferred<number>();
    const order: string[] = [];
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      companion: { choose: vi.fn(async () => ({ song_id: a.id, needed_shift: "陪着", rationale: "", target_profile: "" })) },
      library: mockRankedLibrary(vi.fn(async (target: string) => target.includes("新节目") ? [c] : [a, b])),
      soulStore: { load: vi.fn(async () => ({})) },
      audio: {
        playFile: vi.fn(async (path: string) => {
          if (path === b.path) {
            entered.resolve();
            const id = await nativeStart.promise;
            order.push("late-start");
            return id;
          }
          return 1;
        }),
        stop: vi.fn(async () => { order.push("stop"); }),
      },
      turnRepo: { insertTurn: vi.fn(async () => {}) },
      showAgent: { write: vi.fn(async () => [duo(c.id)]) },
    } as any);
    const states: string[] = [];
    orc.subscribe((state) => { if (state.kind === "playing") states.push(state.song.id); });
    await orc.onUserInput("开始");
    const continuation = orc.onSongComplete(1);
    await entered.promise;
    const show = orc.onUserInput("/show 新节目");
    nativeStart.resolve(2);
    await Promise.all([show, continuation]);
    expect(orc.getState()).toMatchObject({ kind: "show-talk", song: c });
    expect(states).toEqual([a.id]);
    expect(order[order.length - 1]).toBe("stop");
  });

  it("keeps the explicit language after the show has used every eligible recording", async () => {
    const cantonese = track("yue", "粤语"), mandarin = track("cmn", "国语");
    const prefilter = vi.fn(async (
      _target: string, _pad: unknown, _limit?: number, _excluded?: ReadonlySet<string>,
      intent?: { constraints: { languages?: string[] } },
    ) => intent?.constraints.languages?.includes("yue") ? [cantonese] : [mandarin, cantonese]);
    const playFile = vi.fn(async () => 1);
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      library: mockRankedLibrary(prefilter),
      audio: { playFile, stop: vi.fn(async () => {}) },
      turnRepo: { insertTurn: vi.fn(async () => {}) },
      showAgent: { write: vi.fn(async () => [duo(cantonese.id)]) },
    } as any);
    await orc.onUserInput("/show 粤语");
    await orc.onUserInput("");
    await orc.onSongComplete(1);
    expect(orc.getState()).toMatchObject({ kind: "playing", song: cantonese });
    expect(playFile.mock.calls).toEqual([[cantonese.path, null], [cantonese.path, null]]);
  });

  it("does not launch a paused show beat after the show is closed during turn insertion", async () => {
    const a = track("a", "雨");
    const inserting = deferred<void>();
    const save = deferred<void>();
    const playFile = vi.fn(async () => 1);
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      library: mockRankedLibrary(vi.fn(async () => [a])),
      audio: { playFile, stop: vi.fn(async () => {}) },
      turnRepo: { insertTurn: vi.fn(async () => { inserting.resolve(); await save.promise; }) },
      showAgent: { write: vi.fn(async () => [duo(a.id)]) },
    } as any);
    await orc.onUserInput("/show 雨天");
    const playback = orc.onUserInput("");
    await inserting.promise;
    await orc.onUserInput("/show off");
    save.resolve();
    await playback;
    expect(orc.getState().kind).toBe("idle");
    expect(playFile).not.toHaveBeenCalled();
  });

  it("discards an in-flight show extension after close and still continues with music", async () => {
    const a = track("a", "节目"), b = track("b", "后续歌曲");
    const entered = deferred<void>();
    const next = deferred<ReturnType<typeof duo>[]>();
    const write = vi.fn(async (brief: ShowBrief) => {
      if (!brief.continuing) return [duo(a.id)];
      entered.resolve();
      return next.promise;
    });
    const playFile = vi.fn(async () => 1);
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      library: mockRankedLibrary(vi.fn(async () => [a, b])),
      audio: { playFile, stop: vi.fn(async () => {}) },
      turnRepo: { insertTurn: vi.fn(async () => {}) },
      showAgent: { write },
    } as any);
    await orc.onUserInput("/show 夜色");
    await orc.onUserInput("");
    const completion = orc.onSongComplete(1);
    await entered.promise;
    await orc.onUserInput("/show off");
    await completion;
    next.resolve([duo(b.id)]);
    expect(playFile).toHaveBeenLastCalledWith(b.path, null);
    expect(orc.getState()).toMatchObject({ kind: "playing", song: b });
  });

  it("does not reopen a show whose initial rundown was closed while being generated", async () => {
    const a = track("a", "雨");
    const entered = deferred<void>();
    const draft = deferred<ReturnType<typeof duo>[]>();
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      library: mockRankedLibrary(vi.fn(async () => [a])),
      audio: { playFile: vi.fn(), stop: vi.fn(async () => {}) },
      showAgent: { write: vi.fn(async () => { entered.resolve(); return draft.promise; }) },
    } as any);
    const show = orc.onUserInput("/show 雨天");
    await entered.promise;
    await orc.onUserInput("/show off");
    draft.resolve([duo(a.id)]);
    await show;
    expect(orc.getState().kind).toBe("idle");
  });

  it("only starts and records a show beat once when two play requests overlap", async () => {
    const a = track("a", "雨");
    const record = vi.fn(async () => {});
    const playFile = vi.fn(async () => {});
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      library: mockRankedLibrary(vi.fn(async () => [a])),
      audio: { playFile, stop: vi.fn(async () => {}) },
      turnRepo: { insertTurn: vi.fn(async () => {}) },
      playbackHistoryRepo: { record, listSince: async () => [] },
      showAgent: { write: vi.fn(async () => [duo("a")]) },
    } as any);
    await orc.onUserInput("/show 雨天");
    await Promise.all([orc.onUserInput(""), orc.onUserInput("")]);
    expect(playFile).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledOnce();
    expect(orc.getState().kind).toBe("playing");
  });

  it("shows the lines before playing, then the next beat after the song", async () => {
    const a = track("a", "雨");
    const b = track("b", "晴");
    const write = vi.fn(async (_brief: ShowBrief) => [duo("a"), duo("b")]);
    const audio = { playFile: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      companion: { choose: vi.fn() },
      library: mockRankedLibrary(vi.fn(async () => [a, b])),
      soulStore: { load: vi.fn(async () => ({ dynamic_mood: { current_pad: emotion.pad } })) },
      turnRepo: { insertTurn: vi.fn(async () => {}), updateTurn: vi.fn(async () => {}) },
      audio,
      clock: () => Date.parse("2026-10-28T19:05:00"),
      idGen: () => "turn-1",
      showAgent: { write },
      readWeather: async () => "雨，14°C",
    } as never);

    await orc.onUserInput("/show 今晚的雨");
    const talked = orc.getState();
    expect(talked.kind).toBe("show-talk");
    if (talked.kind === "show-talk") {
      expect(talked.song.id).toBe("a");
      expect(talked.guestName).toBe("林");
      expect(talked.lines[0].text).toBe("雨还在下。");
    }
    expect(audio.playFile).not.toHaveBeenCalled();
    const first = write.mock.calls[0][0];
    expect(first.weather).toBe("雨，14°C");
    expect(first.topic).toBe("今晚的雨");

    await vi.advanceTimersByTimeAsync(SHOW_TALK_BEFORE_PLAY_MS);
    expect(audio.playFile).toHaveBeenCalledWith("/a.mp3", null);
    expect(orc.getState().kind).toBe("playing");

    await orc.onSongComplete();
    const next = orc.getState();
    expect(next.kind).toBe("show-talk");
    if (next.kind === "show-talk") expect(next.song.id).toBe("b");
    expect(audio.playFile).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SHOW_TALK_BEFORE_PLAY_MS);
    expect(audio.playFile).toHaveBeenLastCalledWith("/b.mp3", null);
  });

  it("loads the soul before applying the shift when a show song ends", async () => {
    const a = track("a", "雨");
    const b = track("b", "晴");
    let loaded = false;
    const load = vi.fn(async () => {
      loaded = true;
      return { dynamic_mood: { current_pad: emotion.pad } };
    });
    const apply = vi.fn(async () => {
      if (!loaded) throw new Error("soulStore.apply() called before load()");
      return { dynamic_mood: { current_pad: emotion.pad } };
    });
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      companion: { choose: vi.fn() },
      library: mockRankedLibrary(vi.fn(async () => [a, b])),
      soulStore: { load, apply },
      turnRepo: { insertTurn: vi.fn(async () => {}), updateTurn: vi.fn(async () => {}) },
      audio: { playFile: vi.fn(async () => {}), stop: vi.fn(async () => {}) },
      showAgent: { write: vi.fn(async () => [duo("a"), duo("b")]) },
      readWeather: async () => null,
    } as never);

    await orc.onUserInput("/show 今晚的雨");
    await vi.advanceTimersByTimeAsync(SHOW_TALK_BEFORE_PLAY_MS);
    await orc.onSongComplete();

    expect(apply).toHaveBeenCalled();
    expect(orc.getState().kind).toBe("show-talk");
  });

  it("rewrites only the tail when the listener cuts in, and keeps the current song", async () => {
    const a = track("a", "雨");
    const b = track("b", "晴");
    const c = track("c", "静");
    const write = vi.fn(async (brief: ShowBrief) => (brief.steer ? [duo("c")] : [duo("a"), duo("b")]));
    const prefilter = vi.fn(async () => [a, b, c]);
    const audio = { playFile: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      companion: { choose: vi.fn() },
      library: mockRankedLibrary(prefilter),
      soulStore: { load: vi.fn(async () => ({})) },
      turnRepo: { insertTurn: vi.fn(async () => {}), updateTurn: vi.fn(async () => {}) },
      audio,
      showAgent: { write },
      readWeather: async () => null,
    } as never);

    await orc.onUserInput("/show 阿禾 / 今晚的雨");
    await orc.onUserInput("");
    await orc.onUserInput("换成安静的");

    expect(audio.stop).toHaveBeenCalledTimes(1);
    const playing = orc.getState();
    expect(playing.kind).toBe("playing");
    if (playing.kind === "playing") {
      expect(playing.aside).toBe("后半段按你刚才的话改了。");
    }
    const steered = write.mock.calls[1][0];
    expect(steered.steer).toBe("换成安静的");
    expect(steered.guestName).toBe("阿禾");
  });

  it("ends the talk without playing when the listener turns the show off", async () => {
    const a = track("a", "雨");
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      companion: { choose: vi.fn() },
      library: mockRankedLibrary(vi.fn(async () => [a])),
      soulStore: { load: vi.fn(async () => ({})) },
      turnRepo: { insertTurn: vi.fn(async () => {}) },
      audio: { playFile: vi.fn(async () => {}), stop: vi.fn(async () => {}) },
      showAgent: { write: vi.fn(async () => [duo("a")]) },
    } as never);

    await orc.onUserInput("/show 今晚的雨");
    await orc.onUserInput("/show off");
    expect(orc.getState().kind).toBe("idle");
  });

  it("plays the song after the hosts finish speaking", async () => {
    const a = track("a", "雨");
    let finish = () => {};
    const speak = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const audio = { playFile: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      companion: { choose: vi.fn() },
      library: mockRankedLibrary(vi.fn(async () => [a])),
      soulStore: { load: vi.fn(async () => ({})) },
      turnRepo: { insertTurn: vi.fn(async () => {}) },
      audio,
      showAgent: { write: vi.fn(async () => [duo("a")]) },
      showVoice: { speak, cancel: vi.fn() },
    } as never);

    await orc.onUserInput("/show 今晚的雨");
    expect(audio.playFile).not.toHaveBeenCalled();
    expect(speak).toHaveBeenCalledWith(duo("a").lines);
    finish();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(audio.playFile).toHaveBeenCalledWith("/a.mp3", null);
  });

  it("plays once when enter cuts the hosts off", async () => {
    const a = track("a", "雨");
    let rejectSpeak: (err: Error) => void = () => {};
    const speak = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSpeak = reject;
        }),
    );
    const audio = { playFile: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      companion: { choose: vi.fn() },
      library: mockRankedLibrary(vi.fn(async () => [a])),
      soulStore: { load: vi.fn(async () => ({})) },
      turnRepo: { insertTurn: vi.fn(async () => {}) },
      audio,
      showAgent: { write: vi.fn(async () => [duo("a")]) },
      showVoice: {
        speak,
        cancel: () => {
          rejectSpeak(new Error("cancelled"));
        },
      },
    } as never);

    await orc.onUserInput("/show 今晚的雨");
    await orc.onUserInput("");
    for (let i = 0; i < 8; i++) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(SHOW_TALK_BEFORE_PLAY_MS);
    expect(audio.playFile).toHaveBeenCalledTimes(1);
  });

  it("writes the next segment when the current one ends, and stays in the show", async () => {
    const a = track("a", "雨");
    const b = track("b", "晴");
    const c = track("c", "静");
    const write = vi.fn(async (brief: ShowBrief) =>
      brief.continuing ? [duo("c")] : [duo("a"), duo("b")],
    );
    const choose = vi.fn();
    const audio = { playFile: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      companion: { choose },
      library: mockRankedLibrary(vi.fn(async () => [a, b, c])),
      soulStore: { load: vi.fn(async () => ({ dynamic_mood: { current_pad: emotion.pad } })) },
      turnRepo: { insertTurn: vi.fn(async () => {}), updateTurn: vi.fn(async () => {}) },
      audio,
      showAgent: { write },
      readWeather: async () => null,
    } as never);

    await orc.onUserInput("/show 今晚的雨");
    await vi.advanceTimersByTimeAsync(SHOW_TALK_BEFORE_PLAY_MS);
    await orc.onSongComplete();
    await vi.advanceTimersByTimeAsync(SHOW_TALK_BEFORE_PLAY_MS);
    await orc.onSongComplete();

    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1][0].continuing).toBe(true);
    expect(choose).not.toHaveBeenCalled();
    const next = orc.getState();
    expect(next.kind).toBe("show-talk");
    if (next.kind === "show-talk") expect(next.song.id).toBe("c");
  });

  it("speaks the boundary rewrite, not the first draft", async () => {
    const a = track("a", "雨");
    const color = vi.fn(async () => [
      {
        song_id: "a",
        lines: [
          { speaker: "lyra" as const, text: "窗上的水痕还在，这首先放。" },
          { speaker: "guest" as const, text: "听着有点好笑，也有点难过。" },
        ],
      },
    ]);
    const orc = new Orchestrator({
      emotion: { analyze: vi.fn(async () => emotion) },
      companion: { choose: vi.fn() },
      library: mockRankedLibrary(vi.fn(async () => [a])),
      soulStore: { load: vi.fn(async () => ({})) },
      turnRepo: { insertTurn: vi.fn(async () => {}) },
      audio: { playFile: vi.fn(async () => {}), stop: vi.fn(async () => {}) },
      showAgent: { write: vi.fn(async () => [duo("a")]) },
      showBoundary: { color },
    } as never);

    await orc.onUserInput("/show 今晚的雨");
    const talked = orc.getState();
    expect(color).toHaveBeenCalledOnce();
    expect(talked.kind).toBe("show-talk");
    if (talked.kind === "show-talk") expect(talked.lines[0].text).toContain("水痕");
  });
});
