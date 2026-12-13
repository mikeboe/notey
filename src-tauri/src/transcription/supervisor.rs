//! The transcription supervisor (SDD Components; seam S1 from Notey's side):
//! spawns `notey-recorder`, checks its `hello`, drives one session at a
//! time and turns the sidecar's events into the `transcription://*`
//! broadcasts. Free of Tauri: events go to an [`EventSink`], so the whole
//! lifecycle is tested with a recording sink (see `tests.rs`).
//!
//! # Threads per sidecar process
//!
//! - **stdout reader**: decodes protocol events into a channel; at end of
//!   output it reaps the process and sends [`Msg::Exited`].
//! - **stderr reader**: appends every line to `transcription.log`.
//! - **pump** (sessions only, after `started`): applies the events to the
//!   shared state and broadcasts them until the process has exited.
//!
//! Model downloads from Settings run in `notey-recorder download`
//! processes of their own, independent of any window (see [`downloads`]).
//!
//! The caller of [`Supervisor::start`] / [`Supervisor::recover`] runs the
//! handshake itself and returns once the sidecar answered `started` (or
//! failed), so the command result carries the error codes of the SDD.
//!
//! # State
//!
//! One slot behind a mutex holds the running session (or none). Each
//! session gets a generation number, so the threads of an old sidecar can
//! never touch a newer session. The slot's lock is never held while
//! emitting or waiting; writes to the sidecar's stdin under it are single
//! short lines.
//!
//! Every change of the slot that is broadcast (reserve, the events, the
//! exit, a failed launch's release) runs under a second lock, the *emit
//! order*, taken before the slot's and held through the emit: broadcasts go
//! out in the order of the changes, so the end of one session is never
//! broadcast after the start of the next. Lock order: emit order, then slot,
//! then the downloads.

use std::ffi::OsString;
use std::fmt;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command as Process, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use notey_recorder_protocol::spool::{self, read_record};
use notey_recorder_protocol::time::OffsetTime;
use notey_recorder_protocol::{
    Command, Event, FinishStatus, NoticeCode, PROTOCOL_VERSION, Phase, decode_line, encode_line,
    is_fatal,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use super::log::SidecarLog;
use super::pending::{self, PendingSession, rfc3339};

mod downloads;

pub use downloads::{DownloadProgress, ModelFailurePayload, ModelState};

/// How long a sidecar may take to exit after closing its output before it
/// is killed, and how long a `discard` may take.
const EXIT_GRACE: Duration = Duration::from_secs(10);
const DISCARD_TIMEOUT: Duration = Duration::from_secs(30);
/// How often [`Supervisor::wait_idle`] looks at the slot.
const IDLE_POLL: Duration = Duration::from_millis(50);

/// Where the sidecar is and what it works on.
#[derive(Debug, Clone)]
pub struct SidecarConfig {
    pub program: PathBuf,
    /// Extra arguments for protocol mode (the sidecar's hidden test flags in
    /// tests); never passed to the `models` subcommand.
    pub protocol_args: Vec<OsString>,
    pub sessions_dir: PathBuf,
    pub models_dir: PathBuf,
    pub vad_path: PathBuf,
    pub log_path: PathBuf,
    /// `transcription.log` is truncated past this size (5 MB in the app).
    pub log_max_bytes: u64,
    /// Processes the system-audio tap leaves out: Notey itself.
    pub exclude_pids: Vec<u32>,
    pub hello_timeout: Duration,
    /// From `start`/`recover` to `started`; a first microphone permission
    /// prompt waits on the user, so this is generous.
    pub start_timeout: Duration,
    /// For `notey-recorder models` and `delete`, which only touch files.
    pub models_timeout: Duration,
    /// Extra arguments for `download` and `delete` (the sidecar's hidden
    /// `--test-model-*` flags in tests).
    pub model_args: Vec<OsString>,
    /// How long a cancelled Settings download may take to stop before it
    /// is killed (5 s in the app).
    pub cancel_grace: Duration,
}

/// `transcription_start` request.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRequest {
    pub transcript_path: String,
    #[serde(default)]
    pub source: Option<String>,
    pub model: String,
    pub echo_cancellation: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartResponse {
    pub session_id: String,
}

/// `transcription_status` and the `transcription://state` payload.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub session_id: String,
    pub transcript_path: String,
    pub started_at: String,
    pub phase: Phase,
    pub backlog_seconds: f64,
    pub streams: Streams,
    /// The model the session transcribes with (Settings keeps it from being
    /// deleted).
    pub model: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Streams {
    pub me: bool,
    pub them: bool,
}

/// An entry of `transcription_models`: the sidecar's `models` output, with
/// the backend's download state of the model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub bytes: u64,
    pub downloaded: bool,
    /// A Settings download of the model is running.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download: Option<DownloadProgress>,
    /// The last Settings download of the model failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ModelFailurePayload>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LevelPayload {
    pub me: f32,
    pub them: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticePayload {
    pub code: NoticeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// The session it concerns; always set for `INTERRUPTED` and the
    /// [`ErrorNotice`]s.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// The `code` of `transcription://notice`: a notice of the sidecar, or one
/// of its non-fatal errors the user is told about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum NoticeKind {
    Notice(NoticeCode),
    Error(ErrorNotice),
}

/// Non-fatal sidecar `error`s forwarded as notices (every failure has a
/// notice). The others (`SOURCE_FAILED`, `SPOOL_FAILED`, `VAD_FAILED`,
/// `CLEANUP_FAILED`) only go to the log. A failed system-audio (*Them*)
/// source is still told to the user: the sidecar sends `notice
/// SYSTEM_AUDIO_UNAVAILABLE` with its `SOURCE_FAILED`, forwarded like every
/// sidecar notice (user decision 2026-12-13).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorNotice {
    /// Writing the transcript failed; the line is retried, the audio kept.
    WriteFailed,
    /// One stream's capture died; the others go on, the session is kept.
    CaptureFailed,
}

