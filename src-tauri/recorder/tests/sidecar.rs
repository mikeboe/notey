//! The `notey-recorder` binary over its protocol (seam S1): commands on
//! stdin, events on stdout, with the hidden test seams (WAV sources, energy
//! VAD, scripted engine, fake model server). Every read has a timeout.

use std::cell::Cell;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use notey_recorder::protocol::{
    self, Event, FinishStatus, NoticeCode, PROTOCOL_VERSION, Phase, Stream, decode_line,
    encode_line,
};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

const RATE: f64 = 16_000.0;
const STARTED: &str = "2026-12-12T14:30:00+01:00";
const TIMEOUT: Duration = Duration::from_secs(30);

/// A 16 kHz mono WAV of `seconds`, a tone during `spans`, else silence.
fn write_wav(path: &Path, seconds: f64, spans: &[(f64, f64)]) {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec).expect("create wav");
    for i in 0..(seconds * RATE) as usize {
        let t = i as f64 / RATE;
        let speech = spans.iter().any(|&(a, b)| (a..b).contains(&t));
        let s = if speech {
            (3000.0 * (t * 440.0 * std::f64::consts::TAU).sin()) as i16
        } else {
            0
        };
        w.write_sample(s).expect("write wav");
    }
    w.finalize().expect("finalize wav");
}

struct Fixture {
    dir: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("temp dir");
        fs::create_dir_all(dir.path().join("vault/transcripts")).expect("vault");
        Self { dir }
    }

    fn path(&self, rel: &str) -> PathBuf {
        self.dir.path().join(rel)
    }

    fn transcript(&self) -> PathBuf {
        self.path("vault/transcripts/t.md")
    }

    fn sessions_dir(&self) -> PathBuf {
        self.path("app/sessions")
    }

    /// Me speaks at 0.5–2 s and 5–6.5 s, Them at 2.5–3.5 s, 7 s each:
    /// three chunks, Me / Them / Me in start order.
    fn three_chunk_sources(&self) -> String {
        write_wav(&self.path("me.wav"), 7.0, &[(0.5, 2.0), (5.0, 6.5)]);
        write_wav(&self.path("them.wav"), 7.0, &[(2.5, 3.5)]);
        format!(
            "{},{}",
            self.path("me.wav").display(),
            self.path("them.wav").display()
        )
    }

    fn script(&self, texts: &[&str]) -> String {
        let path = self.path("script.txt");
        fs::write(&path, texts.join("\n")).expect("script");
        format!("scripted:{}", path.display())
    }

    fn start(&self, id: &str, transcript: &Path, model: &str) -> protocol::Command {
        protocol::Command::Start {
            session_id: id.to_owned(),
            transcript_path: transcript.display().to_string(),
            source: Some("../meetings/weekly.md".to_owned()),
            started_at: STARTED.to_owned(),
            model: model.to_owned(),
            models_dir: self.path("models").display().to_string(),
            sessions_dir: self.sessions_dir().display().to_string(),
            vad_path: self.path("unused-vad.gguf").display().to_string(),
            echo_cancellation: true,
            exclude_pids: vec![1],
        }
    }

    fn body(&self) -> String {
        let contents = fs::read_to_string(self.transcript()).expect("transcript");
        let rest = contents.strip_prefix("---\n").expect("frontmatter");
        let end = rest.find("\n---\n").expect("frontmatter end");
        let body = &rest[end + "\n---\n".len()..];
        body.strip_prefix('\n').unwrap_or(body).to_owned()
    }

    fn contents(&self) -> String {
        fs::read_to_string(self.transcript()).expect("transcript")
    }
}

/// The running binary: stdout lines must all be protocol events.
struct Recorder {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<String>,
    stderr: Arc<Mutex<String>>,
    seen: Vec<Event>,
}

