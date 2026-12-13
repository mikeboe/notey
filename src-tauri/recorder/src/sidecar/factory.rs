//! What the protocol loop builds a session from: audio sources (seam S2),
//! the speech engine (S3) and the VAD, each either real or the test fake a
//! hidden command-line flag selects.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use notey_recorder_protocol::Stream;

use crate::engine::{EngineError, ScriptedEngine, SpeechEngine, Transcription};
use crate::native_engine::TranscribeCppEngine;
use crate::source::{AudioSource, Frames, SourceError, WavSource, ZeroSource};
use crate::vad::{SileroVad, SpeechScorer, VadError};

/// What `start` asks of the audio sources.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceRequest {
    pub echo_cancellation: bool,
    /// Processes the system-audio tap must not record (Notey itself).
    pub exclude_pids: Vec<u32>,
}

/// Why no sources could be built; becomes an `error` event with `code`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{detail}")]
pub struct CaptureError {
    /// Protocol error code, e.g. `CAPTURE_UNAVAILABLE` or `MIC_DENIED`.
    pub code: &'static str,
    pub detail: String,
}

/// Builds the audio sources of a new session (seam S2): real capture, or
/// WAV files for tests and development.
pub trait SourceFactory: Send {
    /// At most one source per stream.
    fn sources(
        &mut self,
        request: &SourceRequest,
    ) -> Result<Vec<Box<dyn AudioSource>>, CaptureError>;
}

/// The platform's microphone and system audio: on macOS 14.4+ the
/// AVAudioEngine microphone and a process tap; elsewhere unavailable.
#[derive(Debug, Default)]
pub struct SystemSources;

impl SourceFactory for SystemSources {
    #[cfg(target_os = "macos")]
    fn sources(
        &mut self,
        request: &SourceRequest,
    ) -> Result<Vec<Box<dyn AudioSource>>, CaptureError> {
        macos::sources(request)
    }

    #[cfg(not(target_os = "macos"))]
    fn sources(
        &mut self,
        _request: &SourceRequest,
    ) -> Result<Vec<Box<dyn AudioSource>>, CaptureError> {
        Err(CaptureError {
            code: "CAPTURE_UNAVAILABLE",
            detail: "audio capture is not available on this platform".to_owned(),
        })
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::time::Instant;

    use log::warn;
    use objc2_foundation::{NSOperatingSystemVersion, NSProcessInfo};

    use super::{CaptureError, SourceRequest};
    use notey_recorder_protocol::Stream;

    use crate::source::{
        AudioSource, FailedSource, MicError, MicSource, SystemSource, prepare_hal,
    };

    /// Process taps need 14.2; the feature's minimum is 14.4 (CON-1).
    const MINIMUM: NSOperatingSystemVersion = NSOperatingSystemVersion {
        majorVersion: 14,
        minorVersion: 4,
        patchVersion: 0,
    };

    /// *Me* always (its failure fails the start: `MIC_DENIED` or
    /// `CAPTURE_UNAVAILABLE`); *Them* from the process tap. A tap that
    /// cannot be created still yields a *Them* source, one that fails on its
    /// first call: the session ends *Them* with `SOURCE_FAILED` (log) and
    /// `notice SYSTEM_AUDIO_UNAVAILABLE` (bar) and goes on
    /// with *Me*, exactly as when the tap fails after the start gave up
    /// waiting for it.
    pub(super) fn sources(
        request: &SourceRequest,
    ) -> Result<Vec<Box<dyn AudioSource>>, CaptureError> {
        let unavailable = |detail: String| CaptureError {
            code: "CAPTURE_UNAVAILABLE",
            detail,
        };
        if !NSProcessInfo::processInfo().isOperatingSystemAtLeastVersion(MINIMUM) {
            return Err(unavailable(
                "transcription needs macOS 14.4 or later".to_owned(),
            ));
        }
        prepare_hal();
        // Both streams count from the same instant, so their positions
        // compare.
        let origin = Instant::now();
        let me = MicSource::open(request.echo_cancellation, origin).map_err(|e| match e {
            MicError::Denied(detail) => CaptureError {
                code: "MIC_DENIED",
                detail,
            },
            MicError::Unavailable(detail) => unavailable(detail),
        })?;
        let them: Box<dyn AudioSource> = match SystemSource::open(&request.exclude_pids, origin) {
            Ok(them) => Box::new(them),
            Err(e) => {
                warn!("system audio unavailable, transcribing the microphone only: {e}");
                Box::new(FailedSource::new(Stream::Them, e))
            }
        };
        let sources: Vec<Box<dyn AudioSource>> = vec![Box::new(me), them];
        Ok(sources)
    }
}

/// `--test-sources <me.wav>[,<them>]`: test audio delivered in real time.
#[derive(Debug, Clone)]
pub struct WavSources {
    pub me: PathBuf,
    pub them: Option<TestThem>,
}

/// The *Them* half of `--test-sources`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TestThem {
    /// A WAV file.
    Wav(PathBuf),
    /// `@zeros`: exact digital zeros as long as the *Me* file, as a process
    /// tap delivers without the system-audio permission.
    Zeros,
}

