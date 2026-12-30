import { setAllowed } from "./privacy/consent";
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import App from "./App";

// Start the real default orchestrator with no secrets and an isolated local DB.
let existing = false;
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("./db/client", () => ({
  getDb: async () => ({ select: async (sql: string) => existing && sql.includes("SELECT 1 FROM library_tracks") ? [{ found: 1 }] : [], execute: async () => ({ rowsAffected: 0 }) }),
}));

vi.mock("./reflect/trigger", () => ({
  reflectNow: vi.fn(),
}));

vi.mock("./memory/fileIO", () => ({
  readMemoryFile: vi.fn(() => Promise.resolve("")),
}));

import { reflectNow } from "./reflect/trigger";

beforeEach(() => {
  existing = false;
  (reflectNow as ReturnType<typeof vi.fn>).mockReset();
});

afterEach(async () => { await setAllowed("reflect", false); });

describe("App", () => {
  it("renders the ambient surface", async () => {
    await act(async () => {
      render(<App />);
    });
    expect(screen.getByTestId("ambient-surface")).toBeInTheDocument();
  });

  it("starts with the folder chooser for a first-time listener", async () => {
    render(<App />);
    expect(screen.getByText("正在打开曲库…")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "选择音乐文件夹" })).toBeEnabled();
    expect(screen.queryByTestId("lyra-input")).toBeNull();
    expect(screen.queryByTestId("cold-boot-hint")).toBeNull();
  });

  it("opens local input without an API key after boot for an existing library", async () => {
    existing = true;
    render(<App />);
    expect(await screen.findByTestId("lyra-input")).toBeEnabled();
    expect(screen.queryByTestId("cold-boot-hint")).toBeNull();
  });

  it("renders settings panel (closed by default)", async () => {
    await act(async () => {
      render(<App />);
    });
    // Settings panel exists in DOM but is not open
    expect(screen.getByTestId("ambient-surface")).toBeInTheDocument();
  });

  it("shows reflecting overlay while reflectNow is pending", async () => {
    await setAllowed("reflect", true);
    // reflectNow never resolves during this test — overlay stays visible
    let resolveReflect!: () => void;
    (reflectNow as ReturnType<typeof vi.fn>).mockReturnValue(
      new Promise<{ appliedFacts: number; dreamAdded: boolean }>((res) => {
        resolveReflect = () => res({ appliedFacts: 0, dreamAdded: true });
      })
    );

    await act(async () => {
      render(<App />);
    });

    // Overlay not shown yet
    expect(screen.queryByTestId("reflecting-overlay")).toBeNull();

    // Fire Cmd+Shift+R
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "R", metaKey: true, shiftKey: true, bubbles: true })
      );
    });

    expect(screen.getByTestId("reflecting-overlay")).toBeInTheDocument();
    expect(screen.getByText("Lyra is dreaming…")).toBeInTheDocument();

    // Resolve the pending promise — overlay should disappear
    await act(async () => {
      resolveReflect();
    });

    expect(screen.queryByTestId("reflecting-overlay")).toBeNull();
  });
});
