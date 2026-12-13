//! The protocol loop (seam S1): what `notey-recorder` does without a
//! subcommand. Commands arrive as JSON lines on the input (stdin), events
//! leave as JSON lines on the output (the protocol fd; see `main.rs` for why
//! that is not fd 1).
//!
//! # Threads
//!
//! - The **loop** ([`run`]) owns the output: it is the only writer, so every
//!   event is one whole line. Everything else reaches it as an [`Input`] on
//!   one channel.
//! - A **reader** thread decodes input lines; a line that is not a command
//!   becomes an `error INVALID_COMMAND` and the loop goes on. End of input
//!   means Notey is gone (closed the pipe or died): see below.
//! - A **forwarder** thread per session passes the session's events on.
//! - A **model** thread per download attempt (see [`model`]): it downloads
//!   the model if needed, then loads the engine.
//!
//! # Session lifecycle
//!
//! One session per process. `start` (or `recover`) answers `started`, then
//! `phase downloading` or `phase transcribing`; lines, notices and errors
//! follow, `phase finishing` once the sources ended (after `stop`), and
//! `finished` last, after every session thread has ended and the session
//! directory is gone. `phase` carries the backlog and is sent again, at
//! most every 5 s, when the backlog moved by a second or more.
//!
//! The process exits:
//! - with 0 right after `finished`, after `discard`, and at end of input
//!   without a session;
//! - with 1 after an `error` that ends it: a `start` or `recover` that
//!   failed before `started` (any code but `ALREADY_RUNNING`, see
//!   [`FATAL`]; `MIC_DENIED` included), a failed `discard` (`SESSION_BUSY`
//!   when another process holds the session, else `DISCARD_FAILED`), and
//!   `SESSION_FAILED` (the session ended unfinished and is kept for
//!   recovery).
//!
//! `INVALID_COMMAND`, `ALREADY_RUNNING`, `NO_SESSION` and `NOTHING_TO_RETRY`
//! leave the process running.
//!
//! End of input with a session running (Notey is gone): the session is
//! stopped, a running download is cancelled and an engine that is not there
//! yet is given up on, so the process ends promptly. If the engine is ready
//! the backlog is still transcribed and the session finishes; otherwise it
//! ends with `SESSION_FAILED` and is kept for recovery.
//!
//! # Model missing
//!
//! Capture starts at once; the session gets a [`gate`]d engine that is
//! pending until the model is downloaded and the engine opened, so chunks
//! queue up instead of counting as engine failures. A failed download sends
//! `notice DOWNLOAD_FAILED` and waits for `retry`; the backlog is
//! transcribed in order once the engine is there. A `stop` lets a running
//! download go on and finishes after the backlog is transcribed; a `stop`
//! while the download has failed gives up on the engine: the session ends
//! with `error SESSION_FAILED` and its audio is kept for recovery.
//!
//! # Model loading
//!
//! Once the model is there, the model thread loads the engine and then
//! opens the gate with it; the session sees the gated engine as pending
//! meanwhile, just like during the download, so it never blocks on the
//! load. A `stop` while it loads finishes after the load and the backlog. A
//! load that fails twice (see [`model`]), or runs past its timeout
//! ([`model::LOAD_TIMEOUT`], 180 s; the loop fails the gate on its own
//! 100 ms tick, so a `stop` during a hung load ends within it), sends
//! `notice ENGINE_FAILED`; capture goes on, and the `stop` then ends the
//! session with `error SESSION_FAILED`, kept for recovery. End of input
//! during a load gives up on it at once.

pub mod factory;
#[cfg(test)]
mod loop_tests;
pub mod model;

use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};

use log::{info, warn};
use notey_recorder_protocol::time::OffsetTime;
use notey_recorder_protocol::{
    Command, Event, NoticeCode, PROTOCOL_VERSION, Phase, decode_line, encode_line,
};

