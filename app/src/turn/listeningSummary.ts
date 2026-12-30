import { localDay, type ListeningSnapshot } from "./listeningMeter";

type EventRow = { ts: number; kind: string; payload_json: string };

function offset(day: string, n: number) {
  const date = new Date(day + "T12:00:00");
  date.setDate(date.getDate() + n);
  return localDay(date);
}

function validDay(day: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && offset(day, 0) === day;
}

function validMs(ms: number) {
  return Number.isSafeInteger(ms) && ms >= 0;
}

// Project onto calendar days and counts only. Never forward event IDs,
// free text, database errors or arbitrary payload keys to the report.
export function summarizeListening(rows: EventRow[], now: number, installDay?: string) {
  const today = localDay(new Date(now));
  const active = new Set<string>();
  const times = new Map<string, number>();
  let opened: number | null = null;
  let firstPlay = Infinity;
  let missing = 0, eligible = 0, early = 0, unknownDuration = 0;
  let known = 0, violations = 0, unknown = 0;
  for (const row of rows) {
    if (row.kind !== "first_open" && row.kind !== "listening_progress") continue;
    try {
      const data = JSON.parse(row.payload_json);
      if (row.kind === "first_open") {
        if (data.existing === 0 && validMs(row.ts) && row.ts <= now) opened = row.ts;
        continue;
      }
      const p: ListeningSnapshot = data;
      if (p.origin !== undefined && p.origin !== "local") continue;
      if (!["request", "named", "replay", "accepted", "continuation", "show"].includes(p.source)
        || !validMs(p.startedAt) || p.startedAt > now || !validMs(p.listenedMs)) {
        missing++;
        continue;
      }
      const start = p.startedDay ?? localDay(new Date(p.startedAt));
      const entries = Object.entries(p.byDay);
      if (!validDay(start) || entries.some(([day, ms]) => !validDay(day) || !validMs(ms))
        || entries.reduce((sum, [, ms]) => sum + ms, 0) !== p.listenedMs) {
        missing++;
        continue;
      }
      // A start row is persisted before the first native frame checkpoint.
      if (p.listenedMs === 0) {
        missing++;
        continue;
      }
      firstPlay = Math.min(firstPlay, p.startedAt);
      if (p.source !== "continuation") active.add(start);
      for (const [day, ms] of entries) times.set(day, (times.get(day) ?? 0) + ms);
      if (p.source === "named" || p.source === "replay") continue;
      if (!p.trackDurationMs || !validMs(p.trackDurationMs)) unknownDuration++;
      else if (p.trackDurationMs > 30_000) {
        eligible++;
        if (p.reason === "skip" && p.listenedMs < 30_000) early++;
      }
      if (p.constraintResult === "unknown") unknown++;
      if (p.constraintResult === "met" || p.constraintResult === "violated") {
        known++;
        if (p.constraintResult === "violated") violations++;
      }
    } catch {
      missing++;
    }
  }

  function week(start: string) {
    const days = Array.from({ length: 7 }, (_, i) => {
      const day = offset(start, i);
      const ms = times.get(day) ?? 0;
      const initiated = active.has(day);
      return { day, ms, initiated, qualified: day <= today && initiated && ms >= 1_200_000 };
    });
    const count = days.filter(d => d.qualified).length;
    return { days, count, stable: count >= 3, finished: days[6].day < today };
  }
  const monday = offset(today, -((new Date(now).getDay() + 6) % 7));
  const firstDay = opened === null ? null : localDay(new Date(opened));
  const installation = installDay && validDay(installDay) && installDay <= today ? installDay : firstDay;
  return {
    today, installation, firstDay, missing,
    firstPlayMs: opened !== null && firstPlay >= opened && Number.isFinite(firstPlay) ? firstPlay - opened : null,
    current: week(monday), previous: week(offset(monday, -7)),
    fourth: installation ? week(offset(installation, 21)) : null,
    early, eligible, unknownDuration, known, violations, unknown,
  };
}
