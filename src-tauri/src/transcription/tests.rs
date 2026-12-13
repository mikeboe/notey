//! Supervisor tests (seam S1) without a Tauri runtime: a recording event
//! sink, the real `notey-recorder` binary with its test seams, and tiny
//! shell scripts for the failure cases. Every wait has a timeout.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use notey_recorder_protocol::{FinishStatus, NoticeCode, Phase};
use tempfile::TempDir;

use super::log::SidecarLog;
use super::pending::list_pending;
use super::supervisor::{
    DownloadProgress, ErrorNotice, EventSink, ModelState, NoticeKind, SidecarConfig, StartRequest,
    Supervisor, SupervisorEvent, TranscriptionError,
};

const TIMEOUT: Duration = Duration::from_secs(30);

/// Collects every broadcast event.
#[derive(Clone, Default)]
struct Recording(Arc<(Mutex<Vec<SupervisorEvent>>, Condvar)>);

impl EventSink for Recording {
    fn emit(&self, event: &SupervisorEvent) {
        let (events, changed) = &*self.0;
        events.lock().expect("events").push(event.clone());
        changed.notify_all();
    }
}

impl Recording {
    fn events(&self) -> Vec<SupervisorEvent> {
        self.0.0.lock().expect("events").clone()
    }

    /// The first event (from the start) matching `want`; panics after
    /// `TIMEOUT`.
    fn wait_for(&self, want: impl Fn(&SupervisorEvent) -> bool) -> SupervisorEvent {
        let (events, changed) = &*self.0;
        let deadline = Instant::now() + TIMEOUT;
        let mut guard = events.lock().expect("events");
        loop {
            if let Some(found) = guard.iter().find(|e| want(e)) {
                return found.clone();
            }
            let left = deadline.saturating_duration_since(Instant::now());
            assert!(!left.is_zero(), "timed out; events: {:?}", *guard);
            guard = changed.wait_timeout(guard, left).expect("events").0;
        }
    }
}

fn is_state_none(e: &SupervisorEvent) -> bool {
    matches!(e, SupervisorEvent::State(None))
}

fn notice(e: &SupervisorEvent) -> Option<NoticeKind> {
    match e {
        SupervisorEvent::Notice(n) => Some(n.code),
        _ => None,
    }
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

    fn log(&self) -> String {
        fs::read_to_string(self.path("logs/transcription.log")).unwrap_or_default()
    }

    fn config(&self, program: PathBuf, protocol_args: &[String]) -> SidecarConfig {
        SidecarConfig {
            program,
            protocol_args: protocol_args.iter().map(Into::into).collect(),
            sessions_dir: self.path("app/sessions"),
            models_dir: self.path("app/models"),
            vad_path: self.path("unused-vad.gguf"),
            log_path: self.path("logs/transcription.log"),
            log_max_bytes: 5 * 1024 * 1024,
            exclude_pids: vec![std::process::id()],
            hello_timeout: Duration::from_secs(10),
            start_timeout: Duration::from_secs(30),
            models_timeout: Duration::from_secs(30),
            model_args: Vec::new(),
            cancel_grace: Duration::from_secs(5),
        }
    }

    fn request(&self) -> StartRequest {
        StartRequest {
            transcript_path: self.transcript().display().to_string(),
            source: Some("../meetings/weekly.md".to_owned()),
            model: "cohere-transcribe-2.0".to_owned(),
            echo_cancellation: true,
        }
    }

    /// An executable `/bin/sh` script.
    #[cfg(unix)]
    fn script(&self, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = self.path(name);
        fs::write(&path, format!("#!/bin/sh\n{body}")).expect("script");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).expect("chmod");
        path
    }

    /// A 16 kHz mono WAV of `seconds`, a tone during `spans`, else silence.
    fn wav(&self, name: &str, seconds: f64, spans: &[(f64, f64)]) -> PathBuf {
        let path = self.path(name);
        write_wav(&path, seconds, spans);
        path
    }

    /// The real sidecar with paced WAV sources (Me only), energy VAD and the
    /// scripted engine (no model needed).
    fn recorder_config(&self) -> SidecarConfig {
        let me = self.wav("me.wav", 30.0, &[(0.3, 1.2)]);
        let args = [
            "--test-vad".to_owned(),
            "energy".to_owned(),
            "--test-sources".to_owned(),
            me.display().to_string(),
            "--test-engine".to_owned(),
            "scripted".to_owned(),
        ];
        self.config(recorder_bin(), &args)
    }
}

fn write_wav(path: &Path, seconds: f64, spans: &[(f64, f64)]) {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec).expect("create wav");
    for i in 0..(seconds * 16_000.0) as usize {
        let t = i as f64 / 16_000.0;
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

/// `notey-recorder` from the workspace target dir. `cargo test --workspace`
/// builds it; with `-p notey` build it first (`cargo build -p
/// notey-recorder`).
fn recorder_bin() -> PathBuf {
    let target = std::env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("target"));
    let bin = target
        .join("debug")
        .join(format!("notey-recorder{}", std::env::consts::EXE_SUFFIX));
    assert!(
        bin.is_file(),
        "{} missing: run `cargo build -p notey-recorder` first",
        bin.display()
    );
    bin
}

fn code(result: Result<impl std::fmt::Debug, TranscriptionError>) -> String {
    match result {
        Err(e) => e.code,
        Ok(v) => panic!("expected an error, got {v:?}"),
    }
}

/// Phase `transcribing` reached (the engine is ready without a model).
fn is_transcribing(e: &SupervisorEvent) -> bool {
    matches!(e, SupervisorEvent::State(Some(s)) if s.phase == Phase::Transcribing)
}

#[test]
fn a_session_runs_through_the_real_sidecar_and_broadcasts_its_state() {
    let f = Fixture::new();
    let sink = Recording::default();
    let sup = Supervisor::new(f.recorder_config(), sink.clone());

    let started = sup.start(f.request()).expect("start");
    let status = sup.status().expect("running");
    assert_eq!(status.session_id, started.session_id);
    assert_eq!(status.transcript_path, f.transcript().display().to_string());
    assert!(status.streams.me);
    assert!(!status.streams.them, "only Me has a test source");
    sink.wait_for(is_transcribing);

    // One session per app.
    let second = sup.start(f.request()).expect_err("second start");
    assert_eq!(second.code, "ALREADY_RUNNING");
    assert_eq!(
        second.transcript_path.as_deref(),
        Some(status.transcript_path.as_str())
    );

    // The state lives in the backend: a reloaded webview asks for it.
    let again = sup.status().expect("still running");
    assert_eq!(again.session_id, started.session_id);
    assert_eq!(again.phase, Phase::Transcribing);

    std::thread::sleep(Duration::from_millis(1500));
    sup.stop().expect("stop");
    let finished = sink.wait_for(|e| matches!(e, SupervisorEvent::Finished(_)));
    let SupervisorEvent::Finished(finished) = finished else {
        unreachable!()
    };
    assert_eq!(finished.session_id, started.session_id);
    assert_eq!(finished.status, FinishStatus::Done);
    sink.wait_for(is_state_none);
    assert!(sup.status().is_none());
    assert!(sink.events().iter().all(|e| notice(e).is_none()));

    let transcript = fs::read_to_string(f.transcript()).expect("transcript");
    assert!(transcript.contains("transcription: done"), "{transcript}");
    assert!(transcript.contains("Me:** chunk 1"), "{transcript}");
    // stderr went to the log, tagged with the session, without transcript text.
    let log = f.log();
    assert!(log.contains(&format!("[{}]", started.session_id)), "{log}");
    assert!(!log.contains("chunk 1"), "{log}");
    // A new session can start once the old one ended.
    fs::remove_file(f.transcript()).expect("fresh transcript");
    sup.start(f.request()).expect("start again");
    sup.stop().expect("stop again");
}

