//! The session pipeline end to end through seams S2 (WAV sources) and S3
//! (scripted engine), on any OS.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use notey_recorder::engine::{EngineError, ScriptedEngine, SpeechEngine, Transcription};
use notey_recorder::protocol::{Event, FinishStatus, NoticeCode, Stream};
use notey_recorder::session::{
    Pending, PendingSession, Session, SessionConfig, SessionError, discard, list_pending,
};
use notey_recorder::source::{AudioSource, Frames, SourceError, WavSource};
use notey_recorder::vad::{SpeechScorer, VadError};
use notey_recorder_protocol::time::OffsetTime;
use tempfile::TempDir;

const RATE: f64 = 16_000.0;
const FRAME: usize = 512;
const STARTED: &str = "2026-12-12T14:30:00+01:00";

fn started() -> OffsetTime {
    OffsetTime::parse_rfc3339(STARTED).expect("valid start")
}

/// Marks frames whose middle falls in a known span as speech, so chunk
/// boundaries do not depend on Silero.
struct SpanScorer {
    spans: Vec<(f64, f64)>,
    frames: usize,
    /// Stream sample of the first scored sample (recovery starts mid-stream).
    offset: u64,
}

impl SpanScorer {
    fn new(spans: Vec<(f64, f64)>, offset: u64) -> Self {
        Self {
            spans,
            frames: 0,
            offset,
        }
    }
}

impl SpeechScorer for SpanScorer {
    fn frame_samples(&self) -> usize {
        FRAME
    }

    fn score(&mut self, pcm: &[f32]) -> Result<Vec<f32>, VadError> {
        let n = pcm.len() / FRAME;
        let probs = (self.frames..self.frames + n)
            .map(|i| {
                let mid = (self.offset as f64 + (i * FRAME + FRAME / 2) as f64) / RATE;
                let speech = self.spans.iter().any(|&(a, b)| (a..b).contains(&mid));
                if speech { 0.9 } else { 0.0 }
            })
            .collect();
        self.frames += n;
        Ok(probs)
    }
}

/// A clip of `seconds`, a quiet tone during the speech spans, else silence.
fn write_fixture(path: &Path, seconds: f64, spans: &[(f64, f64)]) {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec).expect("create fixture");
    for i in 0..(seconds * RATE) as usize {
        let t = i as f64 / RATE;
        let speech = spans.iter().any(|&(a, b)| (a..b).contains(&t));
        let s = if speech {
            (3000.0 * (t * 440.0 * std::f64::consts::TAU).sin()) as i16
        } else {
            0
        };
        w.write_sample(s).expect("write fixture");
    }
    w.finalize().expect("finalize fixture");
}

struct Fixture {
    dir: TempDir,
    me_spans: Vec<(f64, f64)>,
    them_spans: Vec<(f64, f64)>,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("temp dir");
        fs::create_dir_all(dir.path().join("vault/transcripts")).expect("vault");
        Self {
            dir,
            me_spans: Vec::new(),
            them_spans: Vec::new(),
        }
    }

    fn transcript(&self) -> PathBuf {
        self.dir.path().join("vault/transcripts/t.md")
    }

    fn sessions_dir(&self) -> PathBuf {
        self.dir.path().join("app/transcription/sessions")
    }

    fn session_dir(&self) -> PathBuf {
        self.sessions_dir().join("s1")
    }

    fn source(&mut self, stream: Stream, seconds: f64, spans: &[(f64, f64)]) -> WavSource {
        let name = match stream {
            Stream::Me => "me_fixture.wav",
            Stream::Them => "them_fixture.wav",
        };
        let path = self.dir.path().join(name);
        write_fixture(&path, seconds, spans);
        match stream {
            Stream::Me => self.me_spans = spans.to_vec(),
            Stream::Them => self.them_spans = spans.to_vec(),
        }
        WavSource::open(&path, stream).expect("open fixture")
    }

    fn config(&self) -> SessionConfig {
        SessionConfig {
            id: "s1".to_owned(),
            transcript_path: self.transcript(),
            source: Some("../meetings/weekly.md".to_owned()),
            started_at: started(),
            model: "cohere-transcribe-2.0".to_owned(),
            echo_cancellation: true,
            sessions_dir: self.sessions_dir(),
        }
    }

    fn start(
        &self,
        sources: Vec<Box<dyn AudioSource>>,
        engine: Box<dyn SpeechEngine>,
    ) -> Result<(Session, Receiver<Event>), SessionError> {
        let (me, them) = (self.me_spans.clone(), self.them_spans.clone());
        Session::start(self.config(), sources, engine, move |stream| {
            let spans = match stream {
                Stream::Me => me.clone(),
                Stream::Them => them.clone(),
            };
            Ok::<_, VadError>(SpanScorer::new(spans, 0))
        })
    }

    /// Recovers the session from its spool with the same speech spans.
    fn recover(
        &self,
        engine: Box<dyn SpeechEngine>,
    ) -> Result<(Session, Receiver<Event>), SessionError> {
        let (me, them) = (self.me_spans.clone(), self.them_spans.clone());
        Session::recover(&self.sessions_dir(), "s1", engine, move |stream, origin| {
            let spans = match stream {
                Stream::Me => me.clone(),
                Stream::Them => them.clone(),
            };
            Ok::<_, VadError>(SpanScorer::new(spans, origin))
        })
    }

    /// Runs the session until its sources end; returns the outcome and every
    /// event.
    fn run(
        &self,
        sources: Vec<Box<dyn AudioSource>>,
        engine: Box<dyn SpeechEngine>,
    ) -> (Result<FinishStatus, SessionError>, Vec<Event>) {
        let (session, events) = self.start(sources, engine).expect("start");
        let outcome = wait_session(session);
        (outcome, events.try_iter().collect())
    }

    fn contents(&self) -> String {
        fs::read_to_string(self.transcript()).expect("read transcript")
    }
}

/// The transcript's lines: everything after the frontmatter and the blank
/// line that follows it.
fn body(contents: &str) -> &str {
    let rest = contents.strip_prefix("---\n").expect("frontmatter");
    let end = rest.find("\n---\n").expect("frontmatter end");
    let body = &rest[end + "\n---\n".len()..];
    body.strip_prefix('\n').unwrap_or(body)
}

fn line_events(events: &[Event]) -> Vec<(Stream, OffsetTime, String)> {
    events
        .iter()
        .filter_map(|e| match e {
            Event::Line {
                stream, t0, text, ..
            } => Some((
                *stream,
                OffsetTime::parse_rfc3339(t0).expect("line t0 is RFC 3339"),
                text.clone(),
            )),
            _ => None,
        })
        .collect()
}