use crate::engine::{EngineGate, gate};
use crate::models::ModelStore;
use crate::session::{Session, SessionConfig, SessionError, StopHandle, discard};
use crate::spool::{SpoolError, read_record, validate_id};
use factory::{EngineMode, Levels, SourceFactory, SourceRequest, VadMode};
use model::{ModelJob, ModelSource, ModelUpdate};

/// `level` events are sent at most this often (SDD: ≤ 10 Hz).
const LEVEL_INTERVAL: Duration = Duration::from_millis(100);

/// A `phase` event repeats for a changed backlog at most this often…
const BACKLOG_INTERVAL: Duration = Duration::from_secs(5);
/// …and only when the backlog moved by this many seconds.
const BACKLOG_STEP: f64 = 1.0;

/// Error codes after which the process exits (with 1); the others leave it
/// running. Notey treats the process as one-shot per session either way.
/// Shared with Notey's supervisor through the protocol crate.
pub use notey_recorder_protocol::FATAL;

/// What the binary was started with: the real seams, or test fakes chosen
/// by hidden flags.
pub struct Options {
    pub sources: Box<dyn SourceFactory>,
    pub engine: EngineMode,
    pub vad: VadMode,
    pub models: ModelSource,
    /// `--test-stdout-noise`: write garbage to fd 1 at startup and before
    /// the engine opens, as native code may.
    pub stdout_noise: bool,
    /// How long an engine load may take ([`model::LOAD_TIMEOUT`]).
    pub load_timeout: Duration,
}

/// Everything the loop reacts to.
enum Input {
    Command(Box<Command>),
    /// An input line that is not a command.
    Invalid(String),
    /// End of input.
    Eof,
    Session(Event),
    /// The session's event channel closed: its controller has ended.
    SessionEnded,
    Model(ModelUpdate),
}

/// Runs the protocol on `input` and `output` until the process should exit;
/// returns the exit code. The output is flushed after every event.
pub fn run(options: Options, input: impl BufRead + Send + 'static, output: impl Write) -> i32 {
    let mut out = EventWriter::new(output);
    out.emit(&Event::Hello {
        protocol: PROTOCOL_VERSION,
        version: env!("CARGO_PKG_VERSION").to_owned(),
    });
    if options.stdout_noise {
        write_stdout_noise();
    }
    let (tx, rx) = mpsc::channel();
    if let Err(e) = spawn_reader(input, tx.clone()) {
        warn!("cannot start the command reader: {e}");
        out.error("SPAWN_FAILED", Some(e.to_string()));
        return 1;
    }
    let mut lp = Loop {
        options,
        out,
        tx,
        session: None,
    };
    let code = lp.run(&rx);
    lp.out.flush();
    code
}

/// Writes something that is not a protocol message to fd 1, as ggml does.
fn write_stdout_noise() {
    let mut stdout = io::stdout();
    let _ = stdout.write_all(b"ggml_noise: not JSON {\"event\":\n");
    let _ = stdout.flush();
}

/// The single writer of the protocol output.
struct EventWriter<W> {
    out: W,
    /// The output failed (Notey went away): the session still finishes.
    broken: bool,
}

impl<W: Write> EventWriter<W> {
    fn new(out: W) -> Self {
        Self { out, broken: false }
    }

    fn emit(&mut self, event: &Event) {
        if self.broken {
            return;
        }
        let written = encode_line(event)
            .map_err(io::Error::from)
            .and_then(|line| self.out.write_all(line.as_bytes()))
            .and_then(|()| self.out.flush());
        if let Err(e) = written {
            warn!("the protocol output failed, events are dropped from now on: {e}");
            self.broken = true;
        }
    }

    fn error(&mut self, code: &str, detail: Option<String>) {
        self.emit(&Event::Error {
            code: code.to_owned(),
            detail,
        });
    }

    fn flush(&mut self) {
        let _ = self.out.flush();
    }
}

