import type { LibraryTrack } from "../../types";
import { getDb } from "../client";
import { toRow, fromRow, LibraryTrackRow } from "../codec/libraryTrack";

const COLUMNS =
  `id, path, origin, title, artist, album, duration_ms, added_at, metadata_json, content_hash`;

export async function insertTrack(t: LibraryTrack): Promise<void> {
  const row = toRow(t);
  const db = await getDb();
  await db.execute(
    `INSERT INTO library_tracks (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.id, row.path, row.origin, row.title, row.artist, row.album, row.duration_ms, row.added_at, row.metadata_json, row.content_hash],
  );
}

export async function getTrack(id: string): Promise<LibraryTrack | null> {
  const db = await getDb();
  const rows = await db.select<LibraryTrackRow[]>(
    `SELECT ${COLUMNS} FROM library_tracks WHERE id = ?`,
    [id],
  );
  return rows.length === 0 ? null : fromRow(rows[0]);
}

export async function listAll(): Promise<LibraryTrack[]> {
  const db = await getDb();
  const rows = await db.select<LibraryTrackRow[]>(`SELECT ${COLUMNS} FROM library_tracks ORDER BY added_at ASC`);
  return rows.map(fromRow);
}

export async function findByPath(path: string): Promise<LibraryTrack | null> {
  const db = await getDb();
  const rows = await db.select<LibraryTrackRow[]>(
    `SELECT ${COLUMNS} FROM library_tracks WHERE path = ?`,
    [path],
  );
  return rows.length === 0 ? null : fromRow(rows[0]);
}

/** Reconcile the complete set in one statement. If any track fails to
 *  delete, SQLite rolls back the whole index change. Check the original
 *  (id, path) pair in case a concurrent import replaced a recording.
 *  Migration 013 cleans up features and profiles. Playback history is an
 *  independent snapshot and must outlive its source. */
export async function pruneMissingTracks(tracks: Pick<LibraryTrack, "id" | "path">[]): Promise<number> {
  if (!tracks.length) return 0;
  const db = await getDb();
  const batch = JSON.stringify(tracks.map(t => [t.id, t.path]));
  const result = await db.execute(
    `DELETE FROM library_tracks WHERE origin = 'local'
       AND (id, path) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
                          FROM json_each(?))`,
    [batch],
  );
  // Some plugin connections have foreign keys disabled. Only collect
  // orphaned embeddings, after the index statement has committed.
  await db.execute(
    `DELETE FROM library_lyrics_embeddings
       WHERE track_id IN (SELECT json_extract(value, '$[0]') FROM json_each(?))
         AND NOT EXISTS (SELECT 1 FROM library_tracks WHERE id = track_id)`,
    [batch],
  );
  return result.rowsAffected;
}
