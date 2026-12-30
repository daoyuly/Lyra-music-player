import { extractIntentScenes } from "../library/sceneTaxonomy";
import type { ParsedMemory, Fact } from "./types";
import type { EmotionTimeline } from "../perception/emotionTimeline";

export type MemoryContext = {
  livingPortrait: string;
  topFacts: Fact[];
  /** Sprint 14: long-term emotion trajectory (7d/30d/1y). Populated by
   *  ReflectAgent or perception loop. Absent when no historical data. */
  emotionTimeline?: EmotionTimeline;
};

let revision = 0;
export function memoryRevision(): number { return revision; }

let portrait = "";
let facts: Fact[] = [];
let limit = 5;
let emotionTimeline: EmotionTimeline | undefined;

function rankFacts(query: string) {
  const text = query.normalize("NFKC").toLowerCase().trim();
  const scenes = new Set(extractIntentScenes(text));
  const now = Date.now();
  return facts.map(fact => {
    const conditions = fact.tags.map(tag =>
      tag.normalize("NFKC").toLowerCase().replace(/^#(?:[^:]+:)?/, "").trim(),
    );
    const sceneHits = extractIntentScenes(conditions.join(" ")).filter(scene => scenes.has(scene)).length;
    const exact = conditions.some(value => value.length >= 2 && text.includes(value));
    const matches = Math.max(sceneHits, Number(exact));
    const verified = Date.parse(fact.lastVerifiedISO);
    const days = Number.isFinite(verified) ? Math.max(0, now - verified) / 86_400_000 : 90;
    // Halve weight every 90 days. Repeated observations have diminishing returns.
    const weight = fact.confidence * Math.log2(1 + Math.max(1, fact.n)) * 2 ** (-days / 90);
    return { fact, matches, weight };
  }).sort((a, b) => b.matches - a.matches || b.weight - a.weight);
}

/** Ranking music must not use unrelated fallback facts from the conversation prompt. */
export function getRelevantFacts(query: string): Fact[] {
  return rankFacts(query).filter(item => item.matches > 0).slice(0, limit).map(item => item.fact);
}

export function getMemoryContext(query = ""): MemoryContext {
  const topFacts = rankFacts(query).slice(0, limit).map(item => item.fact);
  return { livingPortrait: portrait, topFacts, emotionTimeline };
}

export function setMemoryContext(memory: ParsedMemory, topN = 5): void {
  revision++;
  facts = memory.facts.filter(f => !f.archived && f.confidence > 0);
  limit = Math.max(0, topN);
  portrait = memory.livingPortrait.paragraphs.join("\n\n");
}

export function setEmotionTimeline(timeline: EmotionTimeline | undefined): void {
  emotionTimeline = timeline;
}
