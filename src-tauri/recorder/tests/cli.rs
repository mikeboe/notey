//! The `notey-recorder` binary's CLI subcommands.

use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::Duration;

use notey_recorder::protocol::{ModelEvent, ModelFailure, decode_line};
use serde_json::Value;
use sha2::{Digest, Sha256};

fn recorder() -> Command {
    Command::new(env!("CARGO_BIN_EXE_notey-recorder"))
}

#[test]
fn models_prints_the_catalog_as_json() {
    let dir = tempfile::tempdir().expect("tempdir");
    // A complete nano file (sparse, exact catalog size); the big model absent.
    File::create(dir.path().join("cohere-transcribe-2.0-nano-Q8_0.gguf"))
        .and_then(|f| f.set_len(527_797_280))
        .expect("nano file");
    // A partial download does not count.
    File::create(dir.path().join("cohere-transcribe-2.0-Q8_0.gguf.part")).expect("part");

    let out = recorder()
        .arg("models")
        .arg("--dir")
        .arg(dir.path())
        .output()
        .expect("run");

    assert!(out.status.success(), "{out:?}");
    let json: Value = serde_json::from_slice(&out.stdout).expect("stdout is JSON");
    assert_eq!(
        json,
        serde_json::json!([
            {"id": "cohere-transcribe-2.0", "name": "Cohere Transcribe 2",
             "bytes": 2_352_361_856u64, "downloaded": false},
            {"id": "cohere-transcribe-2.0-nano", "name": "Cohere Transcribe 2 Nano",
             "bytes": 527_797_280u64, "downloaded": true},
        ])
    );
}

#[test]
fn models_of_a_missing_dir_lists_nothing_downloaded() {
    let dir = tempfile::tempdir().expect("tempdir");
    let out = recorder()
        .args(["models", "--dir"])
        .arg(dir.path().join("missing"))
        .output()
        .expect("run");

    assert!(out.status.success(), "{out:?}");
    let json: Vec<Value> = serde_json::from_slice(&out.stdout).expect("JSON array");
    assert_eq!(json.len(), 2);
    assert!(json.iter().all(|m| m["downloaded"] == false));
}

#[test]
fn models_without_dir_is_a_usage_error() {
    let out = recorder().arg("models").output().expect("run");
    assert_eq!(out.status.code(), Some(2), "{out:?}");
    assert!(out.stdout.is_empty());
    assert!(!out.stderr.is_empty());
}

#[test]
fn no_arguments_exits_zero() {
    let out = recorder().output().expect("run");
    assert!(out.status.success(), "{out:?}");
}

// ---------------------------------------------------------------- download / delete

/// Test weights: several 64 KiB chunks.
fn weights() -> Vec<u8> {
    (0..400_000u32).map(|i| (i % 251) as u8).collect()
}

/// Serves `content` with 200 to every request, `pause` after each 64 KiB.
fn serve(content: Vec<u8>, pause: Duration) -> String {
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
                for chunk in content.chunks(64 * 1024) {
                    if conn.write_all(chunk).and_then(|()| conn.flush()).is_err() {
                        return;
                    }
                    thread::sleep(pause);
                }
            });
        }
    });
    url
}

/// A catalog file with the test model `m.gguf` for `content`.
fn catalog(dir: &Path, content: &[u8]) -> std::path::PathBuf {
    let sha: String = Sha256::digest(content)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let path = dir.join("catalog.json");
    fs::write(
        &path,
        format!(
            r#"[{{"id":"test-model","repo":"acme/m","revision":"r1","file":"m.gguf","bytes":{},"sha256":"{sha}"}}]"#,
            content.len()
        ),
    )
    .expect("catalog");
    path
}

fn spawn_model_command(sub: &str, models: &Path, catalog: &Path, url: &str, id: &str) -> Child {
    recorder()
        .arg(sub)
        .arg("--dir")
        .arg(models)
        .args(["--model", id, "--test-model-catalog"])
        .arg(catalog)
        .args(["--test-model-base-url", url])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn")
}

/// Every event line until the process closes its stdout.
fn events_of(child: &mut Child) -> Vec<ModelEvent> {
    let stdout = child.stdout.take().expect("stdout");
    BufReader::new(stdout)
        .lines()
        .map(|l| decode_line::<ModelEvent>(&l.expect("line")).expect("a model event"))
        .collect()
}