/// Starts a session on the real sidecar, lets it spool, kills it with
/// SIGKILL and waits for `INTERRUPTED`; returns the session id.
#[cfg(unix)]
fn crash(f: &Fixture, sup: &Supervisor<Recording>, sink: &Recording) -> String {
    let started = sup.start(f.request()).expect("start");
    sink.wait_for(is_transcribing);
    std::thread::sleep(Duration::from_millis(1500));
    let pid = sup.child_pid().expect("pid");
    let killed = std::process::Command::new("kill")
        .args(["-9", &pid.to_string()])
        .status()
        .expect("kill");
    assert!(killed.success());
    sink.wait_for(|e| {
        matches!(e, SupervisorEvent::Notice(n)
            if n.code == NoticeKind::Notice(NoticeCode::Interrupted))
    });
    wait_until(|| sup.status().is_none());
    started.session_id
}

#[test]
#[cfg(unix)]
fn a_killed_sidecar_is_interrupted_and_the_session_can_be_recovered_or_discarded() {
    let f = Fixture::new();
    let sink = Recording::default();
    let sup = Supervisor::new(f.recorder_config(), sink.clone());

    let id = crash(&f, &sup, &sink);
    sink.wait_for(is_state_none);
    let pending = sup.pending_sessions();
    assert_eq!(pending.len(), 1, "{pending:?}");
    assert_eq!(pending[0].session_id, id);
    assert_eq!(
        pending[0].transcript_path.as_deref(),
        Some(f.transcript().display().to_string().as_str())
    );
    assert!(!pending[0].discard_only);
    assert!(pending[0].untranscribed_seconds >= 0.0);

    // Finish transcription: a running session again, until `finished`.
    sup.recover(&id).expect("recover");
    let finished = sink.wait_for(
        |e| matches!(e, SupervisorEvent::Finished(fin) if fin.status == FinishStatus::Recovered),
    );
    let SupervisorEvent::Finished(finished) = finished else {
        unreachable!()
    };
    assert_eq!(finished.session_id, id);
    wait_until(|| sup.status().is_none());
    assert!(sup.pending_sessions().is_empty());

    // Discard a second crashed session: audio gone, transcript kept.
    fs::remove_file(f.transcript()).expect("fresh transcript");
    let sink = Recording::default();
    let sup = Supervisor::new(f.recorder_config(), sink.clone());
    let id = crash(&f, &sup, &sink);
    sup.discard(&id).expect("discard");
    assert!(sup.pending_sessions().is_empty());
    assert!(f.transcript().exists());
    // Every window learns that the audio is gone.
    let discarded = sink.wait_for(|e| matches!(e, SupervisorEvent::Discarded(_)));
    assert_eq!(discarded.name(), "transcription://discarded");
    let json = serde_json::to_value(&discarded).expect("discarded json");
    assert_eq!(json, serde_json::json!({ "sessionId": id }));
    // Discarding again fails with the sidecar's code, and is not announced.
    assert_eq!(code(sup.discard(&id)), "DISCARD_FAILED");
    let announced = sink
        .events()
        .iter()
        .filter(|e| matches!(e, SupervisorEvent::Discarded(_)))
        .count();
    assert_eq!(announced, 1);
}

fn wait_until(cond: impl Fn() -> bool) {
    let deadline = Instant::now() + TIMEOUT;
    while !cond() {
        assert!(Instant::now() < deadline, "condition not reached");
        std::thread::sleep(Duration::from_millis(20));
    }
}

const HELLO: &str = r#"echo '{"event":"hello","protocol":1,"version":"0.0.0"}'"#;

#[test]
#[cfg(unix)]
fn a_sidecar_that_exits_mid_session_is_interrupted_and_its_stderr_is_logged() {
    let f = Fixture::new();
    let body = format!(
        "{HELLO}\nread cmd\necho 'fake sidecar stderr marker' >&2\n\
         echo '{{\"event\":\"started\"}}'\n\
         echo '{{\"event\":\"phase\",\"phase\":\"transcribing\",\"backlogSeconds\":2.5}}'\n\
         echo '{{\"event\":\"line\",\"stream\":\"me\",\"t0\":\"x\",\"text\":\"secret words\",\"lang\":\"en\"}}'\n\
         sleep 1\nexit 3\n"
    );
    let program = f.script("fake.sh", &body);
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    let started = sup.start(f.request()).expect("start");
    let state = sink.wait_for(
        |e| matches!(e, SupervisorEvent::State(Some(s)) if s.phase == Phase::Transcribing),
    );
    let SupervisorEvent::State(Some(state)) = state else {
        unreachable!()
    };
    assert_eq!(state.backlog_seconds, 2.5);
    assert_eq!(sup.status().expect("running").backlog_seconds, 2.5);

    let interrupted =
        sink.wait_for(|e| notice(e) == Some(NoticeKind::Notice(NoticeCode::Interrupted)));
    let SupervisorEvent::Notice(interrupted) = interrupted else {
        unreachable!()
    };
    assert_eq!(
        interrupted.session_id.as_deref(),
        Some(started.session_id.as_str())
    );
    let json = serde_json::to_value(&interrupted).expect("notice json");
    assert_eq!(json["sessionId"], started.session_id.as_str(), "{json}");
    sink.wait_for(is_state_none);
    // The notice precedes `state: null`.
    let events = sink.events();
    let notice_at = events
        .iter()
        .position(|e| notice(e) == Some(NoticeKind::Notice(NoticeCode::Interrupted)));
    let cleared_at = events.iter().position(is_state_none);
    assert!(notice_at < cleared_at, "{events:?}");
    assert!(sup.status().is_none());

    let log = f.log();
    assert!(
        log.contains(&format!(
            "[{}] fake sidecar stderr marker",
            started.session_id
        )),
        "{log}"
    );
    assert!(!log.contains("secret words"), "{log}");
    // The fake writes no session.json: the streams stay unknown, noted.
    assert!(
        log.contains(&format!(
            "[{}] [notey] cannot read the session's streams",
            started.session_id
        )),
        "{log}"
    );
}