impl Recorder {
    fn spawn(args: &[&str]) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_notey-recorder"))
            .args(args)
            // The default level (info), whatever the test runner's is.
            .env_remove("RUST_LOG")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn recorder");
        let stdout = child.stdout.take().expect("stdout");
        let (tx, lines) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { return };
                if tx.send(line).is_err() {
                    return;
                }
            }
        });
        let mut err = child.stderr.take().expect("stderr");
        let stderr = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&stderr);
        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = err.read(&mut buf) {
                if n == 0 {
                    return;
                }
                sink.lock()
                    .expect("lock")
                    .push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        });
        let stdin = child.stdin.take();
        Self {
            child,
            stdin,
            lines,
            stderr,
            seen: Vec::new(),
        }
    }

    fn send_raw(&mut self, line: &str) {
        let stdin = self.stdin.as_mut().expect("stdin open");
        stdin.write_all(line.as_bytes()).expect("write command");
        stdin.flush().expect("flush command");
    }

    fn send(&mut self, command: &protocol::Command) {
        self.send_raw(&encode_line(command).expect("encode"));
    }

    fn close_stdin(&mut self) {
        self.stdin = None;
    }

    /// The next event; panics on a non-protocol line or after `TIMEOUT`.
    fn next(&mut self) -> Event {
        let line = self.lines.recv_timeout(TIMEOUT).unwrap_or_else(|e| {
            panic!(
                "no event within {TIMEOUT:?} ({e}); seen {:?}; stderr:\n{}",
                self.seen,
                self.stderr()
            )
        });
        let event: Event = decode_line(&line)
            .unwrap_or_else(|e| panic!("stdout line is not an event ({e}): {line:?}"));
        self.seen.push(event.clone());
        event
    }

    /// Events up to and including the first matching `want` (levels and
    /// download progress included).
    fn until(&mut self, want: impl Fn(&Event) -> bool) -> Vec<Event> {
        let mut events = Vec::new();
        loop {
            let event = self.next();
            let done = want(&event);
            events.push(event);
            if done {
                return events;
            }
        }
    }

    fn wait_exit(&mut self) -> i32 {
        let deadline = Instant::now() + TIMEOUT;
        loop {
            if let Some(status) = self.child.try_wait().expect("try_wait") {
                return status.code().expect("exit code");
            }
            assert!(Instant::now() < deadline, "recorder did not exit");
            thread::sleep(Duration::from_millis(20));
        }
    }

    /// Every remaining event once the process has exited.
    fn rest(&mut self) -> Vec<Event> {
        let mut events = Vec::new();
        while let Ok(line) = self.lines.recv_timeout(Duration::from_secs(2)) {
            events.push(decode_line(&line).expect("event"));
        }
        events
    }

    fn stderr(&self) -> String {
        self.stderr.lock().expect("lock").clone()
    }

    fn kill(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn is_hello(e: &Event) -> bool {
    matches!(e, Event::Hello { .. })
}

fn is_finished(e: &Event) -> bool {
    matches!(e, Event::Finished { .. })
}

fn texts(events: &[Event]) -> Vec<(Stream, String)> {
    events
        .iter()
        .filter_map(|e| match e {
            Event::Line { stream, text, .. } => Some((*stream, text.clone())),
            _ => None,
        })
        .collect()
}

fn phase_of(e: &Event) -> Option<Phase> {
    match e {
        Event::Phase { phase, .. } => Some(*phase),
        _ => None,
    }
}

fn backlog_of(e: &Event) -> f64 {
    match e {
        Event::Phase {
            backlog_seconds, ..
        } => *backlog_seconds,
        other => panic!("not a phase event: {other:?}"),
    }
}

/// Asks for `status` until the phase it reports satisfies `want`, polling
/// instead of sleeping a guessed time; fails after [`TIMEOUT`]. Returns
/// every event seen, the matching phase last.
fn status_until(rec: &mut Recorder, want: impl Fn(&Event) -> bool) -> Vec<Event> {
    let deadline = Instant::now() + TIMEOUT;
    let mut events = Vec::new();
    loop {
        rec.send(&protocol::Command::Status);
        let answer = rec.until(|e| phase_of(e).is_some());
        let done = answer.last().is_some_and(&want);
        events.extend(answer);
        if done {
            return events;
        }
        assert!(
            Instant::now() < deadline,
            "status never matched within {TIMEOUT:?}: {events:?}"
        );
        thread::sleep(Duration::from_millis(50));
    }
}

fn error_code(e: &Event) -> Option<&str> {
    match e {
        Event::Error { code, .. } => Some(code),
        _ => None,
    }
}

/// The session flags of the tests: energy VAD, WAV sources, `engine`.
fn session_args<'a>(sources: &'a str, engine: &'a str) -> Vec<&'a str> {
    vec![
        "--test-vad",
        "energy",
        "--test-sources",
        sources,
        "--test-engine",
        engine,
    ]
}

#[test]
fn hello_comes_first_with_the_protocol_version() {
    let mut rec = Recorder::spawn(&[]);
    match rec.next() {
        Event::Hello { protocol, version } => {
            assert_eq!(protocol, PROTOCOL_VERSION);
            assert_eq!(version, env!("CARGO_PKG_VERSION"));
        }
        other => panic!("first event {other:?}"),
    }
    rec.close_stdin();
    assert_eq!(rec.wait_exit(), 0, "end of input without a session exits");
}

#[test]
fn a_session_runs_through_the_protocol_to_finished() {
    let f = Fixture::new();
    let sources = f.three_chunk_sources();
    let engine = f.script(&["first", "second", "third"]);
    let mut rec = Recorder::spawn(&session_args(&sources, &engine));
    assert!(is_hello(&rec.next()));

    rec.send(&f.start("s1", &f.transcript(), "cohere-transcribe-2.0"));
    // Right behind `start`: its answer never comes before `started`.
    rec.send(&protocol::Command::Status);
    assert_eq!(rec.next(), Event::Started);
    assert_eq!(phase_of(&rec.next()), Some(Phase::Transcribing));
    let events = rec.until(is_finished);

    assert_eq!(rec.wait_exit(), 0);
    assert_eq!(
        events.last(),
        Some(&Event::Finished {
            status: FinishStatus::Done
        })
    );
    assert_eq!(
        texts(&events),
        vec![
            (Stream::Me, "first".to_owned()),
            (Stream::Them, "second".to_owned()),
            (Stream::Me, "third".to_owned()),
        ]
    );
    assert!(events.iter().any(|e| phase_of(e) == Some(Phase::Finishing)));
    assert!(
        events
            .iter()
            .any(|e| matches!(e, Event::Level { me, .. } if *me > 0.0)),
        "levels are reported: {events:?}"
    );
    assert_eq!(
        f.body(),
        "**[14:30:00] Me:** first\n\n\
         **[14:30:02] Them:** second\n\n\
         **[14:30:04] Me:** third\n"
    );
    assert!(f.contents().contains("transcription: done\n"));
    assert!(!f.sessions_dir().join("s1").exists(), "session dir removed");
    let log = rec.stderr();
    assert!(!log.contains("first"), "no transcript text in the log");
    // The line latency metric: one info entry per written line, no text.
    let latencies: Vec<&str> = log
        .lines()
        .filter(|l| l.contains("line written:"))
        .collect();
    assert_eq!(latencies.len(), 3, "{log}");
    for (entry, (stream, t0)) in latencies.iter().zip([
        ("me", "2026-12-12T14:30:00"),
        ("them", "2026-12-12T14:30:02"),
        ("me", "2026-12-12T14:30:04"),
    ]) {
        assert!(entry.contains("INFO"), "{entry}");
        assert!(
            entry.contains(&format!("stream {stream}, t0 {t0}")),
            "{entry}"
        );
        assert!(
            entry.contains("ms after the chunk's audio ended"),
            "{entry}"
        );
    }
}

/// A model server that answers 503 until `ok` is set, then the content.
struct ModelServer {
    url: String,
    ok: Arc<AtomicBool>,
}

impl ModelServer {
    fn start(content: Vec<u8>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let url = format!("http://{}", listener.local_addr().expect("addr"));
        let ok = Arc::new(AtomicBool::new(false));
        let serving = Arc::clone(&ok);
        thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(mut conn) = conn else { return };
                let mut reader = BufReader::new(conn.try_clone().expect("clone"));
                let mut line = String::new();
                while reader.read_line(&mut line).unwrap_or(0) > 0 && line != "\r\n" {
                    line.clear();
                }
                let _ = if serving.load(Ordering::SeqCst) {
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        content.len()
                    );
                    conn.write_all(head.as_bytes())
                        .and_then(|()| conn.write_all(&content))
                } else {
                    conn.write_all(
                        b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                };
            }
        });
        Self { url, ok }
    }
}

