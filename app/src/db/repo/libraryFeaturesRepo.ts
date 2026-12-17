// libraryFeaturesRepo — Sprint 9
// CRUD for the previously-unused library_features table. Populated by the
// Rust audio_features extractor after each track import.

import { getDb } from "../client";
import type { AcousticAnalysis } from "../../library/extractFeatures";
import type { LibraryTrack } from "../../types";

export type LibraryFeatures = {
  track_id: string;
  bpm: number | null;
  energy: number | null;
  /** Legacy field name: spectral brightness, not emotional pleasure. */
  valence: number | null;
  analysis_version?: number;
  acoustics?: AcousticAnalysis | null;
};

type Row = Omit<LibraryFeatures, "acoustics"> & {
  acoustics_json?: string | null;
};
const COLUMNS = "track_id, bpm, energy, valence, analysis_version, acoustics_json";

function fromRow({ acoustics_json, ...features }: Row): LibraryFeatures {
  if (!acoustics_json) return features;
  try {
    const acoustics = JSON.parse(acoustics_json) as AcousticAnalysis | null;
    return { ...features, acoustics: acoustics?.segments ? acoustics : null };
  } catch {
    return { ...features, acoustics: null };
  }
}

export async function upsert(f: LibraryFeatures): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO library_features (${COLUMNS})
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(track_id) DO UPDATE SET
       bpm = excluded.bpm,
       energy = excluded.energy,
       valence = excluded.valence,
       analysis_version = excluded.analysis_version,
       acoustics_json = excluded.acoustics_json
     WHERE excluded.analysis_version >= library_features.analysis_version`,
    [f.track_id, f.bpm, f.energy, f.valence, f.analysis_version ?? 0,
      f.acoustics ? JSON.stringify(f.acoustics) : null],
  );
}

export async function getByTrackId(id: string): Promise<LibraryFeatures | null> {
  const db = await getDb();
  const rows = await db.select<Row[]>(
    `SELECT ${COLUMNS} FROM library_features WHERE track_id = ?`,
    [id],
  );
  return rows.length === 0 ? null : fromRow(rows[0]);
}

export async function getBatch(ids: string[]): Promise<Map<string, LibraryFeatures>> {
  if (ids.length === 0) return new Map();
  const db = await getDb();
  const placeholders = ids.map(() => "?").join(",");
  const rows = await db.select<Row[]>(
    `SELECT ${COLUMNS} FROM library_features WHERE track_id IN (${placeholders})`,
    ids,
  );
  const out = new Map<string, LibraryFeatures>();
  for (const r of rows) out.set(r.track_id, fromRow(r));
  return out;
}

export async function listPendingAnalysis(
  version: number,
): Promise<Pick<LibraryTrack, "id" | "path">[]> {
  const db = await getDb();
  return db.select<Pick<LibraryTrack, "id" | "path">[]>(
    `SELECT t.id, t.path FROM library_tracks t
     LEFT JOIN library_features f ON f.track_id = t.id
     WHERE t.origin = 'local' AND
       (f.track_id IS NULL OR f.analysis_version < ? OR f.acoustics_json IS NULL)
     ORDER BY t.added_at DESC`,
    [version],
  );
}
