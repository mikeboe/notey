//! System audio that is silent because of a missing permission (T4.3; SDD
//! "Error Handling › System audio silent"; PRD F7): a *Them* stream of exact
//! zeros while *Me* speaks is rebuilt once after 60 s, then reported once
//! with `SYSTEM_AUDIO_SILENT` after another 60 s, and *Me* goes on being
//! transcribed. Runs the whole session pipeline, as fast as the files can be
//! read: the rule counts stream time, not wall-clock time.

use std::fs;
use std::io;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use notey_recorder::engine::{EngineError, SpeechEngine, Transcription};
use notey_recorder::protocol::{Event, FinishStatus, NoticeCode, Stream};
use notey_recorder::session::{Session, SessionConfig, SessionError};
use notey_recorder::source::{
    AudioSource, FailedSource, Frames, Rebuilds, SourceError, WavSource, ZeroSource,
};
use notey_recorder::vad::{SpeechScorer, VadError};
use notey_recorder_protocol::time::OffsetTime;
use tempfile::TempDir;

const RATE: u64 = 16_000;
const FRAME: usize = 512;
const STARTED: &str = "2026-12-12T14:30:00+01:00";
/// Long enough for the rebuild (60 s) and the notice (120 s), with *Me*
/// lines after both.
const SECONDS: u64 = 150;

fn secs(s: u64) -> u64 {
    s * RATE
}

/// *Me* speaks 1–4 s of every 10 s.
fn me_spans() -> Vec<(f64, f64)> {
    (0..SECONDS / 10)
        .map(|k| (k as f64 * 10.0 + 1.0, k as f64 * 10.0 + 4.0))
        .collect()
}

/// Speech where the spans say, so the test does not depend on Silero; or a
/// VAD that fails on its first call.
struct SpanScorer {
    spans: Vec<(f64, f64)>,
    frames: usize,
    fails: bool,
}

impl SpeechScorer for SpanScorer {
    fn frame_samples(&self) -> usize {
        FRAME
    }

    fn score(&mut self, pcm: &[f32]) -> Result<Vec<f32>, VadError> {
        let n = pcm.len() / FRAME;
        if self.fails {
            return Err(VadError::ProbabilityCount {
                expected: n,
                got: 0,
            });
        }
        let probs = (self.frames..self.frames + n)
            .map(|i| {
                let mid = (i * FRAME + FRAME / 2) as f64 / RATE as f64;
                let speech = self.spans.iter().any(|&(a, b)| (a..b).contains(&mid));
                if speech { 0.9 } else { 0.0 }
            })
            .collect();
        self.frames += n;
        Ok(probs)
    }
}

/// Answers `line 1`, `line 2`, … forever.
struct CountingEngine(u64);

impl SpeechEngine for CountingEngine {
    fn transcribe(&mut self, _samples: &[f32]) -> Result<Transcription, EngineError> {
        self.0 += 1;
        Ok(Transcription {
            text: format!("line {}", self.0),
            language: None,
        })
    }
}

/// A PCM16 WAV of `SECONDS` with `sample(i)` at sample `i`.
fn write_wav(path: &Path, sample: impl Fn(u64) -> i16) {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec).expect("create wav");
    for i in 0..secs(SECONDS) {
        w.write_sample(sample(i)).expect("write wav");
    }
    w.finalize().expect("finalize wav");
}

/// A tone during `spans`, digital silence elsewhere.
fn tone(spans: &[(f64, f64)]) -> impl Fn(u64) -> i16 {
    let spans = spans.to_vec();
    move |i| {
        let t = i as f64 / RATE as f64;
        if spans.iter().any(|&(a, b)| (a..b).contains(&t)) {
            (3000.0 * (t * 440.0 * std::f64::consts::TAU).sin()) as i16
        } else {
            0
        }
    }
}

/// How far *Me*'s capture thread has processed its stream: a source is only
/// asked for more once the previous frames went through the chunker.
#[derive(Clone, Default)]
struct Progress(Arc<AtomicU64>);

/// Feeds *Me* and publishes its [`Progress`].
struct Leader {
    inner: WavSource,
    progress: Progress,
    delivered: u64,
}

