//! The protocol loop in process, with a model load that never ends (the
//! native engine hung in Metal setup): its timeout runs on the loop's tick,
//! so a `stop` during the load stays bounded, and end of input gives up on
//! the load at once.

use std::fs;
use std::io::{BufReader, PipeWriter};
use std::path::Path;
use std::sync::mpsc::{self, Receiver};
use std::thread::JoinHandle;

use super::factory::{HUNG_LOADS, WavSources};
use super::*;
use crate::models::ModelEntry;

/// Generous: for waits that are not what a test measures.
const WAIT: Duration = Duration::from_secs(20);

/// Collects the loop's output and hands it on line by line.
struct Out(mpsc::Sender<Vec<u8>>);

impl Write for Out {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let _ = self.0.send(buf.to_vec());
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct Harness {
    dir: tempfile::TempDir,
    input: Option<PipeWriter>,
    output: Receiver<Vec<u8>>,
    pending: Vec<u8>,
    seen: Vec<Event>,
    run: Option<JoinHandle<i32>>,
}

impl Harness {
    /// A loop whose engine load hangs, over 60 s of paced test audio (so
    /// only `stop` or end of input ends the session).
    fn start(load_timeout: Duration) -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(dir.path().join("vault/transcripts")).expect("vault");
        fs::create_dir_all(dir.path().join("models")).expect("models");
        fs::write(dir.path().join("models/m.gguf"), b"abc").expect("model");
        let me = dir.path().join("me.wav");
        write_wav(&me, 60.0);
        let options = Options {
            sources: Box::new(WavSources { me, them: None }),
            engine: EngineMode::HangingLoad,
            vad: VadMode::Energy,
            models: ModelSource {
                catalog: Some(vec![ModelEntry {
                    id: "test-model",
                    name: "Test model",
                    repo: "acme/m",
                    revision: "r1",
                    file: "m.gguf",
                    bytes: 3,
                    sha256: "unused: the file is present",
                }]),
                base_url: None,
            },
            stdout_noise: false,
            load_timeout,
        };
        let (reader, writer) = io::pipe().expect("pipe");
        let (tx, output) = mpsc::channel();
        let run = thread::spawn(move || run(options, BufReader::new(reader), Out(tx)));
        let mut harness = Self {
            dir,
            input: Some(writer),
            output,
            pending: Vec::new(),
            seen: Vec::new(),
            run: Some(run),
        };
        assert!(matches!(harness.next(), Event::Hello { .. }));
        harness
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn send(&mut self, command: &Command) {
        let line = encode_line(command).expect("encode");
        let input = self.input.as_mut().expect("input open");
        input.write_all(line.as_bytes()).expect("write command");
    }

    fn next(&mut self) -> Event {
        let deadline = Instant::now() + WAIT;
        loop {
            if let Some(end) = self.pending.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = self.pending.drain(..=end).collect();
                let line = String::from_utf8(line).expect("utf8");
                let event: Event = decode_line(&line).expect("an event");
                self.seen.push(event.clone());
                return event;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            let bytes = self
                .output
                .recv_timeout(left)
                .unwrap_or_else(|e| panic!("no event within {WAIT:?} ({e}): {:?}", self.seen));
            self.pending.extend(bytes);
        }
    }

    fn until(&mut self, want: impl Fn(&Event) -> bool) -> Event {
        loop {
            let event = self.next();
            if want(&event) {
                return event;
            }
        }
    }

    /// Starts the session and waits until its engine load has begun (and
    /// hangs).
    fn start_session_and_wait_for_the_load(&mut self) {
        let start = Command::Start {
            session_id: "s1".to_owned(),
            transcript_path: self.path("vault/transcripts/t.md").display().to_string(),
            source: None,
            started_at: "2026-12-12T14:30:00+01:00".to_owned(),
            model: "test-model".to_owned(),
            models_dir: self.path("models").display().to_string(),
            sessions_dir: self.path("sessions").display().to_string(),
            vad_path: self.path("unused-vad.gguf").display().to_string(),
            echo_cancellation: false,
            exclude_pids: vec![],
        };
        self.send(&start);
        self.until(|e| *e == Event::Started);
        let model = self.path("models/m.gguf");
        let deadline = Instant::now() + WAIT;
        while !hung(&model) {
            assert!(Instant::now() < deadline, "the load never began");
            thread::sleep(Duration::from_millis(10));
        }
    }

