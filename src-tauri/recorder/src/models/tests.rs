use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use sha2::{Digest, Sha256};

use super::*;

const ID: &str = "test-model";
const FILE: &str = "test-model-Q8_0.gguf";

/// Deterministic test weights, large enough for several read chunks.
fn content() -> Vec<u8> {
    (0..200_000u32)
        .map(|i| (i.wrapping_mul(31) % 251) as u8)
        .collect()
}

fn sha_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn entry(bytes: &[u8], sha256: &str) -> ModelEntry {
    ModelEntry {
        id: ID,
        name: "Test Model",
        repo: "acme/test-model-gguf",
        revision: "0123abcd",
        file: FILE,
        bytes: bytes.len() as u64,
        // Leaked: catalog entries are 'static, as the compiled-in ones are.
        sha256: Box::leak(sha256.to_owned().into_boxed_str()),
    }
}

/// A store over `dir` whose catalog holds the test model for `bytes`.
fn store(dir: &Path, server: &TestServer, bytes: &[u8]) -> ModelStore {
    store_with_sha(dir, server, bytes, &sha_hex(bytes))
}

fn store_with_sha(dir: &Path, server: &TestServer, bytes: &[u8], sha: &str) -> ModelStore {
    ModelStore::with_catalog(dir, vec![entry(bytes, sha)])
        .with_base_url(server.url())
        .with_backoff(Duration::ZERO)
}

fn never() -> AtomicBool {
    AtomicBool::new(false)
}

// ---------------------------------------------------------------------------
// Test HTTP server: one thread, one connection at a time, `Connection: close`,
// each request answered by the next scripted reply (the last one repeats).

#[derive(Clone, Copy, Debug)]
enum Reply {
    /// The content (or the requested range of it, with 206).
    Serve,
    /// Like `Serve`, but the connection closes after `n` body bytes.
    Truncate(usize),
    /// Ignore any Range header: always 200 with the whole content.
    IgnoreRange,
    /// Like `IgnoreRange`, but the connection closes after `n` body bytes.
    IgnoreRangeTruncate(usize),
    /// Like `Serve`, but a 206 claims a total one byte larger than the file.
    WrongTotal,
    /// An empty response with this status.
    Status(u16),
}

#[derive(Clone, Debug)]
struct Seen {
    path: String,
    range: Option<String>,
}

struct TestServer {
    addr: String,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl TestServer {
    fn start(content: Vec<u8>, script: Vec<Reply>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr").to_string();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        thread::spawn(move || {
            for (i, conn) in listener.incoming().enumerate() {
                let Ok(conn) = conn else { return };
                let reply = script[i.min(script.len() - 1)];
                serve(conn, &content, reply, &log);
            }
        });
        Self { addr, seen }
    }

    fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().expect("lock").clone()
    }
}

fn serve(conn: TcpStream, content: &[u8], reply: Reply, log: &Mutex<Vec<Seen>>) {
    let mut reader = BufReader::new(conn.try_clone().expect("clone"));
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() {
        return;
    }
    let path = line
        .split_whitespace()
        .nth(1)
        .unwrap_or_default()
        .to_owned();
    let mut range = None;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
            break;
        }
        if let Some((name, value)) = header.split_once(':')
            && name.eq_ignore_ascii_case("range")
        {
            range = Some(value.trim().to_owned());
        }
    }
    log.lock().expect("lock").push(Seen {
        path,
        range: range.clone(),
    });

    let mut conn = conn;
    let start = match (reply, &range) {
        (Reply::Serve | Reply::Truncate(_) | Reply::WrongTotal, Some(r)) => r
            .strip_prefix("bytes=")
            .and_then(|r| r.strip_suffix('-'))
            .and_then(|n| n.parse::<usize>().ok()),
        _ => None,
    };
    let head = match (reply, start) {
        (Reply::Status(code), _) => {
            format!("HTTP/1.1 {code} Status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        }
        (_, Some(start)) => format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{}/{}\r\nConnection: close\r\n\r\n",
            content.len() - start,
            content.len() - 1,
            content.len() + usize::from(matches!(reply, Reply::WrongTotal))
        ),
        (_, None) => format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            content.len()
        ),
    };
    let body = match reply {
        Reply::Status(_) => &[][..],
        _ => &content[start.unwrap_or(0)..],
    };
    let body = match reply {
        Reply::Truncate(n) | Reply::IgnoreRangeTruncate(n) => &body[..n.min(body.len())],
        _ => body,
    };
    let _ = conn.write_all(head.as_bytes());
    let _ = conn.write_all(body);
    let _ = conn.flush();
    let _ = conn.shutdown(Shutdown::Both);
}

