use lyra_lib::library_scan::scan_directory;
use std::path::PathBuf;

fn fixture_lib() -> PathBuf {
    let mut p = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    p.push("tests/fixtures/lib");
    p
}

#[test]
fn scan_finds_wav_files() {
    let results = scan_directory(&fixture_lib()).expect("scan should succeed");
    assert!(results.iter().any(|t| t.path.ends_with(".wav")));
}

#[test]
fn scan_returns_absolute_paths() {
    let results = scan_directory(&fixture_lib()).expect("scan should succeed");
    for t in &results {
        let p = std::path::Path::new(&t.path);
        assert!(p.is_absolute(), "path {} is not absolute", t.path);
    }
}

#[test]
fn scan_ignores_non_audio_extensions() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("readme.txt"), "not audio").unwrap();
    let results = scan_directory(root.path()).expect("scan");
    assert!(results.is_empty());
}

#[test]
fn scan_missing_dir_returns_error() {
    let res = scan_directory(&PathBuf::from("/nonexistent/xyz"));
    assert!(res.is_err());
}

#[cfg(unix)]
#[test]
fn unreadable_subtree_rejects_the_entire_scan_then_recovers() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let a = root.path().join("A");
    let b = root.path().join("B");
    for dir in [&a, &b] {
        std::fs::create_dir(dir).unwrap();
        std::fs::write(dir.join("song.mp3"), b"fake").unwrap();
    }
    assert_eq!(scan_directory(root.path()).unwrap().len(), 2);
    std::fs::set_permissions(&b, std::fs::Permissions::from_mode(0o000)).unwrap();
    let denied = std::fs::read_dir(&b).is_err(); // root can bypass chmod in CI.
    let scan = scan_directory(root.path());
    std::fs::set_permissions(&b, std::fs::Permissions::from_mode(0o700)).unwrap();
    if denied {
        assert!(scan.unwrap_err().to_string().contains("扫描不完整"));
    }
    assert_eq!(scan_directory(root.path()).unwrap().len(), 2);
}

#[cfg(unix)]
#[test]
fn unreadable_audio_link_never_yields_a_partial_success() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("good.wav"), b"fake").unwrap();
    std::os::unix::fs::symlink("absent", root.path().join("missing.wav")).unwrap();
    let err = scan_directory(root.path()).unwrap_err();
    assert!(err.to_string().contains("扫描不完整"));
}

#[test]
fn confirms_only_vanished_paths_below_the_root_and_rejects_lost_roots() {
    use lyra_lib::library_scan::library_confirm_missing;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("library");
    std::fs::create_dir(&root).unwrap();
    let gone = root.join("gone.mp3").to_string_lossy().into_owned();
    let restored = root.join("restored.wav").to_string_lossy().into_owned();
    let outside = temp.path().join("other.mp3").to_string_lossy().into_owned();
    let confirm = || {
        tauri::async_runtime::block_on(library_confirm_missing(
            root.to_string_lossy().into_owned(),
            vec![gone.clone(), restored.clone(), outside.clone()],
        ))
    };
    std::fs::write(&restored, b"fake").unwrap();
    assert_eq!(confirm().unwrap(), vec![gone.clone()]);
    std::fs::remove_file(&restored).unwrap();
    assert!(confirm().is_err());
    std::fs::remove_dir(&root).unwrap();
    assert!(confirm().is_err());
}

#[test]
fn import_distinguishes_empty_unsupported_corrupt_and_playable_files() {
    use lyra_lib::library_scan::scan_for_import;
    let root = tempfile::tempdir().unwrap();
    let scan = || {
        tauri::async_runtime::block_on(scan_for_import(root.path().to_string_lossy().into_owned()))
            .unwrap()
    };
    std::fs::write(root.path().join(".DS_Store"), b"").unwrap();
    let empty = scan();
    assert!(empty.tracks.is_empty());
    assert_eq!((empty.unsupported, empty.undecodable), (0, 0));
    std::fs::write(root.path().join("cover.jpg"), b"cover").unwrap();
    assert_eq!(scan().unsupported, 1);
    std::fs::write(root.path().join("01.mp3"), b"bad audio").unwrap();
    let corrupt = scan();
    assert_eq!(corrupt.undecodable, 1);
    assert!(corrupt.tracks.is_empty());
    std::fs::copy(fixture_lib().join("song-a.wav"), root.path().join("02.wav")).unwrap();
    let mixed = scan();
    assert_eq!(mixed.undecodable, 1);
    assert_eq!(mixed.tracks.len(), 1);
    assert!(mixed.tracks[0].path.ends_with("02.wav"));
}

#[cfg(unix)]
#[test]
fn import_reports_denied_access_and_accepts_a_retry() {
    use lyra_lib::library_scan::scan_for_import;
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("private");
    std::fs::create_dir(&folder).unwrap();
    std::fs::copy(fixture_lib().join("song-a.wav"), folder.join("song.wav")).unwrap();
    let scan =
        || tauri::async_runtime::block_on(scan_for_import(folder.to_string_lossy().into_owned()));
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o000)).unwrap();
    let denied = std::fs::read_dir(&folder).is_err();
    let result = scan();
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    if denied {
        assert!(result.unwrap_err().contains("os error 13"));
    }
    assert_eq!(scan().unwrap().tracks.len(), 1);
}

#[test]
fn canonical_paths_roundtrip_through_scan_playback_and_removal() {
    use lyra_lib::library_scan::{library_confirm_missing, scan_for_import};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("音乐 2026");
    std::fs::create_dir(&root).unwrap();
    for ignored in ["Desktop.ini", "Thumbs.db"] {
        std::fs::write(root.join(ignored), b"").unwrap();
    }
    let file = root.join("雨声 #1.wav");
    std::fs::copy(fixture_lib().join("song-a.wav"), &file).unwrap();
    let chosen = root.to_str().unwrap().to_string();
    let scan = || tauri::async_runtime::block_on(scan_for_import(chosen.clone())).unwrap();
    let report = scan();
    assert_eq!(report.unsupported, 0);
    assert_eq!(report.tracks.len(), 1);
    let path = report.tracks[0].path.clone();
    assert_eq!(
        std::path::Path::new(&path).parent().unwrap(),
        std::path::Path::new(&report.canonical_root)
    );
    assert_eq!(scan().tracks[0].path, path);
    let reader = std::io::BufReader::new(std::fs::File::open(&path).unwrap());
    assert!(rodio::Decoder::new(reader).unwrap().next().is_some());
    std::fs::remove_file(file).unwrap();
    let escape = root.join("../outside.wav").to_string_lossy().into_owned();
    let gone =
        tauri::async_runtime::block_on(library_confirm_missing(chosen, vec![path.clone(), escape]))
            .unwrap();
    assert_eq!(gone, [path]);
}