#[test]
fn a_failed_download_keeps_capturing_and_retry_transcribes_the_backlog_in_order() {
    let f = Fixture::new();
    let content: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
    let sha = Sha256::digest(&content)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let catalog = f.path("catalog.json");
    fs::write(
        &catalog,
        format!(
            r#"[{{"id":"test-model","repo":"acme/m","revision":"r1","file":"m.gguf","bytes":{},"sha256":"{sha}"}}]"#,
            content.len()
        ),
    )
    .expect("catalog");
    let server = ModelServer::start(content.clone());
    let sources = f.three_chunk_sources();
    let engine = f.script(&["first", "second", "third"]);
    let catalog = catalog.display().to_string();
    let mut args = session_args(&sources, &engine);
    args.extend([
        "--test-model-catalog",
        &catalog,
        "--test-model-base-url",
        &server.url,
        "--test-stdout-noise",
    ]);
    let mut rec = Recorder::spawn(&args);
    assert!(is_hello(&rec.next()));

    rec.send(&f.start("s1", &f.transcript(), "test-model"));
    assert_eq!(rec.next(), Event::Started);
    assert_eq!(phase_of(&rec.next()), Some(Phase::Downloading));
    let failed = rec.until(|e| matches!(e, Event::Notice { .. }));
    assert!(matches!(
        failed.last(),
        Some(Event::Notice {
            code: NoticeCode::DownloadFailed,
            ..
        })
    ));
    // Capture goes on, nothing is transcribed: the backlog grows (Me's
    // first chunk, 0.1 s on, is queued).
    let gated = status_until(&mut rec, |e| backlog_of(e) >= 1.5);
    assert!(texts(&gated).is_empty(), "{gated:?}");
    assert!(
        !gated.iter().any(|e| matches!(e, Event::Notice { .. })),
        "no ENGINE_FAILED while the model is missing: {gated:?}"
    );
    let status = gated.last().expect("phase");
    assert_eq!(phase_of(status), Some(Phase::Downloading));

    server.ok.store(true, Ordering::SeqCst);
    rec.send(&protocol::Command::Retry);
    let mut events = rec.until(|e| matches!(e, Event::Line { text, .. } if text == "second"));
    // The backlog is transcribed: back to (nearly) nothing.
    events.extend(status_until(&mut rec, |e| backlog_of(e) < 1.0));
    events.extend(rec.until(is_finished));

    assert_eq!(rec.wait_exit(), 0);
    assert_eq!(
        events.last(),
        Some(&Event::Finished {
            status: FinishStatus::Done
        })
    );
    assert!(events.contains(&Event::Download {
        received: content.len() as u64,
        total: content.len() as u64
    }));
    assert_eq!(
        texts(&events),
        vec![
            (Stream::Me, "first".to_owned()),
            (Stream::Them, "second".to_owned()),
            (Stream::Me, "third".to_owned()),
        ]
    );
    assert_eq!(fs::read(f.path("models/m.gguf")).expect("model"), content);
    assert!(!f.sessions_dir().join("s1").exists());
    // Garbage on fd 1 (at startup and before the engine opened) went to
    // stderr; every stdout line parsed as an event (`next` checks).
    assert_eq!(
        rec.stderr().matches("ggml_noise").count(),
        2,
        "{}",
        rec.stderr()
    );
}

