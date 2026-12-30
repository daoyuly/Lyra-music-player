import { afterEach, expect, it } from "vitest";
import { LibraryAgent } from "./LibraryAgent";
import { setMemoryContext } from "../memory/context";
import { EMPTY_MEMORY } from "../memory/parser";
import type { TrackProfile } from "../db/repo/trackProfilesRepo";

const tracks = ["甲", "乙", "丙"].map((id) => ({
  id, title: id, origin: "local" as const, added_at: 0, path: "/" + id,
}));
const profiles = new Map<string, TrackProfile>(tracks.map(({ id }) => [id, {
  track_id: id, language: id === "丙" ? "cmn" : "yue",
  genres: [id === "甲" ? "摇滚" : "爵士"], scenes: [], mood: [],
  era: null, vocal: "other", energy_check: "mid", one_liner: "", annotated_at: 0, model: "test",
}]));
const empty = { getBatch: async () => new Map() };
const agent = new LibraryAgent({
  repo: { listAll: async () => tracks }, profiles: { getBatch: async () => profiles },
  features: empty, lyrics: empty, makeProvider: async () => null,
});
function remember(conclusion: string) {
  setMemoryContext({ ...EMPTY_MEMORY, facts: [{
    tags: ["#天气:雨天"], conclusion, n: 1, confidence: 0.9, lastVerifiedISO: "2026-12-01",
  }] });
}
afterEach(() => setMemoryContext(EMPTY_MEMORY));
const pad = { p: 0, a: 0, d: 0 };

it.each(["blended", "intent-emotion"] as const)("applies relevant memory before truncation without relaxing language (%s)", async mode => {
  remember("喜欢轻爵士");
  const result = await agent.rankCandidates("今天下雨", pad, 1, undefined, {
    constraints: { languages: ["yue"] }, rawText: "粤语", persistence: "sticky",
    source: "user-explicit", createdAt: 0, turnId: "one",
  }, mode);
  expect(result.map(r => r.track.id)).toEqual(["乙"]);
  const unrestricted = await agent.rankCandidates("今天下雨", pad);
  expect(unrestricted[0].score).toBeGreaterThan(0);
  expect(unrestricted[0].score).toBeLessThanOrEqual(0.08);
});

it("does not reward unrelated or negative preferences", async () => {
  remember("偏爱爵士");
  expect((await agent.rankCandidates("跑步", pad)).every(r => r.score === 0)).toBe(true);
  expect((await agent.rankCandidates("雨天别放爵士", pad)).every(r => r.score === 0)).toBe(true);
  for (const negative of ["不喜欢爵士", "不太喜欢爵士", "厌恶爵士", "不听爵士"]) {
    remember(negative);
    expect((await agent.rankCandidates("雨天", pad)).every(r => r.score === 0)).toBe(true);
  }
});
