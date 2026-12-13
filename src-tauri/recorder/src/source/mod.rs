//! Audio sources (seam S2): where a session's 16 kHz mono audio comes from.
//!
//! A source is *pulled*: the session runs one capture thread per source and
//! calls [`AudioSource::next_frames`] in a loop. Real-time sources (mic,
//! system audio) push from their audio callback into a channel and block on
//! it here, so spooling, VAD and chunking never run on the audio callback
//! thread; the WAV source just reads its file. Pulling also gives the capture
//! thread a natural point to check for stop between calls.

// Shared by the real-time sources; only they use it outside its tests.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod failed;
mod live;
#[cfg(target_os = "macos")]
mod mic;
#[cfg(target_os = "macos")]
mod system;
mod wav;
mod zero_watch;
mod zeros;

pub use failed::FailedSource;
#[cfg(target_os = "macos")]
pub use mic::{MicError, MicSource};
#[cfg(target_os = "macos")]
pub use system::{SystemSource, prepare_hal};
pub use wav::WavSource;
pub use zero_watch::{SILENT_AFTER, SpeechMark, ZeroAction, ZeroWatch};
pub use zeros::{Rebuilds, ZeroSource};

use std::io;
use std::path::PathBuf;
use std::thread;
use std::time::{Duration, Instant};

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
    /// A span read back from a spool ([`WavSource::read_span`]) runs past
    /// the end of the file.
    #[error("{} holds {len} samples, short of the span ending at {end}", path.display())]
    Short { path: PathBuf, len: u64, end: u64 },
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

    /// Tears the capture down and sets it up again, keeping the stream's
    /// time line: the next frames continue at the current stream time (a
    /// gap is fine). Called on the capture thread, between two
    /// [`next_frames`](Self::next_frames) calls; the session asks for it when
    /// a *Them* source delivered only exact zeros for a minute while *Me*
    /// spoke (see [`ZeroWatch`]).
    ///
    /// The default does nothing: a file has nothing to rebuild.
    ///
    /// For the macOS process-tap `SystemSource` (T4.3): destroy the IO proc,
    /// the private aggregate device and the tap in that order, then create
    /// tap, aggregate and IO proc again exactly as at start (same exclude
    /// list), as on a default-output change. Return
    /// [`SourceError::Unavailable`] if that fails: the session then ends the
    /// *Them* stream like any source failure and goes on with *Me*. A
    /// wrapper (e.g. a level meter) must forward the call.
    fn rebuild(&mut self) -> Result<(), SourceError> {
        Ok(())
    }
}

/// Paces a test source to real time: the first delivery sets the clock.
#[derive(Debug, Default)]
struct Pace {
    /// When the first sample was delivered, and its position.
    start: Option<(Instant, u64)>,
}

impl Pace {
    /// Sleeps until stream position `position` is due.
    fn wait_until_due(&mut self, position: u64) {
        let (start, first) = *self.start.get_or_insert((Instant::now(), position));
        let offset = position.saturating_sub(first) as f64 / crate::vad::SAMPLE_RATE as f64;
        let due = start + Duration::from_secs_f64(offset);
        if let Some(wait) = due.checked_duration_since(Instant::now()) {
            thread::sleep(wait);
        }
    }
}

#[cfg(test)]
mod tests;