impl AudioSource for Leader {
    fn stream(&self) -> Stream {
        Stream::Me
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        // Asked again: everything delivered before has been processed.
        self.progress.0.store(self.delivered, Ordering::SeqCst);
        let frames = self.inner.next_frames()?;
        match &frames {
            Some(f) => self.delivered = f.t0_samples + f.samples.len() as u64,
            None => self.progress.0.store(u64::MAX, Ordering::SeqCst),
        }
        Ok(frames)
    }
}

/// Holds *Them* back until *Me* has processed at least as far, so *Me*'s
/// speech is known when *Them*'s zeros are judged, as with two real-time
/// streams; counts rebuilds and forwards them.
struct Follower {
    inner: Box<dyn AudioSource>,
    progress: Progress,
    position: u64,
    rebuilds: Arc<AtomicUsize>,
}

impl AudioSource for Follower {
    fn stream(&self) -> Stream {
        Stream::Them
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        // The sources deliver 100 ms batches.
        let wanted = self.position + RATE / 10;
        while self.progress.0.load(Ordering::SeqCst) < wanted {
            thread::sleep(Duration::from_micros(100));
        }
        let frames = self.inner.next_frames()?;
        if let Some(f) = &frames {
            self.position = f.t0_samples + f.samples.len() as u64;
        }
        Ok(frames)
    }

    fn rebuild(&mut self) -> Result<(), SourceError> {
        self.rebuilds.fetch_add(1, Ordering::SeqCst);
        self.inner.rebuild()
    }
}

struct Run {
    outcome: Result<FinishStatus, SessionError>,
    events: Vec<Event>,
    rebuilds: usize,
}

impl Run {
    fn errors(&self, wanted: &str) -> usize {
        self.events
            .iter()
            .filter(|e| matches!(e, Event::Error { code, .. } if code == wanted))
            .count()
    }

    fn unavailable_notices(&self) -> usize {
        self.events
            .iter()
            .filter(|e| {
                matches!(
                    e,
                    Event::Notice {
                        code: NoticeCode::SystemAudioUnavailable,
                        ..
                    }
                )
            })
            .count()
    }

    fn silent_notices(&self) -> usize {
        self.events
            .iter()
            .filter(|e| {
                matches!(
                    e,
                    Event::Notice {
                        code: NoticeCode::SystemAudioSilent,
                        ..
                    }
                )
            })
            .count()
    }

    /// Start of each line of `stream`, in samples since the session start.
    fn lines(&self, stream: Stream) -> Vec<u64> {
        let started = OffsetTime::parse_rfc3339(STARTED).expect("start");
        self.events
            .iter()
            .filter_map(|e| match e {
                Event::Line { stream: s, t0, .. } if *s == stream => {
                    let t0 = OffsetTime::parse_rfc3339(t0).expect("line t0");
                    let ns = t0.duration_since(started).as_nanos();
                    Some(u64::try_from(ns).expect("after start") * RATE / 1_000_000_000)
                }
                _ => None,
            })
            .collect()
    }
}

/// How *Me*'s VAD behaves.
enum MeVad {
    /// Speech during these spans.
    Spans(Vec<(f64, f64)>),
    /// Fails on its first call (`VAD_FAILED`).
    Fails,
}

/// *Me* from `me` and `them`, held in lock step; `rebuilds` counts the
/// rebuilds of `them`.
fn pair(
    me: &Path,
    them: Box<dyn AudioSource>,
    rebuilds: &Arc<AtomicUsize>,
) -> Vec<Box<dyn AudioSource>> {
    let progress = Progress::default();
    vec![
        Box::new(Leader {
            inner: WavSource::open(me, Stream::Me).expect("open me"),
            progress: progress.clone(),
            delivered: 0,
        }),
        Box::new(Follower {
            inner: them,
            progress,
            position: 0,
            rebuilds: Arc::clone(rebuilds),
        }),
    ]
}

/// Runs a live session of `me` (speaking during `me_spans`) and `them` in
/// lock step until both end.
fn run(dir: &TempDir, me: &Path, me_spans: Vec<(f64, f64)>, them: Box<dyn AudioSource>) -> Run {
    let rebuilds = Arc::new(AtomicUsize::new(0));
    run_sources(
        dir,
        pair(me, them, &rebuilds),
        MeVad::Spans(me_spans),
        &rebuilds,
    )
}

