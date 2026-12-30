use sqlx::{Connection, SqliteConnection};

#[test]
fn upgrades_old_library_without_counting_previews_or_losing_plays_on_rescan() {
    tauri::async_runtime::block_on(async {
        let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql(include_str!("../migrations/001_initial.sql"))
            .execute(&mut db)
            .await
            .unwrap();
        sqlx::raw_sql(include_str!("../migrations/012_track_profiles.sql"))
            .execute(&mut db)
            .await
            .unwrap();
        sqlx::raw_sql(
            "PRAGMA foreign_keys = OFF;
             INSERT INTO library_tracks (id,path,origin,added_at) VALUES ('a','/a','local',0);
             INSERT INTO library_features (track_id,bpm) VALUES ('a',90);",
        )
        .execute(&mut db)
        .await
        .unwrap();

        for (id, song, behavioral) in [
            ("played", "a", r#"{"completed":true}"#),
            ("progress", "removed", r#"{"listen_duration_ms":750}"#),
            (
                "preview",
                "a",
                r#"{"completed":false,"listen_duration_ms":0}"#,
            ),
            ("skip-only", "a", r#"{"skipped":true}"#),
        ] {
            sqlx::query("INSERT INTO dialogue_turns VALUES (?, 100, '{}', ?, ?, '{}', '{}')")
                .bind(id)
                .bind(format!(r#"{{"song_id":"{song}"}}"#))
                .bind(format!(r#"{{"behavioral":{behavioral}}}"#))
                .execute(&mut db)
                .await
                .unwrap();
        }
        sqlx::raw_sql(
            r#"INSERT INTO dialogue_turns VALUES
               (NULL, 100, '{}', '{"song_id":"a"}', '{"behavioral":{"completed":true}}', '{}', '{}'),
               ('', 100, '{}', '{"song_id":"a"}', '{"behavioral":{"completed":true}}', '{}', '{}');"#,
        )
        .execute(&mut db)
        .await
        .unwrap();

        sqlx::raw_sql(include_str!("../migrations/013_song_analysis.sql"))
            .execute(&mut db)
            .await
            .unwrap();
        sqlx::raw_sql(include_str!("../migrations/014_playback_history.sql"))
            .execute(&mut db)
            .await
            .unwrap();

        sqlx::raw_sql(
            r#"UPDATE playback_events SET started_at = 123 WHERE turn_id = 'played';
               INSERT INTO dialogue_turns VALUES
               ('late', 110, '{}', '{"song_id":"a"}', '{"behavioral":{"completed":true}}', '{}', '{}'),
               ('invalid', 111, '{}', '{"song_id":"a"}', 'bad JSON', '{}', '{}');"#,
        )
        .execute(&mut db)
        .await
        .unwrap();
        sqlx::raw_sql(include_str!("../migrations/015_content_hash.sql"))
            .execute(&mut db)
            .await
            .unwrap();
        sqlx::raw_sql(
            "UPDATE library_tracks SET content_hash = 'first' WHERE id = 'a';
             INSERT INTO playback_events (turn_id, started_at, track_id) VALUES ('cached', 124, 'a');
             UPDATE library_tracks SET content_hash = 'second' WHERE id = 'a';",
        )
        .execute(&mut db)
        .await
        .unwrap();
        let snapshots: Vec<(String, i64, String)> = sqlx::query_as(
            "SELECT turn_id, started_at, content_hash FROM playback_events WHERE track_id = 'a' ORDER BY turn_id",
        ).fetch_all(&mut db).await.unwrap();
        assert_eq!(
            snapshots,
            vec![
                ("cached".into(), 124, "first".into()),
                ("late".into(), 110, "first".into()),
                ("played".into(), 123, "first".into()),
            ]
        );

        let version: i64 = sqlx::query_scalar("SELECT analysis_version FROM library_features")
            .fetch_one(&mut db)
            .await
            .unwrap();
        assert_eq!(version, 0);

        sqlx::raw_sql(
            "DELETE FROM library_tracks;
             INSERT INTO library_features (track_id,bpm) VALUES ('a',120);",
        )
        .execute(&mut db)
        .await
        .unwrap();
        let row_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM library_features")
            .fetch_one(&mut db)
            .await
            .unwrap();
        assert_eq!(row_count, 0);

        let remembered: Vec<(String, Option<String>)> =
            sqlx::query_as("SELECT turn_id, path FROM playback_events ORDER BY turn_id")
                .fetch_all(&mut db)
                .await
                .unwrap();
        assert_eq!(
            remembered,
            vec![
                ("cached".into(), None),
                ("late".into(), Some("/a".into())),
                ("played".into(), Some("/a".into())),
                ("progress".into(), None)
            ],
        );
    });
}
