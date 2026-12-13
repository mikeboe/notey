//! Exact digital zeros as a source: what a macOS process tap delivers when
//! the "Screen & System Audio Recording" permission is missing. The test fake
//! for the system-audio-silent rule (`--test-sources <me.wav>,@zeros`).

use std::sync::{Arc, Mutex, PoisonError};

use log::info;
use notey_recorder_protocol::Stream;

use super::{AudioSource, Frames, Pace, SourceError};
use crate::vad::SAMPLE_RATE;

/// Samples per delivery: 100 ms, like the WAV source.
const BATCH: usize = SAMPLE_RATE / 10;

/// The stream positions at which a [`ZeroSource`] was asked to rebuild,
/// shared with whoever wants to check them.
#[derive(Debug, Clone, Default)]
pub struct Rebuilds(Arc<Mutex<Vec<u64>>>);

impl Rebuilds {
    /// Stream positions of the rebuilds so far, in order.
    pub fn positions(&self) -> Vec<u64> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Records a rebuild at `position` (for other fakes that want the same
    /// record).
    pub fn record(&self, position: u64) {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(position);
    }
}

/// `len` samples of exact zeros in 100 ms frames, as fast as possible unless
/// [`paced`](Self::paced). A rebuild changes nothing (the zeros go on, as
/// when the permission is really missing) but is recorded in
/// [`rebuilds`](Self::rebuilds).
#[derive(Debug)]
pub struct ZeroSource {
    stream: Stream,
    len: u64,
    /// Stream position of the next sample.
    position: u64,
    pace: Option<Pace>,
    rebuilds: Rebuilds,
}

impl ZeroSource {
    pub fn new(stream: Stream, len: u64) -> Self {
        Self {
            stream,
            len,
            position: 0,
            pace: None,
            rebuilds: Rebuilds::default(),
        }
    }

    /// Delivers in real time instead of as fast as possible.
    #[must_use]
    pub fn paced(mut self) -> Self {
        self.pace = Some(Pace::default());
        self
    }

    /// Where this source was rebuilt so far.
    pub fn rebuilds(&self) -> Rebuilds {
        self.rebuilds.clone()
    }
}

impl AudioSource for ZeroSource {
    fn stream(&self) -> Stream {
        self.stream
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        let left = self.len.saturating_sub(self.position);
        if left == 0 {
            return Ok(None);
        }
        // One batch at most; a `left` beyond `usize` is more than a batch.
        let n = usize::try_from(left).map_or(BATCH, |left| left.min(BATCH));
        let t0_samples = self.position;
        if let Some(pace) = &mut self.pace {
            pace.wait_until_due(t0_samples);
        }
        self.position += n as u64;
        Ok(Some(Frames {
            t0_samples,
            samples: vec![0.0; n],
        }))
    }

    fn rebuild(&mut self) -> Result<(), SourceError> {
        info!(
            "{:?} test source rebuilt at sample {}; it keeps delivering zeros",
            self.stream, self.position
        );
        self.rebuilds.record(self.position);
        Ok(())
    }
}