impl ErrorNotice {
    fn from_code(code: &str) -> Option<Self> {
        match code {
            "WRITE_FAILED" => Some(Self::WriteFailed),
            "CAPTURE_FAILED" => Some(Self::CaptureFailed),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadPayload {
    pub model_id: String,
    pub received: u64,
    pub total: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedPayload {
    pub session_id: String,
    pub transcript_path: String,
    pub status: FinishStatus,
}

/// A fatal sidecar error after `started` (e.g. `SESSION_FAILED`): the
/// session ended unfinished and stays recoverable.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorPayload {
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub session_id: String,
    pub transcript_path: String,
}

/// A kept session's audio was discarded: no window offers it any more.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscardedPayload {
    pub session_id: String,
}

/// A broadcast; [`name`](Self::name) is the Tauri event name, the
/// serialized value its payload.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum SupervisorEvent {
    State(Option<Status>),
    Level(LevelPayload),
    Notice(NoticePayload),
    Download(DownloadPayload),
    Finished(FinishedPayload),
    Error(ErrorPayload),
    Discarded(DiscardedPayload),
    /// A model's state changed (Settings download, cancel, failure, delete).
    Model(ModelState),
}

impl SupervisorEvent {
    pub fn name(&self) -> &'static str {
        match self {
            Self::State(_) => "transcription://state",
            Self::Level(_) => "transcription://level",
            Self::Notice(_) => "transcription://notice",
            Self::Download(_) => "transcription://download",
            Self::Finished(_) => "transcription://finished",
            Self::Error(_) => "transcription://error",
            Self::Discarded(_) => "transcription://discarded",
            Self::Model(_) => "transcription://model",
        }
    }
}

/// Where broadcasts go: every window in the app, a recorder in tests.
///
/// `emit` runs under the supervisor's emit-order lock: it must never call
/// back into the supervisor (that would deadlock) and should return soon.
pub trait EventSink: Send + Sync + 'static {
    fn emit(&self, event: &SupervisorEvent);
}

/// A command error as the frontend sees it: `{code, detail?, transcriptPath?}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionError {
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// The running transcript, for `ALREADY_RUNNING`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcript_path: Option<String>,
}

impl TranscriptionError {
    pub fn new(code: &str, detail: impl Into<Option<String>>) -> Self {
        Self {
            code: code.to_owned(),
            detail: detail.into(),
            transcript_path: None,
        }
    }

    fn already_running(transcript_path: &str) -> Self {
        Self {
            transcript_path: Some(transcript_path.to_owned()),
            ..Self::new("ALREADY_RUNNING", None)
        }
    }
}

impl fmt::Display for TranscriptionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.detail {
            Some(detail) => write!(f, "{}: {detail}", self.code),
            None => f.write_str(&self.code),
        }
    }
}

impl std::error::Error for TranscriptionError {}

type Result<T, E = TranscriptionError> = std::result::Result<T, E>;

/// Drives the sidecar; cheap to clone (shared state).
pub struct Supervisor<S> {
    inner: Arc<Inner<S>>,
}

impl<S> Clone for Supervisor<S> {
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
        }
    }
}

struct Inner<S> {
    config: SidecarConfig,
    sink: S,
    log: Arc<SidecarLog>,
    /// Taken before `slot` and held through the emit wherever a slot
    /// change is broadcast; see the module docs.
    emit_order: Mutex<()>,
    slot: Mutex<Slot>,
    /// Settings downloads by model id; see [`downloads`].
    downloads: Mutex<downloads::Downloads>,
}

#[derive(Default)]
struct Slot {
    generation: u64,
    running: Option<Running>,
    /// Notey quits once the running session ended (*Stop & finish*): no
    /// new session may be reserved (`QUITTING`). Never reset.
    closing: bool,
}