#[test]
fn bad_commands_get_errors_and_the_process_goes_on() {
    let f = Fixture::new();
    let sources = f.three_chunk_sources();
    let mut rec = Recorder::spawn(&session_args(&sources, "scripted"));
    assert!(is_hello(&rec.next()));

    rec.send_raw("this is not json\n");
    assert_eq!(error_code(&rec.next()), Some("INVALID_COMMAND"));
    rec.send_raw("{\"cmd\":\"fly\"}\n");
    assert_eq!(error_code(&rec.next()), Some("INVALID_COMMAND"));
    rec.send(&protocol::Command::Status);
    assert_eq!(error_code(&rec.next()), Some("NO_SESSION"));
    rec.send(&protocol::Command::Retry);
    assert_eq!(error_code(&rec.next()), Some("NOTHING_TO_RETRY"));

    rec.send(&f.start("s1", &f.transcript(), "cohere-transcribe-2.0"));
    rec.until(|e| *e == Event::Started);
    rec.send(&f.start("s2", &f.transcript(), "cohere-transcribe-2.0"));
    let refused = rec.until(|e| error_code(e).is_some());
    match refused.last() {
        Some(Event::Error { code, detail }) => {
            assert_eq!(code, "ALREADY_RUNNING");
            assert_eq!(
                detail.as_deref(),
                Some(&*f.transcript().display().to_string())
            );
        }
        other => panic!("{other:?}"),
    }
    rec.send(&protocol::Command::Status);
    rec.until(|e| phase_of(e).is_some());

    rec.send(&protocol::Command::Stop);
    let events = rec.until(is_finished);
    assert!(events.iter().any(|e| phase_of(e) == Some(Phase::Finishing)));
    assert_eq!(rec.wait_exit(), 0);
    assert!(!f.sessions_dir().join("s2").exists());
}

#[test]
fn end_of_input_stops_the_session_and_finishes_it() {
    let f = Fixture::new();
    let sources = f.three_chunk_sources();
    let mut rec = Recorder::spawn(&session_args(&sources, "scripted"));
    assert!(is_hello(&rec.next()));
    rec.send(&f.start("s1", &f.transcript(), "cohere-transcribe-2.0"));
    rec.until(|e| *e == Event::Started);

    rec.close_stdin();
    let events = rec.until(is_finished);

    assert_eq!(
        events.last(),
        Some(&Event::Finished {
            status: FinishStatus::Done
        })
    );
    assert_eq!(rec.wait_exit(), 0);
    assert!(f.contents().contains("transcription: done\n"));
    assert!(!f.sessions_dir().join("s1").exists());
}