fn spawn_reader(mut input: impl BufRead + Send + 'static, tx: Sender<Input>) -> io::Result<()> {
    thread::Builder::new()
        .name("commands".to_owned())
        .spawn(move || {
            let mut line = Vec::new();
            loop {
                line.clear();
                match input.read_until(b'\n', &mut line) {
                    Ok(0) => break,
                    Ok(_) => {}
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) => {
                        warn!("reading commands failed: {e}");
                        break;
                    }
                }
                let text = String::from_utf8_lossy(&line);
                if text.trim().is_empty() {
                    continue;
                }
                let input = match decode_line::<Command>(&text) {
                    Ok(command) => Input::Command(Box::new(command)),
                    Err(e) => Input::Invalid(e.to_string()),
                };
                if tx.send(input).is_err() {
                    return;
                }
            }
            let _ = tx.send(Input::Eof);
        })
        .map(|_| ())
}

/// Whether the engine is there yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ModelState {
    Downloading,
    /// The download failed; waiting for `retry`.
    Failed,
    /// Present, the engine is being loaded (phase `transcribing` already:
    /// nothing for the user to wait on but the backlog). The load timeout
    /// runs from `since` once the load has begun.
    Loading {
        since: Option<Instant>,
    },
    Ready,
}

/// The process's one session.
struct Running {
    /// Taken when the session ends.
    session: Option<Session>,
    stop: StopHandle,
    gate: EngineGate,
    /// For `retry`; `None` when no model is needed.
    job: Option<ModelJob>,
    transcript_path: PathBuf,
    model: ModelState,
    /// `started` was sent.
    started: bool,
    finishing: bool,
    stop_requested: bool,
    /// Cancels the model download (shared by every attempt).
    cancel: Arc<AtomicBool>,
    /// The last `phase` event: phase, backlog, when.
    phase_sent: Option<(Phase, f64, Instant)>,
    /// A `DOWNLOAD_FAILED` detail that came before `started`, sent after it.
    early_failure: Option<String>,
    levels: Levels,
    last_level: (f32, f32),
    level_sent: Instant,
}

impl Running {
    fn phase(&self) -> Phase {
        match self.model {
            _ if self.finishing => Phase::Finishing,
            ModelState::Downloading | ModelState::Failed => Phase::Downloading,
            ModelState::Loading { .. } | ModelState::Ready => Phase::Transcribing,
        }
    }
}

struct Loop<W> {
    options: Options,
    out: EventWriter<W>,
    /// Handed to the threads the loop starts.
    tx: Sender<Input>,
    session: Option<Running>,
}

/// What the loop does after an input.
enum Next {
    Continue,
    Exit(i32),
}

impl<W: Write> Loop<W> {
    fn run(&mut self, rx: &Receiver<Input>) -> i32 {
        loop {
            let next = match rx.recv_timeout(LEVEL_INTERVAL) {
                Ok(input) => self.handle(input),
                Err(RecvTimeoutError::Timeout) => Next::Continue,
                // Unreachable: the loop holds a sender itself.
                Err(RecvTimeoutError::Disconnected) => Next::Exit(1),
            };
            if let Next::Exit(code) = next {
                return code;
            }
            self.check_load_timeout();
            self.send_levels();
            self.send_backlog();
        }
    }

    /// Fails the engine of a load that ran past its timeout: the session
    /// reports `ENGINE_FAILED` and stops waiting for it. The load itself
    /// cannot be cancelled; its late result is dropped by the gate.
    fn check_load_timeout(&mut self) {
        let timeout = self.options.load_timeout;
        let Some(running) = &mut self.session else {
            return;
        };
        let ModelState::Loading { since: Some(since) } = running.model else {
            return;
        };
        if since.elapsed() < timeout {
            return;
        }
        let detail = format!(
            "loading the speech engine timed out after {} s",
            timeout.as_secs_f64()
        );
        if running.gate.fail(detail.clone()) {
            warn!("{detail}; the load is abandoned");
        } else {
            // The load ended just now; the gate is already settled.
            info!("{detail}, but the gate was already settled");
        }
        running.model = ModelState::Ready;
    }

