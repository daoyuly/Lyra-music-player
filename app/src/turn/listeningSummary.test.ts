import { describe, expect, it } from "vitest";
import { localDay, type ListeningSnapshot } from "./listeningMeter";
import { summarizeListening } from "./listeningSummary";

const at = (day: number) => new Date(2027, 0, day, 9).valueOf();
const opening = { kind: "first_open", ts: at(1), payload_json: '{"existing":0}' };
function play(day: number, ms = 1_200_000, extra: Partial<ListeningSnapshot> = {}) {
  const p: ListeningSnapshot = {
    sessionId: "private", turnId: "private", source: "request", startedAt: at(day),
    trackDurationMs: 1_500_000, byDay: { [localDay(new Date(at(day)))]: ms },
    reason: "stop", listenedMs: ms, endedAt: at(day) + ms, ...extra,
  };
  return { kind: "listening_progress", ts: p.startedAt, payload_json: JSON.stringify(p) };
}

describe("local listening report", () => {
  it("uses days 22 through 28 inclusive, requires active days and 20 full minutes", () => {
    const rows = [opening, play(21), play(22), play(23, 1_199_000), play(24, 1_300_000, { source: "continuation" }),
      play(25, 1_200_000, { origin: "web" }), play(26, 1_200_000, { source: "replay" }), play(29),
      { ...play(25), kind: "demo_completed" }, { ...play(27), kind: "proactive_offer" }];
    expect(summarizeListening(rows, at(30)).fourth).toMatchObject({ count: 2, stable: false });
    rows.push(play(28, 1_200_000, { source: "accepted" }));
    const s = summarizeListening(rows, at(30));
    expect(s.fourth).toMatchObject({ count: 3, stable: true, finished: true });
    expect(s.fourth?.days.map(d => d.qualified)).toEqual([true, false, false, false, true, false, true]);
    expect(summarizeListening(rows, at(28)).fourth?.finished).toBe(false);
    expect(summarizeListening(rows, at(30), "2027-01-02").fourth?.days[0].day).toBe("2027-01-23");
  });

  it("only counts successful long recommendations and strict early switches", () => {
    const skip = { reason: "skip", trackDurationMs: 180_000 } as const;
    const s = summarizeListening([
      play(1, 25_000, { ...skip, constraintResult: "violated" }),
      play(1, 30_000, { ...skip, constraintResult: "met" }),
      play(1, 25_000, { ...skip, source: "named" }),
      play(1, 25_000, { ...skip, source: "replay" }),
      play(1, 25_000, { ...skip, trackDurationMs: 30_000 }),
      play(1, 25_000, { ...skip, trackDurationMs: null }),
      play(1, 5000, { constraintResult: "unknown" }),
    ], at(2));
    expect(s).toMatchObject({ early: 1, eligible: 3, unknownDuration: 1, known: 2, violations: 1, unknown: 1 });
  });

  it("does not qualify carryover listening with an unconfirmed start", () => {
    const s = summarizeListening([opening,
      play(22, 1_200_000, { source: "continuation" }),
      play(22, 0, { reason: null, endedAt: null, byDay: {} }),
    ], at(30));
    expect(s.fourth?.days[0]).toMatchObject({ initiated: false, qualified: false });
    expect(s).toMatchObject({ missing: 1, eligible: 1, early: 0 });
  });

  it("keeps midnight carryover time without inventing active starts", () => {
    const rows = [opening, play(22, 1_230_000, {
      startedAt: new Date(2027, 0, 22, 23, 59, 30).valueOf(),
      byDay: { "2027-01-22": 30_000, "2027-01-23": 1_200_000 },
    })];
    expect(summarizeListening(rows, at(30)).fourth?.days[1]).toMatchObject({ ms: 1_200_000, initiated: false, qualified: false });
    rows.push(play(23, 15000, { source: "named" }));
    expect(summarizeListening(rows, at(30)).fourth?.days[1].qualified).toBe(true);
  });

  it("withholds timing for upgrades, rejects malformed rows and only outputs aggregates", () => {
    const row = play(1, 1000, { startedAt: at(1) + 300000 });
    const privateFields = { title: "secret song", path: "/secret/music", request: "secret request", key: "secret token", memory: "secret memory" };
    row.payload_json = JSON.stringify({ ...JSON.parse(row.payload_json), ...privateFields });
    const s = summarizeListening([opening, row, { ...row, payload_json: "secret" }, play(1, 1, { byDay: { "secret": 1 } })], at(2));
    expect(s).toMatchObject({ firstPlayMs: 300000, missing: 2 });
    expect(JSON.stringify(s)).not.toMatch(/private|secret/);
    expect(summarizeListening([{ ...opening, payload_json: '{"existing":1}' }, row], at(2)))
      .toMatchObject({ firstPlayMs: null, fourth: null });
  });
});