/// Runs a live session of `sources` until all end.
fn run_sources(
    dir: &TempDir,
    sources: Vec<Box<dyn AudioSource>>,
    me_vad: MeVad,
    rebuilds: &Arc<AtomicUsize>,
) -> Run {
    fs::create_dir_all(dir.path().join("vault/transcripts")).expect("vault");
    let config = SessionConfig {
        id: "s1".to_owned(),
        transcript_path: dir.path().join("vault/transcripts/t.md"),
        source: None,
        started_at: OffsetTime::parse_rfc3339(STARTED).expect("start"),
        model: "cohere-transcribe-2.0".to_owned(),
        echo_cancellation: true,
        sessions_dir: dir.path().join("app/sessions"),
    };
    let (session, events) = Session::start(
        config,
        sources,
        Box::new(CountingEngine(0)),
        move |stream| {
            let (spans, fails) = match (stream, &me_vad) {
                (Stream::Me, MeVad::Spans(spans)) => (spans.clone(), false),
                (Stream::Me, MeVad::Fails) => (Vec::new(), true),
                (Stream::Them, _) => (Vec::new(), false),
            };
            Ok::<_, VadError>(SpanScorer {
                spans,
                frames: 0,
                fails,
            })
        },
    )
    .expect("start");
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(session.wait());
    });
    let outcome = rx
        .recv_timeout(Duration::from_secs(60))
        .expect("session did not end within 60 s");
    Run {
        outcome,
        events: events.try_iter().collect(),
        rebuilds: rebuilds.load(Ordering::SeqCst),
    }
}

#[test]
fn exact_zeros_while_me_speaks_rebuild_once_then_notice_once_and_me_goes_on() {
    let dir = tempfile::tempdir().expect("temp dir");
    let me = dir.path().join("me.wav");
    write_wav(&me, tone(&me_spans()));
    let them = ZeroSource::new(Stream::Them, secs(SECONDS));
    let rebuilt_at = them.rebuilds();

    let run = run(&dir, &me, me_spans(), Box::new(them));

    assert_eq!(run.outcome.as_ref().ok(), Some(&FinishStatus::Done));
    assert_eq!(run.rebuilds, 1);
    assert_eq!(
        rebuilt_at.positions(),
        vec![secs(60)],
        "after 60 s of zeros"
    );
    assert_eq!(run.silent_notices(), 1);
    // The notice is not fatal: Me is transcribed to the end, Them has
    // nothing to say.
    let me_lines = run.lines(Stream::Me);
    assert_eq!(me_lines.len(), me_spans().len(), "{me_lines:?}");
    assert!(me_lines.iter().any(|&t0| t0 > secs(130)), "{me_lines:?}");
    assert!(run.lines(Stream::Them).is_empty());
    let notice = run
        .events
        .iter()
        .position(|e| matches!(e, Event::Notice { .. }))
        .expect("notice");
    assert!(
        run.events[notice..]
            .iter()
            .any(|e| matches!(e, Event::Line { .. })),
        "lines keep coming after the notice"
    );
}

#[test]
fn exact_zeros_while_me_is_silent_are_left_alone() {
    let dir = tempfile::tempdir().expect("temp dir");
    let me = dir.path().join("me.wav");
    write_wav(&me, |_| 0);
    let them = ZeroSource::new(Stream::Them, secs(SECONDS));
    let rebuilt_at = them.rebuilds();

    let run = run(&dir, &me, Vec::new(), Box::new(them));

    assert_eq!(run.outcome.as_ref().ok(), Some(&FinishStatus::Done));
    assert_eq!(run.rebuilds, 0);
    assert!(rebuilt_at.positions().is_empty());
    assert_eq!(run.silent_notices(), 0);
}

