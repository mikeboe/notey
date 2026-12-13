//! Session controller: runs one transcription session from audio sources to
//! the finished transcript.
//!
//! # Threads
//!
//! - One **capture thread per source** pulls frames, appends them to the
//!   stream's spool WAV, feeds the stream's [`Chunker`] and sends the chunks
//!   and the chunker's watermark to the controller. Live capture never
//!   waits for transcription, so a slow engine never stalls audio; recovery
//!   capture (no live audio) waits while its stream has more than
//!   [`RECOVERY_QUEUE_SAMPLES`] queued, so a spool is never read into
//!   memory faster than it is transcribed. If the stream's
//!   VAD fails, it reports `VAD_FAILED` once and the chunker falls back to
//!   hard cuts every 20 s (nothing is lost, silence is transcribed too).
//! - One **controller thread** owns the speech engine, the transcript writer
//!   and `session.json`. It transcribes chunks one at a time, strictly in
//!   start order across streams: a chunk goes to the engine only once every
//!   other present stream is known to have nothing earlier (its oldest queued
//!   chunk, or its chunker's watermark, is not before it). The same rule
//!   decides when the writer may write a line, so the engine never works on a
//!   chunk the writer would hold back, and the order of engine calls is
//!   deterministic. While the engine is [`Availability::Pending`] (the model
//!   is still downloading, or still loading) chunks only queue up, nothing
//!   counts as an engine failure, and the controller never blocks on it (so
//!   `stop` and the auto-stop ticks go on); it asks again every 100 ms and
//!   transcribes the backlog in order once the engine is ready. Queued
//!   chunks keep only their span: the capture thread flushes the spool
//!   before sending a chunk, and the controller reads its samples back from
//!   the spool WAV when it hands it to the engine (a chunk sent after the
//!   spool failed is held in memory instead), so a backlog of any length
//!   keeps no audio in memory. An engine that turns
//!   [`Availability::Failed`] (its model did not load) is reported with
//!   `ENGINE_FAILED` like one whose calls failed.
//!
//! # What the writer and the checkpoint are told
//!
//! For each stream the writer's watermark is the start of the stream's oldest
//! chunk not yet submitted (queued, or inside the engine), or the chunker's
//! watermark when none is outstanding (the writer's watermark contract).
//! `session.json`'s `transcribedSamples` is the start of the stream's oldest
//! chunk whose line is not yet in the file (queued, inside the engine, or
//! waiting in the writer), or the chunker's watermark when none is: recovery
//! re-chunks the WAV from there and loses nothing. It is rewritten after
//! every writer call that wrote (or dropped as empty) a line.
//!
//! # Ending
//!
//! [`StopHandle::stop`] (or every source ending) makes the capture threads
//! cut their last chunks and finalise their WAVs; the controller drains its
//! queue, finishes the transcript (`transcription: done`) and deletes the session
//! directory. If the engine failed or a capture thread died, the transcript
//! stays `transcribing` and the session directory is kept for recovery.
//!
//! # Auto-stop
//!
//! A live session (not recovery) stops itself after 15 min without speech
//! (`notice AUTO_STOPPED`) or after the machine slept (`notice
//! SLEEP_STOPPED`), then finishes like a user stop; see [`crate::autostop`]
//! for the rules and exactly which audio a sleep cuts off. The capture
//! threads mark speech and drop frames delivered after a sleep; the
//! controller checks every tick.
//!
//! # System audio silent
//!
//! In a live session with both streams, the *Them* capture thread feeds a
//! [`ZeroWatch`] with every sample it consumes (gaps included, as zeros) and
//! the end of the latest *Me* speech, which the *Me* capture thread
//! publishes from its own chunker (a stream whose VAD failed counts as
//! speaking, as for auto-stop). A minute of exact zeros while *Me* spoke
//! makes the thread call [`AudioSource::rebuild`] once, after the frames at
//! hand (nothing is judged in between); another such minute after the
//! rebuild is reported once with `notice SYSTEM_AUDIO_SILENT`, and capture
//! goes on (SDD "Error Handling › System audio silent"). A failed rebuild
//! ends the *Them* stream like a failed source.
//!
//! # Recovery
//!
//! [`Session::recover`] finishes a session left behind by a crash: the same
//! controller, fed by [`WavSource`]s reading the spool from each stream's
//! `transcribedSamples` on, without spooling again; it ends with `status:
//! recovered`. See its docs for what may repeat or come out of order.
//! [`discard`] deletes a session instead, and [`list_pending`] finds them.

use std::collections::VecDeque;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use jiff::{SignedDuration, Timestamp};
use log::{debug, error, info, warn};
use notey_recorder_protocol::time::OffsetTime;
use notey_recorder_protocol::{Event, FinishStatus, NoticeCode, Phase, Stream};

use crate::autostop::{AutoStop, SILENCE_TIMEOUT, Watch};
use crate::chunker::Chunker;
use crate::engine::{Availability, SpeechEngine, Transcription};
use crate::source::{
    AudioSource, Frames, SourceError, SpeechMark, WavSource, ZeroAction, ZeroWatch,
};
use crate::spool::{
    SessionDir, SessionRecord, SessionState, SpoolError, SpoolWriter, StreamRecord, StreamRecords,
    wav_file,
};
use crate::vad::{SAMPLE_RATE, SpeechScorer, VadError};
use crate::writer::{Frontmatter, TranscriptLine, TranscriptWriter, WriterError, normalize_text};

mod recovery;

pub use recovery::{Pending, PendingSession, discard, list_pending};

/// Nanoseconds per sample at 16 kHz: exact, so sample offsets and times
/// convert both ways without rounding.
const NANOS_PER_SAMPLE: u64 = 1_000_000_000 / SAMPLE_RATE as u64;

/// Finishing the transcript is retried this often before giving up.
const FINISH_ATTEMPTS: u32 = 3;

/// How often the controller asks a [`Availability::Pending`] engine again
/// while chunks wait for it.
const ENGINE_POLL: Duration = Duration::from_millis(100);

/// Recovery backpressure: a recovery capture thread waits before sending a
/// chunk while its stream has more than this queued (sent, not yet handed
/// to the engine). 60 s; at most one more chunk (20 s) gets past it.
const RECOVERY_QUEUE_SAMPLES: u64 = 60 * SAMPLE_RATE as u64;

/// How often a waiting recovery capture thread looks at its queue again.
const QUEUE_POLL: Duration = Duration::from_millis(10);

/// The `SYSTEM_AUDIO_UNAVAILABLE` notice's detail (SDD wording).
const SYSTEM_AUDIO_UNAVAILABLE_DETAIL: &str = "System audio can't be transcribed — only your microphone is used. If others are speaking, allow Notey under Screen & System Audio Recording";

/// The `SYSTEM_AUDIO_SILENT` notice's detail (SDD wording).
const SYSTEM_AUDIO_SILENT_DETAIL: &str = "No system audio received — if others are speaking, allow Notey under Screen & System Audio Recording";

/// What a session is started with (the `start` command, minus what the
/// sources and the engine need).
#[derive(Debug, Clone)]
pub struct SessionConfig {
    /// Session id: a plain file name (a UUID).
    pub id: String,
    /// Absolute path of the transcript to create.
    pub transcript_path: PathBuf,
    /// Relative link to the source note, for the frontmatter.
    pub source: Option<String>,
    /// Wall-clock time of sample 0 of every stream.
    pub started_at: OffsetTime,
    pub model: String,
    pub echo_cancellation: bool,
    /// The app's sessions directory; the session lives in `<id>/` below it.
    pub sessions_dir: PathBuf,
}