/// Waits up to 10 s for the first event matching `want`, so a regression
/// fails instead of hanging.
fn wait_for(events: &Receiver<Event>, want: impl Fn(&Event) -> bool) -> Event {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match events.recv_timeout(left) {
            Ok(event) if want(&event) => return event,
            Ok(_) => {}
            Err(e) => panic!("no matching event within 10 s: {e}"),
        }
    }
}

/// `session.wait()` that fails the test after 10 s instead of hanging.
fn wait_session(session: Session) -> Result<FinishStatus, SessionError> {
    let (tx, rx) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(session.wait());
    });
    rx.recv_timeout(Duration::from_secs(10))
        .expect("session did not end within 10 s")
}

fn samples_since_start(t: OffsetTime) -> u64 {
    let ns = t.duration_since(started()).as_nanos();
    u64::try_from(ns / 62_500).expect("after start")
}

#[test]
fn interleaves_me_and_them_by_start_time() {
    let mut f = Fixture::new();
    // Me speaks 12.5-18 s of a 30 s clip, Them 15.5-33 s of 40 s; each chunk
    // starts 0.43 s before its speech (Silero's pad plus the pre-roll).
    let me = f.source(Stream::Me, 30.0, &[(12.5, 18.0)]);
    let them = f.source(Stream::Them, 40.0, &[(15.5, 33.0)]);
    let engine = ScriptedEngine::new(["Hallo zusammen", "Quick update from our side"]);

    let (outcome, events) = f.run(vec![Box::new(me), Box::new(them)], Box::new(engine));

    assert_eq!(outcome.expect("session finishes"), FinishStatus::Done);
    let contents = f.contents();
    assert_eq!(
        body(&contents),
        "**[14:30:12] Me:** Hallo zusammen\n\n**[14:30:15] Them:** Quick update from our side\n"
    );
    // Ended at the end of the longest stream.
    assert!(contents.contains("ended: 2026-12-12T14:30:40+01:00\n"));
    assert!(contents.contains("transcription: done\n"));
    assert!(
        !f.session_dir().exists(),
        "session dir removed after finish"
    );
    assert_eq!(
        events.last(),
        Some(&Event::Finished {
            status: FinishStatus::Done
        })
    );
    let lines = line_events(&events);
    assert_eq!(
        lines
            .iter()
            .map(|(s, _, t)| (*s, t.as_str()))
            .collect::<Vec<_>>(),
        vec![
            (Stream::Me, "Hallo zusammen"),
            (Stream::Them, "Quick update from our side")
        ]
    );
}

/// What the probe saw at one engine call: `session.json`, how many lines
/// the transcript held, and the spool directory's state.
struct Snapshot {
    record: serde_json::Value,
    lines_written: usize,
    modes: Option<(u32, u32)>,
}

/// Records a snapshot at every call, before answering like the script. The
/// engine thread is the only one writing the transcript and the checkpoint,
/// so both are consistent while it is inside a call.
struct ProbeEngine {
    inner: ScriptedEngine,
    session_dir: PathBuf,
    sessions_dir: PathBuf,
    transcript: PathBuf,
    snapshots: Arc<Mutex<Vec<Snapshot>>>,
}

impl SpeechEngine for ProbeEngine {
    fn transcribe(&mut self, samples: &[f32]) -> Result<Transcription, EngineError> {
        let json = fs::read_to_string(self.session_dir.join("session.json")).expect("checkpoint");
        let transcript = fs::read_to_string(&self.transcript).expect("transcript");
        #[cfg(unix)]
        let modes = {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| fs::metadata(p).expect("meta").permissions().mode() & 0o777;
            Some((mode(&self.sessions_dir), mode(&self.session_dir)))
        };
        #[cfg(not(unix))]
        let modes = None;
        self.snapshots.lock().expect("lock").push(Snapshot {
            record: serde_json::from_str(&json).expect("checkpoint is JSON"),
            lines_written: body(&transcript).matches("**[").count(),
            modes,
        });
        self.inner.transcribe(samples)
    }
}

#[test]
fn checkpoint_follows_every_line_and_never_passes_unwritten_audio() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 26.0, &[(2.0, 4.0), (10.0, 12.0), (18.0, 20.0)]);
    let them = f.source(
        Stream::Them,
        26.0,
        &[(6.0, 8.0), (14.0, 16.0), (22.0, 24.0)],
    );
    let snapshots = Arc::new(Mutex::new(Vec::new()));
    let engine = ProbeEngine {
        // The empty answer must still advance the checkpoint.
        inner: ScriptedEngine::new(["one", "two", "  ", "four", "five", "six"]),
        session_dir: f.session_dir(),
        sessions_dir: f.sessions_dir(),
        transcript: f.transcript(),
        snapshots: Arc::clone(&snapshots),
    };

    let (outcome, events) = f.run(vec![Box::new(me), Box::new(them)], Box::new(engine));
    assert_eq!(outcome.expect("finishes"), FinishStatus::Done);

    let lines = line_events(&events);
    assert_eq!(lines.len(), 5, "the empty result writes no line");
    let snapshots = snapshots.lock().expect("lock");
    assert_eq!(snapshots.len(), 6, "one engine call per chunk");
    let mut previous = (0, 0);
    for (call, snap) in snapshots.iter().enumerate() {
        // The probe always sees the checkpoint written after the last line.
        let me = snap.record["streams"]["me"]["transcribedSamples"]
            .as_u64()
            .expect("me.transcribedSamples");
        let them = snap.record["streams"]["them"]["transcribedSamples"]
            .as_u64()
            .expect("them.transcribedSamples");
        assert!(me >= previous.0 && them >= previous.1, "never moves back");
        previous = (me, them);
        let (written, unwritten) = lines.split_at(snap.lines_written);
        for (stream, t0, _) in written {
            let at = if *stream == Stream::Me { me } else { them };
            assert!(
                samples_since_start(*t0) < at,
                "call {call}: written line not passed"
            );
        }
        for (stream, t0, _) in unwritten {
            let at = if *stream == Stream::Me { me } else { them };
            assert!(
                samples_since_start(*t0) >= at,
                "call {call}: checkpoint passes a line not yet written"
            );
        }
        assert!(snap.record["state"] == "running" || snap.record["state"] == "finishing");
        if let Some(modes) = snap.modes {
            assert_eq!(modes, (0o700, 0o700), "sessions and session dirs are 0700");
        }
    }
    // The third result (Me at 9.57 s) was empty, yet by the next call the
    // checkpoint has moved past its chunk.
    let after_empty = &snapshots[3].record["streams"]["me"]["transcribedSamples"];
    assert!(after_empty.as_u64().expect("number") > 12 * 16_000);
}