#[test]
fn quiet_but_nonzero_system_audio_is_not_silent() {
    let dir = tempfile::tempdir().expect("temp dir");
    let me = dir.path().join("me.wav");
    write_wav(&me, tone(&me_spans()));
    let them = dir.path().join("them.wav");
    // One PCM16 step of noise: inaudible, but not digital silence.
    write_wav(&them, |i| if i % 3 == 0 { 1 } else { 0 });

    let run = run(
        &dir,
        &me,
        me_spans(),
        Box::new(WavSource::open(&them, Stream::Them).expect("open them")),
    );

    assert_eq!(run.outcome.as_ref().ok(), Some(&FinishStatus::Done));
    assert_eq!(run.rebuilds, 0);
    assert_eq!(run.silent_notices(), 0);
    assert_eq!(run.lines(Stream::Me).len(), me_spans().len());
}

/// One empty frame far ahead, once *Me* has been processed past it: an idle
/// tap reporting a long stretch of time at once. Records rebuild positions.
struct LateEmptyFrame {
    at: u64,
    progress: Progress,
    sent: bool,
    rebuilds: Rebuilds,
}

impl AudioSource for LateEmptyFrame {
    fn stream(&self) -> Stream {
        Stream::Them
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        if std::mem::replace(&mut self.sent, true) {
            return Ok(None);
        }
        while self.progress.0.load(Ordering::SeqCst) < self.at {
            thread::sleep(Duration::from_micros(100));
        }
        Ok(Some(Frames {
            t0_samples: self.at,
            samples: Vec::new(),
        }))
    }

    fn rebuild(&mut self) -> Result<(), SourceError> {
        self.rebuilds.record(self.at);
        Ok(())
    }
}

#[test]
fn a_gap_longer_than_two_minutes_rebuilds_once_and_does_not_notice_before_the_rebuild() {
    let dir = tempfile::tempdir().expect("temp dir");
    let me = dir.path().join("me.wav");
    let spans = vec![(124.0, 126.0)];
    write_wav(&me, tone(&spans));
    let rebuilds = Arc::new(AtomicUsize::new(0));
    let progress = Progress::default();
    let rebuilt_at = Rebuilds::default();
    let them = LateEmptyFrame {
        at: secs(130),
        progress: progress.clone(),
        sent: false,
        rebuilds: rebuilt_at.clone(),
    };
    let sources: Vec<Box<dyn AudioSource>> = vec![
        Box::new(Leader {
            inner: WavSource::open(&me, Stream::Me).expect("open me"),
            progress: progress.clone(),
            delivered: 0,
        }),
        Box::new(Follower {
            inner: Box::new(them),
            progress,
            position: 0,
            rebuilds: Arc::clone(&rebuilds),
        }),
    ];

    let run = run_sources(&dir, sources, MeVad::Spans(spans), &rebuilds);

    assert_eq!(run.outcome.as_ref().ok(), Some(&FinishStatus::Done));
    assert_eq!(run.rebuilds, 1);
    assert_eq!(rebuilt_at.positions(), vec![secs(130)]);
    assert_eq!(
        run.silent_notices(),
        0,
        "the rebuilt source gets its own 60 s first"
    );
}

/// Zeros whose rebuild fails, as when the tap cannot be recreated.
struct BrokenRebuild(ZeroSource);

impl AudioSource for BrokenRebuild {
    fn stream(&self) -> Stream {
        self.0.stream()
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        self.0.next_frames()
    }

    fn rebuild(&mut self) -> Result<(), SourceError> {
        Err(SourceError::Unavailable(io::Error::other(
            "the tap could not be recreated",
        )))
    }
}

#[test]
fn a_failed_rebuild_ends_them_as_source_failed_and_me_goes_on() {
    let dir = tempfile::tempdir().expect("temp dir");
    let me = dir.path().join("me.wav");
    write_wav(&me, tone(&me_spans()));
    let them = BrokenRebuild(ZeroSource::new(Stream::Them, secs(SECONDS)));

    let run = run(&dir, &me, me_spans(), Box::new(them));

    assert_eq!(run.outcome.as_ref().ok(), Some(&FinishStatus::Done));
    assert_eq!(run.rebuilds, 1);
    assert_eq!(run.errors("SOURCE_FAILED"), 1, "{:?}", run.events);
    // The user is told (bar notice), not just the log.
    assert_eq!(run.unavailable_notices(), 1, "{:?}", run.events);
    assert_eq!(run.silent_notices(), 0);
    let me_lines = run.lines(Stream::Me);
    assert_eq!(me_lines.len(), me_spans().len(), "{me_lines:?}");
    assert!(me_lines.iter().any(|&t0| t0 > secs(130)), "{me_lines:?}");
}

