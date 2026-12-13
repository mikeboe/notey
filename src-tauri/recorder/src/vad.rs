// Ported from Handy (https://github.com/cjpais/Handy), MIT License,
// Copyright (c) 2025 CJ Pais. Upstream commit
// da0efb5e43273ce8bd5901362079726b9843d62d, files
// src-tauri/src/audio_toolkit/vad/mod.rs and vad/silero.rs.
// Changes: only the scoring half (`SpeechScorer`) is kept, without the
// streaming `VoiceActivityDetector` supertrait; typed errors instead of
// anyhow; no process-wide CPU-only backend mask (the speech engine shares this
// process and needs Metal), the CPU is chosen per model instead.

//! Speech probabilities per audio frame: what the chunker cuts at.

use std::path::Path;

use transcribe_cpp::{Backend, Model, ModelOptions, VadSession, VadSessionOptions};

/// Sample rate of all audio the recorder chunks and transcribes: the spool's
/// rate, which the shared pending listing also reads WAVs at.
// Lossless: a `u32` fits a `usize` on every target with 32-bit or wider pointers.
pub const SAMPLE_RATE: usize = notey_recorder_protocol::spool::SAMPLE_RATE as usize;

/// Why speech could not be scored.
#[derive(Debug, thiserror::Error)]
pub enum VadError {
    #[error("failed to load the VAD model: {0}")]
    Load(#[source] transcribe_cpp::Error),
    #[error("the model does not support VAD: {0}")]
    NotVad(#[source] transcribe_cpp::Error),
    #[error("unsupported VAD model: {sample_rate} Hz, {frame_samples} samples per frame")]
    Unsupported {
        sample_rate: i32,
        frame_samples: i32,
    },
    #[error("failed to create the VAD session: {0}")]
    Session(#[source] transcribe_cpp::Error),
    #[error("expected whole {frame_samples}-sample frames, got {samples} samples")]
    PartialFrame {
        frame_samples: usize,
        samples: usize,
    },
    #[error("Silero VAD failed: {0}")]
    Score(#[source] transcribe_cpp::Error),
    #[error("VAD returned {got} probabilities for {expected} frames")]
    ProbabilityCount { expected: usize, got: usize },
}

/// A detector's own speech probabilities, before any threshold or smoothing.
pub trait SpeechScorer: Send {
    /// Mono 16 kHz samples per probability.
    fn frame_samples(&self) -> usize;

    /// One probability per frame of `frames`, which must be whole frames.
    /// Scoring carries on from the frames scored before, so a clip scored in
    /// pieces gets the same probabilities as scored in one go.
    fn score(&mut self, frames: &[f32]) -> Result<Vec<f32>, VadError>;
}

fn check_whole_frames(frames: &[f32], frame_samples: usize) -> Result<(), VadError> {
    if !frames.len().is_multiple_of(frame_samples) {
        return Err(VadError::PartialFrame {
            frame_samples,
            samples: frames.len(),
        });
    }
    Ok(())
}

/// Silero VAD through transcribe-cpp, on the CPU with one thread.
pub struct SileroVad {
    session: VadSession,
    frame_samples: usize,
}

impl SileroVad {
    /// Loads a Silero GGUF (e.g. the vendored `silero-vad-v6.2-F32.gguf`).
    pub fn new(model_path: impl AsRef<Path>) -> Result<Self, VadError> {
        let model = Model::load_with(
            model_path.as_ref(),
            &ModelOptions {
                backend: Backend::Cpu,
                device: None,
                ..Default::default()
            },
        )
        .map_err(VadError::Load)?;

        let info = model.vad_info().map_err(VadError::NotVad)?;
        let frame_samples = usize::try_from(info.frame_samples).unwrap_or(0);
        if usize::try_from(info.sample_rate).ok() != Some(SAMPLE_RATE) || frame_samples == 0 {
            return Err(VadError::Unsupported {
                sample_rate: info.sample_rate,
                frame_samples: info.frame_samples,
            });
        }

        // The session keeps the native model alive on its own.
        let session = model
            .vad_session_with(&VadSessionOptions { n_threads: 1 })
            .map_err(VadError::Session)?;

        Ok(Self {
            session,
            frame_samples,
        })
    }
}

impl SpeechScorer for SileroVad {
    fn frame_samples(&self) -> usize {
        self.frame_samples
    }

    fn score(&mut self, frames: &[f32]) -> Result<Vec<f32>, VadError> {
        check_whole_frames(frames, self.frame_samples)?;
        let result = self.session.stream_feed(frames).map_err(VadError::Score)?;

        // Whole frames in must score exactly that many frames; anything else
        // means the stream is out of step with the caller's framing.
        let expected = frames.len() / self.frame_samples;
        if result.probs.len() != expected {
            return Err(VadError::ProbabilityCount {
                expected,
                got: result.probs.len(),
            });
        }
        Ok(result.probs)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) const MODEL: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../resources/silero-vad-v6.2-F32.gguf"
    );

    #[test]
    fn silero_runs_on_512_sample_frames() {
        let vad = SileroVad::new(MODEL).unwrap();
        assert_eq!(vad.frame_samples(), 512);
    }

    #[test]
    fn silero_scores_the_same_in_pieces_and_frame_by_frame() {
        let mut vad = SileroVad::new(MODEL).unwrap();
        let frame = vad.frame_samples();
        let pcm: Vec<f32> = (0..frame * 600)
            .map(|i| (i as f32 * 0.013).sin() * (i as f32 * 0.0007).cos() * 0.2)
            .collect();
        let whole = vad.score(&pcm).unwrap();
        assert_eq!(whole.len(), 600);

        let mut pieces = SileroVad::new(MODEL).unwrap();
        let mut scored = pieces.score(&pcm[..frame * 250]).unwrap();
        scored.extend(pieces.score(&pcm[frame * 250..]).unwrap());
        assert_eq!(scored, whole);

        let mut by_frame = SileroVad::new(MODEL).unwrap();
        let fed: Vec<f32> = pcm
            .chunks(frame)
            .flat_map(|chunk| by_frame.score(chunk).unwrap())
            .collect();
        assert_eq!(fed, whole);

        assert!(matches!(
            vad.score(&pcm[..frame + 1]),
            Err(VadError::PartialFrame { .. })
        ));
    }

    #[test]
    fn silero_hears_no_speech_in_silence() {
        let mut vad = SileroVad::new(MODEL).unwrap();
        let probs = vad.score(&vec![0.0; 512 * 100]).unwrap();
        assert!(probs.iter().all(|&p| p < 0.35), "{probs:?}");
    }

    #[test]
    fn a_missing_model_is_a_load_error() {
        assert!(matches!(
            SileroVad::new("/nonexistent/silero.gguf"),
            Err(VadError::Load(_))
        ));
    }
}
