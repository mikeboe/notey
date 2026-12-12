//! The `notey-recorder` binary's CLI subcommands.

use std::fs::File;
use std::process::Command;

use serde_json::Value;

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
