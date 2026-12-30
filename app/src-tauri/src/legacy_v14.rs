// Two development migrations shipped before their SQL was finalized. Repair
// only that exact pair. All other versions still undergo normal SQLx validation.
use sqlx::{Connection, SqliteConnection};

pub(super) const OLD_13: &str = "4A6B04A5798A174FE7A6357C2F254028CD58F5CAEA978E3707295C215B6FA6D2AD09327967B023057D07E8D078848298";
pub(super) const OLD_14: &str = "7E9389B9148532F58C2CD98C2825B8E790C3B0C303E1EECB8E953402F4762EDD10540D91C36C651FF1ABB3E4C0FA11C1";

pub(super) async fn reconcile(db: &mut SqliteConnection) -> Result<(), sqlx::Error> {
    let mut tx = db.begin().await?;
    let known: bool = sqlx::query_scalar(
        "SELECT MAX(version) = 14 AND COUNT(*) = 14 AND MIN(success) = 1
         AND MAX(CASE WHEN version=13 THEN hex(checksum) ELSE '' END) = ?
         AND MAX(CASE WHEN version=14 THEN hex(checksum) ELSE '' END) = ?
         FROM _sqlx_migrations",
    )
    .bind(OLD_13)
    .bind(OLD_14)
    .fetch_one(&mut *tx)
    .await?;
    if !known {
        return tx.rollback().await;
    }

    // Verify the pre-existing columns and recreate the missing v13 guards.
    // v15 performs the idempotent v14 history backfill without losing starts.
    sqlx::raw_sql(
        "SELECT analysis_version, acoustics_json FROM library_features LIMIT 0;
         SELECT feature_version FROM library_track_profiles LIMIT 0;
         SELECT turn_id, started_at, track_id, path, title, artist, album, duration_ms
         FROM playback_events LIMIT 0;",
    )
    .execute(&mut *tx)
    .await?;
    let (_, guards) = include_str!("../migrations/013_song_analysis.sql")
        .split_once("CREATE TRIGGER")
        .expect("migration 013 must remain immutable");
    sqlx::raw_sql(&format!("CREATE TRIGGER{guards}"))
        .execute(&mut *tx)
        .await?;

    // Pin the exact reconciled revisions. Later edits must still fail validation.
    sqlx::query(
        "UPDATE _sqlx_migrations SET checksum = CASE version
         WHEN 13 THEN X'4a481a31bfbce69215f0d39a7e43f99b60fbf0ea941a285ac955409a9842bc4f2840b2c285af0d7ddd7da34e34fa9301'
         WHEN 14 THEN X'46b0c4dba00c002d376719b37dcff47d7734db4e5f201c838cf7cc76f4e95dbaeae81871899938bd4b10c0a512042817'
         END WHERE version IN (13,14)",
    ).execute(&mut *tx).await?;
    tx.commit().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha384};

    #[test]
    fn only_repairs_the_known_pair_and_allows_the_next_upgrade() {
        tauri::async_runtime::block_on(async {
            let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
            let v13 = include_str!("../migrations/013_song_analysis.sql");
            let v14 = include_str!("../migrations/014_playback_history.sql");
            for sql in [
                include_str!("../migrations/001_initial.sql"),
                include_str!("../migrations/012_track_profiles.sql"),
                v13.split_once("CREATE TRIGGER").unwrap().0,
                v14,
            ] {
                sqlx::raw_sql(sql).execute(&mut db).await.unwrap();
            }
            sqlx::raw_sql(&format!(
                "CREATE TABLE _sqlx_migrations(version INTEGER PRIMARY KEY, success INTEGER, checksum BLOB);
                 WITH RECURSIVE versions(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM versions WHERE n<14)
                 INSERT INTO _sqlx_migrations SELECT n,1,X'00' FROM versions;
                 UPDATE _sqlx_migrations SET checksum=X'{OLD_13}' WHERE version=13;"
            )).execute(&mut db).await.unwrap();
            reconcile(&mut db).await.unwrap();
            let count = "SELECT COUNT(*) FROM sqlite_master WHERE type='trigger'";
            assert_eq!(
                sqlx::query_scalar::<_, i64>(count)
                    .fetch_one(&mut db)
                    .await
                    .unwrap(),
                0
            );
            sqlx::query(&format!(
                "UPDATE _sqlx_migrations SET checksum=X'{OLD_14}' WHERE version=14"
            ))
            .execute(&mut db)
            .await
            .unwrap();
            reconcile(&mut db).await.unwrap();
            reconcile(&mut db).await.unwrap();
            assert_eq!(
                sqlx::query_scalar::<_, i64>(count)
                    .fetch_one(&mut db)
                    .await
                    .unwrap(),
                3
            );
            for (version, sql) in [(13, v13), (14, v14)] {
                let actual: Vec<u8> =
                    sqlx::query_scalar("SELECT checksum FROM _sqlx_migrations WHERE version=?")
                        .bind(version)
                        .fetch_one(&mut db)
                        .await
                        .unwrap();
                assert_eq!(actual, Sha384::digest(sql.as_bytes()).to_vec());
            }
            sqlx::raw_sql(include_str!("../migrations/015_content_hash.sql"))
                .execute(&mut db)
                .await
                .unwrap();
        });
    }
}
