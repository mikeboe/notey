//! Audio sources (seam S2): where a session's 16 kHz mono audio comes from.
//!
//! A source is *pulled*: the session runs one capture thread per source and
//! calls [`AudioSource::next_frames`] in a loop. Real-time sources (mic,
//! system audio) push from their audio callback into a channel and block on
//! it here, so spooling, VAD and chunking never run on the audio callback
//! thread; the WAV source just reads its file. Pulling also gives the capture
//! thread a natural point to check for stop between calls.

mod wav;

pub use wav::WavSource;

use std::io;
use std::path::PathBuf;

use notey_recorder_protocol::Stream;

/// Consecutive samples of one stream: 16 kHz mono `f32` in `-1.0..=1.0`.
#[derive(Debug, Clone, PartialEq)]
pub struct Frames {
    /// Stream position of the first sample, in samples since session start.
    /// Normally the end of the previous frames; a later value means a gap
    /// (e.g. a device change, or idle time reported with empty `samples`),
    /// which the session fills with silence.
    pub t0_samples: u64,
    pub samples: Vec<f32>,
}

/// Why a source can't deliver (more) audio.
#[derive(Debug, thiserror::Error)]
pub enum SourceError {
    #[error("failed to read {}: {source}", path.display())]
    Wav {
        path: PathBuf,
        #[source]
        source: hound::Error,
    },
    #[error("{} is {detail}; expected 16 kHz mono PCM16 or f32", path.display())]
    Format { path: PathBuf, detail: String },
    /// The device or tap is gone or never started (real sources, T2.x).
    #[error("audio source unavailable: {0}")]
    Unavailable(#[source] io::Error),
}

/// One stream's audio, pulled by its capture thread.
pub trait AudioSource: Send {
    /// Which stream this source feeds.
    fn stream(&self) -> Stream;

    /// The next frames, `Ok(None)` once the source has ended, or the error
    /// that ended it. A blocking source should return within about 100 ms,
    /// so a stop is noticed promptly. With no audio to deliver (e.g. a
    /// system tap while all is quiet), it returns empty frames whose
    /// `t0_samples` is the current stream time: the session treats the time
    /// passed as silence, so the stream keeps advancing and never holds back
    /// the other one. Empty frames that repeat the previous position report
    /// no time and stall the other stream's lines.
    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError>;
}

#[cfg(test)]
mod tests;
