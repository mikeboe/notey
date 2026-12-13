//! Auto-stop (PRD F8): 15 min without speech ends a session with
//! `AUTO_STOPPED`, a machine sleep with `SLEEP_STOPPED`. Driven by a fake
//! clock and a fast controller tick, so nothing waits for real minutes.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use chrono::DateTime;
use notey_recorder::autostop::{AutoStop, FakeClock, SILENCE_TIMEOUT};
use notey_recorder::engine::{EngineError, ScriptedEngine, SpeechEngine, gate};
use notey_recorder::native_engine::DeferredEngine;
use notey_recorder::protocol::{Event, FinishStatus, NoticeCode, Stream};
use notey_recorder::session::{Session, SessionConfig, SessionError};
use notey_recorder::source::{AudioSource, Frames, SourceError};
use notey_recorder::vad::{SpeechScorer, VadError};
use tempfile::TempDir;

const RATE: usize = 16_000;
const FRAME: usize = 512;
const STARTED: &str = "2026-12-12T14:30:00+01:00";
/// Controller tick in the tests (the real one is 5 s).
const TICK: Duration = Duration::from_millis(5);
/// How long a test watches for an event that must not come: many ticks.
const QUIET: Duration = Duration::from_millis(150);

/// A frame is speech when its loudest sample is above 0.1.
struct LevelScorer;

impl SpeechScorer for LevelScorer {
    fn frame_samples(&self) -> usize {
        FRAME
    }

    fn score(&mut self, frames: &[f32]) -> Result<Vec<f32>, VadError> {
        Ok(frames
            .chunks(FRAME)
            .map(|f| {
                if f.iter().any(|x| x.abs() > 0.1) {
                    0.9
                } else {
                    0.0
                }
            })
            .collect())
    }
}

/// A live source the test feeds: each received buffer is delivered as the
/// next frames. Polling, while nothing arrives it returns empty frames (no
/// time passes), so the capture thread keeps checking for stop; otherwise it
/// blocks until the next buffer.
struct Remote {
    stream: Stream,
    audio: Receiver<Vec<f32>>,
    position: u64,
    polling: bool,
}

impl AudioSource for Remote {
    fn stream(&self) -> Stream {
        self.stream
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        if !self.polling {
            let Ok(samples) = self.audio.recv() else {
                return Ok(None);
            };
            let frames = Frames {
                t0_samples: self.position,
                samples,
            };
            self.position += frames.samples.len() as u64;
            return Ok(Some(frames));
        }
        let samples = match self.audio.recv_timeout(Duration::from_millis(5)) {
            Ok(samples) => samples,
            Err(RecvTimeoutError::Timeout) => Vec::new(),
            Err(RecvTimeoutError::Disconnected) => return Ok(None),
        };
        let frames = Frames {
            t0_samples: self.position,
            samples,
        };
        self.position += frames.samples.len() as u64;
        Ok(Some(frames))
    }
}

/// 1 s of "speech" then 3 s of silence: the chunker closes one chunk.
fn utterance() -> Vec<f32> {
    let mut samples = vec![0.5; RATE];
    samples.extend(vec![0.0; 3 * RATE]);
    samples
}

struct Fixture {
    dir: TempDir,
    clock: FakeClock,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("temp dir");
        fs::create_dir_all(dir.path().join("vault/transcripts")).expect("vault");
        Self {
            dir,
            clock: FakeClock::new(),
        }
    }

    fn transcript(&self) -> PathBuf {
        self.dir.path().join("vault/transcripts/t.md")
    }

    fn session_dir(&self) -> PathBuf {
        self.dir.path().join("sessions/s1")
    }

    /// Starts a one-stream session fed by the returned sender.
    fn start(
        &self,
        texts: &[&str],
        tick: Duration,
    ) -> (Session, Receiver<Event>, Sender<Vec<f32>>) {
        self.start_source(texts, tick, true)
    }

    fn start_source(
        &self,
        texts: &[&str],
        tick: Duration,
        polling: bool,
    ) -> (Session, Receiver<Event>, Sender<Vec<f32>>) {
        let (audio, rx) = mpsc::channel();
        let source = Remote {
            stream: Stream::Me,
            audio: rx,
            position: 0,
            polling,
        };
        self.start_engine(
            source,
            Box::new(ScriptedEngine::new(texts.iter().copied())),
            tick,
            audio,
        )
    }

    fn start_engine(
        &self,
        source: Remote,
        engine: Box<dyn SpeechEngine>,
        tick: Duration,
        audio: Sender<Vec<f32>>,
    ) -> (Session, Receiver<Event>, Sender<Vec<f32>>) {
        let config = self.config();
        let auto_stop = AutoStop::new(Arc::new(self.clock.clone())).with_tick(tick);
        let (session, events) = Session::start_with(
            config,
            vec![Box::new(source)],
            engine,
            |_| Ok::<_, VadError>(LevelScorer),
            auto_stop,
        )
        .expect("start");
        (session, events, audio)
    }

    fn config(&self) -> SessionConfig {
        SessionConfig {
            id: "s1".to_owned(),
            transcript_path: self.transcript(),
            source: None,
            started_at: DateTime::parse_from_rfc3339(STARTED).expect("valid start"),
            model: "cohere-transcribe-2.0".to_owned(),
            echo_cancellation: false,
            sessions_dir: self.dir.path().join("sessions"),
        }
    }

    fn contents(&self) -> String {
        fs::read_to_string(self.transcript()).expect("read transcript")
    }
}

