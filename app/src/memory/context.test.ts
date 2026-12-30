import { describe, it, expect, beforeEach } from "vitest";
import { getRelevantFacts, getMemoryContext, setMemoryContext } from "./context";
import { EMPTY_MEMORY } from "./parser";
import type { ParsedMemory, Fact } from "./types";

function makeFact(tags: string[], conclusion: string, n: number, confidence: number): Fact {
  return { tags, conclusion, confidence, n, lastVerifiedISO: "2026-07-07" };
}

function makeMemory(facts: Fact[], paragraphs: string[] = []): ParsedMemory {
  return {
    ...EMPTY_MEMORY,
    facts,
    livingPortrait: { paragraphs },
  };
}

describe("setMemoryContext / getMemoryContext", () => {
  beforeEach(() => {
    // Reset to empty before each test
    setMemoryContext(EMPTY_MEMORY);
  });

  it("returns empty defaults from EMPTY_MEMORY", () => {
    const ctx = getMemoryContext();
    expect(ctx.livingPortrait).toBe("");
    expect(ctx.topFacts).toEqual([]);
  });

  it("ranks facts by confidence and logarithmic support and slices to topN=5", () => {
    const facts = [
      makeFact(["#a"], "low score", 1, 0.1),
      makeFact(["#b"], "high score", 10, 0.9),
      makeFact(["#c"], "mid score", 5, 0.5),
      makeFact(["#d"], "med-high", 4, 0.8),
      makeFact(["#e"], "just ok", 3, 0.6),
      makeFact(["#f"], "extra", 2, 0.7),
    ];
    setMemoryContext(makeMemory(facts));
    const ctx = getMemoryContext();
    expect(ctx.topFacts).toHaveLength(5);
    expect(ctx.topFacts[0].conclusion).toBe("high score");
    expect(ctx.topFacts[1].conclusion).toBe("med-high");
    expect(ctx.topFacts[2].conclusion).toBe("mid score");
    expect(ctx.topFacts[3].conclusion).toBe("just ok");
    expect(ctx.topFacts[4].conclusion).toBe("extra");
  });

  it("retrieves scene aliases from beyond the default five without leaking fallback facts", () => {
    const gym = makeFact(["#活动:运动"], "摇滚", 500, 0.9);
    const rain = makeFact(["#天气:雨天"], "轻爵士", 1, 0.6);
    const commute = makeFact(["#活动：通勤"], "民谣", 1, 0.6);
    setMemoryContext(makeMemory([...Array(5).fill(gym), rain, commute]));
    expect(getMemoryContext().topFacts).not.toContain(rain);
    expect(getMemoryContext("今天下雨了").topFacts[0]).toEqual(rain);
    expect(getRelevantFacts("今天下雨了")).toEqual([rain]);
    expect(getRelevantFacts("通勤路上")).toEqual([commute]);
    expect(getRelevantFacts("天气")).toEqual([]);
    expect(getRelevantFacts("")).toEqual([]);
    expect(getMemoryContext("跑步").topFacts[0]).toEqual(gym);
  });

  it("discounts old observations even with high support", () => {
    const old = makeFact(["#状态:专注"], "旧", 500, 0.9);
    old.lastVerifiedISO = "2020-01-01";
    const recent = makeFact(["#状态:专注"], "新", 2, 0.8);
    recent.lastVerifiedISO = new Date().toISOString().slice(0, 10);
    setMemoryContext(makeMemory([old, recent]), 1);
    expect(getRelevantFacts("学习")).toEqual([recent]);
  });

  it("respects custom topN parameter", () => {
    const facts = [
      makeFact(["#a"], "a", 10, 0.9),
      makeFact(["#b"], "b", 9, 0.9),
      makeFact(["#c"], "c", 8, 0.9),
    ];
    setMemoryContext(makeMemory(facts), 2);
    expect(getMemoryContext().topFacts).toHaveLength(2);
  });

  it("joins portrait paragraphs with double newline", () => {
    const paragraphs = ["她喜欢深夜的宁静", "古典钢琴是她的庇护所"];
    setMemoryContext(makeMemory([], paragraphs));
    expect(getMemoryContext().livingPortrait).toBe("她喜欢深夜的宁静\n\n古典钢琴是她的庇护所");
  });

  it("returns empty string for portrait when no paragraphs", () => {
    setMemoryContext(makeMemory([], []));
    expect(getMemoryContext().livingPortrait).toBe("");
  });

  it("does not mutate the original facts array", () => {
    const facts = [
      makeFact(["#a"], "a", 1, 0.5),
      makeFact(["#b"], "b", 10, 0.9),
    ];
    const original = [...facts];
    setMemoryContext(makeMemory(facts));
    expect(facts).toEqual(original);
  });
});