/// Starts session `id` and kills the recorder after its first line, as a
/// crash would: the session directory stays behind.
fn crash_a_session(f: &Fixture, id: &str, sources: &str) {
    let mut rec = Recorder::spawn(&session_args(sources, "scripted"));
    assert!(is_hello(&rec.next()));
    rec.send(&f.start(id, &f.transcript(), "cohere-transcribe-2.0"));
    rec.until(|e| matches!(e, Event::Line { .. }));
    rec.kill();
    assert!(f.sessions_dir().join(id).join("session.json").exists());
}

#[test]
fn recover_and_discard_work_through_the_protocol() {
    let f = Fixture::new();
    let sources = f.three_chunk_sources();
    crash_a_session(&f, "s1", &sources);
    let before = f.body();
    assert_eq!(before, "**[14:30:00] Me:** chunk 1\n");

    let mut rec = Recorder::spawn(&["--test-vad", "energy", "--test-engine", "scripted"]);
    assert!(is_hello(&rec.next()));
    rec.send(&protocol::Command::Recover {
        session_id: "s1".to_owned(),
        sessions_dir: f.sessions_dir().display().to_string(),
        models_dir: f.path("models").display().to_string(),
        vad_path: f.path("unused-vad.gguf").display().to_string(),
    });
    let events = rec.until(is_finished);
    assert_eq!(rec.wait_exit(), 0);
    assert_eq!(events.first(), Some(&Event::Started));
    assert_eq!(
        events.last(),
        Some(&Event::Finished {
            status: FinishStatus::Recovered
        })
    );
    // The rest of the spooled audio, after the crash's lines.
    // The crash came before Them's chunk closed (5.5 s); Me's spool ends
    // before its second speech.
    assert_eq!(texts(&events), vec![(Stream::Them, "chunk 1".to_owned())]);
    assert!(f.contents().contains("transcription: recovered\n"));
    assert!(!f.sessions_dir().join("s1").exists());

    // Discard: a second crashed session goes away, the transcript stays.
    fs::remove_file(f.transcript()).expect("fresh transcript");
    crash_a_session(&f, "s2", &sources);
    let transcript = f.contents();
    let mut rec = Recorder::spawn(&[]);
    assert!(is_hello(&rec.next()));
    rec.send(&protocol::Command::Discard {
        session_id: "s2".to_owned(),
        sessions_dir: f.sessions_dir().display().to_string(),
    });
    assert_eq!(rec.wait_exit(), 0);
    assert_eq!(rec.rest(), vec![]);
    assert!(!f.sessions_dir().join("s2").exists());
    assert_eq!(f.contents(), transcript);

    // Discarding what is not there fails and exits.
    let mut rec = Recorder::spawn(&[]);
    assert!(is_hello(&rec.next()));
    rec.send(&protocol::Command::Discard {
        session_id: "s2".to_owned(),
        sessions_dir: f.sessions_dir().display().to_string(),
    });
    assert_eq!(error_code(&rec.next()), Some("DISCARD_FAILED"));
    assert_eq!(rec.wait_exit(), 1);
}

/// Sends `start` to a fresh recorder; returns the answer and the exit code.
fn start_once(args: &[&str], command: &protocol::Command) -> (Event, i32) {
    let mut rec = Recorder::spawn(args);
    assert!(is_hello(&rec.next()));
    rec.send(command);
    let answer = rec.next();
    (answer, rec.wait_exit())
}

#[test]
fn a_transcript_outside_a_transcripts_folder_is_refused() {
    let f = Fixture::new();
    let sources = f.three_chunk_sources();
    let args = session_args(&sources, "scripted");
    fs::create_dir_all(f.path("vault/notes")).expect("notes");

    for bad in [
        f.path("vault/notes/t.md"),
        PathBuf::from("transcripts/t.md"),
    ] {
        let (answer, code) = start_once(&args, &f.start("s1", &bad, "cohere-transcribe-2.0"));
        assert_eq!(error_code(&answer), Some("INVALID_TRANSCRIPT_PATH"));
        assert_eq!(code, 1, "a failed start ends the process");
        assert!(!bad.exists());
    }
    assert!(!f.sessions_dir().join("s1").exists());
}

