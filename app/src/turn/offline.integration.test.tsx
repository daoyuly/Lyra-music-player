import { setAllowed } from "../privacy/consent";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import * as route from "../agents/route";
import * as libraryRepo from "../db/repo/libraryRepo";
import { HomeView } from "../home/HomeView";
import { importLibrary, libraryContentRevision } from "../library/libraryScan";
import { bootProviders } from "../providers/boot";
import type { LibraryTrack } from "../types";
import type { ChatResponse } from "../types/provider";
import { createDefaultOrchestrator } from "./createOrchestrator";

// Keep the actual bootstrap, import pipeline, ranker, orchestrator and player.
// Replace only the native boundary and local storage, never opening a user DB.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../db/client", () => ({
  getDb: async () => ({ select: async () => [], execute: async () => ({ rowsAffected: 1 }) }),
}));

const files = ["山路", "溪流", "风声", "晚霞", "夜色"].map(title => ({
  path: `/fixtures/${title}.wav`, title, artist: "本地", album: null, duration_ms: 180_000,
}));

function playedPaths() {
  return vi.mocked(invoke).mock.calls
    .filter(([cmd]) => cmd === "audio_play")
    .map(([, args]) => (args as { path: string }).path);
}

beforeEach(async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
  const library: LibraryTrack[] = [];
  vi.spyOn(libraryRepo, "listAll").mockImplementation(async () => library.slice());
  vi.spyOn(libraryRepo, "insertTrack").mockImplementation(async track => { library.push(track); });
  let id = 0;
  vi.mocked(invoke).mockClear().mockImplementation(async (cmd) => {
    if (cmd === "library_scan") return files;
    if (cmd === "audio_play") return ++id;
    if (cmd === "audio_progress") return { id, ms: 0 };
    if (cmd === "memory_file_read") return "";
    if (cmd === "audio_spectrum") return { low: 0, mid: 0, high: 0, pulse: 0 };
    return null;
  });
  expect((await bootProviders()).registered).toEqual([]);
  const result = await importLibrary("/fixtures", { awaitFeatures: true });
  expect(result.imported).toBe(files.length);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("offline playback with the default orchestrator", () => {
  it("plays an imported track, pauses, resumes, changes, advances twice and repeats offline", async () => {
    const player = createDefaultOrchestrator();
    render(<HomeView orchestrator={player} onOpenSettings={vi.fn()} onOpenDataExplorer={vi.fn()}
      onOpenHelp={vi.fn()} surfaceId="one-line" />);
    const input = screen.getByTestId("lyra-input");
    await act(async () => {
      fireEvent.change(input, { target: { value: "来首歌" } });
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(player.getState().kind).toBe("playing");
    expect(playedPaths()).toHaveLength(1);
    for (const command of ["audio_pause", "audio_resume"]) {
      await act(async () => { fireEvent.keyDown(window, { key: " " }); });
      expect(invoke).toHaveBeenCalledWith(command);
    }
    await act(async () => { await player.onUserInput("换一首"); });
    await act(async () => { await player.onSongComplete(2); });
    await act(async () => { await player.onSongComplete(3); });
    const started = playedPaths();
    expect(started).toHaveLength(4);
    expect(new Set(started).size).toBe(4);
    for (const path of started) expect(files.map(file => file.path)).toContain(path);
    await act(async () => { await player.onUserInput("再来一遍"); });
    expect(playedPaths()).toEqual([...started, started[3]]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["request", "continuation"])("keeps an in-flight %s when a rescan adds music", async kind => {
    const player = createDefaultOrchestrator();
    if (kind === "continuation") await player.onUserInput("放首歌");
    render(<HomeView orchestrator={player} onOpenSettings={vi.fn()} onOpenDataExplorer={vi.fn()}
      onOpenHelp={vi.fn()} surfaceId="one-line" />);
    const existing = await libraryRepo.listAll();
    vi.spyOn(libraryRepo, "findByPath").mockImplementation(async path => existing.find(t => t.path === path) ?? null);
    const original = vi.mocked(invoke).getMockImplementation()!;
    let finishScan!: () => void, startAudio!: () => void;
    const scanning = new Promise<void>(resolve => { finishScan = resolve; });
    const starting = new Promise<void>(resolve => { startAudio = resolve; });
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === "secret_get" && args && "key" in args && args.key === "library.rootPath") return "/fixtures";
      if (cmd === "library_scan") {
        await scanning;
        return [...files, { ...files[0], path: "/fixtures/新歌.wav" }];
      }
      if (cmd === "audio_play") await starting;
      return original(cmd, args);
    });
    const input = screen.getByTestId("lyra-input");
    const revision = libraryContentRevision();
    await act(async () => {
      fireEvent.change(input, { target: { value: "/reload-musics" } });
      fireEvent.keyDown(input, { key: "Enter" });
    });
    const nextId = playedPaths().length + 1;
    let pending!: Promise<void>;
    await act(async () => {
      pending = kind === "continuation" ? player.onSongComplete(1) : player.onUserInput("放首歌");
      await vi.waitFor(() => expect(playedPaths()).toHaveLength(nextId));
      finishScan();
      await vi.waitFor(() => expect(libraryContentRevision()).toBeGreaterThan(revision));
    });
    await act(async () => { startAudio(); await pending; });
    expect(player.getState()).toMatchObject({ kind: "playing", song: { path: playedPaths()[nextId - 1] } });
    await act(async () => { await player.onSongComplete(nextId); });
    expect(playedPaths()).toHaveLength(nextId + 1);
  });

  it("explains unavailable shows without stranding the current song or its continuation", async () => {
    const player = createDefaultOrchestrator();
    await player.onUserInput("/show 清晨");
    expect(player.getState()).toMatchObject({ kind: "error", message: expect.stringContaining("配置模型") });
    await player.onUserInput("放首歌");
    await player.onUserInput("/show");
    expect(player.getState()).toMatchObject({ kind: "playing", aside: "给这期一个题目" });
    await player.onUserInput("/show 清晨");
    expect(player.getState()).toMatchObject({ kind: "playing", aside: expect.stringContaining("配置模型") });
    await player.onSongComplete(1);
    expect(playedPaths()).toHaveLength(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("starts before the model responds and ignores a stale caption after switching and timing out", async () => {
    let resolve!: (value: ChatResponse) => void;
    const pending = new Promise<ChatResponse>(done => { resolve = done; });
    await setAllowed("caption", true);
    const chat = vi.fn().mockReturnValueOnce(pending).mockRejectedValueOnce(new Error("timeout"));
    vi.spyOn(route, "routeProvider").mockReturnValue({ id: "zhipu", chat });
    const player = createDefaultOrchestrator();
    await player.onUserInput("来首歌");
    expect(playedPaths()).toHaveLength(1);
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1));
    await player.onUserInput("换一首");
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(2));
    expect(playedPaths()).toHaveLength(2);
    resolve({ content: "第一首歌迟来的解说。" });
    await new Promise(done => setTimeout(done, 0));
    expect(player.getState()).toMatchObject({
      kind: "playing", turn: { agent_response: { rationale: "先听听这首。" } },
    });
    await player.onSongComplete(2);
    expect(playedPaths()).toHaveLength(3);
    expect(chat).toHaveBeenCalledTimes(2);
  });
});