#[test]
#[cfg(unix)]
fn session_failed_after_started_is_an_error_event_not_an_interruption() {
    let f = Fixture::new();
    let body = format!(
        "{HELLO}\nread cmd\necho '{{\"event\":\"started\"}}'\nread cmd\n\
         echo '{{\"event\":\"error\",\"code\":\"SESSION_FAILED\",\"detail\":\"no engine\"}}'\n\
         exit 1\n"
    );
    let program = f.script("fake.sh", &body);
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    let started = sup.start(f.request()).expect("start");
    sup.stop().expect("stop");
    let error = sink.wait_for(|e| matches!(e, SupervisorEvent::Error(_)));
    let SupervisorEvent::Error(error) = error else {
        unreachable!()
    };
    assert_eq!(error.code, "SESSION_FAILED");
    assert_eq!(error.detail.as_deref(), Some("no engine"));
    assert_eq!(error.session_id, started.session_id);
    assert_eq!(error.transcript_path, f.transcript().display().to_string());
    sink.wait_for(is_state_none);
    assert!(sup.status().is_none());
    // Give a wrongly emitted INTERRUPTED the time to show up.
    std::thread::sleep(Duration::from_millis(300));
    assert!(sink.events().iter().all(|e| notice(e).is_none()));
}

#[test]
#[cfg(unix)]
fn non_fatal_write_and_capture_errors_become_notices_of_the_running_session() {
    let f = Fixture::new();
    let body = format!(
        "{HELLO}\nread cmd\necho '{{\"event\":\"started\"}}'\n\
         echo '{{\"event\":\"error\",\"code\":\"SOURCE_FAILED\",\"detail\":\"source marker\"}}'\n\
         echo '{{\"event\":\"error\",\"code\":\"WRITE_FAILED\",\"detail\":\"disk full\"}}'\n\
         echo '{{\"event\":\"error\",\"code\":\"CAPTURE_FAILED\"}}'\n\
         read cmd\necho '{{\"event\":\"finished\",\"status\":\"done\"}}'\nexit 0\n"
    );
    let program = f.script("fake.sh", &body);
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    let started = sup.start(f.request()).expect("start");
    let write = sink.wait_for(|e| notice(e) == Some(NoticeKind::Error(ErrorNotice::WriteFailed)));
    let SupervisorEvent::Notice(write) = write else {
        unreachable!()
    };
    assert_eq!(write.detail.as_deref(), Some("disk full"));
    assert_eq!(
        write.session_id.as_deref(),
        Some(started.session_id.as_str())
    );
    let json = serde_json::to_value(&write).expect("notice json");
    assert_eq!(json["code"], "WRITE_FAILED", "{json}");
    assert_eq!(json["sessionId"], started.session_id.as_str(), "{json}");

    let capture =
        sink.wait_for(|e| notice(e) == Some(NoticeKind::Error(ErrorNotice::CaptureFailed)));
    let SupervisorEvent::Notice(capture) = capture else {
        unreachable!()
    };
    assert_eq!(capture.detail, None);
    assert_eq!(
        capture.session_id.as_deref(),
        Some(started.session_id.as_str())
    );
    let json = serde_json::to_value(&capture).expect("notice json");
    assert_eq!(json["code"], "CAPTURE_FAILED", "{json}");
    assert!(json.get("detail").is_none(), "{json}");

    // Non-fatal: the session goes on until it is stopped.
    assert!(sup.status().is_some());
    sup.stop().expect("stop");
    sink.wait_for(|e| matches!(e, SupervisorEvent::Finished(_)));
    sink.wait_for(is_state_none);
    let events = sink.events();
    assert!(
        events
            .iter()
            .all(|e| !matches!(e, SupervisorEvent::Error(_))),
        "{events:?}"
    );
    // The other non-fatal errors stay in the log only.
    let notices: Vec<_> = events.iter().filter_map(notice).collect();
    assert_eq!(
        notices,
        [
            NoticeKind::Error(ErrorNotice::WriteFailed),
            NoticeKind::Error(ErrorNotice::CaptureFailed)
        ],
        "{events:?}"
    );
    let log = f.log();
    assert!(
        log.contains("sidecar error SOURCE_FAILED: source marker"),
        "{log}"
    );
    assert!(
        log.contains("sidecar error WRITE_FAILED: disk full"),
        "{log}"
    );
    assert!(log.contains("sidecar error CAPTURE_FAILED"), "{log}");
}

#[test]
#[cfg(unix)]
fn a_failed_system_audio_source_reaches_the_bar_as_a_notice() {
    // The sidecar reports a failed Them source twice: SOURCE_FAILED (log)
    // and notice SYSTEM_AUDIO_UNAVAILABLE, which the bar shows.
    let f = Fixture::new();
    let body = format!(
        "{HELLO}\nread cmd\necho '{{\"event\":\"started\"}}'\n\
         echo '{{\"event\":\"error\",\"code\":\"SOURCE_FAILED\",\"detail\":\"tap gone\"}}'\n\
         echo '{{\"event\":\"notice\",\"code\":\"SYSTEM_AUDIO_UNAVAILABLE\",\"detail\":\"only the microphone\"}}'\n\
         read cmd\necho '{{\"event\":\"finished\",\"status\":\"done\"}}'\nexit 0\n"
    );
    let program = f.script("fake.sh", &body);
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    sup.start(f.request()).expect("start");
    let unavailable = sink
        .wait_for(|e| notice(e) == Some(NoticeKind::Notice(NoticeCode::SystemAudioUnavailable)));
    let SupervisorEvent::Notice(unavailable) = unavailable else {
        unreachable!()
    };
    assert_eq!(unavailable.detail.as_deref(), Some("only the microphone"));
    let json = serde_json::to_value(&unavailable).expect("notice json");
    assert_eq!(json["code"], "SYSTEM_AUDIO_UNAVAILABLE", "{json}");

    // The session goes on (Me only) until it is stopped.
    assert!(sup.status().is_some());
    sup.stop().expect("stop");
    sink.wait_for(|e| matches!(e, SupervisorEvent::Finished(_)));
    let notices: Vec<_> = sink.events().iter().filter_map(notice).collect();
    assert_eq!(
        notices,
        [NoticeKind::Notice(NoticeCode::SystemAudioUnavailable)],
        "SOURCE_FAILED itself stays in the log"
    );
    assert!(f.log().contains("sidecar error SOURCE_FAILED: tap gone"));
}

