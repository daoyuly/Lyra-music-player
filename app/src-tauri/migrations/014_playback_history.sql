-- Independent snapshots survive a library rescan or a deleted track.
CREATE TABLE playback_events (
  turn_id TEXT PRIMARY KEY NOT NULL,
  started_at INTEGER NOT NULL,
  track_id TEXT NOT NULL,
  path TEXT,
  title TEXT,
  artist TEXT,
  album TEXT,
  duration_ms INTEGER
);
CREATE INDEX idx_playback_started_at ON playback_events(started_at);

-- A turn was often inserted before starting audio. Only positive listening
-- progress or a natural completion is sufficient evidence for legacy rows.
WITH played AS (
  SELECT id, timestamp,
         CASE WHEN json_valid(agent_response_json)
           THEN json_extract(agent_response_json, '$.song_id') END AS song_id
  FROM dialogue_turns
  WHERE CASE WHEN json_valid(user_reaction_json) THEN
    json_extract(user_reaction_json, '$.behavioral.completed') = 1 OR
    CAST(json_extract(user_reaction_json, '$.behavioral.listen_duration_ms') AS INTEGER) > 0
  ELSE 0 END
)
INSERT INTO playback_events (turn_id, started_at, track_id, path, title, artist, album, duration_ms)
SELECT p.id, p.timestamp, p.song_id, t.path, t.title, t.artist, t.album, t.duration_ms
FROM played p LEFT JOIN library_tracks t ON t.id = p.song_id
WHERE typeof(p.id) = 'text' AND trim(p.id) <> ''
  AND typeof(p.song_id) = 'text' AND trim(p.song_id) <> '';