#[test]
fn zeros_as_test_system_audio_transcribe_me_only() {
    let f = Fixture::new();
    write_wav(&f.path("me.wav"), 3.0, &[(0.5, 2.0)]);
    let sources = format!("{},@zeros", f.path("me.wav").display());
    let engine = f.script(&["hello"]);
    let mut rec = Recorder::spawn(&session_args(&sources, &engine));
    assert!(is_hello(&rec.next()));

    rec.send(&f.start("s1", &f.transcript(), "cohere-transcribe-2.0"));
    assert_eq!(rec.next(), Event::Started);
    let events = rec.until(is_finished);

    assert_eq!(rec.wait_exit(), 0);
    assert_eq!(texts(&events), vec![(Stream::Me, "hello".to_owned())]);
    assert!(
        events
            .iter()
            .filter_map(|e| match e {
                Event::Level { them, .. } => Some(*them),
                _ => None,
            })
            .all(|them| them == 0.0),
        "Them is digital silence: {events:?}"
    );
    // 3 s is far from the minute the system-audio rule needs.
    assert!(!events.iter().any(|e| matches!(e, Event::Notice { .. })));
    assert!(f.body().ends_with("Me:** hello\n"), "{}", f.body());
}

// On macOS the sidecar has real capture (and would open the mic and a
// process tap); there it is covered by the manual checklist instead.
#[cfg(not(target_os = "macos"))]
#[test]
fn without_test_sources_capture_is_unavailable_here() {
    let f = Fixture::new();
    let (answer, code) = start_once(
        &["--test-engine", "scripted"],
        &f.start("s1", &f.transcript(), "cohere-transcribe-2.0"),
    );
    assert_eq!(error_code(&answer), Some("CAPTURE_UNAVAILABLE"));
    assert_eq!(code, 1);
    assert!(!f.transcript().exists());
    assert!(!f.sessions_dir().join("s1").exists());
}

#[test]
fn an_unknown_model_is_refused_before_capture() {
    let f = Fixture::new();
    let sources = f.three_chunk_sources();
    // The native engine needs a catalog model.
    let (answer, code) = start_once(
        &["--test-vad", "energy", "--test-sources", &sources],
        &f.start("s1", &f.transcript(), "no-such-model"),
    );
    assert_eq!(error_code(&answer), Some("UNKNOWN_MODEL"));
    assert_eq!(code, 1);
    assert!(!f.transcript().exists());
}

/// A catalog file with one model `id` for `content`; returns its path.
fn write_catalog(f: &Fixture, id: &str, content: &[u8]) -> String {
    let sha = Sha256::digest(content)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let path = f.path("catalog.json");
    fs::write(
        &path,
        format!(
            r#"[{{"id":"{id}","repo":"acme/m","revision":"r1","file":"m.gguf","bytes":{},"sha256":"{sha}"}}]"#,
            content.len()
        ),
    )
    .expect("catalog");
    path.display().to_string()
}

/// A model server that sends the headers, then one byte every 50 ms.
fn slow_server(len: usize) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("addr"));
    thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(mut conn) = conn else { return };
            thread::spawn(move || {
                let mut reader = BufReader::new(conn.try_clone().expect("clone"));
                let mut line = String::new();
                while reader.read_line(&mut line).unwrap_or(0) > 0 && line != "\r\n" {
                    line.clear();
                }
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n"
                );
                if conn.write_all(head.as_bytes()).is_err() {
                    return;
                }
                while conn.write_all(&[7]).and_then(|()| conn.flush()).is_ok() {
                    thread::sleep(Duration::from_millis(50));
                }
            });
        }
    });
    url
}

#[test]
fn end_of_input_during_a_download_cancels_it_and_keeps_the_session() {
    let f = Fixture::new();
    let content = vec![7u8; 100_000];
    let catalog = write_catalog(&f, "test-model", &content);
    let url = slow_server(content.len());
    let sources = f.three_chunk_sources();
    let mut args = session_args(&sources, "scripted");
    args.extend([
        "--test-model-catalog",
        &catalog,
        "--test-model-base-url",
        &url,
    ]);
    let mut rec = Recorder::spawn(&args);
    assert!(is_hello(&rec.next()));
    rec.send(&f.start("s1", &f.transcript(), "test-model"));
    rec.until(|e| matches!(e, Event::Download { received, .. } if *received > 0));

    let closed = Instant::now();
    rec.close_stdin();
    let code = rec.wait_exit();

    assert_eq!(code, 1);
    assert!(
        closed.elapsed() < Duration::from_secs(5),
        "took {:?}",
        closed.elapsed()
    );
    let rest = rec.rest();
    assert!(
        rest.iter().any(|e| error_code(e) == Some("SESSION_FAILED")),
        "{rest:?}"
    );
    assert!(f.sessions_dir().join("s1/session.json").exists(), "kept");
    assert!(f.contents().contains("transcription: transcribing\n"));
    assert!(!f.path("models/m.gguf").exists());
}