#[test]
#[cfg(unix)]
fn a_non_fatal_error_before_started_does_not_fail_the_start() {
    let f = Fixture::new();
    let body = format!(
        "{HELLO}\nread cmd\n\
         echo '{{\"event\":\"error\",\"code\":\"NOTHING_TO_RETRY\"}}'\n\
         echo '{{\"event\":\"started\"}}'\n\
         read cmd\necho '{{\"event\":\"finished\",\"status\":\"done\"}}'\nexit 0\n"
    );
    let program = f.script("fake.sh", &body);
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    let started = sup
        .start(f.request())
        .expect("start despite a non-fatal error");
    assert_eq!(
        sup.status().expect("running").session_id,
        started.session_id
    );
    sup.stop().expect("stop");
    sink.wait_for(|e| matches!(e, SupervisorEvent::Finished(_)));
    assert!(
        f.log().contains("sidecar error NOTHING_TO_RETRY"),
        "{}",
        f.log()
    );
}

#[test]
#[cfg(unix)]
fn a_wrong_protocol_version_kills_the_sidecar() {
    let f = Fixture::new();
    let program = f.script(
        "fake.sh",
        "echo '{\"event\":\"hello\",\"protocol\":99,\"version\":\"9.9.9\"}'\nsleep 30\n",
    );
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    let begun = Instant::now();
    assert_eq!(code(sup.start(f.request())), "PROTOCOL_MISMATCH");
    assert!(begun.elapsed() < Duration::from_secs(10));
    assert!(sup.status().is_none());
    // The slot is free again (and the mismatching sidecar is refused again).
    assert_eq!(code(sup.start(f.request())), "PROTOCOL_MISMATCH");
}

#[test]
fn a_missing_sidecar_is_a_spawn_failure() {
    let f = Fixture::new();
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(f.path("does-not-exist"), &[]), sink.clone());
    assert_eq!(code(sup.start(f.request())), "SPAWN_FAILED");
    assert!(sup.status().is_none());
    assert!(sink.events().last().is_none_or(is_state_none));
}

#[test]
#[cfg(unix)]
fn a_fatal_error_before_started_is_returned_and_not_interrupted() {
    let f = Fixture::new();
    let body = format!(
        "{HELLO}\nread cmd\necho '{{\"event\":\"error\",\"code\":\"MIC_DENIED\"}}'\nexit 1\n"
    );
    let program = f.script("fake.sh", &body);
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    assert_eq!(code(sup.start(f.request())), "MIC_DENIED");
    assert!(sup.status().is_none());
    std::thread::sleep(Duration::from_millis(300));
    assert!(sink.events().iter().all(|e| notice(e).is_none()));
    assert!(sink.events().last().is_none_or(is_state_none));
}

#[test]
#[cfg(unix)]
fn a_busy_session_cannot_be_discarded() {
    let f = Fixture::new();
    let body = format!(
        "{HELLO}\nread cmd\necho '{{\"event\":\"error\",\"code\":\"SESSION_BUSY\"}}'\nexit 1\n"
    );
    let program = f.script("fake.sh", &body);
    let sup = Supervisor::new(f.config(program, &[]), Recording::default());
    assert_eq!(code(sup.discard("s1")), "SESSION_BUSY");
}

#[test]
fn stop_without_a_session_is_a_no_op_and_retry_needs_one() {
    let f = Fixture::new();
    let sup = Supervisor::new(f.config(f.path("nope"), &[]), Recording::default());
    sup.stop().expect("stop");
    assert_eq!(code(sup.retry_download()), "NO_SESSION");
}

#[test]
fn models_come_from_the_sidecar_cli() {
    let f = Fixture::new();
    let sup = Supervisor::new(f.config(recorder_bin(), &[]), Recording::default());
    let models = sup.models().expect("models");
    let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, ["cohere-transcribe-2.0", "cohere-transcribe-2.0-nano"]);
    assert!(models.iter().all(|m| !m.downloaded && m.bytes > 0));
}

#[test]
fn the_log_is_truncated_past_its_limit() {
    let f = Fixture::new();
    let path = f.path("logs/transcription.log");
    let log = SidecarLog::new(path.clone(), 100);
    for i in 0..10 {
        log.append("s1", format!("line {i} 0123456789").as_bytes());
    }
    let contents = fs::read_to_string(&path).expect("log");
    let len = contents.len() as u64;
    assert!(len <= 100 + 32, "{len}: {contents}");
    assert!(!contents.contains("line 0 "), "{contents}");
    assert!(contents.contains("[s1] line 9 0123456789\n"), "{contents}");
}

#[test]
#[cfg(unix)]
fn sidecar_stderr_is_truncated_in_the_log_past_the_limit() {
    let f = Fixture::new();
    // 400 lines of stderr (≈ 20 KB) against a 4 KB limit.
    let body = format!(
        "{HELLO}\nread cmd\ni=0\nwhile [ $i -lt 400 ]; do \
         echo \"stderr line $i ..............................\" >&2; i=$((i+1)); done\n\
         echo '{{\"event\":\"error\",\"code\":\"MIC_DENIED\"}}'\nexit 1\n"
    );
    let program = f.script("fake.sh", &body);
    let mut config = f.config(program, &[]);
    config.log_max_bytes = 4096;
    let sup = Supervisor::new(config, Recording::default());
    assert_eq!(code(sup.start(f.request())), "MIC_DENIED");
    wait_until(|| f.log().contains("stderr line 399"));
    let len = f.log().len() as u64;
    assert!(len <= 4096 + 128, "{len}");
}

