//! The spool: a session's audio and checkpoint on disk, so an interrupted
//! session can be finished later. Lives only in the app's data directory:
//!
//! ```text
//! <sessions_dir>/<session id>/   (0700, like every directory created here)
//!   session.json                 the Session entity, rewritten atomically
//!   me.wav, them.wav             16 kHz mono PCM16, one per present stream
//!   .lock                        flock'ed by the process running the session
//! ```
//!
//! # Locking
//!
//! A [`SessionDir`] holds an exclusive `flock` on `.lock` for as long as it
//! lives, so two processes never run (or recover, or discard) the same
//! session: the second gets [`SpoolError::Busy`]. The kernel drops the lock
//! when the process dies, so a crash leaves nothing to clean up.
//!
//! # Crash safety of the WAV files
//!
//! Each WAV's header is brought up to date (hound `flush`) at least every
//! 0.1 s of audio, so after a crash the file is a valid WAV that is complete
//! up to the last flush: at most 0.1 s of audio, still in the process's
//! buffer, is lost with the process. A clean stop finalises the header.
//! Recovery reads the file as any WAV; no header repair is needed. Data is
//! not fsynced: a power loss may lose what the OS had not written yet.
//! Until the first flush the header sits in the buffer too, so a crash in a
//! stream's first 0.1 s leaves an empty file: [`spooled_samples`] counts it
//! (and a missing file) as no audio.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::{Component, Path, PathBuf};

use hound::{SampleFormat, WavSpec, WavWriter};
use notey_recorder_protocol::Stream;
use notey_recorder_protocol::spool as shared;
// The record and its reading are shared with Notey's supervisor.
pub use notey_recorder_protocol::spool::{
    SESSION_FILE, SessionRecord, SessionState, StreamRecord, StreamRecords, wav_file,
};

use crate::vad::SAMPLE_RATE;

/// The checkpoint's temp file while it is rewritten.
pub const SESSION_TMP_FILE: &str = ".session.json.tmp";

/// Every entry a session directory may hold, in the order they are deleted:
/// the audio first and `session.json` after it, so a deletion that fails
/// half way leaves a directory that is still listed (and recoverable or
/// discardable); the lock file last, so the lock stays held on the same
/// file until the record is gone (see [`SessionDir::open`]).
pub const SESSION_ENTRIES: [&str; 5] = [
    "me.wav",
    "them.wav",
    SESSION_TMP_FILE,
    SESSION_FILE,
    LOCK_FILE,
];

/// The lock file; see the module docs.
pub const LOCK_FILE: &str = ".lock";

/// The WAV header is updated after at most this many samples (0.1 s).
pub const FLUSH_SAMPLES: usize = SAMPLE_RATE / 10;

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
    #[error("failed to read the spool {}: {source}", path.display())]
    ReadWav {
        path: PathBuf,
        #[source]
        source: hound::Error,
    },
    #[error("the session record {} is corrupt: {source}", path.display())]
    Corrupt {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    /// Another process holds the session directory's lock.
    #[error("the session {} is in use by another process", .0.display())]
    Busy(PathBuf),
    /// Refused to delete a directory without `session.json`, or its
    /// `session.json` vanished (the session was finished meanwhile).
    #[error("{} is not a session directory", .0.display())]
    NotASession(PathBuf),
}

/// One session's directory under the sessions directory.
#[derive(Debug)]
pub struct SessionDir {
    path: PathBuf,
    /// Holds the directory's lock until dropped.
    _lock: File,
}

impl SessionDir {
    /// Creates `<sessions_dir>/<id>` and any missing parents, all 0700 on
    /// unix. Fails if the session directory already exists: a session never
    /// writes into another's spool.
    pub fn create(sessions_dir: &Path, id: &str) -> Result<Self, SpoolError> {
        validate_id(id)?;
        create_dirs(sessions_dir, true).map_err(|e| io_error(sessions_dir, e))?;
        let path = sessions_dir.join(id);
        create_dirs(&path, false).map_err(|e| io_error(&path, e))?;
        let lock = lock(&path)?;
        Ok(Self { path, _lock: lock })
    }

