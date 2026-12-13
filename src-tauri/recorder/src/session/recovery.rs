//! Sessions left behind by a crash: finish them from the spool
//! ([`Session::recover`]), delete them ([`discard`]), or find them
//! ([`list_pending`]). Recovery needs no other state than the session
//! directory: `session.json` and the WAVs. A directory that can't be
//! recovered is still listed, for discarding: audio never lingers.

use std::fs;
use std::io;
use std::path::Path;
use std::sync::mpsc::Receiver;

use log::warn;
use notey_recorder_protocol::spool;
pub use notey_recorder_protocol::spool::{Pending, PendingSession};
use notey_recorder_protocol::{Event, FinishStatus, Stream};

use super::{Session, SessionError, StreamPlan};
use crate::engine::SpeechEngine;
use crate::source::{AudioSource, Frames, SourceError, WavSource};
use crate::spool::{
    SESSION_ENTRIES, SessionDir, SessionRecord, SpoolError, lock, remove_session_dir,
    spooled_samples, validate_id, wav_file,
};
use crate::vad::{SpeechScorer, VadError};
use crate::writer::{Frontmatter, TranscriptWriter, finished_status};

impl Session {
    /// Finishes session `id` under `sessions_dir` (addressed like
    /// [`discard`]: `id` must be a plain name) from its spool, as if it had
    /// never stopped: each present stream's WAV is read from its
    /// `transcribedSamples` (clamped to the WAV's length, see
    /// [`StreamRecord`](crate::spool::StreamRecord)) through the same chunker
    /// → engine → writer pipeline, without spooling again. Lines are
    /// appended to the existing transcript (recreated from `session.json` if
    /// it is gone); stream positions map to wall-clock time from the
    /// original `startedAt`, so timestamps are those the live session would
    /// have written. `make_scorer` gets each stream and the stream position
    /// of its first sample.
    ///
    /// On success the transcript is `transcription: recovered` and the session
    /// directory is deleted. On failure (engine, capture, finishing) both
    /// stay, like a failed live session, and recovery can be tried again:
    /// `session.json` keeps being checkpointed while recovering.
    ///
    /// What the file may hold afterwards:
    /// - **Duplicates**: lines written after the last checkpoint and before
    ///   the crash are transcribed again (the checkpoint follows each line,
    ///   so normally at most one). They are not deduplicated.
    /// - **Order**: lines are appended in their own start order after the
    ///   existing body, which is never rewritten. Normally they all start
    ///   after it; but if a stream's capture died earlier (dev builds only,
    ///   see `Controller::lose`), the other stream went on without it, and
    ///   that stream's recovered lines may start before lines already in
    ///   the file.
    ///
    /// If the transcript's frontmatter already says `done` or `recovered`,
    /// the crash hit after the writer finished (every line is in the file)
    /// but before the cleanup: nothing is transcribed or rewritten, the
    /// session directory is deleted and the session ends with that status.
    pub fn recover<S, F>(
        sessions_dir: &Path,
        id: &str,
        engine: Box<dyn SpeechEngine>,
        mut make_scorer: F,
    ) -> Result<(Self, Receiver<Event>), SessionError>
    where
        S: SpeechScorer + 'static,
        F: FnMut(Stream, u64) -> Result<S, VadError>,
    {
        validate_id(id)?;
        let session_dir = sessions_dir.join(id);
        let (dir, record) = SessionDir::open(&session_dir)?;
        if let Some(status) = finished_status(&record.transcript_path)? {
            let writer =
                TranscriptWriter::already_finished(&record.transcript_path, frontmatter(&record));
            return Self::launch(
                dir,
                record,
                writer,
                Vec::<StreamPlan<S>>::new(),
                engine,
                status,
            );
        }
        let mut plans = Vec::new();
        for stream in [Stream::Me, Stream::Them] {
            let stream_record = record.streams.get(stream);
            if !stream_record.present {
                continue;
            }
            let wav = session_dir.join(wav_file(stream));
            let len = spooled_samples(&wav)?;
            // Past the end only if spooling failed mid-session: what the WAV
            // lacks was transcribed live or is gone.
            let origin = stream_record.transcribed_samples.min(len);
            if origin < stream_record.transcribed_samples {
                warn!(
                    "[{}] {stream:?} transcribedSamples {} is past the spool's end {len}",
                    record.id, stream_record.transcribed_samples
                );
            }
            let source: Box<dyn AudioSource> = if len == 0 {
                Box::new(NoAudio(stream))
            } else {
                Box::new(WavSource::open_at(&wav, stream, origin)?)
            };
            plans.push(StreamPlan {
                source,
                scorer: make_scorer(stream, origin)?,
                spool: None,
                origin,
            });
        }
        if plans.is_empty() {
            return Err(SessionError::NoSources);
        }
        let streams: Vec<Stream> = plans.iter().map(|p| p.source.stream()).collect();
        let writer = TranscriptWriter::open_existing(
            &record.transcript_path,
            frontmatter(&record),
            &streams,
        )?;
        Self::launch(dir, record, writer, plans, engine, FinishStatus::Recovered)
    }
}