#[test]
fn pending_sessions_are_read_from_the_sessions_dir() {
    let f = Fixture::new();
    let sessions = f.path("app/sessions");
    let dir = sessions.join("s1");
    fs::create_dir_all(&dir).expect("session dir");
    fs::write(
        dir.join("session.json"),
        format!(
            r#"{{"id":"s1","transcriptPath":"{}","startedAt":"2026-12-12T14:30:00+01:00",
            "model":"cohere-transcribe-2.0","echoCancellation":true,
            "streams":{{"me":{{"transcribedSamples":16000,"present":true}},
                        "them":{{"transcribedSamples":0,"present":true}}}},
            "state":"running"}}"#,
            f.transcript().display()
        ),
    )
    .expect("session.json");
    // Every session the sidecar creates has its lock file.
    fs::write(dir.join(".lock"), "").expect("lock file");
    write_wav(&dir.join("me.wav"), 4.0, &[]);
    write_wav(&dir.join("them.wav"), 2.5, &[]);
    // Broken ones are offered for discarding only, after the recoverable.
    fs::create_dir_all(sessions.join("broken")).expect("broken dir");
    fs::write(sessions.join("broken/session.json"), "{").expect("broken json");
    fs::write(sessions.join("broken/me.wav"), vec![0u8; 1000]).expect("broken wav");

    let pending = list_pending(&sessions, None);
    assert_eq!(pending.len(), 2, "{pending:?}");
    let s = &pending[0];
    assert_eq!(s.session_id, "s1");
    assert_eq!(
        s.transcript_path.as_deref(),
        Some(f.transcript().display().to_string().as_str())
    );
    assert_eq!(s.started_at.as_deref(), Some("2026-12-12T14:30:00+01:00"));
    assert!(!s.discard_only);
    assert_eq!(s.audio_bytes, None);
    // Me: 4 s − 1 s; Them: 2.5 s − 0 s; the stream furthest behind counts.
    assert!((s.untranscribed_seconds - 3.0).abs() < 1e-9, "{s:?}");
    let broken = &pending[1];
    assert_eq!(broken.session_id, "broken");
    assert!(broken.discard_only);
    assert_eq!(broken.transcript_path, None);
    assert_eq!(broken.audio_bytes, Some(1000));

    // The payload the frontend gets.
    let json = serde_json::to_value(&pending).expect("json");
    assert_eq!(
        json[1],
        serde_json::json!({
            "sessionId": "broken",
            "transcriptPath": null,
            "startedAt": null,
            "untranscribedSeconds": 0.0,
            "discardOnly": true,
            "audioBytes": 1000,
        })
    );
    assert_eq!(json[0]["discardOnly"], false);
    assert!(json[0].get("audioBytes").is_none());

    // The running session is not pending.
    let without_running = list_pending(&sessions, Some("s1"));
    assert_eq!(without_running.len(), 1);
    assert_eq!(without_running[0].session_id, "broken");
    assert!(list_pending(&f.path("missing"), None).is_empty());
}

/// A crash before the first checkpoint: audio, no `session.json`.
#[test]
fn a_session_without_its_record_is_discard_only_through_notey() {
    let f = Fixture::new();
    let dir = f.path("app/sessions/early");
    fs::create_dir_all(&dir).expect("session dir");
    write_wav(&dir.join("me.wav"), 1.0, &[]);
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(recorder_bin(), &[]), sink.clone());

    let pending = sup.pending_sessions();
    assert_eq!(pending.len(), 1, "{pending:?}");
    assert!(pending[0].discard_only);
    assert_eq!(pending[0].session_id, "early");
    assert!(pending[0].audio_bytes.is_some_and(|b| b > 0));

    let error = sup.recover("early").expect_err("recover");
    assert_eq!(error.code, "RECOVER_FAILED");
    assert!(
        error
            .detail
            .as_deref()
            .is_some_and(|d| d.contains("can only be discarded")),
        "{error:?}"
    );
    assert!(sup.status().is_none());
    assert!(sink.events().iter().all(|e| !is_state_some(e)));

    sup.discard("early").expect("discard");
    assert!(sup.pending_sessions().is_empty());
    assert!(!dir.exists());
}

fn is_state_some(e: &SupervisorEvent) -> bool {
    matches!(e, SupervisorEvent::State(Some(_)))
}

#[test]
#[cfg(unix)]
fn a_hanging_models_listing_times_out() {
    let f = Fixture::new();
    let program = f.script("fake.sh", "sleep 30\n");
    let mut config = f.config(program, &[]);
    config.models_timeout = Duration::from_millis(300);
    let sup = Supervisor::new(config, Recording::default());
    let begun = Instant::now();
    assert_eq!(code(sup.models()), "MODELS_FAILED");
    assert!(begun.elapsed() < Duration::from_secs(10));
}

#[test]
#[cfg(unix)]
fn an_interrupted_notice_from_the_sidecar_names_the_running_session() {
    let f = Fixture::new();
    let body = format!(
        "{HELLO}\nread cmd\necho '{{\"event\":\"started\"}}'\n\
         echo '{{\"event\":\"notice\",\"code\":\"INTERRUPTED\",\"detail\":\"x\"}}'\n\
         echo '{{\"event\":\"notice\",\"code\":\"AUTO_STOPPED\"}}'\n\
         read cmd\necho '{{\"event\":\"finished\",\"status\":\"done\"}}'\nexit 0\n"
    );
    let program = f.script("fake.sh", &body);
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    let started = sup.start(f.request()).expect("start");
    let interrupted =
        sink.wait_for(|e| notice(e) == Some(NoticeKind::Notice(NoticeCode::Interrupted)));
    let SupervisorEvent::Notice(interrupted) = interrupted else {
        unreachable!()
    };
    assert_eq!(
        interrupted.session_id.as_deref(),
        Some(started.session_id.as_str())
    );
    let other = sink.wait_for(|e| notice(e) == Some(NoticeKind::Notice(NoticeCode::AutoStopped)));
    let SupervisorEvent::Notice(other) = other else {
        unreachable!()
    };
    assert_eq!(other.session_id, None, "only INTERRUPTED names its session");
    sup.stop().expect("stop");
    sink.wait_for(is_state_none);
}

#[test]
#[cfg(unix)]
fn wait_idle_returns_once_the_session_ended_or_at_its_timeout() {
    let f = Fixture::new();
    // Finishing takes a moment after `stop`, like a backlog being written.
    let body = format!(
        "{HELLO}\nread cmd\necho '{{\"event\":\"started\"}}'\n\
         read cmd\nsleep 0.3\necho '{{\"event\":\"finished\",\"status\":\"done\"}}'\nexit 0\n"
    );
    let program = f.script("fake.sh", &body);
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    assert!(sup.wait_idle(Duration::ZERO), "no session: idle at once");
    sup.start(f.request()).expect("start");
    let before = Instant::now();
    assert!(!sup.wait_idle(Duration::from_millis(200)), "still running");
    assert!(before.elapsed() >= Duration::from_millis(200));
    assert!(sup.status().is_some());

    sup.stop().expect("stop");
    assert!(sup.wait_idle(TIMEOUT));
    assert!(sup.status().is_none());
    assert!(
        sink.events()
            .iter()
            .any(|e| matches!(e, SupervisorEvent::Finished(_)))
    );
}

/// While Notey waits to quit (*Stop & finish*), no session may start or be
/// recovered: both commands get their supervisor from `launcher`.
#[test]
fn no_new_session_while_quitting() {
    let state = super::TranscriptionState {
        supervisor: None,
        quit: Mutex::default(),
    };
    let code_of = |state: &super::TranscriptionState| state.launcher().err().map(|e| e.code);
    assert_eq!(code_of(&state).as_deref(), Some("UNAVAILABLE"));
    // Nobody to ask: the quit goes straight to finishing.
    state.quit().request(true, &[]);
    assert_eq!(code_of(&state).as_deref(), Some("QUITTING"));
    state.quit().finished();
    assert_eq!(code_of(&state).as_deref(), Some("UNAVAILABLE"));
}