// ---------------------------------------------------------------------------
// Catalog

#[test]
fn catalog_holds_exactly_the_two_pinned_models() {
    let ids: Vec<_> = CATALOG.iter().map(|e| e.id).collect();
    assert_eq!(ids, ["cohere-transcribe-2.0", "cohere-transcribe-2.0-nano"]);
    let big = &CATALOG[0];
    assert_eq!(big.repo, "handy-computer/cohere-transcribe-2.0-gguf");
    assert_eq!(big.revision, "c5ee570b152bafdede71a08da15a10526d889209");
    assert_eq!(big.file, "cohere-transcribe-2.0-Q8_0.gguf");
    assert_eq!(big.bytes, 2_352_361_856);
    assert_eq!(
        big.sha256,
        "5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca"
    );
    let nano = &CATALOG[1];
    assert_eq!(nano.repo, "handy-computer/cohere-transcribe-2.0-nano-gguf");
    assert_eq!(nano.revision, "e964315c3683c5c767418452ccce0819f455ac11");
    assert_eq!(nano.file, "cohere-transcribe-2.0-nano-Q8_0.gguf");
    assert_eq!(nano.bytes, 527_797_280);
    assert_eq!(
        nano.sha256,
        "2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89"
    );
    for e in &CATALOG {
        assert_eq!(e.sha256.len(), 64);
        assert!(
            e.sha256
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        );
    }
}

#[test]
fn new_store_uses_the_compiled_in_catalog() {
    let dir = tempfile::tempdir().expect("tempdir");
    let list = ModelStore::new(dir.path()).list();
    let ids: Vec<_> = list.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, ["cohere-transcribe-2.0", "cohere-transcribe-2.0-nano"]);
    assert_eq!(list[0].name, "Cohere Transcribe 2");
    assert_eq!(list[1].name, "Cohere Transcribe 2 Nano");
    assert!(list.iter().all(|m| !m.downloaded));
}

#[test]
fn model_info_serializes_as_the_cli_contract() {
    let info = ModelInfo {
        id: "a".into(),
        name: "A".into(),
        bytes: 3,
        downloaded: true,
    };
    let json = serde_json::to_value(&info).expect("json");
    assert_eq!(
        json,
        serde_json::json!({"id": "a", "name": "A", "bytes": 3, "downloaded": true})
    );
}

// ---------------------------------------------------------------------------
// Presence

#[test]
fn list_marks_only_complete_files_as_downloaded() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let catalog = vec![
        ModelEntry {
            id: "complete",
            file: "complete.gguf",
            ..entry(&data, &sha_hex(&data))
        },
        ModelEntry {
            id: "short",
            file: "short.gguf",
            ..entry(&data, &sha_hex(&data))
        },
        ModelEntry {
            id: "partial",
            file: "partial.gguf",
            ..entry(&data, &sha_hex(&data))
        },
        ModelEntry {
            id: "absent",
            file: "absent.gguf",
            ..entry(&data, &sha_hex(&data))
        },
    ];
    fs::write(dir.path().join("complete.gguf"), &data).expect("write");
    fs::write(dir.path().join("short.gguf"), &data[..10]).expect("write");
    fs::write(dir.path().join("partial.gguf.part"), &data).expect("write");
    let store = ModelStore::with_catalog(dir.path(), catalog);

    let downloaded: Vec<_> = store
        .list()
        .into_iter()
        .map(|m| (m.id, m.downloaded))
        .collect();
    assert_eq!(
        downloaded,
        [
            ("complete".to_owned(), true),
            ("short".to_owned(), false),
            ("partial".to_owned(), false),
            ("absent".to_owned(), false),
        ]
    );
}

