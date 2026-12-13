//! The session spool's record on disk and the listing of sessions left
//! behind, shared by the sidecar (which writes and recovers sessions) and
//! Notey's supervisor (which offers them at launch without a sidecar).
//! Only reading lives here; writing, locking and deletion stay in the
//! recorder.
//!
//! ```text
//! <sessions_dir>/<session id>/
//!   session.json      SessionRecord
//!   me.wav, them.wav  16 kHz mono PCM16, one per present stream
//! ```

use std::fmt;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use chrono::{DateTime, FixedOffset};
use serde::{Deserialize, Serialize};

use crate::Stream;

/// The checkpoint's file name inside the session directory.
pub const SESSION_FILE: &str = "session.json";

/// A session directory's lock file, `flock`ed by the process running,
/// recovering or discarding the session.
pub const LOCK_FILE: &str = ".lock";

/// The spool's sample rate (16 kHz mono).
pub const SAMPLE_RATE: u32 = 16_000;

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
    pub fn get(&self, stream: Stream) -> StreamRecord {
        match stream {
            Stream::Me => self.me,
            Stream::Them => self.them,
        }
    }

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

/// Reading a session record or a spool WAV failed.
#[derive(Debug)]
pub enum ReadError {
    Io {
        path: PathBuf,
        source: io::Error,
    },
    Corrupt {
        path: PathBuf,
        source: serde_json::Error,
    },
    ReadWav {
        path: PathBuf,
        source: hound::Error,
    },
}

impl fmt::Display for ReadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io { path, source } => {
                write!(f, "spool I/O failed at {}: {source}", path.display())
            }
            Self::Corrupt { path, source } => write!(
                f,
                "the session record {} is corrupt: {source}",
                path.display()
            ),
            Self::ReadWav { path, source } => {
                write!(f, "failed to read the spool {}: {source}", path.display())
            }
        }
    }
}

impl std::error::Error for ReadError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io { source, .. } => Some(source),
            Self::Corrupt { source, .. } => Some(source),
            Self::ReadWav { source, .. } => Some(source),
        }
    }
}

/// Whether `id` is a valid session id: one plain path component (a UUID in
/// practice; no separators, not `.` or `..`), so `<sessions_dir>/<id>` is a
/// direct child of the sessions directory.
pub fn is_valid_session_id(id: &str) -> bool {
    let mut parts = Path::new(id).components();
    matches!(
        (parts.next(), parts.next()),
        (Some(Component::Normal(_)), None)
    )
}

/// The WAV file name of a stream's spool.
pub fn wav_file(stream: Stream) -> &'static str {
    match stream {
        Stream::Me => "me.wav",
        Stream::Them => "them.wav",
    }
}

/// Reads `<session_dir>/session.json`.
pub fn read_record(session_dir: &Path) -> Result<SessionRecord, ReadError> {
    let path = session_dir.join(SESSION_FILE);
    let json = fs::read(&path).map_err(|source| ReadError::Io {
        path: path.clone(),
        source,
    })?;
    serde_json::from_slice(&json).map_err(|source| ReadError::Corrupt { path, source })
}

/// Samples in a spool WAV as a reader sees them (up to the last header
/// flush). A missing or empty file holds none: the stream crashed before its
/// first flush, or never had audio.
pub fn spooled_samples(path: &Path) -> Result<u64, ReadError> {
    match fs::metadata(path) {
        Ok(meta) if meta.len() == 0 => return Ok(0),
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(source) => {
            return Err(ReadError::Io {
                path: path.to_owned(),
                source,
            });
        }
    }
    let reader = hound::WavReader::open(path).map_err(|source| ReadError::ReadWav {
        path: path.to_owned(),
        source,
    })?;
    Ok(u64::from(reader.duration()))
}

/// A recoverable session left behind.
#[derive(Debug, Clone, PartialEq)]
pub struct PendingSession {
    /// The session directory's name, which `recover`/`discard` address.
    pub id: String,
    pub transcript_path: PathBuf,
    pub started_at: DateTime<FixedOffset>,
    /// Meeting time still to transcribe: the spooled audio not yet
    /// transcribed of the stream furthest behind (streams run in parallel,
    /// so they are not summed).
    pub untranscribed_seconds: f64,
}

/// A directory under the sessions directory, as Notey offers it at launch.
#[derive(Debug, Clone, PartialEq)]
pub enum Pending {
    /// Offer *Finish transcription* or *Discard*.
    Recoverable(PendingSession),
    /// `session.json` is missing or unreadable (corrupt, a crash before the
    /// first checkpoint, a half-done deletion): offer only *Discard*.
    DiscardOnly {
        id: String,
        /// Why it can't be recovered, for logs.
        reason: String,
        /// Size of the spooled audio in the directory.
        audio_bytes: u64,
    },
}