    fn handle(&mut self, input: Input) -> Next {
        match input {
            Input::Command(command) => self.command(*command),
            Input::Invalid(detail) => {
                self.out.error("INVALID_COMMAND", Some(detail));
                Next::Continue
            }
            Input::Eof => match &mut self.session {
                Some(running) => {
                    info!("end of input: Notey is gone, ending the session");
                    // Nobody to wait for a download any more.
                    running.cancel.store(true, Ordering::Relaxed);
                    running.gate.close();
                    self.stop();
                    Next::Continue
                }
                None => Next::Exit(0),
            },
            Input::Session(event) => {
                self.session_event(event);
                Next::Continue
            }
            Input::SessionEnded => self.session_ended(),
            Input::Model(update) => {
                self.model_update(update);
                Next::Continue
            }
        }
    }

    fn command(&mut self, command: Command) -> Next {
        if let Some(running) = &self.session
            && matches!(
                command,
                Command::Start { .. } | Command::Recover { .. } | Command::Discard { .. }
            )
        {
            let detail = running.transcript_path.display().to_string();
            self.out.error("ALREADY_RUNNING", Some(detail));
            return Next::Continue;
        }
        match command {
            Command::Start {
                session_id,
                transcript_path,
                source,
                started_at,
                model,
                models_dir,
                sessions_dir,
                vad_path,
                echo_cancellation,
                exclude_pids,
            } => {
                let request = StartRequest {
                    config_id: session_id,
                    transcript_path: PathBuf::from(transcript_path),
                    source,
                    started_at,
                    model,
                    models_dir: PathBuf::from(models_dir),
                    sessions_dir: PathBuf::from(sessions_dir),
                    vad_path: PathBuf::from(vad_path),
                    sources: SourceRequest {
                        echo_cancellation,
                        exclude_pids,
                    },
                };
                if let Err((code, detail)) = self.start(request) {
                    self.out.error(code, Some(detail));
                    return Next::Exit(1);
                }
            }
            Command::Recover {
                session_id,
                sessions_dir,
                models_dir,
                vad_path,
            } => {
                let recovered = self.recover(
                    &session_id,
                    Path::new(&sessions_dir),
                    Path::new(&models_dir),
                    Path::new(&vad_path),
                );
                if let Err((code, detail)) = recovered {
                    self.out.error(code, Some(detail));
                    return Next::Exit(1);
                }
            }
            Command::Discard {
                session_id,
                sessions_dir,
            } => {
                return match discard(Path::new(&sessions_dir), &session_id) {
                    Ok(()) => {
                        info!("discarded session {session_id}");
                        Next::Exit(0)
                    }
                    Err(e) => {
                        let code = match e {
                            SpoolError::Busy(_) => "SESSION_BUSY",
                            _ => "DISCARD_FAILED",
                        };
                        self.out.error(code, Some(e.to_string()));
                        Next::Exit(1)
                    }
                };
            }
            Command::Stop => {
                if self.session.is_some() {
                    self.stop();
                } else {
                    self.out.error("NO_SESSION", None);
                }
            }
            Command::Status => {
                if self.session.is_some() {
                    self.send_phase();
                } else {
                    self.out.error("NO_SESSION", None);
                }
            }
            Command::Retry => self.retry(),
        }
        Next::Continue
    }

    fn start(&mut self, request: StartRequest) -> Result<(), (&'static str, String)> {
        check_transcript_path(&request.transcript_path)
            .map_err(|detail| ("INVALID_TRANSCRIPT_PATH", detail))?;
        let started_at = OffsetTime::parse_rfc3339(&request.started_at)
            .map_err(|e| ("INVALID_START", format!("startedAt: {e}")))?;
        let job = self.model_job(&request.models_dir, &request.model)?;
        let levels = Levels::default();
        let sources = self
            .options
            .sources
            .sources(&request.sources)
            .map_err(|e| (e.code, e.detail))?
            .into_iter()
            .map(|source| levels.tap(source))
            .collect();
        let config = SessionConfig {
            id: request.config_id,
            transcript_path: request.transcript_path.clone(),
            source: request.source,
            started_at,
            model: request.model,
            echo_cancellation: request.sources.echo_cancellation,
            sessions_dir: request.sessions_dir,
        };
        let (gate, engine) = gate();
        let vad = self.options.vad;
        let vad_path = request.vad_path;
        let (session, events) =
            Session::start(config, sources, Box::new(engine), |_| vad.scorer(&vad_path))
                .map_err(|e| session_error("START_FAILED", &e))?;
        info!("session started");
        self.adopt(session, events, gate, job, request.transcript_path, levels)
    }