#[test]
fn list_of_a_missing_dir_reports_nothing_downloaded() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = ModelStore::new(dir.path().join("missing"));
    assert!(store.list().iter().all(|m| !m.downloaded));
    assert!(!dir.path().join("missing").exists(), "list must not create");
}

#[test]
fn path_names_the_catalog_file_and_rejects_unknown_ids() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = ModelStore::new(dir.path());
    assert_eq!(
        store.path("cohere-transcribe-2.0-nano").expect("known"),
        dir.path().join("cohere-transcribe-2.0-nano-Q8_0.gguf")
    );
    assert!(matches!(
        store.path("whisper"),
        Err(ModelError::UnknownModel(id)) if id == "whisper"
    ));
}

#[test]
fn ensure_rejects_unknown_ids_without_a_request() {
    let dir = tempfile::tempdir().expect("tempdir");
    let server = TestServer::start(content(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &content());
    let err = store
        .ensure("whisper", |_, _| {}, &never())
        .expect_err("unknown");
    assert!(matches!(err, ModelError::UnknownModel(_)));
    assert!(server.seen().is_empty());
}

#[test]
fn ensure_returns_a_present_file_without_a_request() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &data);
    fs::write(dir.path().join(FILE), &data).expect("write");

    let path = store.ensure(ID, |_, _| {}, &never()).expect("present");
    assert_eq!(path, dir.path().join(FILE));
    assert!(server.seen().is_empty());
}

// ---------------------------------------------------------------------------
// Download

#[test]
fn full_download_verifies_and_renames() {
    let root = tempfile::tempdir().expect("tempdir");
    let dir = root.path().join("app").join("models");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(&dir, &server, &data);
    let mut calls = Vec::new();

    let path = store
        .ensure(
            ID,
            |received, total| calls.push((received, total)),
            &never(),
        )
        .expect("download");

    assert_eq!(path, dir.join(FILE));
    assert_eq!(fs::read(&path).expect("read"), data);
    assert!(!dir.join(format!("{FILE}.part")).exists());
    let seen = server.seen();
    assert_eq!(seen.len(), 1);
    assert_eq!(
        seen[0].path,
        format!("/acme/test-model-gguf/resolve/0123abcd/{FILE}")
    );
    assert_eq!(seen[0].range, None);
    let total = data.len() as u64;
    assert!(calls.iter().all(|&(_, t)| t == total));
    assert!(calls.windows(2).all(|w| w[0].0 <= w[1].0), "monotonic");
    assert_eq!(calls.last(), Some(&(total, total)));
    assert!(store.list()[0].downloaded);
}

#[cfg(unix)]
#[test]
fn ensure_creates_the_models_dir_user_only() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().expect("tempdir");
    let dir = root.path().join("app").join("models");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    store(&dir, &server, &data)
        .ensure(ID, |_, _| {}, &never())
        .expect("download");
    let mode = |p: &Path| fs::metadata(p).expect("meta").permissions().mode() & 0o777;
    assert_eq!(mode(&dir), 0o700);
    assert_eq!(mode(&root.path().join("app")), 0o700);
}

#[test]
fn interrupted_download_resumes_with_range() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Truncate(70_000), Reply::Serve]);
    let store = store(dir.path(), &server, &data);

    let path = store.ensure(ID, |_, _| {}, &never()).expect("resumed");

    assert_eq!(fs::read(path).expect("read"), data);
    let seen = server.seen();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0].range, None);
    assert_eq!(seen[1].range.as_deref(), Some("bytes=70000-"));
}

