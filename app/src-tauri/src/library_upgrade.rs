// Use the same SQLx migration history and SQL checksums as tauri-plugin-sql.
// Keeping the entire upgrade in one transaction also covers the v14 repair.
use crate::legacy_v14;
use sqlx::{
    migrate::{Migrate, Migrator},
    sqlite::SqliteConnectOptions,
    Connection, SqliteConnection,
};
use std::{fs, io, path::Path};

const BACKUP_DIR: &str = "upgrade-backups";

static MIGRATIONS: Migrator = sqlx::migrate!();
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub(super) async fn prepare(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir)?;
    let path = dir.join("lyra.db");
    let options = SqliteConnectOptions::new().filename(&path);
    let mut db = SqliteConnection::connect_with(&options.clone().create_if_missing(true)).await?;
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let tracked: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='_sqlx_migrations')",
    )
    .fetch_one(&mut *tx)
    .await?;
    let applied = if tracked {
        tx.list_applied_migrations().await?
    } else {
        vec![]
    };
    if applied.is_empty() {
        let has_tables: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT IN ('_sqlx_migrations','sqlite_sequence'))",
        ).fetch_one(&mut *tx).await?;
        if has_tables {
            return Err("数据库缺少迁移记录，已停止升级".into());
        }
    } else {
        // Do not fill holes in an unknown migration history.
        if !applied
            .iter()
            .map(|m| m.version)
            .eq(MIGRATIONS.iter().take(applied.len()).map(|m| m.version))
        {
            return Err("数据库版本未知或迁移记录不连续，已停止升级".into());
        }
        if applied.len() < MIGRATIONS.iter().count() {
            let version = applied.last().unwrap().version;
            backup(dir, &options, version).await?;
            if version == 14 {
                legacy_v14::reconcile(&mut tx).await?;
            }
        }
    }
    MIGRATIONS.run_direct(&mut *tx).await?;
    tx.commit().await?;
    db.close().await?;
    Ok(())
}

// VACUUM INTO includes committed WAL pages. The caller holds the writer lock
// and has made no changes, so this second connection sees the pre-upgrade state.
async fn backup(dir: &Path, options: &SqliteConnectOptions, version: i64) -> Result<()> {
    let folder = dir.join(BACKUP_DIR);
    fs::create_dir_all(&folder)?;
    verify_directory(&folder)?;
    let name = format!("lyra-v{version}-{}-{}", crate::now_ms(), std::process::id());
    let partial = folder.join(format!("{name}.partial"));
    let dest = folder.join(format!("{name}.db"));
    if dest.try_exists()? {
        return Err("同名备份已存在，请重试".into());
    }
    let mut open = fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let file = open.open(&partial)?;
    let result: Result<()> = async {
        let mut reader = SqliteConnection::connect_with(options).await?;
        sqlx::query("VACUUM INTO ?")
            .bind(partial.to_str().ok_or("备份路径无效")?)
            .execute(&mut reader)
            .await?;
        reader.close().await?;
        let mut check = SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(&partial)
                .read_only(true),
        )
        .await?;
        let status: String = sqlx::query_scalar("PRAGMA integrity_check")
            .fetch_one(&mut check)
            .await?;
        check.close().await?;
        if status != "ok" {
            return Err(format!("备份完整性校验失败：{status}").into());
        }
        file.sync_all()?;
        drop(file);
        fs::rename(&partial, dest)?;
        #[cfg(unix)]
        fs::File::open(&folder)?.sync_all()?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_file(partial);
    }
    result
}

fn verify_directory(folder: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(folder)?;
    // Windows directory junctions can point outside the app's data directory.
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "升级备份路径不能是重解析点",
            ));
        }
    }
    if !metadata.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "升级备份路径必须是普通目录",
        ));
    }
    Ok(())
}