struct Running {
    generation: u64,
    status: Status,
    /// Set once the session command is sent; `None` while spawning.
    stdin: Option<ChildStdin>,
    /// Only for [`Supervisor::child_pid`].
    #[cfg(test)]
    pid: Option<u32>,
    /// `stop` came before the sidecar could take it: sent right after the
    /// session command.
    stop_pending: bool,
}

/// What the stdout reader passes on: protocol events, or the
/// [`ModelEvent`](notey_recorder_protocol::ModelEvent)s of `download`.
enum Msg<E = Event> {
    Event(E),
    Exited(Exit),
}

struct Exit {
    success: bool,
    /// "exit status: 3", "signal: 9 (SIGKILL)", …
    detail: String,
}

/// A spawned sidecar in protocol mode.
struct Sidecar {
    child: Arc<Mutex<Child>>,
    stdin: ChildStdin,
    rx: Receiver<Msg>,
    #[cfg(test)]
    pid: u32,
}

impl Sidecar {
    fn kill(&self) {
        let _ = lock(&self.child).kill();
    }
}

impl<S: EventSink> Supervisor<S> {
    pub fn new(config: SidecarConfig, sink: S) -> Self {
        let log = Arc::new(SidecarLog::new(
            config.log_path.clone(),
            config.log_max_bytes,
        ));
        Self {
            inner: Arc::new(Inner {
                config,
                sink,
                log,
                emit_order: Mutex::new(()),
                slot: Mutex::new(Slot::default()),
                downloads: Mutex::default(),
            }),
        }
    }

    /// Starts a session; returns once the sidecar answered `started`.
    ///
    /// # Errors
    /// `QUITTING` once [`close_and_stop`](Self::close_and_stop) ran,
    /// `ALREADY_RUNNING` (with the running transcript), `SPAWN_FAILED`,
    /// `PROTOCOL_MISMATCH`, any fatal sidecar code before `started` (e.g.
    /// `MIC_DENIED`), `START_FAILED` on timeout, or `INTERRUPTED` when the
    /// sidecar died before `started` (also broadcast as a notice).
    pub fn start(&self, request: StartRequest) -> Result<StartResponse> {
        let session_id = uuid::Uuid::new_v4().to_string();
        let started_at = OffsetTime::now_local().to_rfc3339_secs();
        let config = &self.inner.config;
        let command = Command::Start {
            session_id: session_id.clone(),
            transcript_path: request.transcript_path.clone(),
            source: request.source,
            started_at: started_at.clone(),
            model: request.model.clone(),
            models_dir: path_string(&config.models_dir),
            sessions_dir: path_string(&config.sessions_dir),
            vad_path: path_string(&config.vad_path),
            echo_cancellation: request.echo_cancellation,
            exclude_pids: config.exclude_pids.clone(),
        };
        let status = Status {
            session_id: session_id.clone(),
            transcript_path: request.transcript_path,
            started_at,
            phase: Phase::Starting,
            backlog_seconds: 0.0,
            streams: Streams {
                me: true,
                them: false,
            },
            model: request.model,
        };
        self.launch(status, command)?;
        Ok(StartResponse { session_id })
    }

    /// Finishes an interrupted session as the running session; returns once
    /// the sidecar answered `started`. Errors as [`start`](Self::start), and
    /// `RECOVER_FAILED` when the session cannot be read.
    pub fn recover(&self, session_id: &str) -> Result<()> {
        let config = &self.inner.config;
        let dir = session_dir(&config.sessions_dir, session_id)
            .ok_or_else(|| TranscriptionError::new("RECOVER_FAILED", invalid_id(session_id)))?;
        // Without a readable record the session can only be discarded (the
        // sidecar would refuse it as well).
        let record = read_record(&dir).map_err(|e| {
            TranscriptionError::new(
                "RECOVER_FAILED",
                format!("session {session_id} can only be discarded: {e}"),
            )
        })?;
        let command = Command::Recover {
            session_id: session_id.to_owned(),
            sessions_dir: path_string(&config.sessions_dir),
            models_dir: path_string(&config.models_dir),
            vad_path: path_string(&config.vad_path),
        };
        let status = Status {
            session_id: session_id.to_owned(),
            transcript_path: path_string(&record.transcript_path),
            started_at: rfc3339(&record.started_at),
            phase: Phase::Starting,
            backlog_seconds: 0.0,
            streams: Streams {
                me: record.streams.me.present,
                them: record.streams.them.present,
            },
            model: record.model,
        };
        self.launch(status, command)
    }

    /// Asks the running session to stop; finishing continues in the
    /// background and ends with `transcription://finished`. Without a
    /// session this does nothing. Resolves once the command is written: the
    /// protocol has no separate acknowledgement of `stop`.
    pub fn stop(&self) -> Result<()> {
        self.stop_locked(lock(&self.inner.slot))
    }

    /// *Stop & finish* before quitting: closes the supervisor for new
    /// sessions (`QUITTING`) and stops the running one, both under the
    /// slot's lock, so no launch can reserve a session between the two.
    /// Errors as [`stop`](Self::stop).
    pub fn close_and_stop(&self) -> Result<()> {
        let mut slot = lock(&self.inner.slot);
        slot.closing = true;
        self.stop_locked(slot)
    }