#[test]
fn a_slow_engine_with_a_backlog_still_writes_in_start_order() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 26.0, &[(2.0, 4.0), (10.0, 12.0), (18.0, 20.0)]);
    let them = f.source(
        Stream::Them,
        26.0,
        &[(6.0, 8.0), (14.0, 16.0), (22.0, 24.0)],
    );
    let engine = ScriptedEngine::new(["one", "two", "three", "four", "five", "six"])
        .with_delay(Duration::from_millis(100))
        .with_language("en");

    let (outcome, events) = f.run(vec![Box::new(me), Box::new(them)], Box::new(engine));

    assert_eq!(outcome.expect("finishes"), FinishStatus::Done);
    assert_eq!(
        body(&f.contents()),
        "**[14:30:01] Me:** one\n\n\
         **[14:30:05] Them:** two\n\n\
         **[14:30:09] Me:** three\n\n\
         **[14:30:13] Them:** four\n\n\
         **[14:30:17] Me:** five\n\n\
         **[14:30:21] Them:** six\n"
    );
    let langs: Vec<_> = events
        .iter()
        .filter_map(|e| match e {
            Event::Line { lang, .. } => Some(lang.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(langs, vec!["en"; 6]);
}

#[test]
fn a_single_stream_session_does_not_wait_for_them() {
    let mut f = Fixture::new();
    // Speech up to the end of the clip: only the chunker's finish cuts it.
    let me = f.source(Stream::Me, 6.2, &[(1.0, 6.2)]);
    let engine = ScriptedEngine::new(["Nur ich"]);
    let snapshots = Arc::new(Mutex::new(Vec::new()));
    let probe = ProbeEngine {
        inner: engine,
        session_dir: f.session_dir(),
        sessions_dir: f.sessions_dir(),
        transcript: f.transcript(),
        snapshots: Arc::clone(&snapshots),
    };

    let (outcome, _) = f.run(vec![Box::new(me)], Box::new(probe));

    assert_eq!(outcome.expect("finishes"), FinishStatus::Done);
    assert_eq!(body(&f.contents()), "**[14:30:00] Me:** Nur ich\n");
    let snapshots = snapshots.lock().expect("lock");
    assert_eq!(snapshots[0].record["streams"]["them"]["present"], false);
    assert_eq!(snapshots[0].record["streams"]["me"]["present"], true);
    assert!(!f.session_dir().exists());
}

/// A live source: the clip, then silence until the session stops it.
struct UntilStopped {
    inner: WavSource,
    position: u64,
}

impl AudioSource for UntilStopped {
    fn stream(&self) -> Stream {
        self.inner.stream()
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        if let Some(frames) = self.inner.next_frames()? {
            self.position = frames.t0_samples + frames.samples.len() as u64;
            return Ok(Some(frames));
        }
        thread::sleep(Duration::from_millis(5));
        let frames = Frames {
            t0_samples: self.position,
            samples: vec![0.0; 1600],
        };
        self.position += 1600;
        Ok(Some(frames))
    }
}

#[test]
fn stop_drains_finishes_and_deletes_the_session_dir() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 8.0, &[(1.0, 7.0)]);
    let them = f.source(Stream::Them, 2.0, &[]);
    let (session, events) = f
        .start(
            vec![
                Box::new(UntilStopped {
                    inner: me,
                    position: 0,
                }),
                Box::new(UntilStopped {
                    inner: them,
                    position: 0,
                }),
            ],
            Box::new(ScriptedEngine::new(["Bis gleich"])),
        )
        .expect("start");
    assert!(f.session_dir().join("session.json").exists());
    assert!(
        !f.session_dir()
            .starts_with(f.transcript().parent().expect("parent")),
        "the spool is never in the transcript's folder"
    );

    // The sources never end: only stop ends the session.
    let first = wait_for(&events, |e| matches!(e, Event::Line { .. }));
    assert!(matches!(first, Event::Line { text, .. } if text == "Bis gleich"));
    session.stop_handle().stop();
    assert_eq!(session.wait().expect("finishes"), FinishStatus::Done);

    assert!(!f.session_dir().exists());
    assert!(f.sessions_dir().exists(), "only the session's own dir goes");
    let contents = f.contents();
    assert!(contents.contains("transcription: done\n") && contents.contains("ended: "));
    assert_eq!(body(&contents), "**[14:30:00] Me:** Bis gleich\n");
    let rest: Vec<_> = events.try_iter().collect();
    assert!(rest.contains(&Event::Finished {
        status: FinishStatus::Done
    }));
}

struct BrokenEngine;

impl SpeechEngine for BrokenEngine {
    fn transcribe(&mut self, _: &[f32]) -> Result<Transcription, EngineError> {
        Err(EngineError::Failed("no model".to_owned()))
    }
}

/// A native-style engine that always fails a run: like the real engine's
/// `Reloader`, the first failure reloads and runs once more, later failures
/// are returned without another reload. Counts runs and reloads.
#[derive(Clone, Default)]
struct ReloadingEngine {
    runs: Arc<Mutex<u32>>,
    reloads: Arc<Mutex<u32>>,
    reloaded: bool,
}

impl ReloadingEngine {
    fn bump(counter: &Mutex<u32>) {
        *counter.lock().expect("counter") += 1;
    }

    fn count(counter: &Mutex<u32>) -> u32 {
        *counter.lock().expect("counter")
    }
}

impl SpeechEngine for ReloadingEngine {
    fn transcribe(&mut self, _: &[f32]) -> Result<Transcription, EngineError> {
        Self::bump(&self.runs);
        if self.reloaded {
            return Err(EngineError::Failed("still broken".to_owned()));
        }
        self.reloaded = true;
        Self::bump(&self.reloads);
        Self::bump(&self.runs);
        Err(EngineError::Failed("still broken".to_owned()))
    }
}

#[test]
fn a_failing_chunk_runs_twice_with_one_reload_then_engine_failed() {
    // SDD: one reload attempt, then ENGINE_FAILED. The engine owns that
    // rule; the session must not retry on top of it.
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 10.0, &[(1.0, 7.0)]);
    let engine = ReloadingEngine::default();
    let (runs, reloads) = (Arc::clone(&engine.runs), Arc::clone(&engine.reloads));

    let (outcome, events) = f.run(vec![Box::new(me)], Box::new(engine));

    assert!(matches!(outcome, Err(SessionError::EngineFailed)));
    assert!(events.contains(&Event::Notice {
        code: NoticeCode::EngineFailed,
        detail: Some("the speech engine failed: still broken".to_owned()),
    }));
    assert_eq!(
        ReloadingEngine::count(&runs),
        2,
        "runs of the failing chunk"
    );
    assert_eq!(ReloadingEngine::count(&reloads), 1, "reloads");
}