    /// Waits for the loop to return; its exit code and how long it took.
    fn wait_exit(&mut self) -> (i32, Duration) {
        let begun = Instant::now();
        let run = self.run.take().expect("running");
        let deadline = begun + WAIT;
        while !run.is_finished() {
            assert!(
                Instant::now() < deadline,
                "the loop did not end: {:?}",
                self.seen
            );
            thread::sleep(Duration::from_millis(10));
        }
        let code = run.join().expect("the loop does not panic");
        // The rest of the output.
        while let Ok(bytes) = self.output.try_recv() {
            self.pending.extend(bytes);
        }
        while self.pending.contains(&b'\n') {
            self.next();
        }
        (code, begun.elapsed())
    }
}

fn hung(model: &Path) -> bool {
    HUNG_LOADS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .iter()
        .any(|p| p == model)
}

/// 16 kHz mono PCM16: a tone from 0.5 s to 2 s, then silence.
fn write_wav(path: &Path, seconds: f64) {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec).expect("wav");
    for i in 0..(seconds * 16_000.0) as usize {
        let t = i as f64 / 16_000.0;
        let s = if (0.5..2.0).contains(&t) {
            (8000.0 * (t * 440.0 * std::f64::consts::TAU).sin()) as i16
        } else {
            0
        };
        w.write_sample(s).expect("sample");
    }
    w.finalize().expect("finalize");
}

#[test]
fn a_stop_during_a_hung_load_ends_the_session_once_the_load_timed_out() {
    // Longer than the 2 s of audio the stop waits for below.
    let timeout = Duration::from_secs(4);
    let mut h = Harness::start(timeout);
    h.start_session_and_wait_for_the_load();
    // Stop once Me's speech (0.5–2 s) is captured: its level rose and fell
    // back. The stop cuts its chunk, which then waits for the hung load.
    let spoke = std::cell::Cell::new(false);
    h.until(|e| match e {
        Event::Level { me, .. } if *me > 0.0 => {
            spoke.set(true);
            false
        }
        Event::Level { .. } => spoke.get(),
        _ => false,
    });
    let before_stop = h.seen.len();
    assert!(
        !h.seen.iter().any(|e| matches!(e, Event::Notice { .. })),
        "the load has not timed out yet: {:?}",
        h.seen
    );

    h.send(&Command::Stop);
    let (code, took) = h.wait_exit();

    assert_eq!(code, 1, "{:?}", h.seen);
    assert!(
        took < timeout + Duration::from_secs(5),
        "stop took {took:?}"
    );
    let timed_out = h.seen[before_stop..].iter().any(|e| {
        matches!(e, Event::Notice { code: NoticeCode::EngineFailed, detail: Some(d) } if d.contains("timed out"))
    });
    assert!(timed_out, "{:?}", h.seen);
    assert!(
        matches!(h.seen.last(), Some(Event::Error { code, .. }) if code == "SESSION_FAILED"),
        "{:?}",
        h.seen
    );
    assert!(
        h.path("sessions/s1/session.json").exists(),
        "kept for recovery"
    );
}

#[test]
fn end_of_input_during_a_hung_load_gives_up_on_it_at_once() {
    // Far longer than the test: only giving up ends the wait.
    let mut h = Harness::start(Duration::from_secs(600));
    h.start_session_and_wait_for_the_load();

    h.input = None; // Notey is gone
    let (code, took) = h.wait_exit();

    assert_eq!(code, 1, "{:?}", h.seen);
    assert!(took < Duration::from_secs(10), "took {took:?}");
    assert!(
        !h.seen.iter().any(|e| matches!(e, Event::Notice { .. })),
        "given up on, not failed: {:?}",
        h.seen
    );
    assert!(h.path("sessions/s1/session.json").exists());
}