    fn stop_locked(&self, mut slot: MutexGuard<'_, Slot>) -> Result<()> {
        let Some(running) = slot.running.as_mut() else {
            return Ok(());
        };
        match running.stdin.as_mut() {
            Some(stdin) => {
                if let Err(e) = send(stdin, &Command::Stop) {
                    // The sidecar is gone; its exit is reported as such.
                    let tag = running.status.session_id.clone();
                    drop(slot);
                    self.note(&tag, &format!("stop not delivered: {e}"));
                }
            }
            None => running.stop_pending = true,
        }
        Ok(())
    }

    /// Retries a failed model download (`notice DOWNLOAD_FAILED`).
    ///
    /// # Errors
    /// `NO_SESSION` without a running session.
    pub fn retry_download(&self) -> Result<()> {
        let mut slot = lock(&self.inner.slot);
        let stdin = slot
            .running
            .as_mut()
            .and_then(|running| running.stdin.as_mut())
            .ok_or_else(|| TranscriptionError::new("NO_SESSION", None))?;
        send(stdin, &Command::Retry)
            .map_err(|e| TranscriptionError::new("NO_SESSION", e.to_string()))
    }

    /// The running session, phase and backlog from the latest `phase` event.
    pub fn status(&self) -> Option<Status> {
        lock(&self.inner.slot)
            .running
            .as_ref()
            .map(|running| running.status.clone())
    }

    /// Waits until no session runs any more (it finished, failed or was
    /// interrupted, see `transcription://finished`/`error`/`notice`), at
    /// most `timeout`. True when the slot is free.
    pub fn wait_idle(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if self.status().is_none() {
                return true;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            thread::sleep(left.min(IDLE_POLL));
        }
    }

    /// The running sidecar's process id (tests kill it to simulate a crash).
    #[cfg(test)]
    pub fn child_pid(&self) -> Option<u32> {
        lock(&self.inner.slot).running.as_ref().and_then(|r| r.pid)
    }

    /// Interrupted sessions in the sessions directory (not the running one).
    pub fn pending_sessions(&self) -> Vec<PendingSession> {
        let running = self.status().map(|status| status.session_id);
        pending::list_pending(&self.inner.config.sessions_dir, running.as_deref())
    }

    /// Deletes an interrupted session's audio through a one-shot sidecar;
    /// the transcript stays. On success every window gets
    /// `transcription://discarded`.
    ///
    /// # Errors
    /// `SPAWN_FAILED`, `PROTOCOL_MISMATCH`, or the sidecar's code
    /// (`DISCARD_FAILED`, `SESSION_BUSY`).
    pub fn discard(&self, session_id: &str) -> Result<()> {
        self.discard_audio(session_id)?;
        // Other windows may still offer it (a bar, the recovery toast).
        self.inner
            .emit(&SupervisorEvent::Discarded(DiscardedPayload {
                session_id: session_id.to_owned(),
            }));
        Ok(())
    }

