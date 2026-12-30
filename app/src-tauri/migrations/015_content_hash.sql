ALTER TABLE library_tracks ADD COLUMN content_hash TEXT;
ALTER TABLE library_tracks ADD COLUMN content_stamp TEXT;
ALTER TABLE playback_events ADD COLUMN content_hash TEXT;
CREATE INDEX idx_playback_track ON playback_events(track_id);

-- The library is hashed asynchronously. Preserve snapshots both when a track
-- finishes hashing after playback and when playback uses a cached, unhashed row.
CREATE TRIGGER playback_hash_on_track_update
AFTER UPDATE OF content_hash ON library_tracks WHEN NEW.content_hash IS NOT NULL
BEGIN
  UPDATE playback_events SET content_hash = NEW.content_hash
  WHERE track_id = NEW.id AND content_hash IS NULL;
END;

CREATE TRIGGER playback_hash_on_start
AFTER INSERT ON playback_events WHEN NEW.content_hash IS NULL
BEGIN
  UPDATE playback_events
  SET content_hash = (SELECT content_hash FROM library_tracks WHERE id = NEW.track_id)
  WHERE turn_id = NEW.turn_id;
END;

-- Older builds could record completed turns without writing playback events.
-- Keep actual start timestamps for all turns already logged by the player.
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
  AND typeof(p.song_id) = 'text' AND trim(p.song_id) <> ''
ON CONFLICT(turn_id) DO NOTHING;