/// `stop` while the sidecar is still starting (slot reserved, its stdin
/// not attached yet) is held and sent right after the start command.
#[test]
#[cfg(unix)]
fn stop_before_the_sidecar_is_attached_is_sent_once_it_is() {
    let f = Fixture::new();
    let commands = f.path("commands.txt");
    let body = format!(
        "sleep 1\n{HELLO}\n\
         read cmd\necho \"$cmd\" >> '{log}'\necho '{{\"event\":\"started\"}}'\n\
         read cmd\necho \"$cmd\" >> '{log}'\n\
         echo '{{\"event\":\"finished\",\"status\":\"done\"}}'\nexit 0\n",
        log = commands.display()
    );
    let program = f.script("fake.sh", &body);
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    let starting = std::thread::spawn({
        let sup = sup.clone();
        let request = f.request();
        move || sup.start(request)
    });
    // The slot is reserved (state broadcast) while the sidecar sleeps
    // before `hello`.
    sink.wait_for(is_state_some);
    sup.stop().expect("stop");
    starting.join().expect("start thread").expect("start");

    sink.wait_for(|e| matches!(e, SupervisorEvent::Finished(_)));
    sink.wait_for(is_state_none);
    let sent = fs::read_to_string(&commands).expect("commands");
    let sent: Vec<&str> = sent.lines().collect();
    assert_eq!(sent.len(), 2, "{sent:?}");
    assert!(sent[0].contains("\"start\""), "{sent:?}");
    assert!(sent[1].contains("\"stop\""), "{sent:?}");
}

#[test]
fn the_focused_visible_window_answers_first_and_hidden_ones_never() {
    let windows = [
        ("b".to_owned(), true, false),
        ("hidden".to_owned(), false, true),
        ("c".to_owned(), true, true),
        ("a".to_owned(), true, false),
    ];
    assert_eq!(super::order_answering(windows), ["c", "a", "b"]);
    assert!(super::order_answering([("x".to_owned(), false, false)]).is_empty());
}

#[test]
fn only_the_last_window_closing_counts_as_quitting() {
    assert!(super::is_last("main", ["main"]));
    assert!(!super::is_last("main", ["main", "note-2"]));
    assert!(!super::is_last("note-2", ["main", "note-2"]));
}

#[test]
fn transcription_needs_macos_14_4() {
    for (version, supported) in [
        ("14.3", false),
        ("14.3.1", false),
        ("13.6", false),
        ("14.4", true),
        ("14.4.1", true),
        ("15.0", true),
        ("15", true),
        ("26.1\n", true),
        ("", false),
        ("fourteen", false),
        ("14.x", false),
    ] {
        assert_eq!(super::macos_supported(version), supported, "{version:?}");
    }
}

/// *Stop & finish* closes the supervisor under the slot's lock: a launch
/// that passed the quit gate before it cannot reserve a session after the
/// stop found none (the quit would then wait out its whole timeout).
#[test]
fn no_session_starts_once_the_supervisor_is_closed() {
    let f = Fixture::new();
    let sink = Recording::default();
    // Never spawned: a reservation would fail with `SPAWN_FAILED`.
    let sup = Supervisor::new(f.config(f.path("does-not-exist"), &[]), sink.clone());

    sup.close_and_stop().expect("close without a session");
    assert_eq!(code(sup.start(f.request())), "QUITTING");
    assert!(sup.status().is_none());
    assert!(sink.events().is_empty(), "{:?}", sink.events());
}

#[test]
#[cfg(unix)]
fn close_and_stop_stops_the_running_session() {
    let f = Fixture::new();
    let body = format!(
        "{HELLO}\nread cmd\necho '{{\"event\":\"started\"}}'\n\
         read cmd\necho '{{\"event\":\"finished\",\"status\":\"done\"}}'\nexit 0\n"
    );
    let program = f.script("fake.sh", &body);
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    sup.start(f.request()).expect("start");
    sup.close_and_stop().expect("close");
    assert!(sup.wait_idle(TIMEOUT));
    sink.wait_for(|e| matches!(e, SupervisorEvent::Finished(_)));
    assert_eq!(code(sup.start(f.request())), "QUITTING");
}

/// A sink that blocks on `finished` until released, so a broadcast can be
/// caught half way.
#[derive(Clone, Default)]
struct Gated {
    recording: Recording,
    /// (blocked in `emit`, released)
    gate: Arc<(Mutex<(bool, bool)>, Condvar)>,
}

impl EventSink for Gated {
    fn emit(&self, event: &SupervisorEvent) {
        if matches!(event, SupervisorEvent::Finished(_)) {
            let (state, changed) = &*self.gate;
            let mut state = state.lock().expect("gate");
            state.0 = true;
            changed.notify_all();
            while !state.1 {
                state = changed.wait(state).expect("gate");
            }
        }
        self.recording.emit(event);
    }
}

impl Gated {
    fn wait_blocked(&self) {
        let (state, changed) = &*self.gate;
        let guard = state.lock().expect("gate");
        let (guard, timeout) = changed
            .wait_timeout_while(guard, TIMEOUT, |s| !s.0)
            .expect("gate");
        assert!(!timeout.timed_out(), "never blocked");
        drop(guard);
    }

    fn release(&self) {
        let (state, changed) = &*self.gate;
        state.lock().expect("gate").1 = true;
        changed.notify_all();
    }
}

/// The end of session A and the start of session B are broadcast in the
/// order they happened: a window never sees B's state overwritten by A's
/// late `state: null`.
#[test]
#[cfg(unix)]
fn broadcasts_of_consecutive_sessions_stay_in_order() {
    let f = Fixture::new();
    let body = format!(
        "{HELLO}\nread cmd\necho '{{\"event\":\"started\"}}'\n\
         read cmd\necho '{{\"event\":\"finished\",\"status\":\"done\"}}'\nexit 0\n"
    );
    let program = f.script("fake.sh", &body);
    let sink = Gated::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    let a = sup.start(f.request()).expect("start A").session_id;
    sup.stop().expect("stop A");
    // A's slot is free, its `finished` and `state: null` not out yet.
    sink.wait_blocked();
    let starting = std::thread::spawn({
        let sup = sup.clone();
        let request = f.request();
        move || sup.start(request)
    });
    // Without the ordering B's state goes out while A's broadcast is held:
    // poll for it (at most a moment; with the ordering it never comes).
    let b_broadcast =
        |e: &SupervisorEvent| matches!(e, SupervisorEvent::State(Some(s)) if s.session_id != a);
    let deadline = Instant::now() + Duration::from_millis(500);
    while Instant::now() < deadline && !sink.recording.events().iter().any(b_broadcast) {
        std::thread::sleep(Duration::from_millis(10));
    }
    sink.release();
    let b = starting
        .join()
        .expect("start thread")
        .expect("start B")
        .session_id;
    assert_ne!(a, b);

    let events = sink.recording.events();
    let a_ended = events
        .iter()
        .position(is_state_none)
        .expect("A's state: null");
    let b_began = events
        .iter()
        .position(|e| matches!(e, SupervisorEvent::State(Some(s)) if s.session_id == b))
        .expect("B's state");
    assert!(a_ended < b_began, "{events:?}");

    sup.stop().expect("stop B");
    assert!(sup.wait_idle(TIMEOUT));
}

