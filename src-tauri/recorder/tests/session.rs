//! The session pipeline end to end through seams S2 (WAV sources) and S3
//! (scripted engine), on any OS.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use chrono::{DateTime, FixedOffset};
use notey_recorder::engine::{EngineError, ScriptedEngine, SpeechEngine, Transcription};
use notey_recorder::protocol::{Event, FinishStatus, NoticeCode, Stream};
use notey_recorder::session::{Session, SessionConfig, SessionError};
use notey_recorder::source::{AudioSource, Frames, SourceError, WavSource};
use notey_recorder::vad::{SpeechScorer, VadError};
use tempfile::TempDir;

const RATE: f64 = 16_000.0;
const FRAME: usize = 512;
const STARTED: &str = "2026-12-12T14:30:00+01:00";

fn started() -> DateTime<FixedOffset> {
    DateTime::parse_from_rfc3339(STARTED).expect("valid start")
}

/// Marks frames whose middle falls in a known span as speech, so chunk
/// boundaries do not depend on Silero.
struct SpanScorer {
    spans: Vec<(f64, f64)>,
    frames: usize,
}

impl SpeechScorer for SpanScorer {
    fn frame_samples(&self) -> usize {
        FRAME
    }

    fn score(&mut self, pcm: &[f32]) -> Result<Vec<f32>, VadError> {
        let n = pcm.len() / FRAME;
        let probs = (self.frames..self.frames + n)
            .map(|i| {
                let mid = (i * FRAME + FRAME / 2) as f64 / RATE;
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
            Ok::<_, VadError>(SpanScorer { spans, frames: 0 })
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
        let outcome = session.wait();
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

fn line_events(events: &[Event]) -> Vec<(Stream, DateTime<FixedOffset>, String)> {
    events
        .iter()
        .filter_map(|e| match e {
            Event::Line {
                stream, t0, text, ..
            } => Some((
                *stream,
                DateTime::parse_from_rfc3339(t0).expect("line t0 is RFC 3339"),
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

fn samples_since_start(t: DateTime<FixedOffset>) -> u64 {
    let ns = (t - started()).num_nanoseconds().expect("in range");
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
    assert!(contents.contains("status: done\n"));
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
    assert!(contents.contains("status: done\n") && contents.contains("ended: "));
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
    assert!(f.contents().contains("status: transcribing\n"));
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
        |_| {
            Ok::<_, VadError>(SpanScorer {
                spans: Vec::new(),
                frames: 0,
            })
        },
    );

    assert!(matches!(
        result,
        Err(SessionError::SpoolInTranscriptFolder { .. })
    ));
    assert!(!f.transcript().exists(), "no transcript is created");
    assert!(!f.dir.path().join("vault/transcripts/.sessions/s1").exists());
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
    assert!(f.contents().contains("status: transcribing\n"));
    let rest: Vec<_> = events.try_iter().collect();
    assert!(
        !rest
            .iter()
            .any(|e| matches!(e, Event::Error { code, .. } if code == "CAPTURE_FAILED")),
        "reported once"
    );
}