impl TestThem {
    /// The `--test-sources` value that selects [`TestThem::Zeros`].
    pub const ZEROS: &'static str = "@zeros";
}

impl SourceFactory for WavSources {
    fn sources(
        &mut self,
        _request: &SourceRequest,
    ) -> Result<Vec<Box<dyn AudioSource>>, CaptureError> {
        let open = |path: &Path, stream| {
            WavSource::open(path, stream)
                .map(WavSource::paced)
                .map_err(|e| CaptureError {
                    code: "CAPTURE_UNAVAILABLE",
                    detail: e.to_string(),
                })
        };
        let me = open(&self.me, Stream::Me)?;
        let them: Option<Box<dyn AudioSource>> = match &self.them {
            None => None,
            Some(TestThem::Wav(path)) => Some(Box::new(open(path, Stream::Them)?)),
            Some(TestThem::Zeros) => Some(Box::new(
                ZeroSource::new(Stream::Them, me.file_samples()).paced(),
            )),
        };
        let mut sources: Vec<Box<dyn AudioSource>> = vec![Box::new(me)];
        sources.extend(them);
        Ok(sources)
    }
}

/// The latest peak level of each stream, `0.0..=1.0`, as `f32` bits.
#[derive(Debug, Clone, Default)]
pub(super) struct Levels {
    me: Arc<AtomicU32>,
    them: Arc<AtomicU32>,
}

impl Levels {
    fn slot(&self, stream: Stream) -> &Arc<AtomicU32> {
        match stream {
            Stream::Me => &self.me,
            Stream::Them => &self.them,
        }
    }

    /// `(me, them)`.
    pub(super) fn get(&self) -> (f32, f32) {
        let read = |slot: &AtomicU32| f32::from_bits(slot.load(Ordering::Relaxed));
        (read(&self.me), read(&self.them))
    }

    /// Wraps `source` so every delivery updates its stream's level.
    pub(super) fn tap(&self, source: Box<dyn AudioSource>) -> Box<dyn AudioSource> {
        let level = Arc::clone(self.slot(source.stream()));
        Box::new(LevelTap {
            inner: source,
            level,
        })
    }
}

/// Measures the peak of every delivery on the capture thread (cheap, no
/// locks) for the `level` events.
struct LevelTap {
    inner: Box<dyn AudioSource>,
    level: Arc<AtomicU32>,
}

impl AudioSource for LevelTap {
    fn stream(&self) -> Stream {
        self.inner.stream()
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        let frames = self.inner.next_frames();
        let peak = match &frames {
            Ok(Some(f)) => f.samples.iter().fold(0.0_f32, |m, s| m.max(s.abs())),
            _ => 0.0,
        };
        self.level.store(peak.min(1.0).to_bits(), Ordering::Relaxed);
        frames
    }

    fn rebuild(&mut self) -> Result<(), SourceError> {
        self.inner.rebuild()
    }
}

/// Which speech engine sessions use.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineMode {
    /// transcribe-cpp with the downloaded model.
    Native,
    /// `--test-engine scripted[:<file>]`: the file's lines in call order, or
    /// `chunk 1`, `chunk 2`, … without a file.
    Scripted(Option<Vec<String>>),
    /// `--test-engine failing`: every call fails.
    Failing,
    /// Unit tests: loading never ends, like a native load hung in Metal
    /// setup; the model path is recorded in [`HUNG_LOADS`].
    #[cfg(test)]
    HangingLoad,
}

/// The model paths of the loads [`EngineMode::HangingLoad`] hangs in.
#[cfg(test)]
pub(super) static HUNG_LOADS: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

impl EngineMode {
    /// Loads the engine for the model at `model` (ignored by the fakes).
    /// Blocks: the native model may take up to the load timeout (SDD S3:
    /// 180 s on the first Metal use), so the sidecar calls it on the model
    /// thread.
    pub(super) fn load(&self, model: &Path) -> Result<Box<dyn SpeechEngine>, EngineError> {
        Ok(match self {
            Self::Native => Box::new(TranscribeCppEngine::load(model)?),
            Self::Scripted(Some(texts)) => Box::new(ScriptedEngine::new(texts.clone())),
            Self::Scripted(None) => Box::new(CountingEngine(0)),
            Self::Failing => Box::new(FailingEngine),
            #[cfg(test)]
            Self::HangingLoad => {
                HUNG_LOADS
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push(model.to_owned());
                loop {
                    std::thread::park();
                }
            }
        })
    }
}

/// Answers `chunk 1`, `chunk 2`, … forever.
struct CountingEngine(u64);

impl SpeechEngine for CountingEngine {
    fn transcribe(&mut self, _samples: &[f32]) -> Result<Transcription, EngineError> {
        self.0 += 1;
        Ok(Transcription {
            text: format!("chunk {}", self.0),
            language: None,
        })
    }
}