/// Waits up to 10 s for the first event matching `want`; returns it and the
/// events before it.
fn wait_for(events: &Receiver<Event>, want: impl Fn(&Event) -> bool) -> (Event, Vec<Event>) {
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut before = Vec::new();
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match events.recv_timeout(left) {
            Ok(event) if want(&event) => return (event, before),
            Ok(event) => before.push(event),
            Err(e) => panic!("no matching event within 10 s: {e}; got {before:?}"),
        }
    }
}

/// Events within `QUIET`: for asserting that something does not happen.
fn quiet(events: &Receiver<Event>) -> Vec<Event> {
    let deadline = Instant::now() + QUIET;
    let mut got = Vec::new();
    while let Ok(event) = events.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        got.push(event);
    }
    got
}

/// `session.wait()` that fails the test after 10 s instead of hanging.
fn wait_session(session: Session) -> Result<FinishStatus, SessionError> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(session.wait());
    });
    rx.recv_timeout(Duration::from_secs(10))
        .expect("session did not end within 10 s")
}

fn is_notice(event: &Event, want: NoticeCode) -> bool {
    matches!(event, Event::Notice { code, .. } if *code == want)
}

fn is_auto_notice(event: &Event) -> bool {
    is_notice(event, NoticeCode::AutoStopped) || is_notice(event, NoticeCode::SleepStopped)
}

fn is_line(event: &Event) -> bool {
    matches!(event, Event::Line { .. })
}

fn body(contents: &str) -> &str {
    let rest = contents.strip_prefix("---\n").expect("frontmatter");
    let end = rest.find("\n---\n").expect("frontmatter end");
    let body = &rest[end + "\n---\n".len()..];
    body.strip_prefix('\n').unwrap_or(body)
}

fn ended_line(contents: &str) -> &str {
    contents
        .lines()
        .find(|l| l.starts_with("ended: "))
        .expect("ended in frontmatter")
}

#[test]
fn fifteen_minutes_without_speech_stop_the_session_with_auto_stopped() {
    let f = Fixture::new();
    let (session, events, audio) = f.start(&[], TICK);
    audio.send(vec![0.0; 2 * RATE]).expect("send silence");

    f.clock.advance(SILENCE_TIMEOUT - Duration::from_secs(1));
    assert!(
        !quiet(&events).iter().any(is_auto_notice),
        "14:59 of silence is not enough"
    );

    f.clock.advance(Duration::from_secs(1));
    let (notice, _) = wait_for(&events, |e| is_notice(e, NoticeCode::AutoStopped));
    assert!(matches!(
        notice,
        Event::Notice {
            detail: Some(_),
            ..
        }
    ));
    assert_eq!(wait_session(session).expect("finishes"), FinishStatus::Done);

    let contents = f.contents();
    assert!(contents.contains("status: done\n"), "{contents}");
    assert!(!f.session_dir().exists());
    let rest: Vec<_> = events.try_iter().collect();
    assert!(rest.contains(&Event::Finished {
        status: FinishStatus::Done
    }));
    assert!(!rest.iter().any(is_auto_notice), "one notice only");
}

#[test]
fn speech_at_14_59_restarts_the_silence_timer() {
    let f = Fixture::new();
    let (session, events, audio) = f.start(&["Noch da"], TICK);

    f.clock.advance(SILENCE_TIMEOUT - Duration::from_secs(1));
    audio.send(utterance()).expect("send speech");
    // The line proves the capture thread heard the speech at 14:59.
    let (_, before) = wait_for(&events, is_line);
    assert!(!before.iter().any(is_auto_notice));

    // 15:01 since the start, but only 2 s since the speech.
    f.clock.advance(Duration::from_secs(2));
    assert!(!quiet(&events).iter().any(is_auto_notice));

    // 15 min after the speech.
    f.clock.advance(SILENCE_TIMEOUT - Duration::from_secs(2));
    wait_for(&events, |e| is_notice(e, NoticeCode::AutoStopped));
    assert_eq!(wait_session(session).expect("finishes"), FinishStatus::Done);
    assert_eq!(body(&f.contents()), "**[14:30:00] Me:** Noch da\n");
}