    /// Runs `discard` in a sidecar of its own; see [`discard`](Self::discard).
    fn discard_audio(&self, session_id: &str) -> Result<()> {
        let config = &self.inner.config;
        if session_dir(&config.sessions_dir, session_id).is_none() {
            return Err(TranscriptionError::new(
                "DISCARD_FAILED",
                invalid_id(session_id),
            ));
        }
        let tag = format!("discard {session_id}");
        let mut sidecar = spawn(config, &self.inner.log, &tag)?;
        let outcome = (|| {
            handshake(&sidecar.rx, config.hello_timeout)?;
            let command = Command::Discard {
                session_id: session_id.to_owned(),
                sessions_dir: path_string(&config.sessions_dir),
            };
            send(&mut sidecar.stdin, &command)
                .map_err(|e| TranscriptionError::new("SPAWN_FAILED", e.to_string()))?;
            Ok(())
        })();
        if let Err(e) = outcome {
            sidecar.kill();
            return Err(e);
        }
        // End of input makes a sidecar without a session exit, whatever it
        // answered.
        let Sidecar {
            child, stdin, rx, ..
        } = sidecar;
        drop(stdin);
        let deadline = Instant::now() + DISCARD_TIMEOUT;
        let mut error = None;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(left) {
                Ok(Msg::Event(Event::Error { code, detail })) => {
                    error.get_or_insert(TranscriptionError::new(&code, detail));
                }
                Ok(Msg::Event(_)) => {}
                Ok(Msg::Exited(exit)) => {
                    return match error {
                        Some(e) => Err(e),
                        None if exit.success => Ok(()),
                        None => Err(TranscriptionError::new("DISCARD_FAILED", exit.detail)),
                    };
                }
                Err(_) => {
                    let _ = lock(&child).kill();
                    return Err(error.unwrap_or_else(|| {
                        TranscriptionError::new(
                            "DISCARD_FAILED",
                            "the sidecar did not exit".to_owned(),
                        )
                    }));
                }
            }
        }
    }

    /// The model catalog with download state (`notey-recorder models`),
    /// and the state of the Settings downloads.
    ///
    /// # Errors
    /// `SPAWN_FAILED` when the sidecar cannot run, `MODELS_FAILED` when it
    /// fails or prints something else than the list.
    pub fn models(&self) -> Result<Vec<ModelInfo>> {
        let dir = self.inner.config.models_dir.as_os_str();
        let (status, stdout) = self.run_subcommand(
            &["models".as_ref(), "--dir".as_ref(), dir],
            &[],
            "models",
            "MODELS_FAILED",
        )?;
        if !status.success() {
            return Err(TranscriptionError::new("MODELS_FAILED", status.to_string()));
        }
        let mut models: Vec<ModelInfo> = serde_json::from_slice(&stdout)
            .map_err(|e| TranscriptionError::new("MODELS_FAILED", e.to_string()))?;
        lock(&self.inner.downloads).annotate(&mut models);
        Ok(models)
    }

    /// Runs a one-shot sidecar subcommand with `args` (plus `extra`) to its
    /// end, at most `models_timeout`; stderr goes to the log under `tag`.
    /// Returns the exit status and stdout.
    ///
    /// # Errors
    /// `SPAWN_FAILED` when it cannot run, `failure` on timeout.
    fn run_subcommand(
        &self,
        args: &[&std::ffi::OsStr],
        extra: &[OsString],
        tag: &str,
        failure: &str,
    ) -> Result<(ExitStatus, Vec<u8>)> {
        let config = &self.inner.config;
        let spawn_failed = |e: io::Error| TranscriptionError::new("SPAWN_FAILED", e.to_string());
        let mut child = Process::new(&config.program)
            .args(args)
            .args(extra)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(spawn_failed)?;
        let readers = child
            .stdout
            .take()
            .zip(child.stderr.take())
            .ok_or_else(|| io::Error::other("no pipes to the sidecar"))
            .and_then(|(stdout, stderr)| Ok((read_all(stdout)?, read_all(stderr)?)));
        let (stdout, stderr) = match readers {
            Ok(readers) => readers,
            Err(e) => {
                kill_and_reap(&mut child);
                return Err(spawn_failed(e));
            }
        };
        let deadline = Instant::now() + config.models_timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
                Ok(None) => {
                    kill_and_reap(&mut child);
                    // The readers end with the pipes; not waited for.
                    return Err(TranscriptionError::new(
                        failure,
                        format!("no answer from `{tag}` within {:?}", config.models_timeout),
                    ));
                }
                Err(e) => {
                    kill_and_reap(&mut child);
                    return Err(TranscriptionError::new(failure, e.to_string()));
                }
            }
        };
        let stdout = stdout.join().unwrap_or_default();
        let stderr = stderr.join().unwrap_or_default();
        for line in stderr.split(|&b| b == b'\n').filter(|l| !l.is_empty()) {
            self.inner.log.append(tag, line);
        }
        Ok((status, stdout))
    }

    /// Reserves the slot, runs the sidecar up to `started` and hands it to
    /// a pump thread. On failure the slot is free again.
    fn launch(&self, status: Status, command: Command) -> Result<()> {
        let session_id = status.session_id.clone();
        let generation = self.reserve(status)?;
        let result = self.connect(generation, command);
        if let Err(e) = &result {
            if e.code == "INTERRUPTED" {
                self.inner.emit(&SupervisorEvent::Notice(NoticePayload {
                    code: NoticeKind::Notice(NoticeCode::Interrupted),
                    detail: e.detail.clone(),
                    session_id: Some(session_id),
                }));
            }
            self.inner.release(generation);
        }
        result
    }

    fn reserve(&self, status: Status) -> Result<u64> {
        let _order = lock(&self.inner.emit_order);
        let generation = {
            let mut slot = lock(&self.inner.slot);
            if slot.closing {
                return Err(TranscriptionError::new("QUITTING", None));
            }
            if let Some(running) = &slot.running {
                return Err(TranscriptionError::already_running(
                    &running.status.transcript_path,
                ));
            }
            slot.generation += 1;
            let generation = slot.generation;
            slot.running = Some(Running {
                generation,
                status: status.clone(),
                stdin: None,
                #[cfg(test)]
                pid: None,
                stop_pending: false,
            });
            generation
        };
        self.inner.emit(&SupervisorEvent::State(Some(status)));
        Ok(generation)
    }

    fn connect(&self, generation: u64, command: Command) -> Result<()> {
        let inner = &self.inner;
        let config = &inner.config;
        let session_id = match &command {
            Command::Start { session_id, .. } | Command::Recover { session_id, .. } => {
                session_id.clone()
            }
            _ => String::new(),
        };
        let sidecar = spawn(config, &inner.log, &session_id)?;
        let Sidecar {
            child,
            mut stdin,
            rx,
            #[cfg(test)]
            pid,
        } = sidecar;
        let fail = |e: TranscriptionError| {
            let _ = lock(&child).kill();
            e
        };
        handshake(&rx, config.hello_timeout).map_err(fail)?;
        send(&mut stdin, &command)
            .map_err(|e| fail(TranscriptionError::new("SPAWN_FAILED", e.to_string())))?;
        inner.attach(generation, stdin);
        #[cfg(test)]
        if let Some(running) = Inner::<S>::current(&mut lock(&inner.slot), generation) {
            running.pid = Some(pid);
        }

        let deadline = Instant::now() + config.start_timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(left) {
                Ok(Msg::Event(Event::Started)) => break,
                // Non-fatal errors (e.g. `NOTHING_TO_RETRY`) leave the start going: logged,
                // or a notice, by `on_event`.
                Ok(Msg::Event(Event::Error { code, detail })) if is_fatal(&code) => {
                    return Err(fail(TranscriptionError::new(&code, detail)));
                }
                Ok(Msg::Event(event)) => inner.on_event(generation, event),
                Ok(Msg::Exited(exit)) => {
                    return Err(TranscriptionError::new("INTERRUPTED", exit.detail));
                }
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(fail(TranscriptionError::new("INTERRUPTED", None)));
                }
                Err(RecvTimeoutError::Timeout) => {
                    return Err(fail(TranscriptionError::new(
                        "START_FAILED",
                        format!("no `started` within {:?}", config.start_timeout),
                    )));
                }
            }
        }
        inner.on_started(generation);

        let pump = Arc::clone(inner);
        thread::Builder::new()
            .name("transcription-events".to_owned())
            .spawn(move || {
                for msg in rx {
                    match msg {
                        Msg::Event(event) => pump.on_event(generation, event),
                        Msg::Exited(exit) => pump.on_exit(generation, exit),
                    }
                }
            })
            .map(drop)
            .map_err(|e| fail(TranscriptionError::new("SPAWN_FAILED", e.to_string())))
    }

    /// A supervisor note in the log, tagged like the sidecar's lines.
    fn note(&self, tag: &str, text: &str) {
        self.inner.note(tag, text);
    }
}