fn owned_snapshot(name: &str) -> bool {
    let Some(stem) = name
        .strip_suffix(".db")
        .or_else(|| name.strip_suffix(".partial"))
    else {
        return false;
    };
    let Some(fields) = stem.strip_prefix("lyra-v") else {
        return false;
    };
    let mut parts = fields.split('-');
    let (Some(version), Some(timestamp), Some(pid), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    timestamp.len() == 13
        && [version, timestamp, pid]
            .iter()
            .all(|field| !field.is_empty() && field.bytes().all(|byte| byte.is_ascii_digit()))
}

// Only called by the existing explicit wipe action. Never recurse into a
// subdirectory or follow a directory or file symlink.
pub(super) fn wipe_backups(dir: &Path) -> io::Result<()> {
    let folder = dir.join(BACKUP_DIR);
    match verify_directory(&folder) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        other => other?,
    }
    for entry in fs::read_dir(&folder)? {
        let entry = entry?;
        if entry.file_type()?.is_file() && entry.file_name().to_str().is_some_and(owned_snapshot) {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use tempfile::tempdir;

    async fn open(path: &Path) -> Result<SqliteConnection> {
        Ok(SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(path)
                .create_if_missing(true),
        )
        .await?)
    }

    async fn seed(dir: &Path, version: i64) -> Result<SqliteConnection> {
        let mut db = open(&dir.join("lyra.db")).await?;
        sqlx::query("PRAGMA journal_mode=WAL")
            .execute(&mut db)
            .await?;
        db.ensure_migrations_table().await?;
        for migration in MIGRATIONS.iter().take(version as usize) {
            db.apply(migration).await?;
        }
        sqlx::raw_sql(r#"
            INSERT INTO library_tracks(id,path,origin,added_at) VALUES ('a','fixture.wav','local',0);
            INSERT INTO soul_state(agent_id,created_at,taste_base_json,dynamic_mood_json,proactive_budget_json,updated_at)
                VALUES ('dj','today','{"preference":"quiet"}','{}','{}',1);
            INSERT INTO dialogue_turns(id,timestamp,user_utterance_json,agent_response_json,user_reaction_json,current_emotion_json,emotion_delta_json)
              VALUES ('played',23,'{}','{"song_id":"a"}','{"behavioral":{"completed":true}}','{}','{}'),
                     ('preview',24,'{}','{"song_id":"a"}','{}','{}','{}');
        "#).execute(&mut db).await?;
        if version == 14 {
            sqlx::query(
                "INSERT INTO playback_events(turn_id,started_at,track_id) VALUES ('played',42,'a')",
            )
            .execute(&mut db)
            .await?;
        }
        Ok(db)
    }

    fn only_backup(dir: &Path) -> PathBuf {
        let files = fs::read_dir(dir.join("upgrade-backups"))
            .unwrap()
            .map(|f| f.unwrap().path())
            .collect::<Vec<_>>();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].extension().unwrap(), "db");
        files[0].clone()
    }

    async fn assert_record(db: &mut SqliteConnection, version: i64) -> Result<()> {
        assert_eq!(db.list_applied_migrations().await?.len(), version as usize);
        let data: (String, String, i64) = sqlx::query_as(
            "SELECT path, taste_base_json, (SELECT COUNT(*) FROM dialogue_turns) FROM library_tracks, soul_state"
        ).fetch_one(&mut *db).await?;
        assert_eq!(
            data,
            ("fixture.wav".into(), r#"{"preference":"quiet"}"#.into(), 2)
        );
        Ok(())
    }

    #[test]
    fn wipe_only_removes_generated_files() -> Result<()> {
        let dir = tempdir()?;
        wipe_backups(dir.path())?;
        let folder = dir.path().join(BACKUP_DIR);
        fs::create_dir(&folder)?;
        let owned = folder.join("lyra-v14-1800000000000-128.db");
        let partial = owned.with_extension("partial");
        let personal = folder.join("lyra-v14-manual-copy.db");
        let nested = folder.join("lyra-v12-1800000000000-220.db");
        fs::create_dir(&nested)?;
        for path in [&owned, &partial, &personal] {
            fs::write(path, b"fixture")?;
        }
        wipe_backups(dir.path())?;
        assert!(!owned.exists() && !partial.exists());
        assert!(personal.is_file() && nested.is_dir());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn refuses_linked_backup_directory_and_skips_linked_files() -> Result<()> {
        use std::os::unix::fs::symlink;
        let dir = tempdir()?;
        let external = tempdir()?;
        let name = "lyra-v14-1800000000000-128.db";
        let personal = external.path().join(name);
        fs::write(&personal, b"keep")?;
        let folder = dir.path().join(BACKUP_DIR);
        symlink(external.path(), &folder)?;
        assert!(wipe_backups(dir.path()).is_err());
        tauri::async_runtime::block_on(async {
            seed(dir.path(), 12).await?.close().await?;
            assert!(prepare(dir.path()).await.is_err());
            Ok::<(), Box<dyn std::error::Error>>(())
        })?;
        assert_eq!(fs::read_dir(external.path())?.count(), 1);
        fs::remove_file(&folder)?;
        fs::create_dir(&folder)?;
        symlink(&personal, folder.join(name))?;
        wipe_backups(dir.path())?;
        assert!(folder.join(name).is_symlink());
        assert_eq!(fs::read(personal)?, b"keep");
        Ok(())
    }

    #[test]
    fn empty_and_current_do_not_create_backups() -> Result<()> {
        tauri::async_runtime::block_on(async {
            let dir = tempdir()?;
            prepare(dir.path()).await?;
            prepare(dir.path()).await?;
            assert!(!dir.path().join("upgrade-backups").exists());
            let mut db = open(&dir.path().join("lyra.db")).await?;
            assert_eq!(
                db.list_applied_migrations().await?.len(),
                MIGRATIONS.iter().count()
            );
            Ok(())
        })
    }

    #[test]
    fn snapshots_wal_before_normal_or_legacy_upgrade_and_does_not_duplicate_plays() -> Result<()> {
        tauri::async_runtime::block_on(async {
            for (version, legacy) in [(12, false), (14, false), (14, true)] {
                let dir = tempdir()?;
                let mut old = seed(dir.path(), version).await?;
                if legacy {
                    sqlx::raw_sql(&format!(
                        "DROP TRIGGER delete_analysis_with_track;
                         DROP TRIGGER skip_analysis_for_removed_track;
                         DROP TRIGGER skip_profile_for_removed_track;
                         UPDATE _sqlx_migrations SET checksum=X'{}' WHERE version=13;
                         UPDATE _sqlx_migrations SET checksum=X'{}' WHERE version=14;",
                        legacy_v14::OLD_13,
                        legacy_v14::OLD_14
                    ))
                    .execute(&mut old)
                    .await?;
                }
                assert!(dir.path().join("lyra.db-wal").metadata()?.len() > 0);
                prepare(dir.path()).await?;
                prepare(dir.path()).await?;
                let mut snapshot = open(&only_backup(dir.path())).await?;
                assert_record(&mut snapshot, version).await?;
                if legacy {
                    let checksum: String = sqlx::query_scalar(
                        "SELECT hex(checksum) FROM _sqlx_migrations WHERE version=14",
                    )
                    .fetch_one(&mut snapshot)
                    .await?;
                    assert_eq!(checksum, legacy_v14::OLD_14);
                }
                assert_record(&mut old, MIGRATIONS.iter().count() as i64).await?;
                let starts: Vec<(String, i64)> =
                    sqlx::query_as("SELECT turn_id, started_at FROM playback_events")
                        .fetch_all(&mut old)
                        .await?;
                assert_eq!(
                    starts,
                    [("played".to_owned(), if version == 12 { 23 } else { 42 })]
                );
            }
            Ok(())
        })
    }

    #[test]
    fn rolls_back_earlier_migrations_after_failure_and_restores_snapshot() -> Result<()> {
        tauri::async_runtime::block_on(async {
            let dir = tempdir()?;
            let mut old = seed(dir.path(), 12).await?;
            // Force a failure after 13 and 14 have both completed.
            sqlx::query("CREATE INDEX idx_playback_track ON library_tracks(id)")
                .execute(&mut old)
                .await?;
            old.close().await?;
            assert!(prepare(dir.path())
                .await
                .unwrap_err()
                .to_string()
                .contains("idx_playback_track"));
            for path in [dir.path().join("lyra.db"), only_backup(dir.path())] {
                let mut db = open(&path).await?;
                assert_record(&mut db, 12).await?;
                assert!(sqlx::query("SELECT * FROM playback_events")
                    .execute(&mut db)
                    .await
                    .is_err());
                db.close().await?;
            }
            let restored = tempdir()?;
            fs::copy(only_backup(dir.path()), restored.path().join("lyra.db"))?;
            let mut recovered = open(&restored.path().join("lyra.db")).await?;
            assert_record(&mut recovered, 12).await
        })
    }

    #[test]
    fn refuses_unknown_checksum_or_unavailable_backup_directory() -> Result<()> {
        tauri::async_runtime::block_on(async {
            for conflict in [false, true] {
                let dir = tempdir()?;
                let mut old = seed(dir.path(), 14).await?;
                if conflict {
                    sqlx::query("UPDATE _sqlx_migrations SET checksum=X'FF' WHERE version=13")
                        .execute(&mut old)
                        .await?;
                } else {
                    fs::write(dir.path().join("upgrade-backups"), b"occupied")?;
                }
                let failure = prepare(dir.path()).await.unwrap_err();
                if conflict {
                    assert!(failure.to_string().contains("modified"));
                }
                assert_record(&mut old, 14).await?;
                assert!(sqlx::query("SELECT content_hash FROM library_tracks")
                    .execute(&mut old)
                    .await
                    .is_err());
            }
            Ok(())
        })
    }
}