#[test]
fn a_sleep_stops_the_session_and_audio_after_the_wake_is_not_transcribed() {
    let f = Fixture::new();
    // A tick far away and a source that only returns with audio: only the
    // capture thread can notice the sleep, when the audio delivered after
    // the wake arrives, so that audio is provably dropped by it.
    let (session, events, audio) = f.start_source(&["Vorher"], Duration::from_secs(3600), false);
    audio.send(utterance()).expect("send speech");
    wait_for(&events, is_line);

    f.clock.sleep(Duration::from_secs(30));
    // The engine has no text for it: transcribing it would fail the session.
    audio.send(utterance()).expect("send speech after the wake");

    wait_for(&events, |e| is_notice(e, NoticeCode::SleepStopped));
    assert_eq!(wait_session(session).expect("finishes"), FinishStatus::Done);
    let contents = f.contents();
    assert!(contents.contains("status: done\n"), "{contents}");
    assert_eq!(body(&contents), "**[14:30:00] Me:** Vorher\n");
    // The stream ends with the 4 s delivered before the sleep.
    assert_eq!(ended_line(&contents), "ended: 2026-12-12T14:30:04+01:00");
    assert!(!f.session_dir().exists());
}

#[test]
fn a_sleep_while_no_audio_arrives_stops_at_the_last_audio() {
    let f = Fixture::new();
    let (session, events, audio) = f.start(&["Vorher"], TICK);
    audio.send(utterance()).expect("send speech");
    wait_for(&events, is_line);

    f.clock.sleep(Duration::from_secs(30));
    wait_for(&events, |e| is_notice(e, NoticeCode::SleepStopped));
    // Arrives after the stop: never read.
    let _ = audio.send(utterance());
    assert_eq!(wait_session(session).expect("finishes"), FinishStatus::Done);
    let contents = f.contents();
    assert_eq!(body(&contents), "**[14:30:00] Me:** Vorher\n");
    assert_eq!(ended_line(&contents), "ended: 2026-12-12T14:30:04+01:00");
}

#[test]
fn normal_operation_never_stops_on_its_own() {
    let f = Fixture::new();
    let texts = ["Eins", "Zwei", "Drei", "Vier"];
    let (session, events, audio) = f.start(&texts, TICK);
    let mut seen = Vec::new();
    for _ in texts {
        // Ten minutes between remarks, and clock jitter far below the sleep
        // threshold (two clocks read a moment apart).
        f.clock.advance(Duration::from_secs(10 * 60));
        f.clock.sleep(Duration::from_millis(500));
        audio.send(utterance()).expect("send speech");
        let (_, before) = wait_for(&events, is_line);
        seen.extend(before);
    }
    seen.extend(quiet(&events));
    session.stop_handle().stop();
    assert_eq!(wait_session(session).expect("finishes"), FinishStatus::Done);
    seen.extend(events.try_iter());
    assert!(!seen.iter().any(is_auto_notice), "{seen:?}");
    let contents = f.contents();
    let lines = body(&contents).lines().filter(|l| l.starts_with("**["));
    assert_eq!(lines.count(), 4, "every remark transcribed: {contents}");
}

#[test]
fn a_backlog_waiting_for_the_engine_after_the_sources_ended_is_not_auto_stopped() {
    let f = Fixture::new();
    let (gate, engine) = gate();
    let (audio, rx) = mpsc::channel();
    let source = Remote {
        stream: Stream::Me,
        audio: rx,
        position: 0,
        polling: true,
    };
    let (session, events, audio) = f.start_engine(source, Box::new(engine), TICK, audio);
    audio.send(utterance()).expect("send speech");
    drop(audio); // the source ends; its chunk waits for the engine
    wait_for(&events, |e| matches!(e, Event::Phase { .. }));

    f.clock.advance(SILENCE_TIMEOUT + Duration::from_secs(60));
    assert!(!quiet(&events).iter().any(is_auto_notice));

    gate.open(Box::new(ScriptedEngine::new(["Spät"])));
    assert_eq!(wait_session(session).expect("finishes"), FinishStatus::Done);
    assert_eq!(body(&f.contents()), "**[14:30:00] Me:** Spät\n");
    assert!(!events.try_iter().any(|e| is_auto_notice(&e)));
}

