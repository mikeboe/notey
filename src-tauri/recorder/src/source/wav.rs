//! A 16 kHz mono WAV file as an audio source: the test fake of seam S2, and
//! how recovery replays a spool from where transcription stopped.

use std::fs::File;
use std::io::BufReader;
use std::path::{Path, PathBuf};

use hound::{SampleFormat, WavReader};
use notey_recorder_protocol::Stream;

use super::{AudioSource, Frames, Pace, SourceError};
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
    /// Samples in the file.
    len: u64,
    /// Real-time pacing, if [`paced`](Self::paced).
    pace: Option<Pace>,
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
            len,
            pace: None,
        })
    }

    /// Reads the `len` samples from sample `t0` on, as [`Self::next_frames`]
    /// delivers them: how the session reads a queued chunk back from its
    /// spool. Fails if the file (as far as its header says) ends earlier.
    pub fn read_span(path: &Path, t0: u64, len: usize) -> Result<Vec<f32>, SourceError> {
        // The stream does not matter for reading.
        let mut source = Self::open_at(path, Stream::Me, t0)?;
        let end = t0.saturating_add(len as u64);
        if source.position != t0 || source.len < end {
            return Err(SourceError::Short {
                path: path.to_owned(),
                len: source.len,
                end,
            });
        }
        let samples: Result<Vec<f32>, hound::Error> = match source.format {
            SampleFormat::Int => source
                .reader
                .samples::<i16>()
                .take(len)
                .map(|s| s.map(|s| f32::from(s) / 32768.0))
                .collect(),
            SampleFormat::Float => source.reader.samples::<f32>().take(len).collect(),
        };
        samples.map_err(|source| SourceError::Wav {
            path: path.to_owned(),
            source,
        })
    }

    /// Delivers in real time instead of as fast as possible (for manual
    /// testing against the live pipeline).
    #[must_use]
    pub fn paced(mut self) -> Self {
        self.pace = Some(Pace::default());
        self
    }

    /// Samples in the whole file (not only from the offset on).
    pub fn file_samples(&self) -> u64 {
        self.len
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
        if let Some(pace) = &mut self.pace {
            pace.wait_until_due(t0_samples);
        }
        self.position += samples.len() as u64;
        Ok(Some(Frames {
            t0_samples,
            samples,
        }))
    }
}