#[test]
fn an_engine_failure_keeps_the_spool_for_recovery() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 10.0, &[(1.0, 7.0)]);

    let (outcome, events) = f.run(vec![Box::new(me)], Box::new(BrokenEngine));

    assert!(matches!(outcome, Err(SessionError::EngineFailed)));
    assert!(events.contains(&Event::Notice {
        code: NoticeCode::EngineFailed,
        detail: Some("the speech engine failed: no model".to_owned()),
    }));
    assert!(!events.iter().any(|e| matches!(e, Event::Finished { .. })));
    assert!(f.contents().contains("transcription: transcribing\n"));
    let record: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(f.session_dir().join("session.json")).expect("checkpoint kept"),
    )
    .expect("json");
    // Nothing was transcribed: recovery starts before the speech (1.0 s).
    let me = record["streams"]["me"]["transcribedSamples"].as_u64();
    assert!(me.expect("number") < 16_000);
    let spool = hound::WavReader::open(f.session_dir().join("me.wav")).expect("spool kept");
    assert_eq!(spool.duration(), 160_000, "the whole clip is spooled");
}

#[test]
fn a_spool_inside_the_transcripts_folder_is_refused() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 1.0, &[]);
    let mut config = f.config();
    config.sessions_dir = f.dir.path().join("vault/transcripts/.sessions");

    let result = Session::start(
        config,
        vec![Box::new(me)],
        Box::new(ScriptedEngine::new(Vec::<String>::new())),
        |_| Ok::<_, VadError>(SpanScorer::new(Vec::new(), 0)),
    );

    assert!(matches!(result, Err(SessionError::SpoolInVault { .. })));
    assert!(!f.transcript().exists(), "no transcript is created");
    assert!(!f.dir.path().join("vault/transcripts/.sessions/s1").exists());
}

#[test]
fn a_spool_anywhere_inside_the_vault_is_refused() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 1.0, &[]);
    let mut config = f.config();
    // Not created yet: the check canonicalizes the nearest existing ancestor.
    config.sessions_dir = f.dir.path().join("vault/.cache/sessions");

    let result = Session::start(
        config,
        vec![Box::new(me)],
        Box::new(ScriptedEngine::new(Vec::<String>::new())),
        |_| Ok::<_, VadError>(SpanScorer::new(Vec::new(), 0)),
    );

    assert!(matches!(result, Err(SessionError::SpoolInVault { .. })));
    assert!(!f.transcript().exists(), "no transcript is created");
    assert!(!f.dir.path().join("vault/.cache/sessions/s1").exists());
}

#[test]
fn a_spool_beside_the_vault_is_accepted() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 1.0, &[]);
    let mut config = f.config();
    // A sibling whose name starts like the vault's is still outside it.
    config.sessions_dir = f.dir.path().join("vault-cache/sessions");

    let (session, _events) = Session::start(
        config,
        vec![Box::new(me)],
        Box::new(ScriptedEngine::new(Vec::<String>::new())),
        |_| Ok::<_, VadError>(SpanScorer::new(Vec::new(), 0)),
    )
    .expect("a spool outside the vault is fine");

    assert_eq!(wait_session(session).expect("finishes"), FinishStatus::Done);
    assert!(f.contents().contains("transcription: done\n"));
}

/// Scores `ok_calls` calls as silence, then fails every call.
struct FailingScorer {
    ok_calls: usize,
}

impl SpeechScorer for FailingScorer {
    fn frame_samples(&self) -> usize {
        FRAME
    }

    fn score(&mut self, pcm: &[f32]) -> Result<Vec<f32>, VadError> {
        if self.ok_calls == 0 {
            return Err(VadError::ProbabilityCount {
                expected: pcm.len() / FRAME,
                got: 0,
            });
        }
        self.ok_calls -= 1;
        Ok(vec![0.0; pcm.len() / FRAME])
    }
}

#[test]
fn a_failing_vad_is_reported_once_per_stream_and_transcription_goes_on() {
    let mut f = Fixture::new();
    // Silent clips: with a VAD nothing would be transcribed; degraded, every
    // hard-cut chunk is.
    let me = f.source(Stream::Me, 30.0, &[]);
    let them = f.source(Stream::Them, 30.0, &[]);
    let engine = ScriptedEngine::new(vec!["said"; 8]);

    let (session, events) = Session::start(
        f.config(),
        vec![Box::new(me), Box::new(them)],
        Box::new(engine),
        |stream| {
            // Me fails mid-stream, Them on its first call.
            let ok_calls = if stream == Stream::Me { 3 } else { 0 };
            Ok::<_, VadError>(FailingScorer { ok_calls })
        },
    )
    .expect("start");
    let outcome = wait_session(session);
    let events: Vec<Event> = events.try_iter().collect();

    assert_eq!(outcome.expect("session finishes"), FinishStatus::Done);
    let vad_failed: Vec<&str> = events
        .iter()
        .filter_map(|e| match e {
            Event::Error { code, detail } if code == "VAD_FAILED" => {
                Some(detail.as_deref().expect("VAD_FAILED has a detail"))
            }
            _ => None,
        })
        .collect();
    assert_eq!(vad_failed.len(), 2, "one per stream: {vad_failed:?}");
    for stream in ["Me", "Them"] {
        let detail = vad_failed
            .iter()
            .find(|d| d.starts_with(stream))
            .unwrap_or_else(|| panic!("no VAD_FAILED for {stream}: {vad_failed:?}"));
        assert!(detail.contains("VAD returned 0 probabilities"), "{detail}");
        assert!(
            detail.contains("chunks are no longer filtered for speech"),
            "{detail}"
        );
    }
    let lines = line_events(&events);
    assert!(
        lines.iter().any(|(s, ..)| *s == Stream::Me)
            && lines.iter().any(|(s, ..)| *s == Stream::Them),
        "both streams are still transcribed: {lines:?}"
    );
}

#[test]
fn an_existing_transcript_is_never_overwritten() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 1.0, &[]);
    fs::write(f.transcript(), "mine").expect("existing transcript");

    let result = f.start(vec![Box::new(me)], Box::new(ScriptedEngine::new(["x"])));

    assert!(matches!(result, Err(SessionError::Writer(_))));
    assert_eq!(f.contents(), "mine");
    assert!(
        !f.session_dir().exists(),
        "a failed start leaves no session"
    );
}

