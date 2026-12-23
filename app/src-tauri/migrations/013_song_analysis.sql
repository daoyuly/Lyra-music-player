-- Version 0 identifies pre-segment acoustic measurements and DJ profiles.
ALTER TABLE library_features ADD COLUMN analysis_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE library_features ADD COLUMN acoustics_json TEXT;
ALTER TABLE library_track_profiles ADD COLUMN feature_version INTEGER NOT NULL DEFAULT 0;

-- A background extraction can finish while reloading the library. These work
-- even on plugin connections where SQLite foreign-key enforcement is off.
CREATE TRIGGER delete_analysis_with_track AFTER DELETE ON library_tracks BEGIN
  DELETE FROM library_features WHERE track_id = OLD.id;
  DELETE FROM library_track_profiles WHERE track_id = OLD.id;
END;

CREATE TRIGGER skip_analysis_for_removed_track BEFORE INSERT ON library_features
WHEN NOT EXISTS (SELECT 1 FROM library_tracks WHERE id = NEW.track_id) BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER skip_profile_for_removed_track BEFORE INSERT ON library_track_profiles
WHEN NOT EXISTS (SELECT 1 FROM library_tracks WHERE id = NEW.track_id) BEGIN
  SELECT RAISE(IGNORE);
END;