impl<S: EventSink> Inner<S> {
    fn emit(&self, event: &SupervisorEvent) {
        self.sink.emit(event);
    }

    fn note(&self, tag: &str, text: &str) {
        self.log.append(tag, format!("[notey] {text}").as_bytes());
    }

    /// The running session of `generation`, if it is still the current one.
    fn current<'a>(slot: &'a mut MutexGuard<'_, Slot>, generation: u64) -> Option<&'a mut Running> {
        slot.running
            .as_mut()
            .filter(|running| running.generation == generation)
    }

    /// Ends the session of `generation` in the slot; `None` if it is not the
    /// current one any more.
    fn take(&self, generation: u64) -> Option<Running> {
        let mut slot = lock(&self.slot);
        Self::current(&mut slot, generation)?;
        slot.running.take()
    }

    /// Frees the slot after a failed launch.
    fn release(&self, generation: u64) {
        let _order = lock(&self.emit_order);
        if self.take(generation).is_some() {
            self.emit(&SupervisorEvent::State(None));
        }
    }

    fn attach(&self, generation: u64, stdin: ChildStdin) {
        let mut slot = lock(&self.slot);
        let Some(running) = Self::current(&mut slot, generation) else {
            return;
        };
        let stdin = running.stdin.insert(stdin);
        if running.stop_pending {
            running.stop_pending = false;
            // A failure shows up as the sidecar's exit.
            let _ = send(stdin, &Command::Stop);
        }
    }

    /// `started`: which streams the session captures comes from its
    /// `session.json`, written before `started`.
    fn on_started(&self, generation: u64) {
        let _order = lock(&self.emit_order);
        let mut note = None;
        let status = {
            let mut slot = lock(&self.slot);
            let Some(running) = Self::current(&mut slot, generation) else {
                return;
            };
            let dir = self.config.sessions_dir.join(&running.status.session_id);
            match read_record(&dir) {
                Ok(record) => {
                    running.status.streams = Streams {
                        me: record.streams.me.present,
                        them: record.streams.them.present,
                    };
                }
                Err(e) => note = Some(format!("cannot read the session's streams: {e}")),
            }
            running.status.clone()
        };
        if let Some(text) = note {
            self.note(&status.session_id, &text);
        }
        self.emit(&SupervisorEvent::State(Some(status)));
    }

