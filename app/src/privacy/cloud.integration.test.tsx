import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { createAppScheduler } from "../App";
import { AirDesk } from "../air/desk";
import { routeProvider } from "../agents/route";
import * as library from "../db/repo/libraryRepo";
import { importLibrary } from "../library/libraryScan";
import { bootProviders } from "../providers/boot";
import { createEmbeddingProvider } from "../providers/embeddingProvider";
import { CloudPermissions } from "../settings/CloudPermissions";
import { createDefaultOrchestrator } from "../turn/createOrchestrator";
import { WeeklyAgent } from "../weekly/WeeklyAgent";
import { rolling7dWindow } from "../weekly/weeklyPaths";
import { ensureWeatherSnapshot } from "../perception/weather";
import type { LibraryTrack } from "../types";
import { initConsent, revokeAllConsent, setAllowed, ConsentError, consentSignal } from "./consent";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../db/client", () => ({
  getDb: async () => ({ select: async () => [], execute: async () => ({ rowsAffected: 1 }) }),
}));

const http = vi.fn();
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === cmd);
const response = { status: 200, body: JSON.stringify({ content: [{ type: "text", text: "远端返回的推荐语，晚到后应丢弃。" }] }) };
let upgraded = false;
beforeEach(async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("unexpected network")));
  const tracks: LibraryTrack[] = [];
  vi.spyOn(library, "listAll").mockImplementation(async () => tracks.slice());
  vi.spyOn(library, "insertTrack").mockImplementation(async t => { tracks.push(t); });
  http.mockReset().mockResolvedValue(response);
  let id = 0;
  vi.mocked(invoke).mockClear().mockImplementation(async (cmd, args) => {
    if (cmd === "secret_get" && upgraded) {
      const { key } = args as { key: string };
      if (key.endsWith(".apiKey")) return "dummy-key";
      if (key === "embedding.provider") return "openai";
    }
    if (cmd === "library_scan") return ["风", "雨", "光"].map(title => ({
      title, path: "/fixture/" + title + ".wav", artist: "测试", album: null, duration_ms: 180000,
    }));
    if (cmd === "audio_play") return ++id;
    if (cmd === "audio_progress") return { id, ms: 1200 };
    if (cmd === "memory_file_read") return "";
    if (cmd === "lyrics_extract") return "private-lyrics";
    if (cmd === "http_fetch") return http(args);
    return null;
  });
  await initConsent();
  await revokeAllConsent();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function exercise(hasKeys: boolean) {
  upgraded = hasKeys;
  const report = await bootProviders();
  expect(report.registered).toHaveLength(hasKeys ? 3 : 0);
  expect((await importLibrary("/fixture", { awaitFeatures: true })).imported).toBe(3);
  const player = createDefaultOrchestrator();
  await player.onUserInput("放首歌");
  await player.onUserInput("/show 夏日");
  expect(player.getState().kind).toBe("playing");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 27, 12)); // Sunday, both jobs due
  const desk = new AirDesk(vi.fn());
  await createAppScheduler("03:14", 0, "09:00", desk).catchUp();
  vi.useRealTimers();
  expect(calls("secret_set")).toHaveLength(0);
  return player;
}

it.each([false, true])("sends nothing for import, play, show or Sunday jobs, existing keys=%s", async hasKeys => {
  await exercise(hasKeys);
  expect(http).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(calls("tts_speak")).toHaveLength(0);
  expect(calls("lyrics_extract")).toHaveLength(0);
});

it("isolates caption consent and ignores late native results without stopping playback", async () => {
  render(<CloudPermissions />);
  const toggle = screen.getByRole("checkbox", { name: "推荐语" });
  await act(async () => { fireEvent.click(toggle); });
  let finish!: (result: typeof response) => void;
  http.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const player = await exercise(true);
  await vi.waitFor(() => expect(http).toHaveBeenCalledOnce());
  expect(http.mock.calls[0][0].body).not.toMatch(/private-lyrics|fixture|dummy-key/);
  const provider = routeProvider("companion");
  for (const agent of ["dj", "emotion", "show", "boundary", "companion", "reflect", "weekly", "viz", undefined]) {
    await expect(provider.chat([], { agent })).rejects.toThrow();
  }
  expect(await createEmbeddingProvider()).toBeNull();
  const before = player.getState();
  const stops = calls("audio_stop").length;
  await act(async () => { fireEvent.click(toggle); });
  finish(response);
  await new Promise(r => setTimeout(r, 0));
  expect(player.getState()).toEqual(before);
  expect(calls("audio_stop")).toHaveLength(stops);
  await player.onUserInput("换一首");
  expect(calls("audio_play")).toHaveLength(2);
  expect(calls("tts_speak")).toHaveLength(0);
  expect(calls("lyrics_extract")).toHaveLength(0);
  expect(http).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it("drops the old weekly retry and embedding queue even after renewed permission", async () => {
  upgraded = true;
  await bootProviders();
  await setAllowed("weekly", true);
  http.mockReturnValueOnce(new Promise(() => {}));
  const task = new WeeklyAgent().run({ raw: {
    window: rolling7dWindow(new Date()), turns: [], pad_series: [], salient: [],
    songs_played: [], living_portrait_now: "", living_portrait_last_close: null,
  } });
  expect(http).toHaveBeenCalledOnce();
  await setAllowed("weekly", false);
  await setAllowed("weekly", true);
  await expect(task).rejects.toBeInstanceOf(ConsentError);
  expect(http).toHaveBeenCalledOnce();
  await setAllowed("embedding", true);
  const provider = await createEmbeddingProvider();
  await setAllowed("embedding", false);
  await setAllowed("embedding", true);
  await expect(provider!.embed("private-lyrics")).rejects.toThrow();
  await setAllowed("weather", true);
  await ensureWeatherSnapshot({ enabled: true, signal: consentSignal("weather"), geolocate: async () => {
    await setAllowed("weather", false);
    return { lat: 10, lon: 20 };
  } });
  expect(fetch).not.toHaveBeenCalled();
});