/// A native-style engine whose model load hangs until the returned sender
/// sends (then it is `ScriptedEngine([text])`) or is dropped (then the load
/// fails); counts the loads.
fn hung_load(
    text: &'static str,
    timeout: Duration,
) -> (Sender<()>, Arc<AtomicUsize>, DeferredEngine<ScriptedEngine>) {
    let (release, released) = mpsc::channel::<()>();
    let released = Mutex::new(released);
    let loads = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&loads);
    let engine = DeferredEngine::spawn_with_timeout(
        move || {
            counter.fetch_add(1, Ordering::SeqCst);
            released
                .lock()
                .map_err(|_| EngineError::Failed("poisoned".to_owned()))?
                .recv()
                .map_err(|_| EngineError::Failed("load abandoned".to_owned()))?;
            Ok(ScriptedEngine::new([text]))
        },
        timeout,
    );
    (release, loads, engine)
}

fn polling_source() -> (Remote, Sender<Vec<f32>>) {
    let (audio, rx) = mpsc::channel();
    let source = Remote {
        stream: Stream::Me,
        audio: rx,
        position: 0,
        polling: true,
    };
    (source, audio)
}

/// Waits (up to 10 s) until a chunk waits for the engine.
fn wait_for_backlog(session: &Session) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while session.backlog_seconds() <= 0.0 {
        assert!(Instant::now() < deadline, "no chunk queued");
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn a_loading_engine_does_not_block_the_auto_stop_tick_and_the_stop_waits_for_the_load() {
    let f = Fixture::new();
    // Far longer than the test: only the release ends the load.
    let (release, loads, engine) = hung_load("Spät geladen", Duration::from_secs(600));
    let (source, audio) = polling_source();
    let (session, events, audio) = f.start_engine(source, Box::new(engine), TICK, audio);
    audio.send(utterance()).expect("send speech");
    wait_for_backlog(&session);

    // The controller is not stuck in the load: its tick auto-stops.
    f.clock.advance(SILENCE_TIMEOUT + Duration::from_secs(1));
    let (_, before) = wait_for(&events, |e| is_notice(e, NoticeCode::AutoStopped));
    assert!(!before.iter().any(is_line), "{before:?}");

    // Stopped while loading: the session waits for the load, like for a
    // download, and finishes after the backlog.
    let waiting = quiet(&events);
    assert!(
        !waiting.iter().any(|e| matches!(e, Event::Finished { .. })),
        "{waiting:?}"
    );
    release.send(()).expect("the load waits");
    assert_eq!(wait_session(session).expect("finishes"), FinishStatus::Done);
    assert_eq!(body(&f.contents()), "**[14:30:00] Me:** Spät geladen\n");
    assert_eq!(loads.load(Ordering::SeqCst), 1);
}

#[test]
fn a_hung_load_fails_the_engine_after_its_timeout_and_a_stop_ends_promptly() {
    let f = Fixture::new();
    let timeout = Duration::from_millis(500);
    let (release, loads, engine) = hung_load("nie", timeout);
    let (source, audio) = polling_source();
    let (session, events, audio) = f.start_engine(source, Box::new(engine), TICK, audio);
    audio.send(utterance()).expect("send speech");
    wait_for_backlog(&session);

    // The timeout passes: ENGINE_FAILED, capture goes on.
    let (notice, _) = wait_for(&events, |e| is_notice(e, NoticeCode::EngineFailed));
    assert!(
        matches!(&notice, Event::Notice { detail: Some(d), .. } if d.contains("timed out")),
        "{notice:?}"
    );
    audio.send(utterance()).expect("capture goes on");

    let stopped = Instant::now();
    session.stop_handle().stop();
    let ended = wait_session(session);
    assert!(
        stopped.elapsed() < Duration::from_secs(2),
        "stop took {:?}",
        stopped.elapsed()
    );
    assert!(
        matches!(ended, Err(SessionError::EngineFailed)),
        "{ended:?}"
    );
    let rest: Vec<_> = events.try_iter().collect();
    assert!(
        !rest.iter().any(|e| is_notice(e, NoticeCode::EngineFailed)),
        "one notice only: {rest:?}"
    );
    assert!(
        f.session_dir().join("session.json").exists(),
        "kept for recovery"
    );
    assert_eq!(
        loads.load(Ordering::SeqCst),
        1,
        "no second load next to the hung one"
    );
    drop(release);
}