    fn on_event(&self, generation: u64, event: Event) {
        let _order = lock(&self.emit_order);
        let mut out = Vec::new();
        let mut note = None;
        {
            let mut slot = lock(&self.slot);
            let Some(running) = Self::current(&mut slot, generation) else {
                return;
            };
            match event {
                Event::Phase {
                    phase,
                    backlog_seconds,
                } => {
                    running.status.phase = phase;
                    running.status.backlog_seconds = backlog_seconds;
                    out.push(SupervisorEvent::State(Some(running.status.clone())));
                }
                Event::Level { me, them } => {
                    out.push(SupervisorEvent::Level(LevelPayload { me, them }));
                }
                Event::Download { received, total } => {
                    out.push(SupervisorEvent::Download(DownloadPayload {
                        model_id: running.status.model.clone(),
                        received,
                        total,
                    }));
                }
                Event::Notice { code, detail } => {
                    // `INTERRUPTED` names its session (the payload's contract).
                    let session_id = (code == NoticeCode::Interrupted)
                        .then(|| running.status.session_id.clone());
                    out.push(SupervisorEvent::Notice(NoticePayload {
                        code: NoticeKind::Notice(code),
                        detail,
                        session_id,
                    }));
                }
                Event::Finished { status } => {
                    let running = slot.running.take();
                    if let Some(running) = running {
                        out.push(SupervisorEvent::Finished(FinishedPayload {
                            session_id: running.status.session_id,
                            transcript_path: running.status.transcript_path,
                            status,
                        }));
                        out.push(SupervisorEvent::State(None));
                    }
                }
                Event::Error { code, detail } if is_fatal(&code) => {
                    // The session ended unfinished; not an interruption.
                    let running = slot.running.take();
                    if let Some(running) = running {
                        out.push(SupervisorEvent::Error(ErrorPayload {
                            code,
                            detail,
                            session_id: running.status.session_id,
                            transcript_path: running.status.transcript_path,
                        }));
                        out.push(SupervisorEvent::State(None));
                    }
                }
                Event::Error { code, detail } => {
                    let suffix = detail
                        .as_deref()
                        .map(|d| format!(": {d}"))
                        .unwrap_or_default();
                    note = Some((
                        running.status.session_id.clone(),
                        format!("sidecar error {code}{suffix}"),
                    ));
                    // `detail` is an I/O or capture error, never transcript text.
                    if let Some(kind) = ErrorNotice::from_code(&code) {
                        out.push(SupervisorEvent::Notice(NoticePayload {
                            code: NoticeKind::Error(kind),
                            detail,
                            session_id: Some(running.status.session_id.clone()),
                        }));
                    }
                }
                // `line` carries transcript text: neither broadcast (the
                // watcher shows the file) nor logged.
                Event::Line { .. } | Event::Hello { .. } | Event::Started => {}
            }
        }
        if let Some((tag, text)) = note {
            self.note(&tag, &text);
        }
        for event in &out {
            self.emit(event);
        }
    }

    /// The sidecar exited; without `finished` or a fatal error first, the
    /// session was interrupted.
    fn on_exit(&self, generation: u64, exit: Exit) {
        let _order = lock(&self.emit_order);
        let Some(running) = self.take(generation) else {
            return;
        };
        self.note(
            &running.status.session_id,
            &format!("sidecar exited without finishing ({})", exit.detail),
        );
        self.emit(&SupervisorEvent::Notice(NoticePayload {
            code: NoticeKind::Notice(NoticeCode::Interrupted),
            detail: Some(exit.detail),
            session_id: Some(running.status.session_id),
        }));
        self.emit(&SupervisorEvent::State(None));
    }
}

/// Spawns the sidecar in protocol mode with its reader threads.
fn spawn(config: &SidecarConfig, log: &Arc<SidecarLog>, tag: &str) -> Result<Sidecar> {
    let spawn_failed = |e: io::Error| TranscriptionError::new("SPAWN_FAILED", e.to_string());
    let mut child = Process::new(&config.program)
        .args(&config.protocol_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(spawn_failed)?;
    #[cfg(test)]
    let pid = child.id();
    let (Some(stdin), Some(stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        kill_and_reap(&mut child);
        return Err(TranscriptionError::new(
            "SPAWN_FAILED",
            "no pipes to the sidecar".to_owned(),
        ));
    };
    let child = Arc::new(Mutex::new(child));
    let (tx, rx) = mpsc::channel();
    let threads = spawn_stderr_reader(stderr, Arc::clone(log), tag.to_owned()).and_then(|()| {
        spawn_stdout_reader(
            stdout,
            Arc::clone(&child),
            tx,
            Arc::clone(log),
            tag.to_owned(),
        )
    });
    if let Err(e) = threads {
        // Reap it too: no reader thread is there to do it.
        kill_and_reap(&mut lock(&child));
        return Err(spawn_failed(e));
    }
    Ok(Sidecar {
        child,
        stdin,
        rx,
        #[cfg(test)]
        pid,
    })
}

fn spawn_stderr_reader(
    stderr: std::process::ChildStderr,
    log: Arc<SidecarLog>,
    tag: String,
) -> io::Result<()> {
    thread::Builder::new()
        .name("transcription-stderr".to_owned())
        .spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut line = Vec::new();
            loop {
                line.clear();
                match reader.read_until(b'\n', &mut line) {
                    Ok(0) => return,
                    Ok(_) => log.append(&tag, &line),
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                    Err(_) => return,
                }
            }
        })
        .map(drop)
}