#[test]
fn a_session_in_use_by_another_process_is_busy() {
    let f = Fixture::new();
    let sources = f.three_chunk_sources();
    crash_a_session(&f, "s1", &sources);
    // The first recovery waits for a model that never downloads (503), so
    // it holds the session.
    let catalog = write_catalog(&f, "cohere-transcribe-2.0", b"weights");
    let server = ModelServer::start(b"weights".to_vec());
    let recover = protocol::Command::Recover {
        session_id: "s1".to_owned(),
        sessions_dir: f.sessions_dir().display().to_string(),
        models_dir: f.path("models").display().to_string(),
        vad_path: f.path("unused-vad.gguf").display().to_string(),
    };
    let mut first = Recorder::spawn(&[
        "--test-vad",
        "energy",
        "--test-engine",
        "scripted",
        "--test-model-catalog",
        &catalog,
        "--test-model-base-url",
        &server.url,
    ]);
    assert!(is_hello(&first.next()));
    first.send(&recover);
    first.until(|e| matches!(e, Event::Notice { .. }));

    let (answer, code) = start_once(
        &["--test-vad", "energy", "--test-engine", "scripted"],
        &recover,
    );
    assert_eq!(error_code(&answer), Some("SESSION_BUSY"), "{answer:?}");
    assert_eq!(code, 1);
    let mut discard = Recorder::spawn(&[]);
    assert!(is_hello(&discard.next()));
    discard.send(&protocol::Command::Discard {
        session_id: "s1".to_owned(),
        sessions_dir: f.sessions_dir().display().to_string(),
    });
    assert_eq!(error_code(&discard.next()), Some("SESSION_BUSY"));
    assert_eq!(discard.wait_exit(), 1);

    first.kill();
    assert!(f.sessions_dir().join("s1/session.json").exists());
}

/// A model server that sends the headers, then `content` one byte every
/// 20 ms: a download that takes a while but completes.
fn slow_but_complete_server(content: Vec<u8>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("addr"));
    thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(mut conn) = conn else { return };
            let content = content.clone();
            thread::spawn(move || {
                let mut reader = BufReader::new(conn.try_clone().expect("clone"));
                let mut line = String::new();
                while reader.read_line(&mut line).unwrap_or(0) > 0 && line != "\r\n" {
                    line.clear();
                }
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    content.len()
                );
                if conn.write_all(head.as_bytes()).is_err() {
                    return;
                }
                for byte in content {
                    if conn.write_all(&[byte]).and_then(|()| conn.flush()).is_err() {
                        return;
                    }
                    thread::sleep(Duration::from_millis(20));
                }
            });
        }
    });
    url
}

#[test]
fn stop_during_a_download_lets_it_finish_and_transcribes_the_backlog() {
    let f = Fixture::new();
    // 150 bytes at 20 ms each: about 3 s. The sources run for 12 s; Them
    // speaks only at 10 s, far after the stop, so the backlog is Me's chunk
    // alone however slow the machine.
    let content: Vec<u8> = (0..150u8).collect();
    let catalog = write_catalog(&f, "test-model", &content);
    let url = slow_but_complete_server(content.clone());
    write_wav(&f.path("me.wav"), 12.0, &[(0.5, 2.0)]);
    write_wav(&f.path("them.wav"), 12.0, &[(10.0, 11.0)]);
    let sources = format!(
        "{},{}",
        f.path("me.wav").display(),
        f.path("them.wav").display()
    );
    let engine = f.script(&["first", "second"]);
    let mut args = session_args(&sources, &engine);
    args.extend([
        "--test-model-catalog",
        &catalog,
        "--test-model-base-url",
        &url,
    ]);
    let mut rec = Recorder::spawn(&args);
    assert!(is_hello(&rec.next()));
    rec.send(&f.start("s1", &f.transcript(), "test-model"));
    let mut events = rec.until(|e| matches!(e, Event::Download { received, .. } if *received > 0));
    // Stop once Me's speech (0.5–2 s) is captured: its level rose and fell
    // back to silence. Its chunk is still open (a short chunk closes after
    // 2 s of silence), so the stop cuts it and it is the backlog.
    let spoke = Cell::new(false);
    events.extend(rec.until(|e| match e {
        Event::Level { me, .. } if *me > 0.0 => {
            spoke.set(true);
            false
        }
        Event::Level { .. } => spoke.get(),
        _ => false,
    }));

    rec.send(&protocol::Command::Stop);
    events.extend(rec.until(is_finished));

    assert_eq!(rec.wait_exit(), 0);
    assert_eq!(
        events.last(),
        Some(&Event::Finished {
            status: FinishStatus::Done
        })
    );
    assert!(events.contains(&Event::Download {
        received: content.len() as u64,
        total: content.len() as u64
    }));
    assert!(
        !events.iter().any(|e| matches!(e, Event::Notice { .. })),
        "{events:?}"
    );
    // Stopped after Me's speech: its chunk is the backlog.
    assert_eq!(texts(&events), vec![(Stream::Me, "first".to_owned())]);
    assert!(f.contents().contains("transcription: done\n"));
    assert_eq!(fs::read(f.path("models/m.gguf")).expect("model"), content);
    assert!(!f.sessions_dir().join("s1").exists());
}