#[test]
fn existing_part_from_an_earlier_run_is_resumed() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    fs::write(dir.path().join(format!("{FILE}.part")), &data[..12_345]).expect("write");
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &data);
    let mut first = None;

    let path = store
        .ensure(ID, |r, _| first = first.or(Some(r)), &never())
        .expect("resumed");

    assert_eq!(fs::read(path).expect("read"), data);
    assert_eq!(server.seen()[0].range.as_deref(), Some("bytes=12345-"));
    assert_eq!(first, Some(12_345), "progress starts at the resumed size");
}

#[test]
fn server_ignoring_range_restarts_from_zero() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    // A stale prefix that does not match the content: if it were kept, the
    // hash would fail; a 200 must replace it.
    fs::write(dir.path().join(format!("{FILE}.part")), vec![0xAA; 5_000]).expect("write");
    let server = TestServer::start(data.clone(), vec![Reply::IgnoreRange]);
    let store = store(dir.path(), &server, &data);
    let mut calls = Vec::new();

    let path = store
        .ensure(ID, |r, _| calls.push(r), &never())
        .expect("download");

    assert_eq!(fs::read(path).expect("read"), data);
    assert_eq!(server.seen().len(), 1);
    // The resumed size, then a reset to 0, then monotonic up to the total.
    assert_eq!(calls[..2], [5_000, 0]);
    assert!(calls[1..].windows(2).all(|w| w[0] <= w[1]), "{calls:?}");
    assert_eq!(calls.last(), Some(&(data.len() as u64)));
}

#[test]
fn server_ignoring_range_and_dropping_at_the_same_offset_fails() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    // The first attempt makes real progress; every later one restarts from 0
    // (200) and drops at the same offset, so the .part never grows past it.
    let server = TestServer::start(
        data.clone(),
        vec![Reply::Truncate(70_000), Reply::IgnoreRangeTruncate(70_000)],
    );
    let store = store(dir.path(), &server, &data);

    let err = store
        .ensure(ID, |_, _| {}, &never())
        .expect_err("no progress");

    assert!(
        matches!(err, ModelError::DownloadFailed { attempts: 4, .. }),
        "{err:?}"
    );
    assert_eq!(
        server.seen().len(),
        4,
        "the progressing attempt plus 3 retries"
    );
}

#[test]
fn content_range_with_a_wrong_total_discards_the_part() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    fs::write(dir.path().join(format!("{FILE}.part")), &data[..12_345]).expect("write");
    let server = TestServer::start(data.clone(), vec![Reply::WrongTotal, Reply::Serve]);
    let store = store(dir.path(), &server, &data);

    let path = store.ensure(ID, |_, _| {}, &never()).expect("download");

    assert_eq!(fs::read(path).expect("read"), data);
    let seen = server.seen();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0].range.as_deref(), Some("bytes=12345-"));
    assert_eq!(seen[1].range, None, "restarted from scratch");
}

#[test]
fn oversized_part_is_discarded_and_downloaded_again() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let mut long = data.clone();
    long.extend_from_slice(b"junk");
    fs::write(dir.path().join(format!("{FILE}.part")), long).expect("write");
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &data);

    let path = store.ensure(ID, |_, _| {}, &never()).expect("download");

    assert_eq!(fs::read(path).expect("read"), data);
    assert_eq!(server.seen()[0].range, None);
}

#[test]
fn sha_mismatch_deletes_the_file_and_fails() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let wrong = sha_hex(b"something else");
    let store = store_with_sha(dir.path(), &server, &data, &wrong);

    let err = store.ensure(ID, |_, _| {}, &never()).expect_err("tampered");

    match err {
        ModelError::DownloadFailed {
            id,
            attempts,
            reason,
        } => {
            assert_eq!(id, ID);
            assert_eq!(attempts, 1, "a mismatch from byte 0 is not retried");
            assert!(reason.contains("sha256"), "{reason}");
        }
        other => panic!("expected DownloadFailed, got {other:?}"),
    }
    assert!(
        !dir.path().join(FILE).exists(),
        "a tampered file is never used"
    );
    assert!(!dir.path().join(format!("{FILE}.part")).exists());
    assert_eq!(server.seen().len(), 1);
    assert_eq!(server.seen()[0].range, None);
    assert!(!store.list()[0].downloaded);
}