/// Fails every call, like a model that cannot run.
struct FailingEngine;

impl SpeechEngine for FailingEngine {
    fn transcribe(&mut self, _samples: &[f32]) -> Result<Transcription, EngineError> {
        Err(EngineError::Failed(
            "the test engine always fails".to_owned(),
        ))
    }
}

/// Which VAD the chunkers use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VadMode {
    /// Silero from the command's `vadPath`.
    #[default]
    Silero,
    /// `--test-vad energy`: a frame is speech when it is loud, so test tones
    /// chunk deterministically (Silero ignores them).
    Energy,
}

impl VadMode {
    pub(super) fn scorer(self, vad_path: &Path) -> Result<Scorer, VadError> {
        match self {
            Self::Silero => SileroVad::new(vad_path).map(Scorer::Silero),
            Self::Energy => Ok(Scorer::Energy),
        }
    }
}

/// The scorer of either [`VadMode`].
pub(super) enum Scorer {
    Silero(SileroVad),
    Energy,
}

/// Samples per frame of the energy VAD (Silero's at 16 kHz).
const ENERGY_FRAME: usize = 512;
/// RMS above which a frame counts as speech.
const ENERGY_THRESHOLD: f32 = 0.01;

impl SpeechScorer for Scorer {
    fn frame_samples(&self) -> usize {
        match self {
            Self::Silero(vad) => vad.frame_samples(),
            Self::Energy => ENERGY_FRAME,
        }
    }

    fn score(&mut self, frames: &[f32]) -> Result<Vec<f32>, VadError> {
        match self {
            Self::Silero(vad) => vad.score(frames),
            Self::Energy => Ok(frames
                .chunks(ENERGY_FRAME)
                .map(|frame| {
                    let power = frame.iter().map(|s| s * s).sum::<f32>() / frame.len() as f32;
                    if power.sqrt() > ENERGY_THRESHOLD {
                        0.9
                    } else {
                        0.0
                    }
                })
                .collect()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_energy_vad_marks_loud_frames_as_speech() {
        let mut scorer = Scorer::Energy;
        let mut pcm = vec![0.0; ENERGY_FRAME];
        pcm.extend(std::iter::repeat_n(0.1, ENERGY_FRAME));
        assert_eq!(scorer.score(&pcm).expect("scores"), vec![0.0, 0.9]);
    }

    #[test]
    fn a_level_tap_reports_the_peak_of_the_last_delivery() {
        struct Two(u8);
        impl AudioSource for Two {
            fn stream(&self) -> Stream {
                Stream::Them
            }
            fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
                self.0 += 1;
                Ok((self.0 == 1).then(|| Frames {
                    t0_samples: 0,
                    samples: vec![0.1, -0.5, 0.2],
                }))
            }
        }
        let levels = Levels::default();
        let mut tapped = levels.tap(Box::new(Two(0)));
        tapped.next_frames().expect("frames");
        assert_eq!(levels.get(), (0.0, 0.5));
        tapped.next_frames().expect("end");
        assert_eq!(levels.get(), (0.0, 0.0));
    }

    #[test]
    fn a_level_tap_forwards_rebuilds() {
        let zeros = ZeroSource::new(Stream::Them, 3200);
        let rebuilds = zeros.rebuilds();
        let mut tapped = Levels::default().tap(Box::new(zeros));
        tapped.next_frames().expect("frames");
        tapped.rebuild().expect("rebuild");
        assert_eq!(rebuilds.positions(), vec![1600]);
    }

    #[test]
    fn test_sources_with_zeros_deliver_them_as_long_as_me() {
        let dir = tempfile::tempdir().expect("temp dir");
        let me = dir.path().join("me.wav");
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 16_000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(&me, spec).expect("create wav");
        for _ in 0..2000 {
            w.write_sample(100_i16).expect("write");
        }
        w.finalize().expect("finalize");
        let request = SourceRequest {
            echo_cancellation: true,
            exclude_pids: vec![],
        };
        let mut factory = WavSources {
            me,
            them: Some(TestThem::Zeros),
        };
        let mut sources = factory.sources(&request).expect("sources");
        assert_eq!(sources.len(), 2);
        let them = &mut sources[1];
        assert_eq!(them.stream(), Stream::Them);
        let mut delivered = 0;
        while let Some(frames) = them.next_frames().expect("read") {
            assert!(frames.samples.iter().all(|&s| s == 0.0));
            delivered += frames.samples.len();
        }
        assert_eq!(delivered, 2000);
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn system_sources_are_unavailable_off_macos() {
        let request = SourceRequest {
            echo_cancellation: true,
            exclude_pids: vec![],
        };
        let err = SystemSources.sources(&request).err().expect("unavailable");
        assert_eq!(err.code, "CAPTURE_UNAVAILABLE");
    }
}