impl Pending {
    /// The session directory's name.
    pub fn id(&self) -> &str {
        match self {
            Self::Recoverable(session) => &session.id,
            Self::DiscardOnly { id, .. } => id,
        }
    }
}

/// Every session directory under `sessions_dir`: the recoverable ones
/// oldest first, then the discard-only ones by id. A broken directory is
/// listed as [`Pending::DiscardOnly`] rather than skipped, so its audio can
/// still be deleted. A missing `sessions_dir` holds none. Problems worth a
/// log line go to `warn` (callers log with their own logger).
pub fn list_pending(sessions_dir: &Path, mut warn: impl FnMut(String)) -> Vec<Pending> {
    let entries = match fs::read_dir(sessions_dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Vec::new(),
        Err(e) => {
            warn(format!("can't list {}: {e}", sessions_dir.display()));
            return Vec::new();
        }
    };
    let mut recoverable = Vec::new();
    let mut discard_only = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                warn(format!("can't list {}: {e}", sessions_dir.display()));
                continue;
            }
        };
        let path = entry.path();
        if !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let Some(id) = entry.file_name().to_str().map(str::to_owned) else {
            warn(format!("skipping {}: not a session id", path.display()));
            continue;
        };
        // Running, recovering or being discarded by a live process (an
        // orphaned sidecar finishing on its own, a discard): not pending.
        if is_held(&path) {
            continue;
        }
        match read_record(&path) {
            // A record without its lock file: a removal was under way (the
            // lock file goes last), and the sidecar refuses to open it.
            Ok(_) if !path.join(LOCK_FILE).exists() => {
                let reason = format!("{LOCK_FILE} is missing (a removal was under way)");
                warn(format!(
                    "session {} can only be discarded: {reason}",
                    path.display()
                ));
                discard_only.push((id, reason, audio_bytes(&path)));
            }
            Ok(record) => recoverable.push(PendingSession {
                untranscribed_seconds: untranscribed_seconds(&path, &record, &mut warn),
                id,
                transcript_path: record.transcript_path,
                started_at: record.started_at,
            }),
            Err(e) => {
                warn(format!(
                    "session {} can only be discarded: {e}",
                    path.display()
                ));
                discard_only.push((id, e.to_string(), audio_bytes(&path)));
            }
        }
    }
    recoverable.sort_by(|a, b| (a.started_at, &a.id).cmp(&(b.started_at, &b.id)));
    discard_only.sort_by(|a, b| a.0.cmp(&b.0));
    recoverable
        .into_iter()
        .map(Pending::Recoverable)
        .chain(
            discard_only
                .into_iter()
                .map(|(id, reason, audio_bytes)| Pending::DiscardOnly {
                    id,
                    reason,
                    audio_bytes,
                }),
        )
        .collect()
}

/// Whether a live process holds the session directory's lock: its lock
/// file is opened (never created) and probed with a non-blocking *shared*
/// lock, released at once: only an exclusive holder (the sidecar) blocks
/// it, never another lister's probe. No lock file, or a probe that fails
/// otherwise, counts as free, so the directory stays listed.
fn is_held(session_dir: &Path) -> bool {
    let Ok(file) = fs::File::open(session_dir.join(LOCK_FILE)) else {
        return false;
    };
    // `flock` on unix, as the sidecar's lock; dropping `file` releases it.
    matches!(file.try_lock_shared(), Err(fs::TryLockError::WouldBlock))
}

/// Bytes of the WAVs in a session directory.
fn audio_bytes(session_dir: &Path) -> u64 {
    [Stream::Me, Stream::Them]
        .into_iter()
        .filter_map(|stream| fs::metadata(session_dir.join(wav_file(stream))).ok())
        .map(|meta| meta.len())
        .sum()
}

/// The most spooled samples past `transcribedSamples` of any present
/// stream, in seconds: the meeting time still to transcribe. An unreadable
/// WAV counts as none (warned): the session is still listed, so it can be
/// discarded rather than linger.
fn untranscribed_seconds(
    session_dir: &Path,
    record: &SessionRecord,
    warn: &mut impl FnMut(String),
) -> f64 {
    let mut samples = 0;
    for stream in [Stream::Me, Stream::Them] {
        let stream_record = record.streams.get(stream);
        if !stream_record.present {
            continue;
        }
        match spooled_samples(&session_dir.join(wav_file(stream))) {
            Ok(len) => {
                samples = samples.max(len.saturating_sub(stream_record.transcribed_samples));
            }
            Err(e) => warn(format!("session {}: {e}", session_dir.display())),
        }
    }
    samples as f64 / f64::from(SAMPLE_RATE)
}