#[test]
fn transient_failures_are_retried_three_times_then_fail() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Status(503)]);
    let store = store(dir.path(), &server, &data);

    let err = store.ensure(ID, |_, _| {}, &never()).expect_err("fails");

    assert!(
        matches!(err, ModelError::DownloadFailed { attempts: 4, ref reason, .. } if reason.contains("503")),
        "{err:?}"
    );
    assert_eq!(server.seen().len(), 4, "one attempt plus three retries");
}

#[test]
fn a_retry_that_succeeds_completes_the_download() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(
        data.clone(),
        vec![Reply::Status(500), Reply::Status(429), Reply::Serve],
    );
    let store = store(dir.path(), &server, &data);

    let path = store.ensure(ID, |_, _| {}, &never()).expect("third try");

    assert_eq!(fs::read(path).expect("read"), data);
    assert_eq!(server.seen().len(), 3);
}

#[test]
fn connection_refused_is_retried_then_fails() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    // Bind and drop: nothing listens on the port any more.
    let addr = TcpListener::bind("127.0.0.1:0")
        .expect("bind")
        .local_addr()
        .expect("addr");
    let store = ModelStore::with_catalog(dir.path(), vec![entry(&data, &sha_hex(&data))])
        .with_base_url(format!("http://{addr}"))
        .with_backoff(Duration::ZERO);

    let err = store.ensure(ID, |_, _| {}, &never()).expect_err("fails");

    assert!(
        matches!(err, ModelError::DownloadFailed { attempts: 4, .. }),
        "{err:?}"
    );
}

#[test]
fn permanent_http_errors_fail_without_retrying() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Status(404)]);
    let store = store(dir.path(), &server, &data);

    let err = store.ensure(ID, |_, _| {}, &never()).expect_err("fails");

    assert!(
        matches!(err, ModelError::DownloadFailed { attempts: 1, ref reason, .. } if reason.contains("404")),
        "{err:?}"
    );
    assert_eq!(server.seen().len(), 1);
}

#[test]
fn attempts_that_make_progress_do_not_use_up_the_retries() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    // Five interruptions in a row, each after some progress, then success.
    let mut script = vec![Reply::Truncate(30_000); 5];
    script.push(Reply::Serve);
    let server = TestServer::start(data.clone(), script);
    let store = store(dir.path(), &server, &data);

    let path = store.ensure(ID, |_, _| {}, &never()).expect("download");

    assert_eq!(fs::read(path).expect("read"), data);
    assert_eq!(server.seen().len(), 6);
    assert_eq!(server.seen()[5].range.as_deref(), Some("bytes=150000-"));
}

#[test]
fn cancel_stops_the_download_and_keeps_the_part_for_resume() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &data);
    let cancel = AtomicBool::new(false);

    let err = store
        .ensure(
            ID,
            |received, _| {
                if received > 0 {
                    cancel.store(true, Ordering::Relaxed);
                }
            },
            &cancel,
        )
        .expect_err("cancelled");

    assert!(
        matches!(err, ModelError::Cancelled { ref id } if id == ID),
        "{err:?}"
    );
    let part = dir.path().join(format!("{FILE}.part"));
    let kept = fs::metadata(&part).expect("part kept").len();
    assert!(kept > 0 && kept < data.len() as u64, "kept {kept}");
    assert!(!dir.path().join(FILE).exists());

    let path = store.ensure(ID, |_, _| {}, &never()).expect("resumed");
    assert_eq!(fs::read(path).expect("read"), data);
    assert_eq!(
        server.seen().last().and_then(|s| s.range.clone()),
        Some(format!("bytes={kept}-"))
    );
}

#[test]
fn cancel_before_start_sends_no_request() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &data);

    let err = store
        .ensure(ID, |_, _| {}, &AtomicBool::new(true))
        .expect_err("cancelled");

    assert!(matches!(err, ModelError::Cancelled { .. }));
    assert!(server.seen().is_empty());
}

