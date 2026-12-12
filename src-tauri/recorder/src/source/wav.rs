//! A 16 kHz mono WAV file as an audio source: the test fake of seam S2, and
//! how recovery replays a spool from where transcription stopped.

use std::fs::File;
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use hound::{SampleFormat, WavReader};
use notey_recorder_protocol::Stream;

use super::{AudioSource, Frames, SourceError};
use crate::vad::SAMPLE_RATE;

/// Samples per delivery: 100 ms.
const BATCH: usize = SAMPLE_RATE / 10;

/// Reads a 16 kHz mono WAV (PCM16 or f32) in 100 ms frames, as fast as
/// possible unless [`paced`](Self::paced).
pub struct WavSource {
    stream: Stream,
    path: PathBuf,
    reader: WavReader<BufReader<File>>,
    format: SampleFormat,
    /// Stream position of the next sample.
    position: u64,
    /// With pacing: when the first sample was delivered and its position.
    pace: Option<Option<(Instant, u64)>>,
}

impl WavSource {
    /// Reads `path` from its first sample.
    pub fn open(path: &Path, stream: Stream) -> Result<Self, SourceError> {
        Self::open_at(path, stream, 0)
    }

    /// Reads `path` from sample `offset` on; frames carry their position in
    /// the file. An offset past the end yields no frames.
    pub fn open_at(path: &Path, stream: Stream, offset: u64) -> Result<Self, SourceError> {
        let wav_error = |source| SourceError::Wav {
            path: path.to_owned(),
            source,
        };
        let mut reader = WavReader::open(path).map_err(wav_error)?;
        let spec = reader.spec();
        let format = match (spec.sample_format, spec.bits_per_sample) {
            (SampleFormat::Int, 16) | (SampleFormat::Float, 32) => spec.sample_format,
            (f, bits) => {
                return Err(SourceError::Format {
                    path: path.to_owned(),
                    detail: format!("{bits}-bit {f:?}"),
                });
            }
        };
        if spec.channels != 1 || spec.sample_rate as usize != SAMPLE_RATE {
            return Err(SourceError::Format {
                path: path.to_owned(),
                detail: format!("{} Hz with {} channels", spec.sample_rate, spec.channels),
            });
        }
        let len = u64::from(reader.duration());
        let position = offset.min(len);
        // `position <= duration`, which is a u32.
        reader
            .seek(u32::try_from(position).unwrap_or(u32::MAX))
            .map_err(|e| wav_error(hound::Error::IoError(e)))?;
        Ok(Self {
            stream,
            path: path.to_owned(),
            reader,
            format,
            position,
            pace: None,
        })
    }

    /// Delivers in real time instead of as fast as possible (for manual
    /// testing against the live pipeline).
    #[must_use]
    pub fn paced(mut self) -> Self {
        self.pace = Some(None);
        self
    }

    fn read_batch(&mut self) -> Result<Vec<f32>, hound::Error> {
        match self.format {
            SampleFormat::Int => self
                .reader
                .samples::<i16>()
                .take(BATCH)
                .map(|s| s.map(|s| f32::from(s) / 32768.0))
                .collect(),
            SampleFormat::Float => self.reader.samples::<f32>().take(BATCH).collect(),
        }
    }

    /// Sleeps until `position` is due in real time.
    fn wait_until_due(&mut self, position: u64) {
        let Some(pace) = &mut self.pace else { return };
        let (start, first) = *pace.get_or_insert((Instant::now(), position));
        let due = start + Duration::from_secs_f64((position - first) as f64 / SAMPLE_RATE as f64);
        if let Some(wait) = due.checked_duration_since(Instant::now()) {
            thread::sleep(wait);
        }
    }
}

impl AudioSource for WavSource {
    fn stream(&self) -> Stream {
        self.stream
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        let samples = self.read_batch().map_err(|source| SourceError::Wav {
            path: self.path.clone(),
            source,
        })?;
        if samples.is_empty() {
            return Ok(None);
        }
        let t0_samples = self.position;
        self.wait_until_due(t0_samples);
        self.position += samples.len() as u64;
        Ok(Some(Frames {
            t0_samples,
            samples,
        }))
    }
}