    fn recover(
        &mut self,
        id: &str,
        sessions_dir: &Path,
        models_dir: &Path,
        vad_path: &Path,
    ) -> Result<(), (&'static str, String)> {
        let failed = |e: SpoolError| ("RECOVER_FAILED", e.to_string());
        validate_id(id).map_err(failed)?;
        let record = read_record(&sessions_dir.join(id)).map_err(failed)?;
        let job = self.model_job(models_dir, &record.model)?;
        let (gate, engine) = gate();
        let vad = self.options.vad;
        let (session, events) = Session::recover(sessions_dir, id, Box::new(engine), |_, _| {
            vad.scorer(vad_path)
        })
        .map_err(|e| session_error("RECOVER_FAILED", &e))?;
        info!("recovering session {id}");
        let levels = Levels::default();
        self.adopt(session, events, gate, job, record.transcript_path, levels)
    }

    /// The store and model the engine needs, or `None` when it needs no
    /// model (a scripted test engine without a test catalog).
    fn model_job(
        &self,
        models_dir: &Path,
        model: &str,
    ) -> Result<Option<(ModelStore, String)>, (&'static str, String)> {
        let needs_model =
            self.options.engine == EngineMode::Native || self.options.models.catalog.is_some();
        if !needs_model {
            return Ok(None);
        }
        let store = self.options.models.store(models_dir);
        store
            .path(model)
            .map_err(|e| ("UNKNOWN_MODEL", e.to_string()))?;
        Ok(Some((store, model.to_owned())))
    }

