use lyra_lib::audio_features::{extract, AudioFeatures, SampleCoverage};
use std::io::Write;
use std::path::PathBuf;

fn fixture(name: &str) -> PathBuf {
    let mut p = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    p.push("tests/fixtures");
    p.push(name);
    p
}

#[test]
fn extract_returns_features_from_silence_fixture() {
    let f: AudioFeatures = extract(&fixture("silence_1s.wav")).expect("extract");
    // Silence should measure near-zero energy.
    assert!(f.energy <= 0.01, "expected ~0 energy, got {}", f.energy);
    // Centroid of pure silence is 0.0 by construction.
    assert!(f.valence >= 0.0 && f.valence <= 1.0);
    // Duration parsing from header should give something non-zero.
    assert!(f.duration_ms > 0, "expected non-zero duration_ms");
    assert_eq!(f.acoustics.coverage, SampleCoverage::Missing);
    assert!(f.acoustics.dynamic_range.is_none());
    assert!(f.acoustics.rhythm_bpm.is_none());
}

fn wav_with_section_amplitudes(
    amplitudes: &[i16],
    secs_per_section: u32,
) -> tempfile::NamedTempFile {
    let sample_rate = 8000u32;
    let samples_per_section = sample_rate * secs_per_section;
    let size = 2 * samples_per_section * amplitudes.len() as u32;
    let mut wav = tempfile::NamedTempFile::new().unwrap();
    wav.write_all(b"RIFF").unwrap();
    wav.write_all(&(36 + size).to_le_bytes()).unwrap();
    wav.write_all(b"WAVEfmt \x10\0\0\0\x01\0\x01\0").unwrap();
    wav.write_all(&sample_rate.to_le_bytes()).unwrap();
    wav.write_all(&(2 * sample_rate).to_le_bytes()).unwrap();
    wav.write_all(b"\x02\0\x10\0data").unwrap();
    wav.write_all(&size.to_le_bytes()).unwrap();
    for &amplitude in amplitudes {
        let tone: Vec<_> = (0..samples_per_section)
            .flat_map(|i| (if i % 20 < 10 { amplitude } else { -amplitude }).to_le_bytes())
            .collect();
        wav.write_all(&tone).unwrap();
    }
    wav.flush().unwrap();
    wav
}

fn stereo_click_track(left: i16, right: i16) -> tempfile::NamedTempFile {
    let sample_rate = 8192u32;
    let frames = 5 * sample_rate;
    let size = 4 * frames;
    let mut wav = tempfile::NamedTempFile::new().unwrap();
    wav.write_all(b"RIFF").unwrap();
    wav.write_all(&(36 + size).to_le_bytes()).unwrap();
    wav.write_all(b"WAVEfmt \x10\0\0\0\x01\0\x02\0").unwrap();
    wav.write_all(&sample_rate.to_le_bytes()).unwrap();
    wav.write_all(&(4 * sample_rate).to_le_bytes()).unwrap();
    wav.write_all(b"\x04\0\x10\0data").unwrap();
    wav.write_all(&size.to_le_bytes()).unwrap();
    let samples: Vec<_> = (0..frames)
        .flat_map(|i| {
            // A 1024 Hz pulse for the first 1/16 of each half-second beat.
            let sign = if i % 4096 >= 256 {
                0
            } else if i % 8 < 4 {
                1
            } else {
                -1
            };
            [left * sign, right * sign]
                .into_iter()
                .flat_map(i16::to_le_bytes)
        })
        .collect();
    wav.write_all(&samples).unwrap();
    wav.flush().unwrap();
    wav
}

#[test]
fn antiphase_stereo_retains_energy_rhythm_and_brightness() {
    let wav = stereo_click_track(16384, -16384);
    let f = extract(wav.path()).unwrap();
    assert_eq!(f.acoustics.coverage, SampleCoverage::Single);
    let intro = f.acoustics.segments.intro.unwrap();
    let expected_rms = (16384.0 / f32::from(i16::MAX)) / 4.0;
    assert!((f.energy - expected_rms).abs() < 0.0001, "{f:?}");
    assert!((intro.rms - expected_rms).abs() < 0.0001, "{f:?}");
    assert_eq!(intro.bpm, Some(120));
    assert_eq!(f.acoustics.rhythm_bpm, Some(120));
    assert_eq!(f.bpm, 120);
    assert!(f.valence > 0.1, "{f:?}");
}

#[test]
fn stereo_energy_includes_silent_channel_but_rhythm_uses_active_channel() {
    let wav = stereo_click_track(0, -16384);
    let f = extract(wav.path()).unwrap();
    let expected_rms = (16384.0 / f32::from(i16::MAX)) / (4.0 * 2.0_f32.sqrt());
    assert!((f.energy - expected_rms).abs() < 0.0001, "{f:?}");
    assert!((f.acoustics.segments.intro.unwrap().rms - expected_rms).abs() < 0.0001);
    assert_eq!(f.bpm, 120);
    assert!(f.valence > 0.1, "{f:?}");
}

#[test]
fn extracts_relative_energy_from_three_distant_windows() {
    let wav = wav_with_section_amplitudes(&[1000, 1000, 12000, 1000, 6000], 12);
    let f = extract(wav.path()).unwrap();
    assert_eq!(f.analysis_version, 2);
    assert_eq!(f.acoustics.coverage, SampleCoverage::Full);
    let segments = f.acoustics.segments;
    assert!(segments.intro.unwrap().relative_energy.unwrap() < 0.1);
    assert_eq!(segments.middle.unwrap().relative_energy, Some(1.0));
    assert!((segments.tail.unwrap().relative_energy.unwrap() - 0.5).abs() < 0.01);
    assert!(f.acoustics.dynamic_range.unwrap() > 0.9);
}

#[test]
fn single_segment_has_no_inter_segment_dynamics() {
    let wav = wav_with_section_amplitudes(&[6000], 2);
    let f = extract(wav.path()).unwrap();
    assert_eq!(f.acoustics.coverage, SampleCoverage::Single);
    assert!(f
        .acoustics
        .segments
        .intro
        .unwrap()
        .relative_energy
        .is_none());
    assert!(f.acoustics.segments.middle.is_none());
    assert!(f.acoustics.segments.tail.is_none());
    assert!(f.acoustics.dynamic_range.is_none());
    assert!(f.acoustics.rhythm_bpm.is_none());
}

#[test]
fn extract_missing_file_returns_error() {
    let e = extract(&PathBuf::from("/does/not/exist.wav"));
    assert!(e.is_err());
}