/// A live source with nothing to deliver (a system tap while all is quiet):
/// empty frames that report how much time has passed.
struct Idle {
    stream: Stream,
    now: u64,
}

impl AudioSource for Idle {
    fn stream(&self) -> Stream {
        self.stream
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        thread::sleep(Duration::from_millis(5));
        self.now += 1600;
        Ok(Some(Frames {
            t0_samples: self.now,
            samples: Vec::new(),
        }))
    }
}

#[test]
fn an_idle_source_reporting_time_does_not_hold_back_the_other_stream() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 8.0, &[(1.0, 7.0)]);
    let (session, events) = f
        .start(
            vec![
                Box::new(UntilStopped {
                    inner: me,
                    position: 0,
                }),
                Box::new(Idle {
                    stream: Stream::Them,
                    now: 0,
                }),
            ],
            Box::new(ScriptedEngine::new(["Hallo"])),
        )
        .expect("start");

    // Written live, while both sources still run.
    let line = wait_for(&events, |e| matches!(e, Event::Line { .. }));
    assert!(matches!(line, Event::Line { stream: Stream::Me, text, .. } if text == "Hallo"));
    assert_eq!(body(&f.contents()), "**[14:30:00] Me:** Hallo\n");

    session.stop_handle().stop();
    assert_eq!(session.wait().expect("finishes"), FinishStatus::Done);
}

/// Panics on its first call, like a capture thread hitting a bug.
struct Panicking(Stream);

impl AudioSource for Panicking {
    fn stream(&self) -> Stream {
        self.0
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        panic!("capture bug (expected by this test)");
    }
}

#[test]
fn a_panicking_capture_thread_does_not_stall_the_other_stream() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 8.0, &[(1.0, 7.0)]);
    let (session, events) = f
        .start(
            vec![
                Box::new(UntilStopped {
                    inner: me,
                    position: 0,
                }),
                Box::new(Panicking(Stream::Them)),
            ],
            Box::new(ScriptedEngine::new(["Weiter"])),
        )
        .expect("start");

    // Reported when it happens, not only at stop.
    let error = wait_for(&events, |e| matches!(e, Event::Error { .. }));
    assert!(matches!(&error, Event::Error { code, .. } if code == "CAPTURE_FAILED"));
    // Me goes on being transcribed live.
    let line = wait_for(&events, |e| matches!(e, Event::Line { .. }));
    assert!(matches!(line, Event::Line { text, .. } if text == "Weiter"));

    session.stop_handle().stop();
    assert!(matches!(
        session.wait(),
        Err(SessionError::CaptureFailed(Stream::Them))
    ));
    assert!(
        f.session_dir().join("session.json").exists(),
        "kept for recovery"
    );
    assert!(f.contents().contains("transcription: transcribing\n"));
    let rest: Vec<_> = events.try_iter().collect();
    assert!(
        !rest
            .iter()
            .any(|e| matches!(e, Event::Error { code, .. } if code == "CAPTURE_FAILED")),
        "reported once"
    );
}

// ---------------------------------------------------------------------------
// Recovery (T1.5)

/// Me speaks at 2, 10 and 18 s, Them at 6, 14 and 22 s of 26 s: six chunks,
/// alternating, one line each.
const SIX: [&str; 6] = ["one", "two", "three", "four", "five", "six"];

fn six_sources(f: &mut Fixture) -> Vec<Box<dyn AudioSource>> {
    let me = f.source(Stream::Me, 26.0, &[(2.0, 4.0), (10.0, 12.0), (18.0, 20.0)]);
    let them = f.source(
        Stream::Them,
        26.0,
        &[(6.0, 8.0), (14.0, 16.0), (22.0, 24.0)],
    );
    vec![Box::new(me), Box::new(them)]
}

/// Answers `answers` calls like the script, keeping a copy of `session.json`
/// as it is at every call, then panics: the controller dies inside the
/// engine like a crashed process, leaving the session dir, the WAVs and
/// `session.json` behind.
struct CrashingEngine {
    inner: ScriptedEngine,
    answers: usize,
    session_dir: PathBuf,
    checkpoints: Arc<Mutex<Vec<String>>>,
}

impl SpeechEngine for CrashingEngine {
    fn transcribe(&mut self, samples: &[f32]) -> Result<Transcription, EngineError> {
        let json = fs::read_to_string(self.session_dir.join("session.json")).expect("checkpoint");
        self.checkpoints.lock().expect("lock").push(json);
        if self.answers == 0 {
            panic!("simulated crash (expected by this test)");
        }
        self.answers -= 1;
        self.inner.transcribe(samples)
    }
}

/// Runs the six-line session until the engine crashes after `lines`
/// answers; returns the checkpoint seen at every engine call.
fn crash_after(f: &mut Fixture, lines: usize) -> Vec<String> {
    let checkpoints = Arc::new(Mutex::new(Vec::new()));
    let engine = CrashingEngine {
        inner: ScriptedEngine::new(SIX),
        answers: lines,
        session_dir: f.session_dir(),
        checkpoints: Arc::clone(&checkpoints),
    };
    let sources = six_sources(f);
    let (session, _events) = f.start(sources, Box::new(engine)).expect("start");
    assert!(matches!(wait_session(session), Err(SessionError::Panicked)));
    assert!(f.session_dir().join("session.json").exists());
    assert!(f.contents().contains("transcription: transcribing\n"));
    assert_eq!(body(&f.contents()).matches("**[").count(), lines);
    let checkpoints = checkpoints.lock().expect("lock");
    checkpoints.clone()
}

/// The transcript a live session writes from the same six-line input.
fn live_six() -> String {
    let mut f = Fixture::new();
    let sources = six_sources(&mut f);
    let (outcome, _) = f.run(sources, Box::new(ScriptedEngine::new(SIX)));
    assert_eq!(outcome.expect("live session finishes"), FinishStatus::Done);
    f.contents()
}

fn recover_all(f: &Fixture, script: &[&str]) -> (Result<FinishStatus, SessionError>, Vec<Event>) {
    let engine = ScriptedEngine::new(script.iter().copied());
    let (session, events) = f.recover(Box::new(engine)).expect("recover");
    let outcome = wait_session(session);
    (outcome, events.try_iter().collect())
}

fn recoverable(pending: &[Pending]) -> Vec<&PendingSession> {
    pending
        .iter()
        .filter_map(|p| match p {
            Pending::Recoverable(s) => Some(s),
            Pending::DiscardOnly { .. } => None,
        })
        .collect()
}

fn ended_line(contents: &str) -> &str {
    contents
        .lines()
        .find(|l| l.starts_with("ended: "))
        .expect("ended in frontmatter")
}

