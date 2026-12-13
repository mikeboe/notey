//! `transcription_pending_sessions`: sessions left behind by a crash, read
//! straight from the sessions directory (SDD Complex Logic › Recovery: "no
//! sidecar needed") with the listing the sidecar uses itself
//! (`notey_recorder_protocol::spool`, no audio or engine code).

use std::path::Path;

use notey_recorder_protocol::spool::{self, Pending};
use serde::Serialize;

/// One entry for the frontend. Recoverable sessions offer *Finish
/// transcription* and *Discard*; discard-only ones (no readable
/// `session.json`) only *Discard*, and have no transcript or start time.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingSession {
    pub session_id: String,
    pub transcript_path: Option<String>,
    pub started_at: Option<String>,
    /// Spooled audio not yet transcribed of the stream furthest behind; 0
    /// for discard-only sessions.
    pub untranscribed_seconds: f64,
    pub discard_only: bool,
    /// Size of the spooled audio, for discard-only sessions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_bytes: Option<u64>,
}

/// Recoverable sessions oldest first, then discard-only ones by id; without
/// `running`, the session this app drives right now.
pub fn list_pending(sessions_dir: &Path, running: Option<&str>) -> Vec<PendingSession> {
    spool::list_pending(sessions_dir, |message| eprintln!("notey: {message}"))
        .into_iter()
        .filter(|pending| Some(pending.id()) != running)
        .map(|pending| match pending {
            Pending::Recoverable(session) => PendingSession {
                session_id: session.id,
                transcript_path: Some(session.transcript_path.display().to_string()),
                started_at: Some(rfc3339(&session.started_at)),
                untranscribed_seconds: session.untranscribed_seconds,
                discard_only: false,
                audio_bytes: None,
            },
            Pending::DiscardOnly {
                id, audio_bytes, ..
            } => PendingSession {
                session_id: id,
                transcript_path: None,
                started_at: None,
                untranscribed_seconds: 0.0,
                discard_only: true,
                audio_bytes: Some(audio_bytes),
            },
        })
        .collect()
}

/// RFC 3339 with the recorded offset, as the sidecar writes it.
pub fn rfc3339(time: &chrono::DateTime<chrono::FixedOffset>) -> String {
    time.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, false)
}