#[test]
fn a_them_source_that_could_not_start_ends_as_source_failed_and_me_goes_on() {
    // The process tap failed to come up (at start, or after the start gave
    // up waiting for it): the factory hands the session a Them source that
    // fails on its first call.
    let dir = tempfile::tempdir().expect("temp dir");
    let me = dir.path().join("me.wav");
    write_wav(&me, tone(&me_spans()));
    let them = FailedSource::new(
        Stream::Them,
        SourceError::Unavailable(io::Error::other("creating the process tap failed")),
    );

    let run = run(&dir, &me, me_spans(), Box::new(them));

    assert_eq!(run.outcome.as_ref().ok(), Some(&FinishStatus::Done));
    assert_eq!(run.errors("SOURCE_FAILED"), 1, "{:?}", run.events);
    assert_eq!(run.unavailable_notices(), 1, "{:?}", run.events);
    assert_eq!(run.silent_notices(), 0);
    assert_eq!(run.lines(Stream::Me).len(), me_spans().len());
    assert!(run.lines(Stream::Them).is_empty());
}

#[test]
fn a_failing_me_source_is_not_reported_as_missing_system_audio() {
    // Me failing keeps its behaviour: SOURCE_FAILED in the log only.
    let dir = tempfile::tempdir().expect("temp dir");
    let rebuilds = Arc::new(AtomicUsize::new(0));
    let me = FailedSource::new(
        Stream::Me,
        SourceError::Unavailable(io::Error::other("the microphone is gone")),
    );
    let them = ZeroSource::new(Stream::Them, secs(5));
    let sources: Vec<Box<dyn AudioSource>> = vec![Box::new(me), Box::new(them)];

    let run = run_sources(&dir, sources, MeVad::Spans(vec![]), &rebuilds);

    assert_eq!(run.errors("SOURCE_FAILED"), 1, "{:?}", run.events);
    assert_eq!(run.unavailable_notices(), 0, "{:?}", run.events);
}

#[test]
fn a_them_only_session_is_not_judged() {
    let dir = tempfile::tempdir().expect("temp dir");
    let them = ZeroSource::new(Stream::Them, secs(SECONDS));
    let rebuilt_at = them.rebuilds();
    let rebuilds = Arc::new(AtomicUsize::new(0));
    // No Me to wait for.
    let sources: Vec<Box<dyn AudioSource>> = vec![Box::new(Follower {
        inner: Box::new(them),
        progress: Progress(Arc::new(AtomicU64::new(u64::MAX))),
        position: 0,
        rebuilds: Arc::clone(&rebuilds),
    })];

    let run = run_sources(&dir, sources, MeVad::Spans(Vec::new()), &rebuilds);

    assert_eq!(run.outcome.as_ref().ok(), Some(&FinishStatus::Done));
    assert_eq!(run.rebuilds, 0);
    assert!(rebuilt_at.positions().is_empty());
    assert_eq!(run.silent_notices(), 0);
}

#[test]
fn a_me_stream_whose_vad_failed_counts_as_speaking() {
    let dir = tempfile::tempdir().expect("temp dir");
    let me = dir.path().join("me.wav");
    // Digital silence: only the failed VAD makes Me count as speaking.
    write_wav(&me, |_| 0);
    let them = ZeroSource::new(Stream::Them, secs(SECONDS));
    let rebuilt_at = them.rebuilds();
    let rebuilds = Arc::new(AtomicUsize::new(0));

    let run = run_sources(
        &dir,
        pair(&me, Box::new(them), &rebuilds),
        MeVad::Fails,
        &rebuilds,
    );

    assert_eq!(run.outcome.as_ref().ok(), Some(&FinishStatus::Done));
    assert_eq!(run.errors("VAD_FAILED"), 1);
    assert_eq!(rebuilt_at.positions(), vec![secs(60)]);
    assert_eq!(run.silent_notices(), 1);
}