// ---------------------------------------------------------------- model management (Settings)

const NANO: &str = "cohere-transcribe-2.0-nano";

/// A fake model server: `content` with 200 (or `status` for every
/// request), `pause` after each 64 KiB; counts the requests.
struct ModelServer {
    url: String,
    requests: Arc<Mutex<usize>>,
}

impl ModelServer {
    fn start(content: Vec<u8>, pause: Duration, status: Option<u16>) -> Self {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let url = format!("http://{}", listener.local_addr().expect("addr"));
        let requests = Arc::new(Mutex::new(0));
        let counter = Arc::clone(&requests);
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(mut conn) = conn else { return };
                *counter.lock().expect("count") += 1;
                let content = content.clone();
                std::thread::spawn(move || {
                    let mut reader = BufReader::new(conn.try_clone().expect("clone"));
                    let mut line = String::new();
                    while reader.read_line(&mut line).unwrap_or(0) > 0 && line != "\r\n" {
                        line.clear();
                    }
                    if let Some(code) = status {
                        let _ = conn.write_all(
                            format!("HTTP/1.1 {code} X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                                .as_bytes(),
                        );
                        return;
                    }
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        content.len()
                    );
                    if conn.write_all(head.as_bytes()).is_err() {
                        return;
                    }
                    for chunk in content.chunks(64 * 1024) {
                        if conn.write_all(chunk).and_then(|()| conn.flush()).is_err() {
                            return;
                        }
                        std::thread::sleep(pause);
                    }
                });
            }
        });
        Self { url, requests }
    }

    fn requests(&self) -> usize {
        *self.requests.lock().expect("count")
    }
}

fn model_content() -> Vec<u8> {
    (0..400_000u32).map(|i| (i % 251) as u8).collect()
}

impl Fixture {
    /// A test catalog with the Nano id (so the real listing names it) for
    /// `content`, served by `server`; the flags for every sidecar command.
    fn model_flags(&self, content: &[u8], server: &ModelServer) -> Vec<String> {
        use sha2::{Digest, Sha256};
        let sha: String = Sha256::digest(content)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let catalog = self.path("catalog.json");
        fs::write(
            &catalog,
            format!(
                r#"[{{"id":"{NANO}","repo":"acme/m","revision":"r1","file":"nano.gguf","bytes":{},"sha256":"{sha}"}}]"#,
                content.len()
            ),
        )
        .expect("catalog");
        vec![
            "--test-model-catalog".to_owned(),
            catalog.display().to_string(),
            "--test-model-base-url".to_owned(),
            server.url.clone(),
        ]
    }

    fn model_config(&self, content: &[u8], server: &ModelServer) -> SidecarConfig {
        let mut config = self.config(recorder_bin(), &[]);
        config.model_args = self
            .model_flags(content, server)
            .into_iter()
            .map(Into::into)
            .collect();
        config
    }
}

fn model_state(e: &SupervisorEvent) -> Option<&ModelState> {
    match e {
        SupervisorEvent::Model(state) if state.id == NANO => Some(state),
        _ => None,
    }
}

fn is_model_end(e: &SupervisorEvent) -> bool {
    model_state(e).is_some_and(|s| s.download.is_none())
}

#[test]
fn a_model_download_runs_in_the_backend_and_broadcasts_its_progress() {
    let f = Fixture::new();
    let content = model_content();
    let server = ModelServer::start(content.clone(), Duration::from_millis(50), None);
    let sink = Recording::default();
    let sup = Supervisor::new(f.model_config(&content, &server), sink.clone());

    sup.download_model(NANO).expect("download");
    // A second click joins the running download.
    sup.download_model(NANO).expect("joined");
    // The listing (a reopened Settings) shows the live download.
    sink.wait_for(|e| {
        model_state(e)
            .and_then(|s| s.download)
            .is_some_and(|d| d.received > 0)
    });
    let listed = sup.models().expect("models");
    let nano = listed.iter().find(|m| m.id == NANO).expect("nano");
    assert!(nano.download.is_some(), "{nano:?}");

    let end = sink.wait_for(is_model_end);
    let end = model_state(&end).expect("state");
    assert!(end.downloaded && end.error.is_none(), "{end:?}");
    assert_eq!(server.requests(), 1, "one download");
    assert_eq!(
        fs::read(f.path("app/models/nano.gguf")).expect("model"),
        content
    );
    let total = content.len() as u64;
    assert!(sink.events().iter().any(|e| {
        model_state(e).and_then(|s| s.download)
            == Some(DownloadProgress {
                received: total,
                total,
            })
    }));
    assert!(
        sup.models()
            .expect("models")
            .iter()
            .all(|m| m.download.is_none())
    );
}

#[test]
fn cancel_ends_the_download_and_keeps_the_part_for_a_resume() {
    let f = Fixture::new();
    let content = model_content();
    let server = ModelServer::start(content.clone(), Duration::from_millis(300), None);
    let sink = Recording::default();
    let sup = Supervisor::new(f.model_config(&content, &server), sink.clone());

    sup.download_model(NANO).expect("download");
    sink.wait_for(|e| {
        model_state(e)
            .and_then(|s| s.download)
            .is_some_and(|d| d.received > 0)
    });
    sup.cancel_download(NANO).expect("cancel");

    let end = sink.wait_for(is_model_end);
    let end = model_state(&end).expect("state");
    assert!(!end.downloaded && end.error.is_none(), "{end:?}");
    let kept = fs::metadata(f.path("app/models/nano.gguf.part"))
        .expect("part kept")
        .len();
    assert!(kept > 0 && kept < content.len() as u64, "kept {kept}");
    // Cancel without a download does nothing.
    sup.cancel_download(NANO).expect("no-op");
}

#[test]
fn a_failed_download_is_kept_for_the_listing_until_the_next_try() {
    let f = Fixture::new();
    let content = model_content();
    let server = ModelServer::start(content.clone(), Duration::ZERO, Some(404));
    let sink = Recording::default();
    let sup = Supervisor::new(f.model_config(&content, &server), sink.clone());

    sup.download_model(NANO).expect("download");
    let end = sink.wait_for(is_model_end);
    let failure = model_state(&end)
        .and_then(|s| s.error.clone())
        .expect("failed");
    assert_eq!(failure.code, "DOWNLOAD_FAILED");
    let listed = sup.models().expect("models");
    let nano = listed.iter().find(|m| m.id == NANO).expect("nano");
    assert_eq!(
        nano.error.as_ref().map(|e| e.code.as_str()),
        Some("DOWNLOAD_FAILED")
    );
    assert!(
        f.log().contains("[download cohere-transcribe-2.0-nano]"),
        "{}",
        f.log()
    );
}

