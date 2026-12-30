import type { LibraryTrack } from "../types";

export type StartSource = "request" | "named" | "replay" | "accepted" | "continuation" | "show";
export type EndReason = "completed" | "skip" | "stop";
export type ListeningSnapshot = {
  turnId: string;
  sessionId: string;
  source: StartSource;
  startedAt: number;
  startedDay?: string;
  origin?: LibraryTrack["origin"];
  constraintResult?: "met" | "violated" | "unknown";
  trackDurationMs: number | null;
  listenedMs: number;
  byDay: Record<string, number>;
  endedAt: number | null;
  reason: EndReason | null;
};

type Progress = { id: number; ms: number };
type Active = { id: number; data: ListeningSnapshot };

// Native playback IDs are process-local. The durable key is the unique turn,
// and continuations carry their initiator's turn across song boundaries.
export class ListeningMeter {
  private active?: Active;
  private sessionId?: string;
  private writes = Promise.resolve();

  constructor(
    private read: () => Promise<Progress | null>,
    private save: (snapshot: ListeningSnapshot) => Promise<void>,
    private clock = Date.now,
  ) {}

  start(id: number, turnId: string, song: LibraryTrack, source: StartSource): void {
    if (source !== "continuation" || !this.sessionId) this.sessionId = turnId;
    const startedAt = this.clock();
    this.active = {
      id, data: {
        turnId, sessionId: this.sessionId, source, startedAt,
        startedDay: localDay(new Date(startedAt)), origin: song.origin,
        trackDurationMs: song.duration_ms ?? null, listenedMs: 0, byDay: {},
        endedAt: null, reason: null,
      },
    };
    this.persist(this.active.data);
  }

  // The clock only assigns measured frame deltas to local calendar days.
  // Never reopen an old session or credit an unobserved gap after a crash.
  async checkpoint(reason?: EndReason): Promise<ListeningSnapshot | undefined> {
    const active = this.active;
    if (!active) return;
    // Claim a terminal read synchronously. A late read can finish its own
    // row, but must never close the next playback or revive a finished one.
    if (reason) this.active = undefined;
    const progress = await this.read().catch(() => null);
    if (!reason && active !== this.active) return;
    const { data } = active;
    const now = this.clock();
    const ms = progress?.id === active.id && Number.isSafeInteger(progress.ms)
      ? Math.max(progress.ms, data.listenedMs) : data.listenedMs;
    if (ms === data.listenedMs && !reason) return;
    if (ms > data.listenedMs) {
      allocateDays(data.byDay, now, ms - data.listenedMs);
      data.listenedMs = ms;
    }
    if (reason) {
      data.reason = reason;
      data.endedAt = now;
    }
    this.persist(data);
    return data;
  }

  private persist(data: ListeningSnapshot): void {
    const snapshot = { ...data, byDay: { ...data.byDay } };
    this.writes = this.writes.then(() => this.save(snapshot))
      .catch(() => console.warn("[lyra] could not persist listening progress"));
  }
}

function allocateDays(days: Record<string, number>, end: number, remaining: number): void {
  while (remaining > 0) {
    const day = new Date(end - 1);
    const key = localDay(day);
    const share = Math.min(remaining, end - day.setHours(0, 0, 0, 0));
    days[key] = (days[key] ?? 0) + share;
    remaining -= share;
    end -= share;
  }
}

export function localDay(day: Date): string {
  return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, "0"),
    String(day.getDate()).padStart(2, "0")].join("-");
}