fn spawn_stdout_reader<E: DeserializeOwned + Send + 'static>(
    stdout: std::process::ChildStdout,
    child: Arc<Mutex<Child>>,
    tx: Sender<Msg<E>>,
    log: Arc<SidecarLog>,
    tag: String,
) -> io::Result<()> {
    thread::Builder::new()
        .name("transcription-protocol".to_owned())
        .spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            loop {
                line.clear();
                match reader.read_until(b'\n', &mut line) {
                    Ok(0) => break,
                    Ok(_) => {}
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
                let text = String::from_utf8_lossy(&line);
                if text.trim().is_empty() {
                    continue;
                }
                match decode_line::<E>(&text) {
                    // The receiver may be gone (a failed launch): keep
                    // draining so the sidecar never blocks on its output.
                    Ok(event) => drop(tx.send(Msg::Event(event))),
                    // Content not logged: it could be anything.
                    Err(e) => log.append(
                        &tag,
                        format!(
                            "[notey] ignored a non-protocol line ({} bytes): {e}",
                            line.len()
                        )
                        .as_bytes(),
                    ),
                }
            }
            let exit = reap(&child);
            let _ = tx.send(Msg::Exited(exit));
        })
        .map(drop)
}

/// Waits for the sidecar to exit after it closed its output; kills it after
/// [`EXIT_GRACE`]. The lock is only held for each poll, so `kill` from
/// elsewhere is never blocked.
fn reap(child: &Mutex<Child>) -> Exit {
    let deadline = Instant::now() + EXIT_GRACE;
    loop {
        let polled = lock(child).try_wait();
        match polled {
            Ok(Some(status)) => return exit_of(status),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            Ok(None) => {
                let mut child = lock(child);
                let _ = child.kill();
                return child.wait().map_or_else(
                    |e| Exit {
                        success: false,
                        detail: e.to_string(),
                    },
                    exit_of,
                );
            }
            Err(e) => {
                return Exit {
                    success: false,
                    detail: e.to_string(),
                };
            }
        }
    }
}

fn exit_of(status: ExitStatus) -> Exit {
    Exit {
        success: status.success(),
        detail: status.to_string(),
    }
}

/// Kills a sidecar that is being given up on and reaps it, so no zombie is
/// left. Errors are ignored: nothing more can be done for such a sidecar.
fn kill_and_reap(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Reads a pipe to its end on a thread.
fn read_all(mut pipe: impl io::Read + Send + 'static) -> io::Result<thread::JoinHandle<Vec<u8>>> {
    thread::Builder::new()
        .name("transcription-models".to_owned())
        .spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            bytes
        })
}

/// Waits for `hello` and checks the protocol version.
fn handshake(rx: &Receiver<Msg>, timeout: Duration) -> Result<()> {
    match rx.recv_timeout(timeout) {
        Ok(Msg::Event(Event::Hello { protocol, .. })) if protocol == PROTOCOL_VERSION => Ok(()),
        Ok(Msg::Event(Event::Hello { protocol, version })) => Err(TranscriptionError::new(
            "PROTOCOL_MISMATCH",
            format!(
                "notey-recorder {version} speaks protocol {protocol}, Notey {PROTOCOL_VERSION}"
            ),
        )),
        Ok(Msg::Event(event)) => Err(TranscriptionError::new(
            "PROTOCOL_MISMATCH",
            format!("expected hello, got {event:?}"),
        )),
        Ok(Msg::Exited(exit)) => Err(TranscriptionError::new(
            "SPAWN_FAILED",
            format!("the sidecar exited before hello ({})", exit.detail),
        )),
        Err(RecvTimeoutError::Timeout) => Err(TranscriptionError::new(
            "SPAWN_FAILED",
            format!("no hello within {timeout:?}"),
        )),
        Err(RecvTimeoutError::Disconnected) => Err(TranscriptionError::new(
            "SPAWN_FAILED",
            "the sidecar's output closed".to_owned(),
        )),
    }
}

fn send(stdin: &mut ChildStdin, command: &Command) -> io::Result<()> {
    let line = encode_line(command)?;
    stdin.write_all(line.as_bytes())?;
    stdin.flush()
}

/// `sessions_dir/<id>` when `id` is a plain name (no separators, not `..`).
fn session_dir(sessions_dir: &Path, id: &str) -> Option<PathBuf> {
    spool::is_valid_session_id(id).then(|| sessions_dir.join(id))
}

fn invalid_id(id: &str) -> String {
    format!("invalid session id {id:?}")
}

fn path_string(path: &Path) -> String {
    path.display().to_string()
}

/// A poisoned lock means a thread panicked while holding it; the state is
/// plain data and still usable.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}
