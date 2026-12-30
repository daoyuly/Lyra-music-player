import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import * as repo from "../db/repo/libraryRepo";
import type { LibraryTrack } from "../types";
import { createDefaultOrchestrator } from "../turn/createOrchestrator";
import { LibraryGate } from "./LibraryGate";
import { HomeView } from "./HomeView";

const tracks: LibraryTrack[] = [];
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../db/client", () => ({
  getDb: async () => ({
    select: async (sql: string) => sql.includes("content_stamp FROM library_tracks") ? tracks.slice() : [],
    execute: async () => ({ rowsAffected: 1 }),
  }),
}));

beforeEach(() => {
  tracks.length = 0;
  vi.mocked(open).mockReset().mockResolvedValue("/music");
  vi.mocked(invoke).mockReset();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(repo, "listAll").mockImplementation(async () => tracks.slice());
  vi.spyOn(repo, "insertTrack").mockImplementation(async track => { tracks.push(track); });
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("allows retry after cancel, empty, unsupported, undecodable, access denied and scan failures", async () => {
  vi.mocked(open).mockResolvedValueOnce(null);
  render(<LibraryGate ready onOpenSettings={vi.fn()}>player</LibraryGate>);
  const choose = await screen.findByRole("button", { name: "选择音乐文件夹" });
  fireEvent.click(choose);
  await waitFor(() => expect(choose).toBeEnabled());
  expect(invoke).not.toHaveBeenCalled();
  for (const [unsupported, undecodable, message] of [
    [0, 0, /文件夹是空的/], [1, 0, /没有找到支持/], [1, 2, /都无法解码/],
  ] as const) {
    vi.mocked(invoke).mockResolvedValueOnce({ tracks: [], unsupported, undecodable });
    fireEvent.click(choose);
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(choose).toBeEnabled();
  }
  for (const [failure, message] of [["Permission denied", /没有读取权限/], ["offline", /扫描失败/]] as const) {
    vi.mocked(invoke).mockRejectedValueOnce(failure);
    fireEvent.click(choose);
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(choose).toBeEnabled();
  }
  expect(screen.queryByText("player")).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith("secret_set", expect.anything());
  expect(repo.insertTrack).not.toHaveBeenCalled();
});

it("opens the actual player after the first insert and plays while hashes and features are blocked", async () => {
  let scan!: () => void, index!: () => void, finish!: () => void;
  const scanning = new Promise<void>(resolve => { scan = resolve; });
  const indexing = new Promise<void>(resolve => { index = resolve; });
  const analysis = new Promise<void>(resolve => { finish = resolve; });
  vi.mocked(repo.insertTrack).mockImplementation(async track => {
    if (tracks.length) await indexing;
    tracks.push(track);
  });
  vi.mocked(invoke).mockImplementation(async cmd => {
    if (cmd === "library_scan") {
      await scanning;
      return { tracks: [{ path: "/music/02.wav" }, { path: "/music/03.wav" }], undecodable: 1, unsupported: 0 };
    }
    if (cmd === "audio_play") return 1;
    if (cmd === "audio_progress") return { id: 1, ms: 0 };
    if (cmd === "library_content_stamps") return ["1:2", "2:2"];
    if (cmd === "library_content_hashes") { await analysis; return [null, null]; }
    if (cmd === "audio_extract_features") await analysis;
    return null;
  });
  const player = createDefaultOrchestrator();
  render(<LibraryGate ready onOpenSettings={vi.fn()}>
    <HomeView orchestrator={player} onOpenSettings={vi.fn()} onOpenDataExplorer={vi.fn()}
      onOpenHelp={vi.fn()} surfaceId="one-line" />
  </LibraryGate>);
  const button = await screen.findByRole("button", { name: "选择音乐文件夹" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(await screen.findByText(/正在扫描文件夹/)).not.toHaveTextContent("%");
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ directory: true, multiple: false }));
  await act(async () => { scan(); });
  const input = await screen.findByTestId("lyra-input");
  expect(input).toBeEnabled();
  expect(screen.getByText(/已入库 1 首/)).toHaveTextContent("已跳过 1 首");
  await act(async () => { index(); });
  expect(await screen.findByText(/正在后台分析/)).toHaveTextContent("已入库 2 首");
  for (const cmd of ["audio_extract_features", "library_content_hashes"]) {
    expect(invoke).toHaveBeenCalledWith(cmd, expect.anything());
  }
  expect(invoke).toHaveBeenCalledWith("secret_set", { key: "library.rootPath", value: "/music" });
  await act(async () => {
    fireEvent.change(input, { target: { value: "来首歌" } });
    fireEvent.keyDown(input, { key: "Enter" });
  });
  expect(player.getState().kind).toBe("playing");
  expect(invoke).toHaveBeenCalledWith("audio_play", expect.objectContaining({ path: expect.stringMatching(/0[23].wav/) }));
  await act(async () => { finish(); });
  expect(await screen.findByText(/部分分析未完成/)).toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
});