fn transcribed_samples(record: &serde_json::Value, stream: &str) -> u64 {
    record["streams"][stream]["transcribedSamples"]
        .as_u64()
        .expect("transcribedSamples")
}

fn read_record(f: &Fixture) -> serde_json::Value {
    let json = fs::read_to_string(f.session_dir().join("session.json")).expect("session.json");
    serde_json::from_str(&json).expect("session.json is JSON")
}

fn write_record(f: &Fixture, record: &serde_json::Value) {
    let json = serde_json::to_string_pretty(record).expect("serialize");
    fs::write(f.session_dir().join("session.json"), json).expect("write session.json");
}

#[test]
fn recover_appends_only_the_missing_lines_with_live_timestamps() {
    let live = live_six();
    let mut f = Fixture::new();
    crash_after(&mut f, 3);

    let (outcome, events) = recover_all(&f, &["four", "five", "six"]);

    assert_eq!(outcome.expect("recovers"), FinishStatus::Recovered);
    let contents = f.contents();
    // The crash hit inside an engine call: nothing repeats, and every line
    // carries the time a live session gives it.
    assert_eq!(body(&contents), body(&live));
    assert_eq!(ended_line(&contents), ended_line(&live));
    assert!(contents.contains("transcription: recovered\n"));
    assert!(!f.session_dir().exists(), "audio deleted after recovery");
    assert!(f.sessions_dir().exists());
    assert_eq!(
        line_events(&events)
            .iter()
            .map(|(_, _, text)| text.as_str())
            .collect::<Vec<_>>(),
        vec!["four", "five", "six"]
    );
    assert_eq!(
        events.last(),
        Some(&Event::Finished {
            status: FinishStatus::Recovered
        })
    );
}

#[test]
fn only_lines_written_after_the_last_checkpoint_repeat() {
    let mut f = Fixture::new();
    let checkpoints = crash_after(&mut f, 3);
    // As if the crash hit after "three" was appended but before the
    // checkpoint that follows it: session.json as the third call saw it.
    fs::write(f.session_dir().join("session.json"), &checkpoints[2]).expect("roll back");

    let (outcome, _) = recover_all(&f, &["three", "four", "five", "six"]);

    assert_eq!(outcome.expect("recovers"), FinishStatus::Recovered);
    assert_eq!(
        body(&f.contents()),
        "**[14:30:01] Me:** one\n\n\
         **[14:30:05] Them:** two\n\n\
         **[14:30:09] Me:** three\n\n\
         **[14:30:09] Me:** three\n\n\
         **[14:30:13] Them:** four\n\n\
         **[14:30:17] Me:** five\n\n\
         **[14:30:21] Them:** six\n"
    );
}

#[test]
fn recovery_recreates_a_deleted_transcript_from_session_json() {
    let mut f = Fixture::new();
    crash_after(&mut f, 3);
    fs::remove_file(f.transcript()).expect("user deletes the transcript");

    let (outcome, _) = recover_all(&f, &["four", "five", "six"]);

    assert_eq!(outcome.expect("recovers"), FinishStatus::Recovered);
    assert_eq!(
        f.contents(),
        "---\n\
         type: \"Meeting Note\"\n\
         title: \"t\"\n\
         source: \"../meetings/weekly.md\"\n\
         started: 2026-12-12T14:30:00+01:00\n\
         ended: 2026-12-12T14:30:26+01:00\n\
         model: \"cohere-transcribe-2.0\"\n\
         transcription: recovered\n\
         ---\n\n\
         **[14:30:13] Them:** four\n\n\
         **[14:30:17] Me:** five\n\n\
         **[14:30:21] Them:** six\n"
    );
    assert!(!f.session_dir().exists());
}

#[test]
fn transcribed_samples_past_the_wav_end_are_clamped() {
    let mut f = Fixture::new();
    crash_after(&mut f, 3);
    let mut record = read_record(&f);
    record["streams"]["me"]["transcribedSamples"] = serde_json::json!(u64::MAX);
    write_record(&f, &record);

    let listed = list_pending(&f.sessions_dir());
    let pending = recoverable(&listed);
    let them = 26 * 16_000 - transcribed_samples(&record, "them");
    assert_eq!(pending.len(), 1);
    assert!((pending[0].untranscribed_seconds - them as f64 / RATE).abs() < 1e-9);

    // Me has nothing left; only Them's lines follow.
    let (outcome, _) = recover_all(&f, &["four", "six"]);

    assert_eq!(outcome.expect("recovers"), FinishStatus::Recovered);
    assert_eq!(
        body(&f.contents()),
        "**[14:30:01] Me:** one\n\n\
         **[14:30:05] Them:** two\n\n\
         **[14:30:09] Me:** three\n\n\
         **[14:30:13] Them:** four\n\n\
         **[14:30:21] Them:** six\n"
    );
    // The end is the spool's end, not the bogus position.
    assert_eq!(
        ended_line(&f.contents()),
        "ended: 2026-12-12T14:30:26+01:00"
    );
    assert!(!f.session_dir().exists());
}

#[test]
fn an_empty_spool_wav_counts_as_no_audio() {
    let mut f = Fixture::new();
    crash_after(&mut f, 3);
    // A crash before the first header flush leaves the WAV empty.
    fs::File::create(f.session_dir().join("them.wav")).expect("truncate them.wav");
    let record = read_record(&f);

    let listed = list_pending(&f.sessions_dir());
    let pending = recoverable(&listed);
    let me = 26 * 16_000 - transcribed_samples(&record, "me");
    assert!((pending[0].untranscribed_seconds - me as f64 / RATE).abs() < 1e-9);

    let (outcome, _) = recover_all(&f, &["five"]);

    assert_eq!(outcome.expect("recovers"), FinishStatus::Recovered);
    assert!(body(&f.contents()).ends_with("**[14:30:17] Me:** five\n"));
}

#[test]
fn a_failed_recovery_keeps_the_session_for_another_try() {
    let mut f = Fixture::new();
    crash_after(&mut f, 3);

    let (session, _) = f.recover(Box::new(BrokenEngine)).expect("recover starts");

    assert!(matches!(
        wait_session(session),
        Err(SessionError::EngineFailed)
    ));
    assert!(f.session_dir().join("session.json").exists());
    assert!(f.contents().contains("transcription: transcribing\n"));
    let (outcome, _) = recover_all(&f, &["four", "five", "six"]);
    assert_eq!(
        outcome.expect("second try recovers"),
        FinishStatus::Recovered
    );
    assert_eq!(body(&f.contents()), body(&live_six()));
}

