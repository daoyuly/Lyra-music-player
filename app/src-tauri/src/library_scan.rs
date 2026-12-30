use serde::{Deserialize, Serialize};
use std::path::Path;
use walkdir::WalkDir;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ScannedTrack {
    pub path: String,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub duration_ms: Option<u64>,
}

#[derive(Debug, thiserror::Error)]
pub enum LibraryScanError {
    #[error("曲库目录不可用，请检查路径或权限后重试。{0}")]
    BadRoot(String),
    #[error("曲库扫描不完整，已保留原索引，请检查权限后重试。{0}")]
    Traversal(#[from] walkdir::Error),
    #[error("曲库扫描不完整，已保留原索引，请检查目录后重试。{0}")]
    Io(#[from] std::io::Error),
}

const AUDIO_EXTS: &[&str] = &["mp3", "flac", "wav", "m4a", "ogg", "aac", "opus"];

fn is_audio(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| AUDIO_EXTS.iter().any(|e| e.eq_ignore_ascii_case(s)))
        .unwrap_or(false)
}

pub fn scan_directory(root: &Path) -> Result<Vec<ScannedTrack>, LibraryScanError> {
    Ok(walk(root, false)?.tracks)
}

#[derive(Debug, Default, Serialize)]
pub struct ScanReport {
    // Same namespace as ScannedTrack.path, including Windows verbatim drive
    // and UNC prefixes. Never strip them from paths passed to the decoder.
    pub canonical_root: String,
    pub tracks: Vec<ScannedTrack>,
    pub unsupported: usize,
    pub undecodable: usize,
}

pub async fn scan_for_import(path: String) -> Result<ScanReport, String> {
    tauri::async_runtime::spawn_blocking(move || walk(Path::new(&path), true))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

fn walk(root: &Path, check_playback: bool) -> Result<ScanReport, LibraryScanError> {
    if !root.metadata()?.is_dir() {
        return Err(LibraryScanError::BadRoot(root.display().to_string()));
    }
    let canonical_root = root.canonicalize()?;
    let mut out = ScanReport {
        canonical_root: canonical_root
            .to_str()
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "无法识别目录名"))?
            .to_owned(),
        ..ScanReport::default()
    };
    // The caller uses absence from a successful scan to reconcile the index.
    // Never turn an unreadable subtree into a list of "removed" recordings.
    for entry in WalkDir::new(&canonical_root) {
        let entry = entry?;
        let path = entry.path();
        if !is_audio(path) {
            let name = entry.file_name();
            if entry.file_type().is_file()
                && name != ".DS_Store"
                && !name.eq_ignore_ascii_case("desktop.ini")
                && !name.eq_ignore_ascii_case("Thumbs.db")
            {
                out.unsupported += 1;
            }
            continue;
        }
        if !path.metadata()?.is_file() {
            continue;
        }
        let abs = path.canonicalize()?;
        let path = abs.to_str().ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "无法识别文件名")
        })?;
        if check_playback {
            // Match audio.rs and probe one sample only. A file access error
            // invalidates the walk, while a codec failure is local to this file.
            let reader = std::io::BufReader::new(std::fs::File::open(&abs)?);
            if rodio::Decoder::new(reader)
                .ok()
                .and_then(|mut d| d.next())
                .is_none()
            {
                out.undecodable += 1;
                continue;
            }
        }
        let (title, artist, album, duration_ms) = read_metadata(&abs);
        out.tracks.push(ScannedTrack {
            path: path.to_owned(),
            title,
            artist,
            album,
            duration_ms,
        });
    }
    Ok(out)
}