#[derive(Debug, thiserror::Error)]
pub enum SessionError {
    #[error("a session needs at least one audio source")]
    NoSources,
    #[error("two audio sources feed the {0:?} stream")]
    DuplicateStream(Stream),
    #[error(transparent)]
    Vad(#[from] VadError),
    #[error(transparent)]
    Spool(#[from] SpoolError),
    /// A spool WAV can't be read for recovery; the session is kept.
    #[error(transparent)]
    Source(#[from] crate::source::SourceError),
    /// Audio never goes inside the vault (the transcript's grandparent).
    #[error(
        "the session directory {} would be inside the vault {}",
        spool.display(),
        vault.display()
    )]
    SpoolInVault { spool: PathBuf, vault: PathBuf },
    /// Creating or finishing the transcript failed; a session that had
    /// started is kept for recovery.
    #[error(transparent)]
    Writer(#[from] WriterError),
    #[error("failed to start a session thread: {0}")]
    Spawn(#[source] io::Error),
    #[error("the speech engine failed; the session is kept for recovery")]
    EngineFailed,
    /// A queued chunk's audio could not be read back from the spool.
    #[error("queued audio could not be read back from the spool; the session is kept for recovery")]
    SpoolUnreadable,
    #[error("capturing the {0:?} stream stopped unexpectedly; the session is kept for recovery")]
    CaptureFailed(Stream),
    #[error("the session's controller panicked; the session is kept for recovery")]
    Panicked,
}

/// Stops a session from any thread; see [`Session::stop_handle`].
#[derive(Debug, Clone, Default)]
pub struct StopHandle(Arc<AtomicBool>);

impl StopHandle {
    /// Closes the sources; the session then drains and finishes on its own.
    pub fn stop(&self) {
        self.0.store(true, Ordering::Relaxed);
    }

    fn is_stopped(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

/// A running session; see the [module docs](self).
#[derive(Debug)]
pub struct Session {
    stop: StopHandle,
    session_dir: PathBuf,
    /// Published by the controller; see [`Session::backlog_seconds`].
    backlog: Arc<AtomicU64>,
    /// Most queued audio the controller held in memory at once, in samples.
    #[cfg(test)]
    resident_peak: Arc<AtomicU64>,
    controller: JoinHandle<Result<FinishStatus, SessionError>>,
    captures: Vec<JoinHandle<()>>,
}

impl Session {
    /// Creates the session directory and `session.json`, the spool WAVs and
    /// the transcript (`transcription: transcribing`), then starts capturing from
    /// `sources` (at most one per stream) and transcribing with `engine`.
    /// `make_scorer` makes each stream's fresh VAD.
    ///
    /// Returns the session and its events: [`Event::Started`], then
    /// [`Event::Line`] per written line, [`Event::Phase`] when finishing,
    /// notices and errors, and [`Event::Finished`] last on success.
    ///
    /// If anything fails before the threads start, nothing is left behind.
    ///
    /// Auto-stop runs on the system clock ([`AutoStop::default`]).
    pub fn start<S, F>(
        config: SessionConfig,
        sources: Vec<Box<dyn AudioSource>>,
        engine: Box<dyn SpeechEngine>,
        make_scorer: F,
    ) -> Result<(Self, Receiver<Event>), SessionError>
    where
        S: SpeechScorer + 'static,
        F: FnMut(Stream) -> Result<S, VadError>,
    {
        Self::start_with(config, sources, engine, make_scorer, AutoStop::default())
    }

    /// [`Session::start`] with the given clock and tick for auto-stop.
    pub fn start_with<S, F>(
        config: SessionConfig,
        sources: Vec<Box<dyn AudioSource>>,
        engine: Box<dyn SpeechEngine>,
        mut make_scorer: F,
        auto_stop: AutoStop,
    ) -> Result<(Self, Receiver<Event>), SessionError>
    where
        S: SpeechScorer + 'static,
        F: FnMut(Stream) -> Result<S, VadError>,
    {
        let streams: Vec<Stream> = sources.iter().map(|s| s.stream()).collect();
        if streams.is_empty() {
            return Err(SessionError::NoSources);
        }
        for (i, stream) in streams.iter().enumerate() {
            if streams[..i].contains(stream) {
                return Err(SessionError::DuplicateStream(*stream));
            }
        }
        let scorers = streams
            .iter()
            .map(|&stream| make_scorer(stream))
            .collect::<Result<Vec<S>, _>>()?;

        let dir = SessionDir::create(&config.sessions_dir, &config.id)?;
        let (spools, record, writer) = match prepare(&dir, &config, &streams) {
            Ok(prepared) => prepared,
            Err(e) => {
                if let Err(rm) = dir.remove() {
                    warn!("[{}] failed to remove the session dir: {rm}", config.id);
                }
                return Err(e);
            }
        };
        let plans = sources
            .into_iter()
            .zip(scorers)
            .zip(spools)
            .map(|((source, scorer), spool)| StreamPlan {
                source,
                scorer,
                spool: Some(spool),
                origin: 0,
            })
            .collect();
        Self::launch_with(
            dir,
            record,
            writer,
            plans,
            engine,
            FinishStatus::Done,
            Some(auto_stop),
        )
    }

    /// [`Session::launch_with`] without auto-stop (recovery).
    fn launch<S: SpeechScorer + 'static>(
        dir: SessionDir,
        record: SessionRecord,
        writer: TranscriptWriter,
        plans: Vec<StreamPlan<S>>,
        engine: Box<dyn SpeechEngine>,
        status: FinishStatus,
    ) -> Result<(Self, Receiver<Event>), SessionError> {
        Self::launch_with(dir, record, writer, plans, engine, status, None)
    }

    /// Starts one capture thread per stream and the controller, which ends
    /// a successful session with `status`. On a spawn failure the session
    /// directory and the transcript stay, recoverable as after a crash.
    fn launch_with<S: SpeechScorer + 'static>(
        dir: SessionDir,
        record: SessionRecord,
        writer: TranscriptWriter,
        plans: Vec<StreamPlan<S>>,
        engine: Box<dyn SpeechEngine>,
        status: FinishStatus,
        auto_stop: Option<AutoStop>,
    ) -> Result<(Self, Receiver<Event>), SessionError> {
        let watch = auto_stop
            .as_ref()
            .map(|a| Arc::new(Watch::new(Arc::clone(&a.clock))));
        // Only a live session gets auto-stop; recovery replays spooled audio.
        let live = auto_stop.is_some();
        let tick = auto_stop.map_or(Duration::MAX, |a| a.tick);
        // System-audio silence is judged in live sessions with both streams.
        let has = |stream| plans.iter().any(|p| p.source.stream() == stream);
        let me_speech =
            (live && has(Stream::Me) && has(Stream::Them)).then(|| Arc::new(SpeechMark::new()));
        let session_dir = dir.path().to_owned();
        let id = record.id.clone();

        // Unbounded channels: the controller drains them at least every
        // `ENGINE_POLL` while it waits for a pending engine, and queued
        // chunks hold only their span in the spool (`ChunkAudio`), so a long
        // model download keeps no audio in memory. Only what arrives while
        // the engine works on one chunk sits in the channel meanwhile.
        let (msgs, inbox) = mpsc::channel();
        let (events, events_rx) = mpsc::channel();
        let stop = StopHandle::default();
        let mut captures = Vec::with_capacity(plans.len());
        let mut streams = Vec::with_capacity(plans.len());
        for plan in plans {
            let stream = plan.source.stream();
            let gauge = Arc::new(QueueGauge::default());
            streams.push(StreamState::new(
                stream,
                plan.origin,
                Arc::clone(&gauge),
                session_dir.join(wav_file(stream)),
            ));
            let capture = Capture {
                id: id.clone(),
                stream,
                gauge,
                // Recovery replays the spool unpaced; live audio never waits.
                bounded: !live,
                // Recovery reads its audio from the spool it would write.
                replay: !live,
                stop: stop.clone(),
                chunker: Chunker::new(plan.scorer),
                spool: plan.spool,
                msgs: msgs.clone(),
                origin: plan.origin,
                position: plan.origin,
                chunked: plan.origin,
                vad_failed: false,
                watch: watch.clone(),
                heard: 0,
                speech_mark: me_speech
                    .as_ref()
                    .filter(|_| stream == Stream::Me)
                    .map(Arc::clone),
                zeros: me_speech
                    .as_ref()
                    .filter(|_| stream == Stream::Them)
                    .map(|me| ThemZeros {
                        watch: ZeroWatch::new(),
                        me: Arc::clone(me),
                    }),
            };
            let source = plan.source;
            let thread_stop = stop.clone();
            let handle = thread::Builder::new()
                .name(format!("capture-{}", stream_name(stream)))
                .spawn(move || capture.run(source, &thread_stop));
            match handle {
                Ok(handle) => captures.push(handle),
                Err(e) => {
                    // No controller will drain the queues: release the
                    // capture threads already running.
                    stop.stop();
                    for state in &streams {
                        state.gauge.open();
                    }
                    return Err(SessionError::Spawn(e));
                }
            }
        }
        drop(msgs);

        let _ = events.send(Event::Started);
        let backlog = Arc::new(AtomicU64::new(0));
        let resident_peak = Arc::new(AtomicU64::new(0));
        let controller = Controller {
            backlog: Arc::clone(&backlog),
            resident_peak: Arc::clone(&resident_peak),
            id,
            started_at: record.started_at,
            dir: Some(dir),
            record,
            writer,
            engine,
            streams,
            events,
            seq: 0,
            engine_failed: false,
            spool_unreadable: false,
            resident: 0,
            write_failing: false,
            finishing: false,
            status,
            watch,
            tick,
            next_tick: Instant::now().checked_add(tick),
            stop: stop.clone(),
        };
        let controller = thread::Builder::new()
            .name("transcribe".to_owned())
            .spawn(move || controller.run(&inbox))
            .map_err(|e| {
                stop.stop();
                SessionError::Spawn(e)
            })?;
        Ok((
            Self {
                stop,
                session_dir,
                backlog,
                #[cfg(test)]
                resident_peak,
                controller,
                captures,
            },
            events_rx,
        ))
    }

    /// A handle that stops this session from another thread.
    pub fn stop_handle(&self) -> StopHandle {
        self.stop.clone()
    }

    /// `<sessions_dir>/<id>`; deleted once the session finished.
    pub fn session_dir(&self) -> &Path {
        &self.session_dir
    }

    /// Captured audio whose lines are not in the transcript yet, in
    /// seconds: of the stream furthest behind, from its chunker's watermark
    /// back to its `transcribedSamples` (as `list_pending` counts a crashed
    /// session's spool). Audio still inside a chunker (an open chunk) is not
    /// counted yet.
    pub fn backlog_seconds(&self) -> f64 {
        self.backlog.load(Ordering::Relaxed) as f64 / SAMPLE_RATE as f64
    }

    /// Waits until the session has finished: the transcript is `done` (or
    /// `recovered`) and the session directory is gone. On error the session directory is kept
    /// for recovery (see [`SessionError`]).
    pub fn wait(self) -> Result<FinishStatus, SessionError> {
        let outcome = self
            .controller
            .join()
            .unwrap_or(Err(SessionError::Panicked));
        // A capture thread's panic already shows as a missing end of its
        // stream in `outcome`.
        for capture in self.captures {
            let _ = capture.join();
        }
        outcome
    }
}

/// One stream as [`Session::launch`] runs it.
struct StreamPlan<S> {
    source: Box<dyn AudioSource>,
    scorer: S,
    /// `None` when the audio is already in the spool (recovery).
    spool: Option<SpoolWriter>,
    /// Stream position of the source's first sample.
    origin: u64,
}

/// Everything on disk before capture starts, in the SDD's order:
/// `session.json`, then the transcript last (nothing can fail after it).
fn prepare(
    dir: &SessionDir,
    config: &SessionConfig,
    streams: &[Stream],
) -> Result<(Vec<SpoolWriter>, SessionRecord, TranscriptWriter), SessionError> {
    check_spool_location(dir.path(), &config.transcript_path)?;
    let spools = streams
        .iter()
        .map(|&stream| dir.spool(stream))
        .collect::<Result<Vec<_>, _>>()?;
    let present = |stream| StreamRecord {
        transcribed_samples: 0,
        present: streams.contains(&stream),
    };
    let record = SessionRecord {
        id: config.id.clone(),
        transcript_path: config.transcript_path.clone(),
        source: config.source.clone(),
        started_at: config.started_at,
        model: config.model.clone(),
        echo_cancellation: config.echo_cancellation,
        streams: StreamRecords {
            me: present(Stream::Me),
            them: present(Stream::Them),
        },
        state: SessionState::Running,
    };
    dir.checkpoint(&record)?;
    let writer = TranscriptWriter::create(
        &config.transcript_path,
        Frontmatter {
            source: config.source.clone(),
            started: config.started_at,
            model: config.model.clone(),
        },
        streams,
    )?;
    Ok((spools, record, writer))
}

/// Audio must never end up in the vault (PRD Business Rule 6): refuse a
/// session directory anywhere inside it. The transcript always lives at
/// `<vault>/transcripts/<file>.md`, so the vault is its grandparent. Paths
/// are compared canonicalized, through their nearest existing ancestor, so
/// symlinks and `..` can't sneak the spool in.
fn check_spool_location(session_dir: &Path, transcript: &Path) -> Result<(), SessionError> {
    let folder = transcript.parent();
    let vault = folder
        .and_then(Path::parent)
        .or(folder)
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let io_error = |path: &Path| {
        let path = path.to_owned();
        move |source| SpoolError::Io { path, source }
    };
    let vault = canonicalize_lenient(vault).map_err(io_error(vault))?;
    let spool = canonicalize_lenient(session_dir).map_err(io_error(session_dir))?;
    if spool.starts_with(&vault) {
        return Err(SessionError::SpoolInVault { spool, vault });
    }
    Ok(())
}

/// `path` made absolute, with its nearest existing ancestor canonicalized
/// and the components that don't exist (yet) appended as they are.
fn canonicalize_lenient(path: &Path) -> io::Result<PathBuf> {
    let path = std::path::absolute(path)?;
    let mut missing = Vec::new();
    let mut existing = path.as_path();
    loop {
        match fs::canonicalize(existing) {
            Ok(mut canonical) => {
                canonical.extend(missing.iter().rev());
                return Ok(canonical);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let (Some(parent), Some(name)) = (existing.parent(), existing.file_name()) else {
                    return Err(e);
                };
                missing.push(name);
                existing = parent;
            }
            Err(e) => return Err(e),
        }
    }
}

/// Capture thread → controller.
enum Msg {
    Chunk {
        stream: Stream,
        t0: u64,
        audio: ChunkAudio,
    },
    /// The stream's chunker watermark: no later chunk starts before `to`.
    Chunked { stream: Stream, to: u64 },
    /// Reported as an `error` event; capture goes on.
    Failed { code: &'static str, detail: String },
    /// Reported as a `notice` event; capture goes on.
    Notice { code: NoticeCode, detail: String },
    /// Last message of a capture thread: every chunk was sent and the WAV
    /// finalised; the stream holds `at` samples.
    Ended { stream: Stream, at: u64 },
    /// The capture thread saw that the machine slept and ends its stream
    /// with the audio before the sleep.
    Slept,
    /// The capture thread died (panicked) before ending the stream. With
    /// `panic = "abort"` (release) the whole process dies instead, and the
    /// session is recovered from its spool.
    Lost { stream: Stream },
}

/// Sends [`Msg::Lost`] when dropped while armed: armed for the whole
/// capture loop, disarmed once the stream ended normally.
struct LostGuard {
    msgs: Option<Sender<Msg>>,
    stream: Stream,
}

impl LostGuard {
    /// Drops the guard's sender without a message, so the channel still
    /// disconnects once every capture thread is gone.
    fn disarm(mut self) {
        self.msgs = None;
    }
}

impl Drop for LostGuard {
    fn drop(&mut self) {
        if let Some(msgs) = self.msgs.take() {
            let _ = msgs.send(Msg::Lost {
                stream: self.stream,
            });
        }
    }
}

/// One stream's capture: source → spool → chunker → controller.
struct Capture<S> {
    id: String,
    stream: Stream,
    chunker: Chunker<S>,
    spool: Option<SpoolWriter>,
    msgs: Sender<Msg>,
    /// This stream's queued samples, shared with the controller.
    gauge: Arc<QueueGauge>,
    /// Waits before sending a chunk while the queue is over
    /// [`RECOVERY_QUEUE_SAMPLES`] (recovery only).
    bounded: bool,
    /// Recovery: the audio comes from the spool, which already holds it.
    replay: bool,
    /// The session's stop: a stopped session's capture no longer waits.
    stop: StopHandle,
    /// Stream position of the chunker's first sample: the chunker counts
    /// from 0, chunks and watermarks are reported in stream positions.
    origin: u64,
    /// Stream position up to which audio was consumed (spooled and chunked).
    position: u64,
    /// Last watermark sent.
    chunked: u64,
    /// `VAD_FAILED` was sent: the chunker no longer filters for speech.
    vad_failed: bool,
    /// Auto-stop of a live session: speech marks and the sleep check.
    watch: Option<Arc<Watch>>,
    /// The chunker's speech end last reported to `watch`.
    heard: u64,
    /// *Me* of a live two-stream session: publishes its speech for the
    /// *Them* stream's zero watch.
    speech_mark: Option<Arc<SpeechMark>>,
    /// *Them* of a live two-stream session: the system-audio-silent rule.
    zeros: Option<ThemZeros>,
}

/// The *Them* stream's [`ZeroWatch`] and where it reads *Me*'s speech.
struct ThemZeros {
    watch: ZeroWatch,
    me: Arc<SpeechMark>,
}

impl<S: SpeechScorer> Capture<S> {
    fn run(mut self, mut source: Box<dyn AudioSource>, stop: &StopHandle) {
        // Tells the controller right away if this thread unwinds (a panic in
        // the source, VAD or chunker), so the other stream isn't held back.
        let guard = LostGuard {
            msgs: Some(self.msgs.clone()),
            stream: self.stream,
        };
        while !stop.is_stopped() {
            match source.next_frames() {
                Ok(Some(frames)) => {
                    if self.watch.as_ref().is_some_and(|w| w.slept()) {
                        // Handed over after a sleep: dropped, the stream
                        // ends with the audio before it (see `autostop`).
                        self.send(Msg::Slept);
                        break;
                    }
                    self.frames(frames);
                    // After the whole frames went through, so the rebuilt
                    // source's run starts where the stream now is.
                    if let Some(zeros) = &mut self.zeros
                        && zeros.watch.rebuild_pending()
                    {
                        if let Err(e) = source.rebuild() {
                            warn!("[{}] {:?} source rebuild failed: {e}", self.id, self.stream);
                            self.source_failed(&e);
                            break;
                        }
                        zeros.watch.rebuilt();
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    warn!("[{}] {:?} source failed: {e}", self.id, self.stream);
                    self.source_failed(&e);
                    break;
                }
            }
        }
        // The source is closed before its audio is finished up.
        drop(source);
        self.finish();
        guard.disarm();
    }

    /// The source ended with `e`: `SOURCE_FAILED` for the log, and for the
    /// *Them* stream of a live two-stream session also `notice
    /// SYSTEM_AUDIO_UNAVAILABLE` for the bar (user decision 2026-12-13; a
    /// failing *Me* stays log-only).
    fn source_failed(&self, e: &SourceError) {
        self.send(Msg::Failed {
            code: "SOURCE_FAILED",
            detail: e.to_string(),
        });
        if self.zeros.is_some() {
            self.send(Msg::Notice {
                code: NoticeCode::SystemAudioUnavailable,
                detail: SYSTEM_AUDIO_UNAVAILABLE_DETAIL.to_owned(),
            });
        }
    }

    /// Lines frames up with the stream: a gap becomes silence (so spool
    /// position == stream position, which recovery relies on), audio before
    /// the current position is dropped.
    fn frames(&mut self, frames: Frames) {
        if frames.t0_samples > self.position {
            let gap = frames.t0_samples - self.position;
            let seconds = gap as f64 / SAMPLE_RATE as f64;
            if frames.samples.is_empty() {
                // An idle source reporting time: expected, every ~100 ms.
                debug!("[{}] {:?} idle for {seconds:.2}s", self.id, self.stream);
            } else {
                warn!(
                    "[{}] {:?} gap of {seconds:.2}s filled with silence",
                    self.id, self.stream
                );
            }
            let silence = vec![0.0; SAMPLE_RATE];
            let mut left = gap;
            while left > 0 {
                let n = left.min(SAMPLE_RATE as u64) as usize;
                self.feed(&silence[..n]);
                left -= n as u64;
            }
        }
        let overlap = self.position - frames.t0_samples.min(self.position);
        if overlap > 0 {
            warn!(
                "[{}] {:?} frames overlap by {overlap} samples; dropped",
                self.id, self.stream
            );
        }
        let skip = usize::try_from(overlap).unwrap_or(usize::MAX);
        if let Some(samples) = frames.samples.get(skip..) {
            self.feed(samples);
        }
    }

    fn feed(&mut self, samples: &[f32]) {
        if samples.is_empty() {
            return;
        }
        if let Some(spool) = &mut self.spool
            && let Err(e) = spool.append(samples)
        {
            self.spool_failed(&e);
        }
        let t0 = self.position;
        self.position += samples.len() as u64;
        let chunks = self.chunker.push(samples);
        self.mark_speech();
        self.publish_speech();
        self.watch_zeros(t0, samples);
        self.send_chunks(chunks);
    }

    /// *Me*: tells the *Them* stream's zero watch how far speech was heard.
    /// A stream whose VAD failed counts as speaking (as for auto-stop).
    fn publish_speech(&self) {
        let Some(mark) = &self.speech_mark else {
            return;
        };
        if self.chunker.degraded().is_some() {
            mark.heard_until(self.position);
        } else if self.chunker.speech_end() > 0 {
            mark.heard_until(self.origin + self.chunker.speech_end());
        }
    }

    /// *Them*: applies the system-audio-silent rule to `samples` at `t0`.
    fn watch_zeros(&mut self, t0: u64, samples: &[f32]) {
        let Some(zeros) = &mut self.zeros else {
            return;
        };
        match zeros.watch.observe(t0, samples, zeros.me.get()) {
            ZeroAction::Continue => {}
            ZeroAction::Rebuild => {
                info!(
                    "[{}] {:?} delivered only exact zeros for 60 s while Me spoke; rebuilding the source",
                    self.id, self.stream
                );
            }
            ZeroAction::Notice => {
                info!(
                    "[{}] {:?} still exact zeros 60 s after the rebuild while Me spoke; notifying",
                    self.id, self.stream
                );
                self.send(Msg::Notice {
                    code: NoticeCode::SystemAudioSilent,
                    detail: SYSTEM_AUDIO_SILENT_DETAIL.to_owned(),
                });
            }
        }
    }

    /// Tells auto-stop when new speech was heard. A stream whose VAD failed
    /// can't tell silence from speech, so it counts as speaking.
    fn mark_speech(&mut self) {
        let Some(watch) = &self.watch else {
            return;
        };
        let heard = self.chunker.speech_end();
        if heard > self.heard || self.chunker.degraded().is_some() {
            self.heard = heard;
            watch.speech();
        }
    }

    fn finish(mut self) {
        let chunks = self.chunker.finish();
        self.send_chunks(chunks);
        if let Some(spool) = self.spool.take()
            && let Err(e) = spool.finalize()
        {
            warn!("[{}] {:?} spool finalize failed: {e}", self.id, self.stream);
            self.send(Msg::Failed {
                code: "SPOOL_FAILED",
                detail: spool_failed_detail(&e),
            });
        }
        self.send(Msg::Ended {
            stream: self.stream,
            at: self.origin + self.chunker.watermark(),
        });
    }

    /// Transcription goes on from memory; only recovery after a crash would
    /// miss what follows.
    fn spool_failed(&mut self, e: &SpoolError) {
        warn!("[{}] {:?} spool failed: {e}", self.id, self.stream);
        self.spool = None;
        self.send(Msg::Failed {
            code: "SPOOL_FAILED",
            detail: spool_failed_detail(e),
        });
    }

    fn send_chunks(&mut self, chunks: Vec<crate::chunker::Chunk>) {
        self.report_degraded();
        // Every sample of a chunk is readable from the spool before the
        // chunk is sent, so the controller can drop it from memory.
        if !chunks.is_empty()
            && let Some(spool) = &mut self.spool
            && let Err(e) = spool.flush()
        {
            self.spool_failed(&e);
        }
        let spooled = self.replay || self.spool.is_some();
        for chunk in chunks {
            if self.bounded {
                self.gauge
                    .wait_until_below(RECOVERY_QUEUE_SAMPLES, &self.stop);
            }
            self.gauge.add(chunk.samples.len());
            let audio = if spooled {
                ChunkAudio::Spooled(chunk.samples.len())
            } else {
                ChunkAudio::Held(chunk.samples)
            };
            self.send(Msg::Chunk {
                stream: self.stream,
                t0: self.origin + chunk.t0_samples,
                audio,
            });
        }
        // After the chunks, so the controller never sees a watermark past a
        // chunk it has not received.
        let to = self.origin + self.chunker.watermark();
        if to != self.chunked {
            self.chunked = to;
            self.send(Msg::Chunked {
                stream: self.stream,
                to,
            });
        }
    }

    /// Reports, once, that the chunker fell back to hard cuts: nothing is
    /// lost, but silence is transcribed too.
    fn report_degraded(&mut self) {
        if self.vad_failed {
            return;
        }
        if let Some(e) = self.chunker.degraded() {
            let detail = format!(
                "{:?} voice activity detection failed: {e}; chunks are no longer filtered for speech",
                self.stream
            );
            self.vad_failed = true;
            self.send(Msg::Failed {
                code: "VAD_FAILED",
                detail,
            });
        }
    }

    fn send(&self, msg: Msg) {
        // The controller only goes away by panicking; nothing to tell then.
        let _ = self.msgs.send(msg);
    }
}

struct Queued {
    t0: u64,
    audio: ChunkAudio,
}

/// Where a chunk's audio waits for the engine.
enum ChunkAudio {
    /// This many samples in the stream's spool WAV from the chunk's start
    /// on (flushed before the chunk was sent): read back only when the
    /// chunk goes to the engine, so a backlog costs no memory.
    Spooled(usize),
    /// The spool failed, so it may not hold the chunk: kept in memory.
    Held(Vec<f32>),
}

impl ChunkAudio {
    fn len(&self) -> usize {
        match self {
            Self::Spooled(len) => *len,
            Self::Held(samples) => samples.len(),
        }
    }
}

/// One stream's samples sent by its capture thread and not yet handed to
/// the engine (in the channel or the controller's queue): the capture
/// thread adds, the controller subtracts. Recovery capture waits on it
/// ([`RECOVERY_QUEUE_SAMPLES`]) until the controller opens it for good:
/// once it will not drain the queue any more (engine failed, or the
/// controller is gone).
#[derive(Default)]
struct QueueGauge {
    samples: AtomicU64,
    open: AtomicBool,
}

impl QueueGauge {
    fn add(&self, samples: usize) {
        self.samples.fetch_add(samples as u64, Ordering::AcqRel);
    }

    fn sub(&self, samples: usize) {
        self.samples.fetch_sub(samples as u64, Ordering::AcqRel);
    }

    /// Lets every waiting and future [`Self::wait_until_below`] through.
    fn open(&self) {
        self.open.store(true, Ordering::Release);
    }

    /// Waits while more than `limit` samples are queued, unless the gauge
    /// is open or the session is stopped.
    fn wait_until_below(&self, limit: u64, stop: &StopHandle) {
        while self.samples.load(Ordering::Acquire) > limit
            && !self.open.load(Ordering::Acquire)
            && !stop.is_stopped()
        {
            thread::sleep(QUEUE_POLL);
        }
    }
}

/// A line handed to the writer and not yet known to be written.
struct Submitted {
    seq: u64,
    t0: u64,
    /// Stream position just past the chunk's last sample (line latency).
    end: u64,
    text: String,
    lang: Option<String>,
}

struct StreamState {
    stream: Stream,
    /// Chunks waiting for the engine, in start order.
    queue: VecDeque<Queued>,
    /// Counts `queue` and the chunks on their way to it.
    gauge: Arc<QueueGauge>,
    /// The stream's spool WAV, where [`ChunkAudio::Spooled`] chunks are.
    spool: PathBuf,
    /// The chunker's watermark (or, once ended, the stream's length).
    chunked_to: u64,
    ended: bool,
    /// The capture thread went away without ending the stream.
    lost: bool,
    /// Removed from the writer's watermarks (ended and fully submitted).
    removed: bool,
    submitted: VecDeque<Submitted>,
}

impl StreamState {
    /// A stream whose audio before `origin` is already transcribed.
    fn new(stream: Stream, origin: u64, gauge: Arc<QueueGauge>, spool: PathBuf) -> Self {
        Self {
            stream,
            queue: VecDeque::new(),
            gauge,
            spool,
            chunked_to: origin,
            ended: false,
            lost: false,
            removed: false,
            submitted: VecDeque::new(),
        }
    }

    /// Where recovery would resume: the oldest audio whose line is not in
    /// the file yet.
    fn transcribed_samples(&self) -> u64 {
        let oldest_submitted = self.submitted.front().map(|s| s.t0);
        let oldest_queued = self.queue.front().map(|q| q.t0);
        [oldest_submitted, oldest_queued]
            .into_iter()
            .flatten()
            .fold(self.chunked_to, u64::min)
    }

    /// No chunk of this stream can start before this any more (watermark
    /// contract: queued chunks are not submitted yet).
    fn watermark(&self) -> u64 {
        self.queue.front().map_or(self.chunked_to, |q| q.t0)
    }
}

/// The controller thread's state; see the module docs.
struct Controller {
    id: String,
    /// The backlog in samples, for [`Session::backlog_seconds`].
    backlog: Arc<AtomicU64>,
    /// Most queued audio held in memory at once, in samples (logged at the
    /// end; tests read it).
    resident_peak: Arc<AtomicU64>,
    started_at: OffsetTime,
    /// Taken when the directory is removed.
    dir: Option<SessionDir>,
    record: SessionRecord,
    writer: TranscriptWriter,
    engine: Box<dyn SpeechEngine>,
    streams: Vec<StreamState>,
    events: Sender<Event>,
    /// Submission counter: ties in start time keep submission order.
    seq: u64,
    engine_failed: bool,
    /// A queued chunk could not be read back from the spool (see
    /// [`Self::unreadable`]); implies `engine_failed`.
    spool_unreadable: bool,
    /// Samples of [`ChunkAudio::Held`] chunks in the queues.
    resident: usize,
    /// The last write failed (an error event was sent for it).
    write_failing: bool,
    finishing: bool,
    /// How a successful session ends: `Done`, or `Recovered` for recovery.
    status: FinishStatus,
    /// Auto-stop; `None` in recovery and once the session stops.
    watch: Option<Arc<Watch>>,
    /// Real time between two auto-stop checks.
    tick: Duration,
    /// When the next check is due (`None`: never).
    next_tick: Option<Instant>,
    /// Closes the sources when auto-stop fires.
    stop: StopHandle,
}

impl Controller {
    fn run(mut self, inbox: &Receiver<Msg>) -> Result<FinishStatus, SessionError> {
        let mut disconnected = false;
        loop {
            self.tick_if_due();
            while !disconnected {
                match inbox.try_recv() {
                    Ok(msg) => self.handle(msg),
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => disconnected = true,
                }
            }
            self.publish_backlog();
            if disconnected {
                self.all_capture_threads_gone();
            }
            if let Some(i) = self.next_chunk() {
                self.transcribe(i);
                continue;
            }
            // Chunks queued for an engine that is not available yet (model
            // still downloading): keep them, ask the engine again shortly.
            let waiting = self.waiting_for_engine();
            if disconnected {
                if !waiting {
                    break;
                }
                thread::sleep(ENGINE_POLL);
                continue;
            }
            if waiting {
                match inbox.recv_timeout(ENGINE_POLL) {
                    Ok(msg) => self.handle(msg),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => disconnected = true,
                }
                continue;
            }
            // Wakes for the next auto-stop check (blocks without one).
            match inbox.recv_timeout(self.until_tick()) {
                Ok(msg) => self.handle(msg),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => disconnected = true,
            }
        }
        self.finish()
    }

    /// Runs the auto-stop check when its tick is due.
    fn tick_if_due(&mut self) {
        if self.finishing || self.stop.is_stopped() || self.streams.iter().all(|s| s.ended) {
            // Ending anyway (e.g. every source ended and the backlog waits
            // for a pending engine): nothing left to stop.
            self.watch = None;
            return;
        }
        let now = Instant::now();
        let Some(watch) = &self.watch else {
            return;
        };
        if !self.next_tick.is_some_and(|due| now >= due) {
            return;
        }
        let reason = watch.tick();
        self.next_tick = now.checked_add(self.tick);
        if let Some(code) = reason {
            self.auto_stop(code);
        }
    }

    /// How long the inbox may block before the next auto-stop check.
    fn until_tick(&self) -> Duration {
        match (&self.watch, self.next_tick) {
            (Some(_), Some(due)) => due.saturating_duration_since(Instant::now()),
            // `recv_timeout` blocks like `recv` when the deadline overflows.
            _ => Duration::MAX,
        }
    }

    /// Stops the session for `code` (`AUTO_STOPPED`, `SLEEP_STOPPED`), like
    /// a user stop: the sources close, the queue drains and the transcript
    /// finishes. Only the first reason counts; a user stop or sources that
    /// ended on their own come first.
    fn auto_stop(&mut self, code: NoticeCode) {
        if self.watch.take().is_none() || self.finishing || self.stop.is_stopped() {
            return;
        }
        let detail = match code {
            NoticeCode::SleepStopped => {
                "the computer went to sleep; the transcript ends with the audio before it"
                    .to_owned()
            }
            _ => format!("no speech for {} minutes", SILENCE_TIMEOUT.as_secs() / 60),
        };
        info!("[{}] auto-stop: {detail}", self.id);
        self.emit(Event::Notice {
            code,
            detail: Some(detail),
        });
        self.stop.stop();
    }

    fn handle(&mut self, msg: Msg) {
        match msg {
            Msg::Chunk { stream, t0, audio } => {
                if let Some(i) = self.index(stream) {
                    let state = &mut self.streams[i];
                    // The chunker cut here, so it is chunked up to the end,
                    // even before its watermark message arrives.
                    let end = t0 + audio.len() as u64;
                    state.chunked_to = state.chunked_to.max(end);
                    if let ChunkAudio::Held(samples) = &audio {
                        self.resident += samples.len();
                        self.resident_peak
                            .fetch_max(self.resident as u64, Ordering::Relaxed);
                    }
                    state.queue.push_back(Queued { t0, audio });
                }
            }
            Msg::Chunked { stream, to } => {
                if let Some(i) = self.index(stream) {
                    let state = &mut self.streams[i];
                    state.chunked_to = state.chunked_to.max(to);
                    self.sync_watermark(i);
                    self.lines_left_writer();
                }
            }
            Msg::Failed { code, detail } => self.emit(Event::Error {
                code: code.to_owned(),
                detail: Some(detail),
            }),
            Msg::Notice { code, detail } => self.emit(Event::Notice {
                code,
                detail: Some(detail),
            }),
            Msg::Slept => self.auto_stop(NoticeCode::SleepStopped),
            Msg::Lost { stream } => {
                if let Some(i) = self.index(stream)
                    && !self.streams[i].ended
                {
                    self.lose(i);
                }
            }
            Msg::Ended { stream, at } => {
                if let Some(i) = self.index(stream) {
                    let state = &mut self.streams[i];
                    state.chunked_to = state.chunked_to.max(at);
                    state.ended = true;
                    self.sync_watermark(i);
                    self.lines_left_writer();
                    if self.streams.iter().all(|s| s.ended) {
                        self.enter_finishing();
                    }
                }
            }
        }
    }

    /// Every sender is gone: a stream that never ended lost its capture
    /// thread (normally reported by [`Msg::Lost`] already).
    fn all_capture_threads_gone(&mut self) {
        for i in 0..self.streams.len() {
            if !self.streams[i].ended {
                self.lose(i);
            }
        }
        self.enter_finishing();
    }

    /// Stream `i`'s capture died: it blocks nothing any more and the other
    /// streams go on, but the session will be kept for recovery.
    ///
    /// Ordering: from here on the other streams' later lines are written
    /// without waiting for this one. Recovery later appends this stream's
    /// missing lines after them, so they may start before lines already in
    /// the file; the body is never rewritten to sort them in. Capture threads
    /// only unwind with `panic = "unwind"` (dev builds); in release a panic
    /// aborts the process and every stream resumes from its checkpoint.
    fn lose(&mut self, i: usize) {
        let state = &mut self.streams[i];
        if state.lost {
            return;
        }
        let stream = state.stream;
        error!("[{}] {stream:?} capture ended without finishing", self.id);
        state.ended = true;
        state.lost = true;
        self.emit(Event::Error {
            code: "CAPTURE_FAILED".to_owned(),
            detail: Some(format!(
                "{stream:?} capture stopped unexpectedly; the session will be kept for recovery"
            )),
        });
        self.sync_watermark(i);
        self.lines_left_writer();
        if self.streams.iter().all(|s| s.ended) {
            self.enter_finishing();
        }
    }

    fn index(&self, stream: Stream) -> Option<usize> {
        self.streams.iter().position(|s| s.stream == stream)
    }

    /// The stream whose oldest queued chunk goes to the engine next: the
    /// earliest one, once no other stream can still produce an earlier one.
    fn next_chunk(&mut self) -> Option<usize> {
        if self.engine_failed || !self.engine_ready() {
            return None;
        }
        let (i, t0) = self
            .streams
            .iter()
            .enumerate()
            .filter_map(|(i, s)| s.queue.front().map(|q| (i, q.t0)))
            .min_by_key(|&(i, t0)| (t0, i))?;
        let others_passed = self
            .streams
            .iter()
            .enumerate()
            .all(|(j, s)| j == i || s.ended || !s.queue.is_empty() || s.chunked_to >= t0);
        others_passed.then_some(i)
    }

    /// Whether the engine takes chunks now. One that will never be
    /// available ends transcription like a failed engine: the session is
    /// kept for recovery. An unavailable engine was reported by whoever gave
    /// up on it; a failed one (e.g. its model did not load) is reported here
    /// with `ENGINE_FAILED`.
    fn engine_ready(&mut self) -> bool {
        match self.engine.availability() {
            Availability::Ready => true,
            Availability::Pending => false,
            Availability::Unavailable => {
                if !self.engine_failed {
                    warn!(
                        "[{}] the speech engine is unavailable; capture continues",
                        self.id
                    );
                    self.mark_engine_failed();
                }
                false
            }
            Availability::Failed(detail) => {
                if !self.engine_failed {
                    error!(
                        "[{}] the speech engine failed; capture continues: {detail}",
                        self.id
                    );
                    self.mark_engine_failed();
                    self.emit(Event::Notice {
                        code: NoticeCode::EngineFailed,
                        detail: Some(detail),
                    });
                }
                false
            }
        }
    }

    /// Nothing will drain the queues any more: capture no longer waits for
    /// them.
    fn mark_engine_failed(&mut self) {
        self.engine_failed = true;
        for state in &self.streams {
            state.gauge.open();
        }
    }

    /// Chunks are queued and only a pending engine holds them. Goes through
    /// [`Self::engine_ready`], so an engine that turned unavailable is marked
    /// failed and its queued chunks are never mistaken for a finished queue.
    fn waiting_for_engine(&mut self) -> bool {
        let queued = self.streams.iter().any(|s| !s.queue.is_empty());
        if !queued || self.engine_failed {
            return false;
        }
        match self.engine.availability() {
            Availability::Pending => true,
            Availability::Ready => false,
            Availability::Unavailable | Availability::Failed(_) => {
                // Marks the engine failed (and reports it if it failed
                // itself); nothing waits for it any more.
                self.engine_ready();
                false
            }
        }
    }

    fn transcribe(&mut self, i: usize) {
        let Some(front) = self.streams[i].queue.front() else {
            return;
        };
        let (t0, len) = (front.t0, front.audio.len());
        let spooled = matches!(front.audio, ChunkAudio::Spooled(_));
        // Read before the chunk leaves the queue: if the spool fails it
        // stays there, and the checkpoint never moves past it.
        let read = if spooled {
            match WavSource::read_span(&self.streams[i].spool, t0, len) {
                Ok(samples) => Some(samples),
                Err(e) => {
                    self.unreadable(i, t0, &e);
                    return;
                }
            }
        } else {
            None
        };
        let Some(chunk) = self.streams[i].queue.pop_front() else {
            return;
        };
        self.streams[i].gauge.sub(len);
        if !spooled {
            self.resident -= len;
        }
        let samples = match (&read, &chunk.audio) {
            (Some(read), _) => read.as_slice(),
            (None, ChunkAudio::Held(held)) => held.as_slice(),
            // Read above.
            (None, ChunkAudio::Spooled(_)) => &[],
        };
        // No retry here: the engine owns the SDD's "one reload attempt, then
        // ENGINE_FAILED" (the native engine reloads and runs once more), so
        // an error is final for this session.
        match self.engine.transcribe(samples) {
            Ok(transcription) => {
                let end = t0 + len as u64;
                self.submit(i, t0, end, transcription);
            }
            Err(e) => {
                error!("[{}] engine failed; capture continues: {e}", self.id);
                // Back in front: the chunk is not lost, the session stays
                // recoverable from it.
                self.streams[i].gauge.add(len);
                if !spooled {
                    self.resident += len;
                }
                self.streams[i].queue.push_front(chunk);
                self.mark_engine_failed();
                self.emit(Event::Notice {
                    code: NoticeCode::EngineFailed,
                    detail: Some(e.to_string()),
                });
            }
        }
    }

    /// A queued chunk's audio could not be read back from the spool (the
    /// file was removed or damaged under the session). Like a failed
    /// engine: the chunk stays queued (the checkpoint does not pass it),
    /// transcription stops, capture goes on, the user is told with
    /// `ENGINE_FAILED` (its next step, "stop now and finish later", fits)
    /// and the session ends with [`SessionError::SpoolUnreadable`], kept
    /// for recovery (or discard).
    fn unreadable(&mut self, i: usize, t0: u64, e: &SourceError) {
        let stream = self.streams[i].stream;
        error!(
            "[{}] {stream:?} chunk at sample {t0} could not be read back from the spool; transcription stops: {e}",
            self.id
        );
        self.spool_unreadable = true;
        self.mark_engine_failed();
        self.emit(Event::Notice {
            code: NoticeCode::EngineFailed,
            detail: Some(format!(
                "{stream:?} audio from {} could not be read back from the spool for transcription: {e}",
                at_sample(self.started_at, t0).hms()
            )),
        });
    }

    fn submit(&mut self, i: usize, t0: u64, end: u64, transcription: Transcription) {
        self.seq += 1;
        let stream = self.streams[i].stream;
        self.streams[i].submitted.push_back(Submitted {
            seq: self.seq,
            t0,
            end,
            text: transcription.text.clone(),
            lang: transcription.language,
        });
        let result = self.writer.submit(TranscriptLine {
            stream,
            t0: at_sample(self.started_at, t0),
            text: transcription.text,
        });
        self.track_write(result);
        self.sync_watermark(i);
        self.lines_left_writer();
    }

    /// Tells the writer stream `i`'s watermark, or removes the stream once
    /// it ended with nothing left to submit.
    fn sync_watermark(&mut self, i: usize) {
        let state = &mut self.streams[i];
        if state.removed {
            return;
        }
        let result = if state.ended && state.queue.is_empty() {
            state.removed = true;
            self.writer.remove_stream(state.stream)
        } else {
            let t = at_sample(self.started_at, state.watermark());
            self.writer.watermark(state.stream, t)
        };
        self.track_write(result);
    }

    /// Finds the submitted lines that left the writer (written, or dropped
    /// as empty), emits `line` events for the written ones in file order,
    /// and checkpoints if any left.
    fn lines_left_writer(&mut self) {
        let mut left = Vec::new();
        for state in &mut self.streams {
            let pending = self.writer.oldest_pending(state.stream);
            while let Some(front) = state.submitted.front() {
                if pending.is_some_and(|p| at_sample(self.started_at, front.t0) >= p) {
                    break;
                }
                if let Some(line) = state.submitted.pop_front() {
                    left.push((state.stream, line));
                }
            }
        }
        if left.is_empty() {
            return;
        }
        // The writer writes in start order, ties in submission order.
        left.sort_by_key(|(_, line)| (line.t0, line.seq));
        self.checkpoint();
        for (stream, line) in left {
            if let Some(text) = normalize_text(&line.text) {
                let t0 = at_sample(self.started_at, line.t0).to_rfc3339();
                log_line_latency(
                    &self.id,
                    stream,
                    &t0,
                    at_sample(self.started_at, line.end),
                    self.status == FinishStatus::Recovered,
                );
                self.emit(Event::Line {
                    stream,
                    t0,
                    text,
                    lang: line.lang.unwrap_or_default(),
                });
            }
        }
    }

    fn checkpoint(&mut self) {
        for state in &self.streams {
            self.record
                .streams
                .get_mut(state.stream)
                .transcribed_samples = state.transcribed_samples();
        }
        if let Some(dir) = &self.dir
            && let Err(e) = dir.checkpoint(&self.record)
        {
            // The previous checkpoint stays valid, only further behind.
            warn!("[{}] checkpoint failed: {e}", self.id);
        }
    }

    /// The backlog in samples: see [`Session::backlog_seconds`].
    fn backlog_samples(&self) -> u64 {
        self.streams
            .iter()
            .map(|s| s.chunked_to.saturating_sub(s.transcribed_samples()))
            .max()
            .unwrap_or(0)
    }

    fn publish_backlog(&self) {
        self.backlog
            .store(self.backlog_samples(), Ordering::Relaxed);
    }

    fn enter_finishing(&mut self) {
        if self.finishing {
            return;
        }
        self.finishing = true;
        self.record.state = SessionState::Finishing;
        self.checkpoint();
        self.emit(Event::Phase {
            phase: Phase::Finishing,
            backlog_seconds: self.backlog_samples() as f64 / SAMPLE_RATE as f64,
        });
    }

    /// A failed write keeps the line pending in the writer (retried on the
    /// next call); the first failure in a row is reported.
    fn track_write(&mut self, result: Result<(), WriterError>) {
        match result {
            Ok(()) => self.write_failing = false,
            Err(e) => {
                warn!("[{}] transcript write failed: {e}", self.id);
                if !self.write_failing {
                    self.emit(Event::Error {
                        code: "WRITE_FAILED".to_owned(),
                        detail: Some(e.to_string()),
                    });
                }
                self.write_failing = true;
            }
        }
    }

    fn finish(mut self) -> Result<FinishStatus, SessionError> {
        debug!(
            "[{}] most queued audio held in memory: {:.1} s",
            self.id,
            self.resident_peak.load(Ordering::Relaxed) as f64 / SAMPLE_RATE as f64
        );
        // Reported by `lose` when it happened.
        if let Some(lost) = self.streams.iter().find(|s| s.lost) {
            return Err(SessionError::CaptureFailed(lost.stream));
        }
        if self.spool_unreadable {
            return Err(SessionError::SpoolUnreadable);
        }
        if self.engine_failed {
            return Err(SessionError::EngineFailed);
        }
        let end = self.streams.iter().map(|s| s.chunked_to).max().unwrap_or(0);
        let ended = at_sample(self.started_at, end);
        let mut attempt = 1;
        while let Err(e) = self.writer.finish(self.status, ended) {
            if attempt == FINISH_ATTEMPTS {
                error!("[{}] finishing the transcript failed: {e}", self.id);
                self.emit(Event::Error {
                    code: "WRITE_FAILED".to_owned(),
                    detail: Some(e.to_string()),
                });
                return Err(SessionError::Writer(e));
            }
            warn!(
                "[{}] finishing the transcript failed, retrying: {e}",
                self.id
            );
            thread::sleep(Duration::from_millis(500) * attempt);
            attempt += 1;
        }
        // Lines `finish` wrote; checkpoints the record one last time.
        self.lines_left_writer();
        if let Some(dir) = self.dir.take()
            && let Err(e) = dir.remove()
        {
            // The transcript is done; a leftover dir only costs disk space.
            error!("[{}] failed to delete the session dir: {e}", self.id);
            self.emit(Event::Error {
                code: "CLEANUP_FAILED".to_owned(),
                detail: Some(e.to_string()),
            });
        }
        self.emit(Event::Finished {
            status: self.status,
        });
        Ok(self.status)
    }

    fn emit(&self, event: Event) {
        // Nobody listening is fine: the transcript is the result.
        let _ = self.events.send(event);
    }
}

impl Drop for Controller {
    /// Finished, failed or unwinding: a capture thread waiting for its
    /// queue to drain must not wait forever.
    fn drop(&mut self) {
        for state in &self.streams {
            state.gauge.open();
        }
    }
}

/// Transcription goes on, but after a crash this stream could be recovered
/// only up to where its WAV ends.
fn spool_failed_detail(e: &SpoolError) -> String {
    format!("{e}; transcription continues, but crash recovery of this stream would be incomplete")
}

/// Logs the PRD's line write latency: how long after the end of a chunk's
/// audio (wall clock) its line was written. Logs the stream and `t0`, never
/// the text. In a recovery the audio is old, so the delay is large: those
/// lines carry a `recovery` tag so latency statistics can leave them out.
fn log_line_latency(id: &str, stream: Stream, t0: &str, audio_end: OffsetTime, recovery: bool) {
    let latency = Timestamp::now()
        .duration_since(audio_end.timestamp())
        .as_millis();
    let tag = if recovery { " (recovery)" } else { "" };
    info!(
        "[{id}] line written{tag}: stream {}, t0 {t0}, {latency} ms after the chunk's audio ended",
        stream_name(stream)
    );
}

/// Wall-clock time of stream sample `samples`: `started + samples / 16 kHz`.
fn at_sample(started: OffsetTime, samples: u64) -> OffsetTime {
    let nanos = i64::try_from(samples.saturating_mul(NANOS_PER_SAMPLE)).unwrap_or(i64::MAX);
    // Overflows only ~292 years into a session.
    started
        .checked_add(SignedDuration::from_nanos(nanos))
        .unwrap_or(started)
}

fn stream_name(stream: Stream) -> &'static str {
    match stream {
        Stream::Me => "me",
        Stream::Them => "them",
    }
}

#[cfg(test)]
mod queue_tests;

#[cfg(test)]
mod gauge_tests {
    use super::*;

    /// Runs `wait_until_below(0, stop)` on a thread; true if it returned
    /// within 2 s.
    fn returns(gauge: &Arc<QueueGauge>, stop: &StopHandle, release: impl FnOnce()) -> bool {
        let (done, done_rx) = mpsc::channel();
        let waiter = thread::spawn({
            let (gauge, stop) = (Arc::clone(gauge), stop.clone());
            move || {
                gauge.wait_until_below(0, &stop);
                let _ = done.send(());
            }
        });
        let early = done_rx.recv_timeout(Duration::from_millis(50)).is_ok();
        assert!(!early, "waits while over the limit");
        release();
        let left = done_rx.recv_timeout(Duration::from_secs(2)).is_ok();
        if left {
            let _ = waiter.join();
        }
        left
    }

    #[test]
    fn the_wait_ends_when_the_session_stops() {
        let gauge = Arc::new(QueueGauge::default());
        gauge.add(1);
        let stop = StopHandle::default();
        assert!(returns(&gauge, &stop, || stop.stop()));
    }

    #[test]
    fn the_wait_ends_when_the_gauge_opens_or_drains() {
        let gauge = Arc::new(QueueGauge::default());
        gauge.add(1);
        let stop = StopHandle::default();
        assert!(returns(&gauge, &stop, || gauge.open()));

        let gauge = Arc::new(QueueGauge::default());
        gauge.add(1);
        assert!(returns(&gauge, &stop, || gauge.sub(1)));
    }
}
