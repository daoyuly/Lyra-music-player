import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";

const executeMock = vi.fn();
const selectMock = vi.fn();
const getDbMock = vi.fn();

vi.mock("../client", () => ({
  getDb: () => getDbMock(),
}));

import { insertTrack, getTrack, listAll, findByPath, pruneMissingTracks } from "./libraryRepo";
import type { LibraryTrack } from "../../types";

const sample: LibraryTrack = {
  id: "t1",
  path: "/Users/x/Music/song.mp3",
  origin: "local",
  title: "Nuvole Bianche",
  artist: "Ludovico Einaudi",
  album: "Una Mattina",
  duration_ms: 358_000,
  added_at: 1730000000000,
};

beforeEach(() => {
  executeMock.mockReset();
  selectMock.mockReset();
  getDbMock.mockReset();
  getDbMock.mockResolvedValue({ execute: executeMock, select: selectMock });
});

describe("libraryRepo", () => {
  it("insertTrack inserts 10 columns", async () => {
    executeMock.mockResolvedValueOnce({ rowsAffected: 1, lastInsertId: 0 });
    await insertTrack(sample);
    const [sql, args] = executeMock.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO library_tracks/i);
    expect(args).toHaveLength(10);
    expect(args?.[0]).toBe("t1");
    expect(args?.[1]).toBe("/Users/x/Music/song.mp3");
    expect(args?.[2]).toBe("local");
  });

  it("getTrack returns null when not found", async () => {
    selectMock.mockResolvedValueOnce([]);
    expect(await getTrack("missing")).toBeNull();
  });

  it("getTrack round-trips a track", async () => {
    selectMock.mockResolvedValueOnce([
      {
        id: sample.id, path: sample.path, origin: sample.origin,
        title: sample.title, artist: sample.artist, album: sample.album,
        duration_ms: sample.duration_ms, added_at: sample.added_at,
        metadata_json: null,
      },
    ]);
    expect(await getTrack("t1")).toEqual(sample);
  });

  it("listAll returns hydrated tracks[]", async () => {
    selectMock.mockResolvedValueOnce([
      { id: "t1", path: "/a.mp3", origin: "local", title: null, artist: null, album: null, duration_ms: null, added_at: 1, metadata_json: null },
      { id: "t2", path: "/b.mp3", origin: "generated", title: null, artist: null, album: null, duration_ms: null, added_at: 2, metadata_json: null },
    ]);
    const rows = await listAll();
    expect(rows).toHaveLength(2);
    expect(rows[0].id).toBe("t1");
    expect(rows[1].origin).toBe("generated");
  });

  it("findByPath queries by path", async () => {
    selectMock.mockResolvedValueOnce([]);
    await findByPath("/x.mp3");
    const [sql, args] = selectMock.mock.calls[0];
    expect(sql).toContain("WHERE path = ?");
    expect(args?.[0]).toBe("/x.mp3");
  });
});

// Node versions before 22.13 do not expose the built-in SQLite binding.
// Use the shipped migrations and a private, in-memory index when available.
const sqlite = process.getBuiltinModule?.("node:sqlite");
it.runIf(sqlite)("rolls back a failed prune, then removes only validated local rows and preserves playback", async () => {
  const db = new sqlite!.DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=OFF");
    for (const name of ["001_initial", "004_lyrics_embeddings", "012_track_profiles", "013_song_analysis", "014_playback_history", "015_content_hash"]) {
      db.exec(readFileSync(`src-tauri/migrations/${name}.sql`, "utf8"));
    }
    db.exec(`
      INSERT INTO library_tracks(id,path,origin,added_at) VALUES
        ('a','/a','local',0), ('b','/b','local',0), ('c','/restored','local',0), ('d','/d','generated',0);
      INSERT INTO library_features(track_id,bpm) VALUES ('a',80), ('b',90);
      INSERT INTO playback_events(turn_id,started_at,track_id,path) VALUES ('play',1,'a','/a');
      INSERT INTO library_lyrics_embeddings VALUES ('a','ly','test',1,x'00',1);
      CREATE TRIGGER block_delete BEFORE DELETE ON library_tracks WHEN OLD.id='b'
        BEGIN SELECT RAISE(ABORT, 'interrupted'); END;
    `);
    executeMock.mockImplementation(async (sql: string, params: string[]) => ({
      rowsAffected: db.prepare(sql).run(...params).changes,
    }));
    const candidates = ["a","b","c","d"].map(id => ({ id, path: "/" + id }));
    const remaining = () => db.prepare("SELECT id FROM library_tracks ORDER BY id").all().map(row => row.id);
    await expect(pruneMissingTracks(candidates)).rejects.toThrow("interrupted");
    expect(remaining()).toEqual(["a", "b", "c", "d"]);
    expect(db.prepare("SELECT track_id FROM library_features").all()).toHaveLength(2);
    expect(db.prepare("SELECT track_id FROM library_lyrics_embeddings").all()).toHaveLength(1);
    db.exec("DROP TRIGGER block_delete");
    expect(await pruneMissingTracks(candidates)).toBe(2);
    expect(remaining()).toEqual(["c", "d"]);
    expect(db.prepare("SELECT track_id FROM library_features").all()).toHaveLength(0);
    expect(db.prepare("SELECT track_id FROM library_lyrics_embeddings").all()).toHaveLength(0);
    expect(db.prepare("SELECT track_id, path FROM playback_events").all()).toEqual([{ track_id: "a", path: "/a" }]);
  } finally {
    db.close();
  }
});
