import { describe, expect, it, vi } from "vitest";
import { summarizeListening } from "./listeningSummary";
import type { LibraryTrack } from "../types";
import { ListeningMeter, type ListeningSnapshot } from "./listeningMeter";

const local: LibraryTrack = {
  id: "a", title: "private title", origin: "local", path: "/private/song.mp3",
  added_at: 1, duration_ms: 120000,
};

describe("local listening checkpoints", () => {
  it("counts 15s + 10s across a minute-long pause, never counting sleep, stale samples or repeated ends", async () => {
    const persisted: ListeningSnapshot[] = [];
    let now = new Date(2027, 0, 2, 9).valueOf();
    let progress = { id: 1, ms: 0 };
    const meter = new ListeningMeter(async () => progress, async row => { persisted.push(row); }, () => now);
    meter.start(1, "first", local, "request");
    now += 15000;
    progress.ms = 15000;
    await meter.checkpoint();
    now += 60000;
    await meter.checkpoint();
    progress = { id: 99, ms: 90000 };
    await meter.checkpoint();
    now += 3600000; // asleep, with no samples consumed
    progress = { id: 1, ms: 14000 };
    await meter.checkpoint();
    now += 10000;
    progress.ms = 25000;
    expect(await meter.checkpoint("skip")).toMatchObject({
      sessionId: "first", listenedMs: 25000, reason: "skip", byDay: { "2027-01-02": 25000 },
    });
    expect(await meter.checkpoint("completed")).toBeUndefined();
    await vi.waitFor(() => expect(persisted.map(x => x.listenedMs)).toEqual([0, 15000, 25000]));
    expect(JSON.stringify(persisted)).not.toContain("private");
    const saved = persisted[2];
    const report = summarizeListening([
      { kind: "listening_progress", ts: saved.startedAt, payload_json: JSON.stringify(saved) },
    ], now);
    expect(report.current.days.find(d => d.day === "2027-01-02")?.ms).toBe(25000);
    expect(report).toMatchObject({ early: 1, eligible: 1 });
  });

  it("splits a midnight crossing locally and never resumes an old process's clock", async () => {
    const midnight = new Date(2027, 0, 2).valueOf();
    let now = midnight - 5000;
    const rows = new Map<string, ListeningSnapshot>();
    const meter = () => new ListeningMeter(async () => ({ id: 1, ms: 15000 }),
      async row => { rows.set(row.turnId, row); }, () => now);
    const before = meter();
    before.start(1, "A", local, "named");
    now += 15000;
    await before.checkpoint();
    now += 86400000;
    const after = meter();
    expect(await after.checkpoint()).toBeUndefined();
    after.start(1, "B", local, "replay");
    await vi.waitFor(() => expect(rows.size).toBe(2));
    expect(rows.get("A")).toMatchObject({
      byDay: { "2027-01-01": 5000, "2027-01-02": 10000 }, listenedMs: 15000, reason: null,
    });
    expect(rows.get("B")).toMatchObject({ sessionId: "B", listenedMs: 0 });
  });

  it("discards a read completing after a transition and keeps continuation attribution", async () => {
    let release!: (p: { id: number; ms: number }) => void;
    const old = new Promise<{ id: number; ms: number }>(resolve => { release = resolve; });
    const read = vi.fn().mockReturnValueOnce(old)
      .mockResolvedValueOnce({ id: 1, ms: 7000 })
      .mockResolvedValueOnce({ id: 2, ms: 3000 });
    const meter = new ListeningMeter(read, async () => {});
    meter.start(1, "A", local, "accepted");
    const late = meter.checkpoint();
    await meter.checkpoint("completed");
    meter.start(2, "B", local, "continuation");
    release({ id: 1, ms: 99999 });
    expect(await late).toBeUndefined();
    expect(await meter.checkpoint("stop")).toMatchObject({
      sessionId: "A", turnId: "B", listenedMs: 3000, source: "continuation",
    });
  });

  it("preserves confirmed progress if the last native read fails", async () => {
    const meter = new ListeningMeter(vi.fn().mockResolvedValueOnce({ id: 5, ms: 1000 })
      .mockRejectedValueOnce(new Error("IPC closed")), async () => {});
    meter.start(5, "A", local, "request");
    await meter.checkpoint();
    expect(await meter.checkpoint("completed")).toMatchObject({ listenedMs: 1000 });
  });
});