/// The session `id` is left behind and offered for recovery.
fn assert_kept_and_recoverable(f: &Fixture, id: &str) {
    assert!(
        f.sessions_dir().join(id).join("session.json").exists(),
        "kept"
    );
    let pending = notey_recorder::session::list_pending(&f.sessions_dir());
    assert!(
        matches!(
            pending.as_slice(),
            [notey_recorder::session::Pending::Recoverable(p)] if p.id == id
        ),
        "{pending:?}"
    );
}

#[test]
fn stop_after_a_failed_download_fails_the_session_and_keeps_it() {
    let f = Fixture::new();
    let catalog = write_catalog(&f, "test-model", b"weights");
    // Never serves the model (503).
    let server = ModelServer::start(b"weights".to_vec());
    let sources = f.three_chunk_sources();
    let mut args = session_args(&sources, "scripted");
    args.extend([
        "--test-model-catalog",
        &catalog,
        "--test-model-base-url",
        &server.url,
    ]);
    let mut rec = Recorder::spawn(&args);
    assert!(is_hello(&rec.next()));
    rec.send(&f.start("s1", &f.transcript(), "test-model"));
    let failed = rec.until(|e| matches!(e, Event::Notice { .. }));
    assert!(matches!(
        failed.last(),
        Some(Event::Notice {
            code: NoticeCode::DownloadFailed,
            ..
        })
    ));

    rec.send(&protocol::Command::Stop);
    let events = rec.until(|e| error_code(e).is_some());

    assert_eq!(
        error_code(events.last().expect("error")),
        Some("SESSION_FAILED")
    );
    assert_eq!(rec.wait_exit(), 1);
    assert!(texts(&events).is_empty(), "{events:?}");
    assert!(!events.iter().any(is_finished), "{events:?}");
    assert!(f.contents().contains("transcription: transcribing\n"));
    assert_kept_and_recoverable(&f, "s1");
}

#[test]
fn a_failing_engine_keeps_capturing_and_stop_fails_the_session_and_keeps_it() {
    let f = Fixture::new();
    // 15 s, so the sources outlast the test: their end would end the
    // session without `stop`.
    write_wav(&f.path("me.wav"), 15.0, &[(0.5, 2.0)]);
    write_wav(&f.path("them.wav"), 15.0, &[(2.5, 3.5)]);
    let sources = format!(
        "{},{}",
        f.path("me.wav").display(),
        f.path("them.wav").display()
    );
    let mut rec = Recorder::spawn(&session_args(&sources, "failing"));
    assert!(is_hello(&rec.next()));
    rec.send(&f.start("s1", &f.transcript(), "cohere-transcribe-2.0"));
    let mut events = rec.until(|e| matches!(e, Event::Notice { .. }));
    assert!(
        matches!(
            events.last(),
            Some(Event::Notice {
                code: NoticeCode::EngineFailed,
                ..
            })
        ),
        "{events:?}"
    );
    // Capture goes on: the session still answers and the backlog grows.
    let status = status_until(&mut rec, |e| backlog_of(e) >= 1.5);
    let phase = status.last().expect("phase");
    assert_eq!(phase_of(phase), Some(Phase::Transcribing));
    events.extend(status);

    rec.send(&protocol::Command::Stop);
    events.extend(rec.until(|e| error_code(e).is_some()));

    assert_eq!(
        error_code(events.last().expect("error")),
        Some("SESSION_FAILED")
    );
    assert_eq!(rec.wait_exit(), 1);
    assert!(texts(&events).is_empty(), "{events:?}");
    assert!(!events.iter().any(is_finished), "{events:?}");
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(
                e,
                Event::Notice {
                    code: NoticeCode::EngineFailed,
                    ..
                }
            ))
            .count(),
        1,
        "{events:?}"
    );
    assert!(f.contents().contains("transcription: transcribing\n"));
    assert_kept_and_recoverable(&f, "s1");
}