fn frontmatter(record: &SessionRecord) -> Frontmatter {
    Frontmatter {
        source: record.source.clone(),
        started: record.started_at,
        model: record.model.clone(),
    }
}

/// A present stream whose WAV holds no audio (crash before its first flush).
struct NoAudio(Stream);

impl AudioSource for NoAudio {
    fn stream(&self) -> Stream {
        self.0
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        Ok(None)
    }
}

/// Deletes session `id` under `sessions_dir` (the user declined recovery,
/// or it can't be recovered); the transcript is never touched. To be sure a
/// wrong id deletes nothing else, `id` must be a plain name (a direct child
/// of `sessions_dir`) and the directory must hold nothing but the entries a
/// session writes (`session.json`, its temp file, `.lock`, `me.wav`, `them.wav`);
/// `session.json` itself may be missing or corrupt. A session another
/// process runs or recovers is not deleted: [`SpoolError::Busy`] (the
/// sidecar's `SESSION_BUSY`).
pub fn discard(sessions_dir: &Path, id: &str) -> Result<(), SpoolError> {
    validate_id(id)?;
    let dir = sessions_dir.join(id);
    let io_error = |path: &Path, source| SpoolError::Io {
        path: path.to_owned(),
        source,
    };
    let not_a_session = || SpoolError::NotASession(dir.clone());
    let meta = fs::symlink_metadata(&dir).map_err(|e| io_error(&dir, e))?;
    if !meta.is_dir() {
        return Err(not_a_session());
    }
    for entry in fs::read_dir(&dir).map_err(|e| io_error(&dir, e))? {
        let entry = entry.map_err(|e| io_error(&dir, e))?;
        let ours = entry
            .file_name()
            .to_str()
            .is_some_and(|name| SESSION_ENTRIES.contains(&name));
        let is_file = entry
            .file_type()
            .map_err(|e| io_error(&entry.path(), e))?
            .is_file();
        if !ours || !is_file {
            return Err(not_a_session());
        }
    }
    // Not while another process runs or recovers it.
    let _lock = lock(&dir)?;
    match remove_session_dir(&dir) {
        // Removed meanwhile by another process (its lock was on an unlinked
        // file): gone is what was asked for.
        Err(_)
            if fs::symlink_metadata(&dir).is_err_and(|e| e.kind() == io::ErrorKind::NotFound) =>
        {
            Ok(())
        }
        other => other,
    }
}

/// Every session directory under `sessions_dir`: the recoverable ones
/// oldest first, then the discard-only ones by id (see
/// [`notey_recorder_protocol::spool::list_pending`], shared with Notey).
/// Problems are logged as warnings.
pub fn list_pending(sessions_dir: &Path) -> Vec<Pending> {
    spool::list_pending(sessions_dir, |message| warn!("{message}"))
}