#[test]
fn discard_removes_the_session_and_leaves_the_transcript_byte_identical() {
    let mut f = Fixture::new();
    crash_after(&mut f, 3);
    let before = fs::read(f.transcript()).expect("transcript");

    discard(&f.sessions_dir(), "s1").expect("discard");

    assert!(!f.session_dir().exists());
    assert!(f.sessions_dir().exists());
    assert_eq!(fs::read(f.transcript()).expect("transcript"), before);
}

#[test]
fn discard_refuses_ids_that_leave_the_sessions_dir() {
    let mut f = Fixture::new();
    crash_after(&mut f, 3);

    for id in ["", ".", "..", "../sessions/s1", "s1/me.wav", "/tmp"] {
        assert!(discard(&f.sessions_dir(), id).is_err(), "{id:?}");
    }
    assert!(f.session_dir().join("session.json").exists());
}

#[test]
fn discard_refuses_a_directory_with_a_foreign_entry() {
    let mut f = Fixture::new();
    crash_after(&mut f, 3);
    fs::write(f.session_dir().join("notes.txt"), "not ours").expect("write");

    assert!(discard(&f.sessions_dir(), "s1").is_err());

    for name in ["session.json", "me.wav", "them.wav", "notes.txt"] {
        assert!(f.session_dir().join(name).exists(), "{name} kept");
    }
}

#[test]
fn a_corrupt_session_is_listed_discard_only_and_can_be_discarded() {
    let f = Fixture::new();
    let dir = f.sessions_dir().join("corrupt");
    fs::create_dir_all(&dir).expect("dir");
    fs::write(dir.join("session.json"), "{ not json").expect("write");
    fs::write(dir.join("me.wav"), vec![0u8; 1000]).expect("write");

    let pending = list_pending(&f.sessions_dir());

    assert!(
        matches!(
            pending.as_slice(),
            [Pending::DiscardOnly { id, audio_bytes: 1000, reason }]
                if id == "corrupt" && reason.contains("corrupt")
        ),
        "{pending:?}"
    );
    discard(&f.sessions_dir(), "corrupt").expect("discard");
    assert!(!dir.exists());
}

#[test]
fn a_finished_transcript_is_not_transcribed_again() {
    let mut f = Fixture::new();
    crash_after(&mut f, 3);
    // As if the crash hit after the writer finished but before the session
    // dir was deleted: the transcript is complete.
    let finished = f.contents().replace(
        "transcription: transcribing\n",
        "ended: 2026-12-12T14:30:26+01:00\nstatus: done\n",
    );
    fs::write(f.transcript(), &finished).expect("write");

    // An empty script: any engine call would fail the recovery.
    let (outcome, events) = recover_all(&f, &[]);

    assert_eq!(outcome.expect("cleans up"), FinishStatus::Done);
    assert_eq!(f.contents(), finished, "transcript untouched");
    assert!(!f.session_dir().exists());
    assert!(line_events(&events).is_empty());
    assert_eq!(
        events.last(),
        Some(&Event::Finished {
            status: FinishStatus::Done
        })
    );
}

#[test]
fn list_pending_reports_untranscribed_audio_and_offers_broken_sessions_for_discard() {
    let mut f = Fixture::new();
    assert!(
        list_pending(&f.sessions_dir()).is_empty(),
        "no sessions dir yet"
    );
    crash_after(&mut f, 3);
    let sessions = f.sessions_dir();
    fs::create_dir(sessions.join("corrupt")).expect("dir");
    fs::write(sessions.join("corrupt/session.json"), "{ not json").expect("write");
    // A crash between creating the dir and the first checkpoint.
    fs::create_dir(sessions.join("a-no-record")).expect("dir");
    fs::write(sessions.join("stray-file"), "x").expect("write");
    let record = read_record(&f);

    let pending = list_pending(&sessions);

    assert_eq!(pending.len(), 3, "{pending:?}");
    let Pending::Recoverable(s) = &pending[0] else {
        panic!("recoverable sessions come first: {pending:?}");
    };
    assert_eq!(s.id, "s1");
    assert_eq!(s.transcript_path, f.transcript());
    assert_eq!(s.started_at, started());
    // Meeting time still to transcribe: the stream furthest behind.
    let left = (26 * 16_000 - transcribed_samples(&record, "me"))
        .max(26 * 16_000 - transcribed_samples(&record, "them"));
    assert!((s.untranscribed_seconds - left as f64 / RATE).abs() < 1e-9);
    assert!(
        s.untranscribed_seconds > 10.0 && s.untranscribed_seconds <= 26.0,
        "most of the meeting is left, counted once: {}",
        s.untranscribed_seconds
    );
    let discard_only: Vec<_> = pending[1..]
        .iter()
        .map(|p| match p {
            Pending::DiscardOnly { id, .. } => id.as_str(),
            Pending::Recoverable(s) => panic!("unexpected {s:?}"),
        })
        .collect();
    assert_eq!(discard_only, vec!["a-no-record", "corrupt"], "sorted by id");
    discard(&sessions, "a-no-record").expect("an empty dir can be discarded");
}

#[test]
fn a_pending_engine_holds_the_backlog_and_transcribes_it_in_order_once_ready() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 14.0, &[(1.0, 3.0), (9.0, 11.0)]);
    let them = f.source(Stream::Them, 14.0, &[(5.0, 7.0)]);
    let (gate, engine) = notey_recorder::engine::gate();

    let (session, events) = f
        .start(vec![Box::new(me), Box::new(them)], Box::new(engine))
        .expect("start");
    // The sources end (as fast as they read) while the engine is pending:
    // the session enters finishing, then waits instead of finishing without
    // the backlog.
    let mut seen = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !seen.iter().any(|e| matches!(e, Event::Phase { .. })) {
        let left = deadline.saturating_duration_since(Instant::now());
        seen.push(events.recv_timeout(left).expect("finishing within 10 s"));
    }
    assert!(f.session_dir().exists(), "still waiting for the engine");
    assert!(body(&f.contents()).is_empty());
    // Everything chunked is backlog: Me from its first chunk (0.6 s) on.
    let backlog = session.backlog_seconds();
    assert!((12.0..=14.0).contains(&backlog), "backlog {backlog}");
    gate.open(Box::new(ScriptedEngine::new(["one", "two", "three"])));
    let outcome = wait_session(session);

    assert_eq!(outcome.expect("finishes"), FinishStatus::Done);
    assert_eq!(
        body(&f.contents()),
        "**[14:30:00] Me:** one\n\n\
         **[14:30:04] Them:** two\n\n\
         **[14:30:08] Me:** three\n"
    );
    seen.extend(events.try_iter());
    assert!(
        !seen.iter().any(|e| matches!(e, Event::Notice { .. })),
        "waiting is no engine failure: {seen:?}"
    );
    assert!(!f.session_dir().exists());
}

