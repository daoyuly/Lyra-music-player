import Database from "@tauri-apps/plugin-sql";

export const DB_URL = "sqlite:lyra.db";

// Native startup migrates before opening the window. Share the first pool
// load and schema probe across concurrent callers.
let connection: Promise<Database> | null = null;

export function getDb(): Promise<Database> {
  if (!connection) {
    const pending = Database.load(DB_URL).then(async db => {
      // Catch a replaced database or unexpected pool path before writes.
      await db.select("SELECT t.content_hash, t.content_stamp, p.content_hash AS playback_hash FROM library_tracks t, playback_events p LIMIT 0");
      return db;
    });
    connection = pending;
    void pending.catch(() => {
      if (connection === pending) connection = null;
    });
  }
  return connection;
}

export function invalidateDb(): void {
  connection = null;
}
