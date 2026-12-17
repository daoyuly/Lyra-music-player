//! Local DSP over bounded intro, middle and tail windows.
//! A failed seek leaves that window unavailable; we do not decode through the gap.

use lofty::{config::ParseOptions, file::AudioFile, probe::Probe};
use rustfft::{num_complex::Complex, FftPlanner};
use std::path::Path;

use rodio::{Decoder, Source};
use serde::Serialize;
use std::fs::File;
use std::io::BufReader;
use std::time::Duration;

const ANALYSIS_VERSION: u32 = 2;
const WINDOW: Duration = Duration::from_secs(10);
const MIN_SIGNAL_RMS: f32 = 0.0001;
const MAX_WINDOW_FRAMES: usize = 1_920_000; // 10 seconds at 192 kHz.

#[derive(Debug, Clone, Copy, Serialize)]
pub struct AudioFeatures {
    /// Pooled RMS energy over all channels in the decoded windows, normalized to [0, 1].
    pub energy: f32,
    /// Legacy name for spectral brightness (centroid / Nyquist), not emotional pleasure.
    pub valence: f32,
    /// Detected beats-per-minute in [60, 200], or 0 when detection is
    /// inconclusive (silence, no discernible periodic onsets, etc).
    pub bpm: u32,
    /// Duration of the source in milliseconds (from the file header).
    pub duration_ms: u64,
    pub analysis_version: u32,
    pub acoustics: AcousticAnalysis,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SampleCoverage {
    Missing,
    Single,
    Partial,
    Full,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct AcousticSegment {
    pub rms: f32,
    /// Relative to the loudest sampled section; absent without a comparison.
    pub relative_energy: Option<f32>,
    pub bpm: Option<u32>,
    pub rhythm_strength: Option<f32>,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct AcousticSegments {
    pub intro: Option<AcousticSegment>,
    pub middle: Option<AcousticSegment>,
    pub tail: Option<AcousticSegment>,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct AcousticAnalysis {
    pub coverage: SampleCoverage,
    pub segments: AcousticSegments,
    /// 1 - quietest/loudest RMS across comparable windows.
    pub dynamic_range: Option<f32>,
    /// Strongest measured periodic rhythm among the available windows.
    pub rhythm_bpm: Option<u32>,
    pub rhythm_strength: Option<f32>,
}

/// Compute RMS of the buffer, clamped to [0, 1].
pub fn compute_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum_sq: f32 = samples.iter().map(|s| s * s).sum();
    let rms = (sum_sq / samples.len() as f32).sqrt();
    rms.clamp(0.0, 1.0)
}

/// Spectral centroid over a single FFT of the buffer (Hann-windowed).
/// Returns centroid / Nyquist in [0, 1]. Empty buffers return 0.
pub fn compute_spectral_centroid(samples: &[f32], sample_rate: u32) -> f32 {
    // Round buffer length to nearest power of 2 up to 4096. Larger FFTs
    // stall on huge buffers without meaningfully improving centroid.
    if samples.is_empty() || sample_rate == 0 {
        return 0.0;
    }
    let n = 4096.min(samples.len().next_power_of_two() >> 0);
    let n = if n < 64 { 64 } else { n };
    let take = n.min(samples.len());
    if take < 64 {
        return 0.0;
    }
    // Hann window
    let mut buf: Vec<Complex<f32>> = (0..take)
        .map(|i| {
            let w = 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / (take as f32 - 1.0)).cos();
            Complex::new(samples[i] * w, 0.0)
        })
        .collect();
    // Zero-pad to n
    buf.resize(n, Complex::new(0.0, 0.0));

    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(n);
    fft.process(&mut buf);

    // Half spectrum only (real FFT). Compute weighted centroid.
    let half = n / 2;
    let mut numerator = 0.0f32;
    let mut denominator = 0.0f32;
    for k in 0..half {
        let mag = buf[k].norm();
        let freq = k as f32 * sample_rate as f32 / n as f32;
        numerator += freq * mag;
        denominator += mag;
    }
    if denominator == 0.0 {
        return 0.0;
    }
    let centroid_hz = numerator / denominator;
    let nyquist = sample_rate as f32 / 2.0;
    (centroid_hz / nyquist).clamp(0.0, 1.0)
}

/// Beat tracker via spectral-flux onset envelope + autocorrelation.
/// Returns detected BPM in [60, 200], or 0 when the signal is silent
/// or has no periodic onset structure worth reporting. Sprint 12.
pub fn compute_bpm(samples: &[f32], sample_rate: u32) -> u32 {
    compute_rhythm(samples, sample_rate).map_or(0, |(bpm, _)| bpm)
}

fn compute_rhythm(samples: &[f32], sample_rate: u32) -> Option<(u32, f32)> {
    const FRAME: usize = 1024;
    const HOP: usize = 512;
    if samples.len() < (sample_rate as usize).saturating_mul(3).max(FRAME * 4) || sample_rate == 0 {
        return None;
    }
    let frame_rate = sample_rate as f32 / HOP as f32; // frames per second
    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(FRAME);
    let window: Vec<f32> = (0..FRAME)
        .map(|k| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * k as f32 / (FRAME as f32 - 1.0)).cos())
        .collect();
    let mut buf = vec![Complex::new(0.0, 0.0); FRAME];
    let mut scratch = vec![Complex::new(0.0, 0.0); fft.get_inplace_scratch_len()];

    // 1) Spectral flux per hop.
    let mut prev_mag = vec![0.0f32; FRAME / 2];
    let mut flux: Vec<f32> = Vec::with_capacity(samples.len() / HOP);
    let mut peak_flux_ratio = 0.0f32;
    for (i, samples) in samples.windows(FRAME).step_by(HOP).enumerate() {
        for (k, bin) in buf.iter_mut().enumerate() {
            *bin = Complex::new(samples[k] * window[k], 0.0);
        }
        fft.process_with_scratch(&mut buf, &mut scratch);
        let mut sum_positive = 0.0f32;
        let mut total_mag = 0.0f32;
        for k in 0..FRAME / 2 {
            let mag = buf[k].norm();
            sum_positive += (mag - prev_mag[k]).max(0.0);
            total_mag += mag;
            prev_mag[k] = mag;
        }
        if i > 0 {
            flux.push(sum_positive);
            if total_mag > 0.0 {
                peak_flux_ratio = peak_flux_ratio.max(sum_positive / total_mag);
            }
        }
    }
    if flux.len() < 32 || peak_flux_ratio < 0.035 {
        return None;
    }

    // 2) Normalize by mean, half-wave rectify to isolate onsets.
    let mean_flux = flux.iter().sum::<f32>() / flux.len() as f32;
    if mean_flux == 0.0 {
        return None;
    }
    let onset: Vec<f32> = flux
        .iter()
        .map(|&v| (v / mean_flux - 1.0).max(0.0))
        .collect();

    // 3) Autocorrelation over the plausible tempo range [60, 200] BPM.
    let min_lag = ((frame_rate * 60.0 / 200.0).floor() as usize).max(1);
    let max_lag = (frame_rate * 60.0 / 60.0).ceil() as usize;
    let max_lag = max_lag.min(onset.len() / 2);
    if max_lag <= min_lag {
        return None;
    }

    let onset_energy = onset.iter().map(|x| x * x).sum::<f32>();
    if onset_energy <= 0.0 {
        return None;
    }
    let mut best_lag = min_lag;
    let mut best_score = 0.0f32;
    for lag in min_lag..=max_lag {
        let mut s = 0.0f32;
        for k in 0..(onset.len() - lag) {
            s += onset[k] * onset[k + lag];
        }
        if s > best_score {
            best_score = s;
            best_lag = lag;
        }
    }
    let strength = (best_score / onset_energy).clamp(0.0, 1.0);
    if strength < 0.25 {
        return None;
    }

    let bpm = 60.0 * frame_rate / best_lag as f32;
    Some((bpm.round().clamp(60.0, 200.0) as u32, strength))
}

fn header_duration(path: &Path) -> Option<Duration> {
    // Rodio 0.19's Symphonia adapter can misconvert fractional durations.
    // Use the scanner's metadata backend for seek positions, without reading tags.
    Probe::open(path)
        .ok()?
        .guess_file_type()
        .ok()?
        .options(ParseOptions::new().read_tags(false))
        .read()
        .ok()
        .map(|file| file.properties().duration())
        .filter(|duration| !duration.is_zero())
}

fn read_window(
    decoder: &mut Decoder<BufReader<File>>,
    frames: usize,
    channels: usize,
) -> (Vec<f32>, u64) {
    let mut samples = decoder.take(frames * channels);
    let mut reference = Vec::with_capacity(frames);
    let (reference_channel, mut sum_sq) = if channels > 1 {
        // Compare a bounded PCM prefix, then keep one fixed signed channel
        // for the whole window. This avoids phase cancellation and switching artifacts.
        let probe_frames = frames.min(MAX_WINDOW_FRAMES / channels);
        let probe: Vec<_> = samples.by_ref().take(probe_frames * channels).collect();
        let mut channel_energy = [0u64; 64];
        for frame in probe.chunks_exact(channels) {
            for (energy, &sample) in channel_energy.iter_mut().zip(frame) {
                *energy += i32::from(sample).pow(2) as u64;
            }
        }
        let channel = (0..channels).max_by_key(|&ch| channel_energy[ch]).unwrap();
        reference.extend(
            probe
                .chunks_exact(channels)
                .map(|frame| f32::from(frame[channel]) / f32::from(i16::MAX)),
        );
        (channel, channel_energy.iter().sum())
    } else {
        (0, 0)
    };

    'frames: loop {
        let mut frame_energy = 0;
        let mut signed_sample = 0;
        for channel in 0..channels {
            let Some(sample) = samples.next() else {
                break 'frames;
            };
            frame_energy += i32::from(sample).pow(2) as u64;
            if channel == reference_channel {
                signed_sample = sample;
            }
        }
        sum_sq += frame_energy;
        reference.push(f32::from(signed_sample) / f32::from(i16::MAX));
    }
    (reference, sum_sq)
}

