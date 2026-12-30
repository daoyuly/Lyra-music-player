import { getDb } from "../client";
import type { PlaybackEvent } from "../../turn/playbackHistory";

type PlaybackRow = {
  turn_id: string;
  started_at: number;
  track_id: string;
  path: string | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  duration_ms: number | null;
  content_hash: string | null;
};

const COLUMNS = "turn_id, started_at, track_id, path, title, artist, album, duration_ms, content_hash";

export async function record(event: PlaybackEvent): Promise<void> {
  const { turnId, startedAt, identity } = event;
  const db = await getDb();
  await db.execute(
    `INSERT INTO playback_events (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(turn_id) DO NOTHING`,
    [turnId, startedAt, identity.trackId, identity.path, identity.title, identity.artist,
      identity.album, identity.durationMs, identity.contentHash ?? null],
  );
}

export async function listSince(cutoff: number): Promise<PlaybackEvent[]> {
  const db = await getDb();
  const rows = await db.select<PlaybackRow[]>(
    `SELECT ${COLUMNS} FROM playback_events WHERE started_at > ? ORDER BY started_at, rowid`,
    [cutoff],
  );
  return decodeRows(rows);
}

export async function listRecent(limit: number): Promise<PlaybackEvent[]> {
  const db = await getDb();
  const rows = await db.select<PlaybackRow[]>(
    `SELECT ${COLUMNS} FROM playback_events ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    [limit],
  );
  return decodeRows(rows);
}

function decodeRows(rows: PlaybackRow[]): PlaybackEvent[] {
  return rows.map((row) => ({
    turnId: row.turn_id,
    startedAt: row.started_at,
    identity: {
      trackId: row.track_id,
      contentHash: row.content_hash ?? null,
      path: row.path,
      title: row.title,
      artist: row.artist,
      album: row.album,
      durationMs: row.duration_ms,
    },
  }));
}