#[test]
fn a_queued_chunk_whose_spool_cannot_be_read_back_keeps_the_session_for_recovery() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 8.0, &[(1.0, 3.0)]);
    let (gate, engine) = notey_recorder::engine::gate();
    let (session, events) = f
        .start(vec![Box::new(me)], Box::new(engine))
        .expect("start");
    // The source ends while the engine is pending: its chunk is queued.
    let mut seen = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !seen.iter().any(|e| matches!(e, Event::Phase { .. })) {
        let left = deadline.saturating_duration_since(Instant::now());
        seen.push(events.recv_timeout(left).expect("finishing within 10 s"));
    }
    assert!(session.backlog_seconds() > 1.0, "a chunk is queued");
    // The spool goes away under the session.
    fs::remove_file(f.session_dir().join("me.wav")).expect("remove the spool");
    gate.open(Box::new(ScriptedEngine::new(["never"])));
    let outcome = wait_session(session);

    assert!(
        matches!(outcome, Err(SessionError::SpoolUnreadable)),
        "{outcome:?}"
    );
    seen.extend(events.try_iter());
    let notices: Vec<_> = seen
        .iter()
        .filter(|e| matches!(e, Event::Notice { .. }))
        .collect();
    assert!(
        matches!(
            notices.as_slice(),
            [Event::Notice { code: NoticeCode::EngineFailed, detail: Some(d) }] if d.contains("read back")
        ),
        "one user-visible notice: {seen:?}"
    );
    assert!(!seen.iter().any(|e| matches!(e, Event::Finished { .. })));
    assert!(f.contents().contains("transcription: transcribing\n"));
    let record: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(f.session_dir().join("session.json")).expect("checkpoint kept"),
    )
    .expect("json");
    // The checkpoint does not move past the unread chunk (speech at 1.0 s).
    let me = record["streams"]["me"]["transcribedSamples"].as_u64();
    assert!(me.expect("number") < 16_000, "{record}");
}

#[test]
fn a_closed_gate_keeps_the_session_for_recovery_without_engine_failed() {
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, 8.0, &[(1.0, 3.0)]);
    let (gate, engine) = notey_recorder::engine::gate();

    let (session, events) = f
        .start(vec![Box::new(me)], Box::new(engine))
        .expect("start");
    thread::sleep(Duration::from_millis(300));
    gate.close();
    let outcome = wait_session(session);

    assert!(matches!(outcome, Err(SessionError::EngineFailed)));
    let events: Vec<Event> = events.try_iter().collect();
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, Event::Notice { .. } | Event::Finished { .. }))
    );
    assert!(f.session_dir().join("session.json").exists());
    assert!(f.contents().contains("transcription: transcribing\n"));
}

/// Answers every chunk with its length, so two runs over the same audio
/// write the same lines; the first call takes `first_delay`.
struct LengthEngine {
    first_delay: Duration,
    calls: usize,
}

impl LengthEngine {
    fn new(first_delay: Duration) -> Self {
        Self {
            first_delay,
            calls: 0,
        }
    }
}

impl SpeechEngine for LengthEngine {
    fn transcribe(&mut self, samples: &[f32]) -> Result<Transcription, EngineError> {
        if self.calls == 0 {
            thread::sleep(self.first_delay);
        }
        self.calls += 1;
        Ok(Transcription {
            text: format!("{} samples", samples.len()),
            language: None,
        })
    }
}

/// A session over five minutes of speech on both streams whose engine
/// failed at once: recovery has the whole spool to go through.
fn long_spool() -> Fixture {
    const SECONDS: f64 = 300.0;
    let mut f = Fixture::new();
    let me = f.source(Stream::Me, SECONDS, &[(0.5, SECONDS - 0.5)]);
    // Offset, so no two lines share a start time.
    let them = f.source(Stream::Them, SECONDS, &[(6.5, SECONDS - 0.5)]);
    let (outcome, _) = f.run(vec![Box::new(me), Box::new(them)], Box::new(BrokenEngine));
    assert!(matches!(outcome, Err(SessionError::EngineFailed)));
    f
}

/// Recovery reads the spool far faster than real time; without
/// backpressure a slow engine let the whole spool pile up in memory (~230 MB
/// per stream and hour). Capture now waits while a stream has more than
/// 60 s queued.
#[test]
fn recovery_queues_at_most_about_a_minute_per_stream_and_writes_the_same_lines() {
    let reference = long_spool();
    let (outcome, _) = recover_with(&reference, LengthEngine::new(Duration::ZERO));
    assert_eq!(outcome.expect("recovers"), FinishStatus::Recovered);

    let f = long_spool();
    // The slow first call gives an unthrottled capture the time to read
    // the whole spool.
    let engine = LengthEngine::new(Duration::from_millis(1500));
    let (session, events) = f.recover(Box::new(engine)).expect("recover");
    let mut peak = 0.0_f64;
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        peak = peak.max(session.backlog_seconds());
        match events.recv_timeout(Duration::from_millis(5)) {
            Ok(Event::Finished { .. }) => break,
            Ok(_) | Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(e) => panic!("events ended without finished: {e}"),
        }
        assert!(Instant::now() < deadline, "recovery did not finish");
    }
    assert_eq!(
        wait_session(session).expect("recovers"),
        FinishStatus::Recovered
    );

    // 60 s queued, plus the chunk (at most 20 s) sent while under it, plus
    // the chunk inside the engine.
    assert!(peak <= 100.0, "peak backlog {peak:.1} s");
    assert!(peak > 0.0, "the backlog was observed");
    assert!(body(&f.contents()).matches("**[").count() > 40);
    assert_eq!(f.contents(), reference.contents());
}

fn recover_with(
    f: &Fixture,
    engine: impl SpeechEngine + 'static,
) -> (Result<FinishStatus, SessionError>, Vec<Event>) {
    let (session, events) = f.recover(Box::new(engine)).expect("recover");
    let outcome = wait_session(session);
    (outcome, events.try_iter().collect())
}

/// An engine that fails stops draining the queue: capture must not wait
/// for it forever.
#[test]
fn a_failing_engine_does_not_leave_a_long_recovery_waiting() {
    let f = long_spool();

    let (outcome, _) = recover_with(&f, BrokenEngine);

    assert!(matches!(outcome, Err(SessionError::EngineFailed)));
    assert!(f.session_dir().join("session.json").exists());
}