fn pcm_rms(sum_sq: u64, sample_count: usize) -> f32 {
    ((sum_sq as f64 / sample_count.max(1) as f64).sqrt() / f64::from(i16::MAX)).min(1.0) as f32
}

/// Analyze up to 10 seconds at each of three non-overlapping positions.
pub fn extract(path: &Path) -> Result<AudioFeatures, AudioFeaturesError> {
    let file = File::open(path)?;
    let reader = BufReader::new(file);
    let mut decoder =
        Decoder::new(reader).map_err(|e| AudioFeaturesError::Decode(e.to_string()))?;

    let sample_rate = decoder.sample_rate();
    let channels = decoder.channels() as usize;
    if sample_rate == 0 || !(1..=64).contains(&channels) {
        return Err(AudioFeaturesError::Decode(
            "unsupported sample format".into(),
        ));
    }
    let duration = header_duration(path);
    let windows = match duration.filter(|total| *total >= Duration::from_secs(6)) {
        Some(total) => {
            let width = WINDOW.min(total / 3);
            [
                Some((Duration::ZERO, width)),
                Some(((total - width) / 2, width)),
                Some((total - width, width)),
            ]
        }
        None => [
            Some((Duration::ZERO, duration.unwrap_or(WINDOW).min(WINDOW))),
            None,
            None,
        ],
    };

    let mut segments = [None; 3];
    let mut total_samples = 0usize;
    let mut total_energy = 0u64;
    let mut brightness = 0.0;
    let mut rhythm = None::<(u32, f32)>;
    for (index, window) in windows.into_iter().enumerate() {
        let Some((start, width)) = window else {
            continue;
        };
        if !start.is_zero() && decoder.try_seek(start).is_err() {
            continue;
        }
        // A sample-count ceiling also bounds memory for unusual sample rates.
        let frames =
            ((width.as_secs_f64() * sample_rate as f64) as usize).clamp(1, MAX_WINDOW_FRAMES);
        let (reference, sum_sq) = read_window(&mut decoder, frames, channels);
        if reference.is_empty() && index == 0 {
            return Err(AudioFeaturesError::Decode("no audio frames".into()));
        }
        if index != 0 && reference.len() < frames / 2 {
            continue;
        }
        let sample_count = reference.len() * channels;
        let rms = pcm_rms(sum_sq, sample_count);
        if index == 0 {
            brightness = compute_spectral_centroid(&reference, sample_rate);
        }
        let segment_rhythm = (rms >= MIN_SIGNAL_RMS)
            .then(|| compute_rhythm(&reference, sample_rate))
            .flatten();
        if let Some((bpm, strength)) = segment_rhythm {
            if rhythm.map_or(true, |(_, best)| strength > best) {
                rhythm = Some((bpm, strength));
            }
        }
        segments[index] = Some(AcousticSegment {
            rms,
            relative_energy: None,
            bpm: segment_rhythm.map(|(bpm, _)| bpm),
            rhythm_strength: segment_rhythm.map(|(_, strength)| strength),
        });
        total_samples += sample_count;
        total_energy += sum_sq;
    }

    let count = segments.iter().flatten().count();
    let max_rms = segments.iter().flatten().map(|s| s.rms).fold(0.0, f32::max);
    let coverage = if max_rms < MIN_SIGNAL_RMS {
        SampleCoverage::Missing
    } else {
        match count {
            1 => SampleCoverage::Single,
            2 => SampleCoverage::Partial,
            _ => SampleCoverage::Full,
        }
    };
    let dynamic_range = if count >= 2 && coverage != SampleCoverage::Missing {
        let min_relative = segments.iter_mut().flatten().fold(1.0f32, |min, segment| {
            let relative = segment.rms / max_rms;
            segment.relative_energy = Some(relative);
            min.min(relative)
        });
        Some(1.0 - min_relative)
    } else {
        None
    };
    let [intro, middle, tail] = segments;

    Ok(AudioFeatures {
        energy: pcm_rms(total_energy, total_samples),
        valence: brightness,
        bpm: rhythm.map_or(0, |(bpm, _)| bpm),
        duration_ms: duration
            .or_else(|| decoder.total_duration())
            .map_or(0, |d| d.as_millis().min(u64::MAX as u128) as u64),
        analysis_version: ANALYSIS_VERSION,
        acoustics: AcousticAnalysis {
            coverage,
            segments: AcousticSegments {
                intro,
                middle,
                tail,
            },
            dynamic_range,
            rhythm_bpm: rhythm.map(|(bpm, _)| bpm),
            rhythm_strength: rhythm.map(|(_, strength)| strength),
        },
    })
}