#[test]
fn download_prints_progress_and_ends_with_done() {
    let dir = tempfile::tempdir().expect("tempdir");
    let content = weights();
    let catalog = catalog(dir.path(), &content);
    let url = serve(content.clone(), Duration::ZERO);
    let models = dir.path().join("models");

    let mut child = spawn_model_command("download", &models, &catalog, &url, "test-model");
    let events = events_of(&mut child);
    let status = child.wait().expect("wait");

    assert!(status.success(), "{status:?}");
    assert_eq!(events.last(), Some(&ModelEvent::Done), "{events:?}");
    let total = content.len() as u64;
    assert!(events.contains(&ModelEvent::Progress {
        received: total,
        total
    }));
    assert_eq!(fs::read(models.join("m.gguf")).expect("model"), content);
}

#[test]
fn download_cancels_when_stdin_closes_and_keeps_the_part() {
    let dir = tempfile::tempdir().expect("tempdir");
    let content = weights();
    let catalog = catalog(dir.path(), &content);
    let url = serve(content.clone(), Duration::from_millis(300));
    let models = dir.path().join("models");

    let mut child = spawn_model_command("download", &models, &catalog, &url, "test-model");
    let stdout = child.stdout.take().expect("stdout");
    let mut lines = BufReader::new(stdout).lines();
    // Wait until bytes arrived, then close stdin.
    loop {
        let line = lines.next().expect("a line").expect("line");
        if let ModelEvent::Progress { received, .. } = decode_line(&line).expect("event")
            && received > 0
        {
            break;
        }
    }
    drop(child.stdin.take());
    let rest: Vec<ModelEvent> = lines
        .map(|l| decode_line(&l.expect("line")).expect("event"))
        .collect();
    let status = child.wait().expect("wait");

    assert_eq!(rest.last(), Some(&ModelEvent::Cancelled), "{rest:?}");
    assert!(status.success(), "{status:?}");
    let kept = fs::metadata(models.join("m.gguf.part"))
        .expect("part kept")
        .len();
    assert!(kept > 0 && kept < content.len() as u64, "kept {kept}");
    assert!(!models.join("m.gguf").exists());
}

#[test]
fn download_of_an_unknown_model_fails() {
    let dir = tempfile::tempdir().expect("tempdir");
    let content = weights();
    let catalog = catalog(dir.path(), &content);
    let url = serve(content, Duration::ZERO);

    let mut child = spawn_model_command("download", dir.path(), &catalog, &url, "nope");
    let events = events_of(&mut child);
    let status = child.wait().expect("wait");

    assert!(!status.success());
    assert!(
        matches!(
            events.last(),
            Some(ModelEvent::Failed {
                code: ModelFailure::UnknownModel,
                ..
            })
        ),
        "{events:?}"
    );
}

#[test]
fn delete_removes_the_model_unless_it_is_being_written() {
    let dir = tempfile::tempdir().expect("tempdir");
    let content = weights();
    let catalog = catalog(dir.path(), &content);
    let url = serve(content.clone(), Duration::ZERO);
    let models = dir.path().join("models");
    fs::create_dir_all(&models).expect("models");
    fs::write(models.join("m.gguf"), &content).expect("model");

    // Another process (here: this one) writes it: refused.
    let held = File::create(models.join("m.gguf.lock")).expect("lock file");
    held.lock().expect("lock");
    let mut child = spawn_model_command("delete", &models, &catalog, &url, "test-model");
    let events = events_of(&mut child);
    assert!(!child.wait().expect("wait").success());
    assert!(
        matches!(
            events.as_slice(),
            [ModelEvent::Failed {
                code: ModelFailure::Busy,
                ..
            }]
        ),
        "{events:?}"
    );
    assert!(models.join("m.gguf").exists());
    drop(held);

    let mut child = spawn_model_command("delete", &models, &catalog, &url, "test-model");
    let events = events_of(&mut child);
    assert!(child.wait().expect("wait").success());
    assert_eq!(events, [ModelEvent::Done]);
    assert!(!models.join("m.gguf").exists());
}