#[test]
fn mismatch_after_a_resumed_prefix_retries_once_from_scratch() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    // A stale prefix that the server's 206 continues: the whole is wrong.
    fs::write(dir.path().join(format!("{FILE}.part")), vec![0xAA; 5_000]).expect("write");
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &data);

    let path = store.ensure(ID, |_, _| {}, &never()).expect("second try");

    assert_eq!(fs::read(path).expect("read"), data);
    let seen = server.seen();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0].range.as_deref(), Some("bytes=5000-"));
    assert_eq!(seen[1].range, None);
}

#[test]
fn persistent_mismatch_after_a_resumed_prefix_fails_after_the_fresh_try() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    fs::write(dir.path().join(format!("{FILE}.part")), &data[..5_000]).expect("write");
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store_with_sha(dir.path(), &server, &data, &sha_hex(b"other"));

    let err = store.ensure(ID, |_, _| {}, &never()).expect_err("tampered");

    assert!(
        matches!(err, ModelError::DownloadFailed { attempts: 2, ref reason, .. } if reason.contains("sha256")),
        "{err:?}"
    );
    assert_eq!(server.seen().len(), 2);
    assert!(!dir.path().join(FILE).exists());
    assert!(!dir.path().join(format!("{FILE}.part")).exists());
}

#[test]
fn drop_then_mismatch_cycle_terminates() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    // Fresh download drops partway; the resume completes but mismatches
    // (the .part is deleted); the next fresh download drops at the same
    // offset again; and so on. Must not loop.
    let script: Vec<_> = (0..20)
        .map(|i| {
            if i % 2 == 0 {
                Reply::Truncate(70_000)
            } else {
                Reply::Serve
            }
        })
        .collect();
    let server = TestServer::start(data.clone(), script);
    let store = store_with_sha(dir.path(), &server, &data, &sha_hex(b"other"));

    let err = store.ensure(ID, |_, _| {}, &never()).expect_err("bounded");

    assert!(
        matches!(err, ModelError::DownloadFailed { attempts: 4, ref reason, .. } if reason.contains("sha256")),
        "{err:?}"
    );
    // drop, mismatch (retry from scratch), drop (no new high-water mark),
    // mismatch after a restart (permanent): at most two full downloads.
    assert_eq!(server.seen().len(), 4);
    assert!(!dir.path().join(FILE).exists());
}

#[test]
fn drop_then_range_not_satisfiable_cycle_terminates() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let script: Vec<_> = (0..20)
        .map(|i| {
            if i % 2 == 0 {
                Reply::Truncate(70_000)
            } else {
                Reply::Status(416)
            }
        })
        .collect();
    let server = TestServer::start(data.clone(), script);
    let store = store(dir.path(), &server, &data);

    let err = store.ensure(ID, |_, _| {}, &never()).expect_err("bounded");

    assert!(
        matches!(err, ModelError::DownloadFailed { attempts: 4, .. }),
        "{err:?}"
    );
    assert_eq!(server.seen().len(), 4);
}

// ---------------------------------------------------------------------------
// One writer per model across processes (the `.lock` file)

/// Holds the model's lock as another process would (flock on its own open
/// file description).
fn hold_lock(dir: &Path) -> File {
    fs::create_dir_all(dir).expect("dir");
    let file = File::create(dir.join(format!("{FILE}.lock"))).expect("lock file");
    file.lock().expect("lock");
    file
}