// Files can reappear or a volume can disappear between the walk and the DB
// reconciliation. Confirm the whole batch before deleting even one old row.
fn confirm_missing(root: &Path, paths: Vec<String>) -> Result<Vec<String>, LibraryScanError> {
    let resolved = root.canonicalize()?;
    let mut missing = Vec::new();
    for path in paths {
        let candidate = Path::new(&path);
        let under_root = candidate.starts_with(&resolved) || candidate.starts_with(root);
        if under_root
            && !candidate
                .components()
                .any(|c| c == std::path::Component::ParentDir)
            && is_audio(candidate)
            && !candidate.try_exists()?
        {
            missing.push(path);
        }
    }
    // In particular, ENOENT for an unmounted root does not prove any file
    // was deleted. An empty mount point is also insufficient evidence.
    if root.read_dir()?.next().transpose()?.is_none() {
        return Err(LibraryScanError::BadRoot(root.display().to_string()));
    }
    Ok(missing)
}

#[tauri::command]
pub async fn library_confirm_missing(
    root: String,
    paths: Vec<String>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || confirm_missing(Path::new(&root), paths))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

fn read_metadata(path: &Path) -> (Option<String>, Option<String>, Option<String>, Option<u64>) {
    use lofty::file::AudioFile;
    use lofty::file::TaggedFileExt;
    use lofty::tag::Accessor;

    let Ok(file) = lofty::read_from_path(path) else {
        return (None, None, None, None);
    };
    let props = file.properties();
    let dur = Some(props.duration().as_millis() as u64);
    let tag = file.primary_tag().or_else(|| file.first_tag());
    let (title, artist, album) = tag
        .map(|t| {
            (
                t.title().map(|s| s.to_string()),
                t.artist().map(|s| s.to_string()),
                t.album().map(|s| s.to_string()),
            )
        })
        .unwrap_or((None, None, None));
    (title, artist, album, dur)
}

fn content_stamp(path: &Path) -> Option<String> {
    if !is_audio(path) {
        return None;
    }
    let info = path.metadata().ok()?;
    let mtime = info
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    info.is_file()
        .then(|| format!("{}:{}", info.len(), mtime.as_nanos()))
}

#[tauri::command]
pub async fn library_content_stamps(paths: Vec<String>) -> Result<Vec<Option<String>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        paths.iter().map(|p| content_stamp(Path::new(p))).collect()
    })
    .await
    .map_err(|error| error.to_string())
}

// Stream files one at a time on the blocking pool. Missing/unreadable tracks
// retain a null hash and can be retried on the next launch or library scan.
fn content_hash(path: &Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    if !is_audio(path) || !path.is_file() {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let mut hash = Sha256::new();
    let bytes = std::io::copy(&mut file, &mut hash).ok()?;
    (bytes > 0).then(|| format!("{:x}", hash.finalize()))
}

#[tauri::command]
pub async fn library_content_hashes(paths: Vec<String>) -> Result<Vec<Option<String>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        paths.iter().map(|p| content_hash(Path::new(p))).collect()
    })
    .await
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_batch_preserves_positions_and_recognizes_renamed_copies() {
        let root = tempfile::tempdir().unwrap();
        let paths: Vec<_> = ["a.mp3", "missing.mp3", "b.MP3", "other.mp3", "empty.mp3"]
            .map(|name| root.path().join(name).to_string_lossy().into_owned())
            .into();
        std::fs::write(&paths[0], b"abc").unwrap();
        std::fs::copy(&paths[0], &paths[2]).unwrap();
        std::fs::write(&paths[3], b"abd").unwrap();
        std::fs::write(&paths[4], b"").unwrap();
        let stamps = tauri::async_runtime::block_on(library_content_stamps(paths.clone())).unwrap();
        assert!(stamps[0].as_ref().unwrap().starts_with("3:"));
        assert_eq!(stamps[1], None);
        let hashes = tauri::async_runtime::block_on(library_content_hashes(paths)).unwrap();
        assert_eq!(
            hashes[0].as_deref(),
            Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
        assert_eq!(hashes[0], hashes[2]);
        assert_ne!(hashes[0], hashes[3]);
        assert_eq!(hashes[1], None);
        assert_eq!(hashes[4], None);
    }
}
