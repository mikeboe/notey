//! The spool: a session's audio and checkpoint on disk, so an interrupted
//! session can be finished later. Lives only in the app's data directory:
//!
//! ```text
//! <sessions_dir>/<session id>/   (0700, like every directory created here)
//!   session.json                 the Session entity, rewritten atomically
//!   me.wav, them.wav             16 kHz mono PCM16, one per present stream
//! ```
//!
//! # Crash safety of the WAV files
//!
//! Each WAV's header is brought up to date (hound `flush`) at least every
//! 0.1 s of audio, so after a crash the file is a valid WAV that is complete
//! up to the last flush: at most 0.1 s of audio, still in the process's
//! buffer, is lost with the process. A clean stop finalises the header.
//! Recovery reads the file as any WAV; no header repair is needed. Data is
//! not fsynced: a power loss may lose what the OS had not written yet.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::{Component, Path, PathBuf};

use chrono::{DateTime, FixedOffset};
use hound::{SampleFormat, WavSpec, WavWriter};
use notey_recorder_protocol::Stream;
use serde::{Deserialize, Serialize};

use crate::vad::SAMPLE_RATE;

/// The checkpoint's file name inside the session directory.
pub const SESSION_FILE: &str = "session.json";

/// The WAV header is updated after at most this many samples (0.1 s).
pub const FLUSH_SAMPLES: usize = SAMPLE_RATE / 10;

/// `session.json`: the Session entity of the SDD.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecord {
    pub id: String,
    pub transcript_path: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub started_at: DateTime<FixedOffset>,
    pub model: String,
    pub echo_cancellation: bool,
    pub streams: StreamRecords,
    pub state: SessionState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamRecords {
    pub me: StreamRecord,
    pub them: StreamRecord,
}

impl StreamRecords {
    pub fn get_mut(&mut self, stream: Stream) -> &mut StreamRecord {
        match stream {
            Stream::Me => &mut self.me,
            Stream::Them => &mut self.them,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamRecord {
    /// Every line of this stream starting before this sample is in the
    /// transcript (or held no words); recovery chunks the WAV from here.
    /// If spooling failed mid-session (`SPOOL_FAILED`), this can lie past
    /// the WAV's end: recovery must clamp it to the WAV's length.
    pub transcribed_samples: u64,
    /// Whether the session captures this stream (and has its WAV).
    pub present: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionState {
    Running,
    Finishing,
}

#[derive(Debug, thiserror::Error)]
pub enum SpoolError {
    #[error("invalid session id {0:?}")]
    InvalidId(String),
    #[error("spool I/O failed at {}: {source}", path.display())]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to write the spool {}: {source}", path.display())]
    Wav {
        path: PathBuf,
        #[source]
        source: hound::Error,
    },
}

/// The WAV file name of a stream's spool.
pub fn wav_file(stream: Stream) -> &'static str {
    match stream {
        Stream::Me => "me.wav",
        Stream::Them => "them.wav",
    }
}

/// One session's directory under the sessions directory.
#[derive(Debug)]
pub struct SessionDir {
    path: PathBuf,
}

impl SessionDir {
    /// Creates `<sessions_dir>/<id>` and any missing parents, all 0700 on
    /// unix. Fails if the session directory already exists: a session never
    /// writes into another's spool.
    pub fn create(sessions_dir: &Path, id: &str) -> Result<Self, SpoolError> {
        let mut parts = Path::new(id).components();
        if !matches!(
            (parts.next(), parts.next()),
            (Some(Component::Normal(_)), None)
        ) {
            return Err(SpoolError::InvalidId(id.to_owned()));
        }
        create_dirs(sessions_dir, true).map_err(|e| io_error(sessions_dir, e))?;
        let path = sessions_dir.join(id);
        create_dirs(&path, false).map_err(|e| io_error(&path, e))?;
        Ok(Self { path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Rewrites `session.json` atomically (temp file, fsync, rename).
    pub fn checkpoint(&self, record: &SessionRecord) -> Result<(), SpoolError> {
        let path = self.path.join(SESSION_FILE);
        let tmp = self.path.join(format!(".{SESSION_FILE}.tmp"));
        let result = (|| {
            let json = serde_json::to_vec_pretty(record).map_err(io::Error::other)?;
            let mut file = File::create(&tmp)?;
            file.write_all(&json)?;
            file.sync_all()?;
            fs::rename(&tmp, &path)
        })();
        result.map_err(|e| {
            // Best effort: the temp file is ours and useless after a failure.
            let _ = fs::remove_file(&tmp);
            io_error(&path, e)
        })
    }

    /// Starts `stream`'s WAV (never replacing an existing one).
    pub fn spool(&self, stream: Stream) -> Result<SpoolWriter, SpoolError> {
        let path = self.path.join(wav_file(stream));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| io_error(&path, e))?;
        let spec = WavSpec {
            channels: 1,
            sample_rate: SAMPLE_RATE as u32,
            bits_per_sample: 16,
            sample_format: SampleFormat::Int,
        };
        let writer =
            WavWriter::new(BufWriter::new(file), spec).map_err(|source| SpoolError::Wav {
                path: path.clone(),
                source,
            })?;
        Ok(SpoolWriter {
            path,
            writer,
            samples: 0,
            unflushed: 0,
        })
    }

    /// Deletes the session directory with everything in it.
    pub fn remove(self) -> Result<(), SpoolError> {
        fs::remove_dir_all(&self.path).map_err(|e| io_error(&self.path, e))
    }
}

/// Appends one stream's audio to its WAV, keeping the header current.
pub struct SpoolWriter {
    path: PathBuf,
    writer: WavWriter<BufWriter<File>>,
    samples: u64,
    unflushed: usize,
}

impl SpoolWriter {
    /// Appends samples (clamped to `-1.0..=1.0`, stored as PCM16).
    pub fn append(&mut self, samples: &[f32]) -> Result<(), SpoolError> {
        let mut pcm = self.writer.get_i16_writer(samples.len() as u32);
        for &s in samples {
            // In range after the clamp, so the cast is exact.
            pcm.write_sample((s.clamp(-1.0, 1.0) * 32767.0).round() as i16);
        }
        pcm.flush().map_err(|source| self.wav_error(source))?;
        self.samples += samples.len() as u64;
        self.unflushed += samples.len();
        if self.unflushed >= FLUSH_SAMPLES {
            self.writer
                .flush()
                .map_err(|source| self.wav_error(source))?;
            self.unflushed = 0;
        }
        Ok(())
    }

    /// Writes the final header and closes the file. Returns the samples
    /// written.
    pub fn finalize(self) -> Result<u64, SpoolError> {
        let Self {
            path,
            writer,
            samples,
            ..
        } = self;
        writer
            .finalize()
            .map_err(|source| SpoolError::Wav { path, source })?;
        Ok(samples)
    }

    fn wav_error(&self, source: hound::Error) -> SpoolError {
        SpoolError::Wav {
            path: self.path.clone(),
            source,
        }
    }
}

/// Creates `path` (with missing parents when `all`), user-only on unix.
fn create_dirs(path: &Path, all: bool) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(all);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

fn io_error(path: &Path, source: io::Error) -> SpoolError {
    SpoolError::Io {
        path: path.to_owned(),
        source,
    }
}

#[cfg(all(test, unix))]
mod tests;