    /// Takes over a started session: forwards its events and gets its
    /// engine ready.
    fn adopt(
        &mut self,
        session: Session,
        events: Receiver<Event>,
        gate: EngineGate,
        job: Option<(ModelStore, String)>,
        transcript_path: PathBuf,
        levels: Levels,
    ) -> Result<(), (&'static str, String)> {
        let forward = self.tx.clone();
        let forwarder = thread::Builder::new()
            .name("events".to_owned())
            .spawn(move || {
                for event in events {
                    if forward.send(Input::Session(event)).is_err() {
                        return;
                    }
                }
                let _ = forward.send(Input::SessionEnded);
            });
        if let Err(e) = forwarder {
            // Without events the loop could not tell when the session ends:
            // stop it and wait here instead.
            warn!("cannot start the event forwarder: {e}");
            session.stop_handle().stop();
            let _ = session.wait();
            return Err(("SPAWN_FAILED", e.to_string()));
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let job = job.map(|(store, model)| ModelJob {
            store,
            model,
            engine: self.options.engine.clone(),
            gate: gate.clone(),
            cancel: Arc::clone(&cancel),
            stdout_noise: self.options.stdout_noise,
        });
        let model = match &job {
            None => {
                // A test engine without a model: nothing to wait for.
                match self.options.engine.load(Path::new("")) {
                    Ok(engine) => gate.open(engine),
                    // A fresh gate: the failure always applies.
                    Err(e) => {
                        gate.fail(e.to_string());
                    }
                }
                ModelState::Ready
            }
            Some(job) => self.spawn_job(job.clone()),
        };
        self.session = Some(Running {
            stop: session.stop_handle(),
            session: Some(session),
            gate,
            job,
            transcript_path,
            model,
            started: false,
            finishing: false,
            stop_requested: false,
            cancel,
            phase_sent: None,
            early_failure: None,
            levels,
            last_level: (0.0, 0.0),
            level_sent: Instant::now(),
        });
        Ok(())
    }

    fn spawn_job(&mut self, job: ModelJob) -> ModelState {
        let state = if job.missing() {
            ModelState::Downloading
        } else {
            ModelState::Loading { since: None }
        };
        match job.spawn(self.tx.clone()) {
            Ok(()) => state,
            Err(e) => {
                warn!("cannot start the model thread: {e}");
                self.out.emit(&Event::Notice {
                    code: NoticeCode::DownloadFailed,
                    detail: Some(e.to_string()),
                });
                ModelState::Failed
            }
        }
    }

    fn session_event(&mut self, event: Event) {
        let Some(running) = &mut self.session else {
            return;
        };
        match event {
            Event::Started => {
                running.started = true;
                let early_failure = running.early_failure.take();
                self.out.emit(&Event::Started);
                self.send_phase();
                if let Some(detail) = early_failure {
                    self.out.emit(&Event::Notice {
                        code: NoticeCode::DownloadFailed,
                        detail: Some(detail),
                    });
                }
            }
            Event::Phase {
                phase: Phase::Finishing,
                ..
            } => {
                running.finishing = true;
                self.send_phase();
            }
            // Sent by the loop itself once every session thread has ended.
            Event::Finished { .. } => {}
            other => self.out.emit(&other),
        }
    }

    fn session_ended(&mut self) -> Next {
        let Some(mut running) = self.session.take() else {
            return Next::Continue;
        };
        let Some(session) = running.session.take() else {
            return Next::Exit(1);
        };
        match session.wait() {
            Ok(status) => {
                info!("session finished: {status:?}");
                self.out.emit(&Event::Finished { status });
                Next::Exit(0)
            }
            Err(e) => {
                warn!("session failed: {e}");
                self.out.error("SESSION_FAILED", Some(e.to_string()));
                Next::Exit(1)
            }
        }
    }

    fn model_update(&mut self, update: ModelUpdate) {
        let Some(running) = &mut self.session else {
            return;
        };
        match update {
            ModelUpdate::Progress { received, total } => {
                if running.started {
                    self.out.emit(&Event::Download { received, total });
                }
            }
            ModelUpdate::Loading => {
                let was = running.phase();
                running.model = ModelState::Loading {
                    since: Some(Instant::now()),
                };
                if running.started && running.phase() != was {
                    self.send_phase();
                }
            }
            ModelUpdate::Ready => {
                if running.model == ModelState::Ready {
                    // Timed out already: the gate failed.
                    return;
                }
                let was = running.phase();
                running.model = ModelState::Ready;
                if running.started && running.phase() != was {
                    self.send_phase();
                }
            }
            ModelUpdate::Failed(detail) => {
                running.model = ModelState::Failed;
                if running.stop_requested {
                    // Stopped and nothing to transcribe with: keep the audio.
                    running.gate.close();
                }
                if running.started {
                    self.out.emit(&Event::Notice {
                        code: NoticeCode::DownloadFailed,
                        detail: Some(detail),
                    });
                } else {
                    running.early_failure = Some(detail);
                }
            }
        }
    }

    fn stop(&mut self) {
        let Some(running) = &mut self.session else {
            return;
        };
        running.stop_requested = true;
        running.stop.stop();
        if running.model == ModelState::Failed {
            running.gate.close();
        }
    }

    fn retry(&mut self) {
        let job = match &self.session {
            Some(running) if running.model == ModelState::Failed && !running.stop_requested => {
                running.job.clone()
            }
            _ => None,
        };
        let Some(job) = job else {
            self.out.error("NOTHING_TO_RETRY", None);
            return;
        };
        info!("retrying the model download");
        let state = self.spawn_job(job);
        if let Some(running) = &mut self.session {
            running.model = state;
        }
    }

    /// Sends the current `phase` with the backlog; nothing before
    /// `started` (which is followed by a `phase` anyway), so a `status` right
    /// after `start` never answers ahead of it.
    fn send_phase(&mut self) {
        let Some(running) = &mut self.session else {
            return;
        };
        if !running.started {
            return;
        }
        let phase = running.phase();
        let backlog_seconds = running
            .session
            .as_ref()
            .map_or(0.0, Session::backlog_seconds);
        running.phase_sent = Some((phase, backlog_seconds, Instant::now()));
        self.out.emit(&Event::Phase {
            phase,
            backlog_seconds,
        });
    }

    /// Repeats `phase` when the backlog moved by a second or more, at most
    /// every 5 s.
    fn send_backlog(&mut self) {
        let Some(running) = &self.session else {
            return;
        };
        let Some((_, sent, at)) = running.phase_sent else {
            return;
        };
        let backlog = running
            .session
            .as_ref()
            .map_or(0.0, Session::backlog_seconds);
        if at.elapsed() >= BACKLOG_INTERVAL && (backlog - sent).abs() >= BACKLOG_STEP {
            self.send_phase();
        }
    }

    /// Sends `level` when a stream's level changed, at most every 100 ms.
    fn send_levels(&mut self) {
        let Some(running) = &mut self.session else {
            return;
        };
        if !running.started || running.level_sent.elapsed() < LEVEL_INTERVAL {
            return;
        }
        let level = running.levels.get();
        if level == running.last_level {
            return;
        }
        running.last_level = level;
        running.level_sent = Instant::now();
        let (me, them) = level;
        self.out.emit(&Event::Level { me, them });
    }
}

/// `code`, or `SESSION_BUSY` when another process holds the session.
fn session_error(code: &'static str, e: &SessionError) -> (&'static str, String) {
    match e {
        SessionError::Spool(SpoolError::Busy(_)) => ("SESSION_BUSY", e.to_string()),
        _ => (code, e.to_string()),
    }
}

/// The `start` command, typed.
struct StartRequest {
    config_id: String,
    transcript_path: PathBuf,
    source: Option<String>,
    started_at: String,
    model: String,
    models_dir: PathBuf,
    sessions_dir: PathBuf,
    vad_path: PathBuf,
    sources: SourceRequest,
}

/// The transcript must be `<vault>/transcripts/<file>`, absolute: the
/// session's vault guard infers the vault from that layout.
fn check_transcript_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err(format!("{} is not absolute", path.display()));
    }
    let folder = path.parent().and_then(Path::file_name);
    // The vault is the grandparent; the file system root is no vault.
    let has_vault = path
        .parent()
        .and_then(Path::parent)
        .is_some_and(|vault| vault.parent().is_some());
    if path.file_name().is_none() || folder.is_none_or(|f| f != "transcripts") || !has_vault {
        return Err(format!(
            "{} is not inside a vault's transcripts folder",
            path.display()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transcript_paths_must_be_absolute_and_inside_transcripts() {
        assert!(check_transcript_path(Path::new("/v/transcripts/t.md")).is_ok());
        for bad in [
            "transcripts/t.md",
            "/v/notes/t.md",
            "/v/transcripts",
            "/v/transcripts/../t.md",
            "/transcripts/t.md",
        ] {
            assert!(check_transcript_path(Path::new(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_event_writer_writes_whole_lines_and_survives_a_broken_output() {
        struct Broken;
        impl Write for Broken {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                Err(io::ErrorKind::BrokenPipe.into())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let mut ok = EventWriter::new(Vec::new());
        ok.emit(&Event::Started);
        ok.error("X", None);
        assert_eq!(
            String::from_utf8(ok.out).expect("utf8"),
            "{\"event\":\"started\"}\n{\"event\":\"error\",\"code\":\"X\"}\n"
        );
        let mut broken = EventWriter::new(Broken);
        broken.emit(&Event::Started);
        broken.emit(&Event::Started);
        assert!(broken.broken);
    }
}