#[test]
fn delete_frees_the_model_unless_a_session_or_download_uses_it() {
    let f = Fixture::new();
    let sink = Recording::default();
    let sup = Supervisor::new(f.recorder_config(), sink.clone());
    let models = f.path("app/models");
    fs::create_dir_all(&models).expect("models");
    fs::write(
        models.join("cohere-transcribe-2.0-nano-Q8_0.gguf"),
        b"weights",
    )
    .expect("nano");

    sup.start(f.request()).expect("start");
    assert_eq!(
        sup.status().expect("running").model,
        "cohere-transcribe-2.0"
    );
    assert_eq!(
        code(sup.delete_model("cohere-transcribe-2.0")),
        "MODEL_IN_USE"
    );
    sup.delete_model(NANO).expect("another model is free");
    assert!(!models.join("cohere-transcribe-2.0-nano-Q8_0.gguf").exists());
    let deleted = sink.wait_for(|e| model_state(e).is_some());
    assert!(!model_state(&deleted).expect("state").downloaded);
    assert_eq!(code(sup.delete_model("../etc")), "UNKNOWN_MODEL");
    assert_eq!(code(sup.download_model("")), "UNKNOWN_MODEL");
    sup.stop().expect("stop");
    sink.wait_for(is_state_none);
}

#[test]
fn delete_during_a_download_of_the_model_is_busy() {
    let f = Fixture::new();
    let content = model_content();
    let server = ModelServer::start(content.clone(), Duration::from_millis(300), None);
    let sink = Recording::default();
    let sup = Supervisor::new(f.model_config(&content, &server), sink.clone());

    sup.download_model(NANO).expect("download");
    assert_eq!(code(sup.delete_model(NANO)), "MODEL_BUSY");
    sup.cancel_download(NANO).expect("cancel");
    sink.wait_for(is_model_end);
}

#[test]
fn a_session_start_waits_for_the_settings_download_of_its_model() {
    let f = Fixture::new();
    let content = model_content();
    let server = ModelServer::start(content.clone(), Duration::from_millis(100), None);
    let sink = Recording::default();
    let flags = f.model_flags(&content, &server);
    let me = f.wav("me.wav", 30.0, &[(0.3, 1.2)]);
    let mut args = vec![
        "--test-vad".to_owned(),
        "energy".to_owned(),
        "--test-sources".to_owned(),
        me.display().to_string(),
        "--test-engine".to_owned(),
        "scripted".to_owned(),
    ];
    args.extend(flags.iter().cloned());
    let mut config = f.config(recorder_bin(), &args);
    config.model_args = flags.into_iter().map(Into::into).collect();
    let sup = Supervisor::new(config, sink.clone());

    sup.download_model(NANO).expect("download");
    sink.wait_for(|e| {
        model_state(e)
            .and_then(|s| s.download)
            .is_some_and(|d| d.received > 0)
    });
    let request = StartRequest {
        model: NANO.to_owned(),
        ..f.request()
    };
    sup.start(request).expect("start");
    sink.wait_for(
        |e| matches!(e, SupervisorEvent::State(Some(s)) if s.phase == Phase::Downloading),
    );
    sink.wait_for(is_transcribing);

    assert_eq!(
        server.requests(),
        1,
        "one writer: the session used the Settings download"
    );
    let end = sink.wait_for(is_model_end);
    assert!(model_state(&end).expect("state").downloaded);
    sup.stop().expect("stop");
    sink.wait_for(is_state_none);
}

// ---------------------------------------------------------------- download process edge cases (scripted sidecars)

const PROGRESS_LINE: &str = r#"echo '{"event":"progress","received":1,"total":10}'"#;

#[test]
#[cfg(unix)]
fn a_download_that_ignores_the_closed_stdin_is_killed_after_the_cancel_grace() {
    let f = Fixture::new();
    // Never reads stdin; `exec` so the kill reaches the process holding stdout.
    let program = f.script("stubborn.sh", &format!("{PROGRESS_LINE}\nexec sleep 30\n"));
    let mut config = f.config(program, &[]);
    config.cancel_grace = Duration::from_millis(300);
    let sink = Recording::default();
    let sup = Supervisor::new(config, sink.clone());

    sup.download_model(NANO).expect("download");
    sink.wait_for(|e| {
        model_state(e)
            .and_then(|s| s.download)
            .is_some_and(|d| d.received == 1)
    });
    let cancelled = Instant::now();
    sup.cancel_download(NANO).expect("cancel");

    let end = sink.wait_for(is_model_end);
    let end = model_state(&end).expect("state");
    assert!(cancelled.elapsed() >= Duration::from_millis(300));
    assert!(
        cancelled.elapsed() < Duration::from_secs(10),
        "killed, not waited out"
    );
    assert!(
        !end.downloaded && end.error.is_none(),
        "a cancel, not a failure: {end:?}"
    );
}

#[test]
#[cfg(unix)]
fn a_second_download_click_joins_the_running_process() {
    let f = Fixture::new();
    let runs = f.path("runs");
    let program = f.script(
        "joinable.sh",
        &format!(
            "echo run >> '{}'\n{PROGRESS_LINE}\ncat > /dev/null\necho '{{\"event\":\"cancelled\"}}'\n",
            runs.display()
        ),
    );
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    sup.download_model(NANO).expect("download");
    sink.wait_for(|e| {
        model_state(e)
            .and_then(|s| s.download)
            .is_some_and(|d| d.received == 1)
    });
    sup.download_model(NANO).expect("joined");
    sup.download_model(NANO).expect("joined");
    sup.cancel_download(NANO).expect("cancel");
    sink.wait_for(is_model_end);

    assert_eq!(fs::read_to_string(&runs).expect("runs").lines().count(), 1);
}

#[test]
#[cfg(unix)]
fn a_download_process_that_dies_without_a_final_line_is_interrupted() {
    let f = Fixture::new();
    let program = f.script("dying.sh", &format!("{PROGRESS_LINE}\nexit 3\n"));
    let sink = Recording::default();
    let sup = Supervisor::new(f.config(program, &[]), sink.clone());

    sup.download_model(NANO).expect("download");
    let end = sink.wait_for(is_model_end);
    let failure = model_state(&end)
        .and_then(|s| s.error.clone())
        .expect("failed");
    assert_eq!(failure.code, "INTERRUPTED");
    assert!(
        failure.detail.as_deref().is_some_and(|d| d.contains('3')),
        "{failure:?}"
    );
}