    /// Opens an existing session directory (e.g. left by a crash), locks
    /// it and reads its `session.json`.
    ///
    /// Against a concurrent removal (which holds the lock and deletes
    /// `session.json` before the lock file): while the record exists the
    /// lock is held, so this is [`SpoolError::Busy`]; once the record is
    /// gone this fails reading it, before or (re-read under the lock) after
    /// locking, with [`SpoolError::NotASession`] in the latter case. It
    /// never opens a session whose audio is being deleted.
    pub fn open(path: &Path) -> Result<(Self, SessionRecord), SpoolError> {
        // Only a directory with a record gets a lock file created in it.
        read_record(path)?;
        let lock = lock(path)?;
        let record = reread_locked(path)?;
        Ok((
            Self {
                path: path.to_owned(),
                _lock: lock,
            },
            record,
        ))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Rewrites `session.json` atomically (temp file, fsync, rename).
    pub fn checkpoint(&self, record: &SessionRecord) -> Result<(), SpoolError> {
        let path = self.path.join(SESSION_FILE);
        let tmp = self.path.join(SESSION_TMP_FILE);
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

    /// Deletes the session directory; see [`remove_session_dir`].
    pub fn remove(self) -> Result<(), SpoolError> {
        remove_session_dir(&self.path)
    }
}

/// Reads the record again once the lock is held: another process may have
/// finished (and deleted) the session in between. A record gone by now
/// means the directory is no session any more.
pub(crate) fn reread_locked(dir: &Path) -> Result<SessionRecord, SpoolError> {
    match read_record(dir) {
        Err(SpoolError::Io { source, .. }) if source.kind() == io::ErrorKind::NotFound => {
            Err(SpoolError::NotASession(dir.to_owned()))
        }
        other => other,
    }
}

/// Takes the exclusive lock of the session directory `dir`; the lock lasts
/// as long as the returned file is open.
pub fn lock(dir: &Path) -> Result<File, SpoolError> {
    let path = dir.join(LOCK_FILE);
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .map_err(|e| io_error(&path, e))?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: `file` is open for the whole call; flock only takes the
        // descriptor number and flags.
        let locked = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if locked != 0 {
            let e = io::Error::last_os_error();
            return Err(if e.kind() == io::ErrorKind::WouldBlock {
                SpoolError::Busy(dir.to_owned())
            } else {
                io_error(&path, e)
            });
        }
    }
    // shortcut: no lock on non-unix targets; upgrade trigger: the sidecar
    // ships for a non-unix platform -> LockFileEx.
    Ok(file)
}

/// A session id must be one plain path component (a UUID in practice), so
/// `<sessions_dir>/<id>` is a direct child of the sessions directory.
pub fn validate_id(id: &str) -> Result<(), SpoolError> {
    let mut parts = Path::new(id).components();
    match (parts.next(), parts.next()) {
        (Some(Component::Normal(_)), None) => Ok(()),
        _ => Err(SpoolError::InvalidId(id.to_owned())),
    }
}

/// Deletes a session directory's [`SESSION_ENTRIES`] in their order (audio,
/// temp file, `session.json`, lock file), then the directory itself. Fails,
/// leaving it, if it holds anything else. After a failure `session.json` is
/// still there unless only the lock file's or the directory's removal
/// failed; such a directory is listed for discarding only.
pub fn remove_session_dir(path: &Path) -> Result<(), SpoolError> {
    for name in SESSION_ENTRIES {
        let entry = path.join(name);
        match fs::remove_file(&entry) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(io_error(&entry, e)),
        }
    }
    fs::remove_dir(path).map_err(|e| io_error(path, e))
}

/// Reads `<session_dir>/session.json`.
pub fn read_record(session_dir: &Path) -> Result<SessionRecord, SpoolError> {
    Ok(shared::read_record(session_dir)?)
}

/// Samples in a spool WAV as a reader sees them (up to the last header
/// flush). A missing or empty file holds none: the stream crashed before its
/// first flush, or never had audio.
pub fn spooled_samples(path: &Path) -> Result<u64, SpoolError> {
    Ok(shared::spooled_samples(path)?)
}

impl From<shared::ReadError> for SpoolError {
    fn from(e: shared::ReadError) -> Self {
        match e {
            shared::ReadError::Io { path, source } => Self::Io { path, source },
            shared::ReadError::Corrupt { path, source } => Self::Corrupt { path, source },
            shared::ReadError::ReadWav { path, source } => Self::ReadWav { path, source },
        }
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
pub(crate) fn create_dirs(path: &Path, all: bool) -> io::Result<()> {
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
