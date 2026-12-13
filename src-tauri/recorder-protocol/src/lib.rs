//! JSON-lines protocol between Notey's backend and the `notey-recorder` sidecar.
//!
//! Commands travel on the sidecar's stdin, events on its protocol fd; each
//! message is one JSON object on one line. Commands are tagged by `"cmd"`,
//! events by `"event"`, and fields are camelCase.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

#[cfg(feature = "spool")]
pub mod spool;
#[cfg(feature = "spool")]
pub mod time;

/// Protocol version announced in [`Event::Hello`]; Notey kills a sidecar
/// that reports a different one.
pub const PROTOCOL_VERSION: u32 = 1;

/// Error codes after which the sidecar exits (with 1); the others leave it
/// running. After `started`, one of these ends the session without
/// `finished`.
pub const FATAL: [&str; 11] = [
    "SPAWN_FAILED",
    "INVALID_TRANSCRIPT_PATH",
    "INVALID_START",
    "UNKNOWN_MODEL",
    "CAPTURE_UNAVAILABLE",
    "MIC_DENIED",
    "START_FAILED",
    "RECOVER_FAILED",
    "SESSION_BUSY",
    "DISCARD_FAILED",
    "SESSION_FAILED",
];

/// Whether an `error` event with `code` ends the sidecar process.
pub fn is_fatal(code: &str) -> bool {
    FATAL.contains(&code)
}

/// Notey → sidecar.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "cmd", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Command {
    Start {
        session_id: String,
        /// Absolute path of the transcript file.
        transcript_path: String,
        /// Link to the source note, relative from the transcript.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<String>,
        /// RFC 3339 with offset.
        started_at: String,
        model: String,
        models_dir: String,
        sessions_dir: String,
        vad_path: String,
        echo_cancellation: bool,
        exclude_pids: Vec<u32>,
    },
    Stop,
    Recover {
        session_id: String,
        sessions_dir: String,
        models_dir: String,
        vad_path: String,
    },
    Discard {
        session_id: String,
        sessions_dir: String,
    },
    Status,
    /// Retry a failed model download.
    Retry,
}

/// Sidecar → Notey.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "event",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    /// First message of every sidecar process.
    Hello {
        protocol: u32,
        version: String,
    },
    Started,
    /// Sent when the phase changes, and while it lasts at most every 5 s
    /// when the backlog moved by a second or more; also the answer to
    /// `status`.
    Phase {
        phase: Phase,
        /// Captured audio not yet transcribed, in seconds: the stream
        /// furthest behind (streams run in parallel, so not summed).
        backlog_seconds: f64,
    },
    /// Input levels in `0.0..=1.0`.
    Level {
        me: f32,
        them: f32,
    },
    Download {
        received: u64,
        total: u64,
    },
    Line {
        stream: Stream,
        /// Wall-clock time of the chunk's first sample, RFC 3339 with offset.
        t0: String,
        text: String,
        /// Language the engine detected for the line (e.g. `"de"`); the
        /// empty string means the engine did not report one.
        lang: String,
    },
    Notice {
        code: NoticeCode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    Finished {
        status: FinishStatus,
    },
    Error {
        code: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stream {
    Me,
    Them,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Starting,
    Downloading,
    Transcribing,
    Finishing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FinishStatus {
    Done,
    Recovered,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum NoticeCode {
    MicDenied,
    SystemAudioSilent,
    /// The system-audio (*Them*) source of a live session failed, at start
    /// or later: the session goes on with the microphone only.
    SystemAudioUnavailable,
    DownloadFailed,
    AutoStopped,
    SleepStopped,
    EngineFailed,
    Interrupted,
}

/// Output of `notey-recorder download` and `notey-recorder delete`: one
/// JSON object per line on stdout (no `hello`; these subcommands are not
/// protocol mode). `download` sends `progress` (also while it waits for
/// another process's download of the same model) and ends with `done`,
/// `cancelled` or `failed`; `delete` sends `done` or `failed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "event",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ModelEvent {
    Progress {
        received: u64,
        total: u64,
    },
    /// `download`: the model is present and verified. `delete`: its files
    /// are gone.
    Done,
    /// `download` only: stdin closed; the `.part` is kept for a resume.
    Cancelled,
    Failed {
        code: ModelFailure,
        /// Technical detail for the log, not for the user.
        detail: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModelFailure {
    #[serde(rename = "UNKNOWN_MODEL")]
    UnknownModel,
    /// Network, HTTP or verification failure after the retries.
    #[serde(rename = "DOWNLOAD_FAILED")]
    DownloadFailed,
    /// `delete`: another process is downloading the model.
    #[serde(rename = "MODEL_BUSY")]
    Busy,
    /// A local file system error in the models directory.
    #[serde(rename = "IO_FAILED")]
    Io,
}

/// Serializes one message as a single `\n`-terminated JSON line.
///
/// # Errors
/// Fails only if `msg` cannot be represented as JSON.
pub fn encode_line<T: Serialize>(msg: &T) -> serde_json::Result<String> {
    let mut line = serde_json::to_string(msg)?;
    line.push('\n');
    Ok(line)
}

/// Parses one JSON line; a trailing line terminator is ignored.
///
/// # Errors
/// Fails if `line` is not a valid message of type `T`.
pub fn decode_line<T: DeserializeOwned>(line: &str) -> serde_json::Result<T> {
    serde_json::from_str(line.trim_end_matches(['\n', '\r']))
}