#[test]
fn ensure_waits_for_another_writer_and_reports_its_progress() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &data);
    let held = hold_lock(dir.path());
    // The other writer's download so far.
    fs::write(dir.path().join(format!("{FILE}.part")), &data[..1000]).expect("part");

    let calls = Arc::new(Mutex::new(Vec::new()));
    let waiter = {
        let store = store.clone();
        let calls = Arc::clone(&calls);
        thread::spawn(move || {
            store.ensure(
                ID,
                |received, total| calls.lock().expect("calls").push((received, total)),
                &never(),
            )
        })
    };
    thread::sleep(Duration::from_millis(400));
    assert!(server.seen().is_empty(), "no second writer on the .part");
    assert!(
        calls
            .lock()
            .expect("calls")
            .contains(&(1000, data.len() as u64)),
        "the waiter shows the other writer's progress"
    );
    // The other writer finishes: the verified file appears, the lock goes.
    fs::write(dir.path().join(FILE), &data).expect("final");
    fs::remove_file(dir.path().join(format!("{FILE}.part"))).expect("rm part");
    drop(held);

    let path = waiter.join().expect("join").expect("present");
    assert_eq!(path, dir.path().join(FILE));
    assert!(server.seen().is_empty(), "nothing downloaded twice");
}

#[test]
fn ensure_resumes_the_part_when_the_other_writer_was_cancelled() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &data);
    let held = hold_lock(dir.path());
    fs::write(dir.path().join(format!("{FILE}.part")), &data[..1000]).expect("part");

    let waiter = {
        let store = store.clone();
        thread::spawn(move || store.ensure(ID, |_, _| {}, &never()))
    };
    thread::sleep(Duration::from_millis(200));
    drop(held);

    let path = waiter.join().expect("join").expect("downloaded");
    assert_eq!(fs::read(path).expect("read"), data);
    assert_eq!(server.seen()[0].range.as_deref(), Some("bytes=1000-"));
}

#[test]
fn cancel_while_waiting_for_the_lock() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &data);
    let _held = hold_lock(dir.path());
    let cancel = Arc::new(AtomicBool::new(false));

    let waiter = {
        let cancel = Arc::clone(&cancel);
        thread::spawn(move || store.ensure(ID, |_, _| {}, &cancel))
    };
    thread::sleep(Duration::from_millis(200));
    cancel.store(true, Ordering::Relaxed);

    let err = waiter.join().expect("join").expect_err("cancelled");
    assert!(matches!(err, ModelError::Cancelled { .. }), "{err:?}");
    assert!(server.seen().is_empty());
}

// ---------------------------------------------------------------------------
// Delete

#[test]
fn delete_removes_the_file_and_the_part() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &data);
    fs::write(dir.path().join(FILE), &data).expect("final");
    fs::write(dir.path().join(format!("{FILE}.part")), b"x").expect("part");

    store.delete(ID).expect("deleted");

    assert!(!dir.path().join(FILE).exists());
    assert!(!dir.path().join(format!("{FILE}.part")).exists());
    assert!(!store.list()[0].downloaded);
}

#[test]
fn delete_of_a_missing_model_or_dir_is_fine() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    store(&dir.path().join("missing"), &server, &data)
        .delete(ID)
        .expect("nothing to delete");
    assert!(!dir.path().join("missing").exists(), "not created");
    store(dir.path(), &server, &data)
        .delete(ID)
        .expect("nothing to delete");
}

#[test]
fn delete_refuses_while_a_download_holds_the_lock() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &data);
    let _held = hold_lock(dir.path());
    fs::write(dir.path().join(format!("{FILE}.part")), b"x").expect("part");

    let err = store.delete(ID).expect_err("busy");

    assert!(
        matches!(err, ModelError::Busy { ref id } if id == ID),
        "{err:?}"
    );
    assert!(dir.path().join(format!("{FILE}.part")).exists());
}

#[test]
fn delete_rejects_unknown_ids() {
    let dir = tempfile::tempdir().expect("tempdir");
    let err = ModelStore::new(dir.path())
        .delete("nope")
        .expect_err("unknown");
    assert!(matches!(err, ModelError::UnknownModel(_)), "{err:?}");
}

#[test]
fn the_lock_file_does_not_count_as_a_model() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = content();
    let server = TestServer::start(data.clone(), vec![Reply::Serve]);
    let store = store(dir.path(), &server, &data);
    store.ensure(ID, |_, _| {}, &never()).expect("download");
    assert!(dir.path().join(format!("{FILE}.lock")).exists());
    assert_eq!(store.list().len(), 1);
    assert!(store.list()[0].downloaded);
}