#[derive(Debug, thiserror::Error)]
pub enum AudioFeaturesError {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("decode: {0}")]
    Decode(String),
}

// ─── Tauri command ──────────────────────────────────────────────────────────

/// `invoke("audio_extract_features", { path })` → AudioFeatures.
/// String error is what Tauri commands must surface.
#[tauri::command]
pub async fn audio_extract_features(path: String) -> Result<AudioFeatures, String> {
    tokio::task::spawn_blocking(move || extract(Path::new(&path)))
        .await
        .map_err(|e| format!("join: {}", e))?
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::PI;

    #[test]
    fn rms_of_empty_is_zero() {
        assert_eq!(compute_rms(&[]), 0.0);
    }

    #[test]
    fn rms_of_zeros_is_zero() {
        let zeros = vec![0.0f32; 1000];
        assert_eq!(compute_rms(&zeros), 0.0);
    }

    #[test]
    fn rms_of_constant_matches_amplitude() {
        let buf = vec![0.5f32; 1000];
        let r = compute_rms(&buf);
        assert!((r - 0.5).abs() < 1e-4, "expected ~0.5, got {}", r);
    }

    #[test]
    fn rms_clamps_to_one() {
        let buf = vec![10.0f32; 100];
        assert_eq!(compute_rms(&buf), 1.0);
    }

    #[test]
    fn spectral_centroid_of_1khz_sine_is_low() {
        // 1 kHz sine at 44.1 kHz sample rate: centroid ≈ 1000/22050 ≈ 0.045
        let sr = 44_100u32;
        let n = 4096usize;
        let samples: Vec<f32> = (0..n)
            .map(|i| (2.0 * PI * 1000.0 * i as f32 / sr as f32).sin() * 0.8)
            .collect();
        let c = compute_spectral_centroid(&samples, sr);
        assert!(c > 0.02 && c < 0.10, "expected ~0.045, got {}", c);
    }

    #[test]
    fn spectral_centroid_of_higher_sine_is_higher() {
        let sr = 44_100u32;
        let n = 4096usize;
        let low: Vec<f32> = (0..n)
            .map(|i| (2.0 * PI * 500.0 * i as f32 / sr as f32).sin())
            .collect();
        let high: Vec<f32> = (0..n)
            .map(|i| (2.0 * PI * 5000.0 * i as f32 / sr as f32).sin())
            .collect();
        let cl = compute_spectral_centroid(&low, sr);
        let ch = compute_spectral_centroid(&high, sr);
        assert!(
            ch > cl,
            "high sine ({}) should exceed low sine ({})",
            ch,
            cl
        );
    }

    #[test]
    fn spectral_centroid_of_empty_is_zero() {
        assert_eq!(compute_spectral_centroid(&[], 44_100), 0.0);
    }

    // Sprint 12: BPM detection tests --------------------------------------

    #[test]
    fn bpm_of_empty_is_zero() {
        assert_eq!(compute_bpm(&[], 44_100), 0);
    }

    #[test]
    fn bpm_of_silence_is_zero() {
        let sr = 44_100u32;
        let silence = vec![0.0f32; sr as usize * 5];
        assert_eq!(compute_bpm(&silence, sr), 0);
    }

    #[test]
    fn bpm_of_120bpm_click_track_detects_120() {
        // Click every 0.5s = 120 BPM. Each click is a 10ms pulse of
        // white-noise-ish content so spectral flux has something to
        // latch onto.
        let sr = 44_100u32;
        let seconds = 8.0f32;
        let n = (sr as f32 * seconds) as usize;
        let period_samples = sr as usize / 2; // 0.5s → 120 BPM
        let mut buf = vec![0.0f32; n];
        let click_len = (sr as f32 * 0.010) as usize;
        for k in 0..(n / period_samples) {
            let start = k * period_samples;
            for j in 0..click_len {
                if start + j < n {
                    // deterministic pseudo-noise
                    let phase = (start + j) as f32 * 12.34;
                    buf[start + j] = 0.8 * phase.sin() * (1.0 - j as f32 / click_len as f32);
                }
            }
        }
        let bpm = compute_bpm(&buf, sr);
        // Allow ±5 BPM slack because 44.1 kHz / 512 hop = 86.13 fps
        // and lag quantisation for 120 BPM is ~1 BPM per lag step.
        assert!(
            (bpm as i32 - 120).abs() <= 5,
            "expected ≈120 BPM, got {}",
            bpm
        );
    }
}
