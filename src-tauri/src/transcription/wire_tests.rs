//! The wire contract with the webview: every `transcription://` event
//! payload and the `transcription_start` / `transcription_status` shapes, as
//! Tauri serializes them (serde_json), pinned by the golden fixture
//! `fixtures/wire.json`. A frontend test reads the same file, so a key that
//! changes here fails on both sides.
//!
//! Changing the contract on purpose: run
//! `NOTEY_UPDATE_WIRE_FIXTURE=1 cargo test -p notey --lib wire`, review the
//! diff of `wire.json`, and update the frontend with it.

use std::path::Path;

use notey_recorder_protocol::{FinishStatus, NoticeCode, Phase};
use serde::Serialize;
use serde_json::{Value, json};

use super::quit::QuitChoice;
use super::supervisor::{
    DiscardedPayload, DownloadPayload, DownloadProgress, ErrorNotice, ErrorPayload,
    FinishedPayload, LevelPayload, ModelFailurePayload, ModelInfo, ModelState, NoticeKind,
    NoticePayload, StartRequest, StartResponse, Status, Streams, SupervisorEvent,
    TranscriptionError,
};
use super::{QUIT_REQUESTED, quit_requested_payload};

const FIXTURE: &str = "src/transcription/fixtures/wire.json";

const SESSION_ID: &str = "0b6f4f2e-8f0c-4d5e-9a57-3c1f2b7d9e10";
const TRANSCRIPT: &str = "/Users/me/vault/transcripts/2026-12-12 1430 Weekly.md";
const STARTED_AT: &str = "2026-12-12T14:30:00+01:00";
const MODEL: &str = "cohere-transcribe-2.0";
const NANO: &str = "cohere-transcribe-2.0-nano";

fn to_value<T: Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("serializable")
}

fn status(phase: Phase) -> Status {
    Status {
        session_id: SESSION_ID.to_owned(),
        transcript_path: TRANSCRIPT.to_owned(),
        started_at: STARTED_AT.to_owned(),
        phase,
        backlog_seconds: 2.5,
        streams: Streams {
            me: true,
            them: true,
        },
        model: MODEL.to_owned(),
    }
}

fn download_failed() -> ModelFailurePayload {
    ModelFailurePayload {
        code: "DOWNLOAD_FAILED".to_owned(),
        detail: Some(
            "download of cohere-transcribe-2.0-nano failed after 4 attempt(s): HTTP 503".to_owned(),
        ),
    }
}

/// Every variant, so a new one cannot be added without the fixture: the
/// matches below have no wildcard arm.
fn phases() -> Vec<Phase> {
    let all = vec![
        Phase::Starting,
        Phase::Downloading,
        Phase::Transcribing,
        Phase::Finishing,
    ];
    for phase in &all {
        match phase {
            Phase::Starting | Phase::Downloading | Phase::Transcribing | Phase::Finishing => {}
        }
    }
    all
}

fn finish_statuses() -> Vec<FinishStatus> {
    let all = vec![FinishStatus::Done, FinishStatus::Recovered];
    for status in &all {
        match status {
            FinishStatus::Done | FinishStatus::Recovered => {}
        }
    }
    all
}

fn notice_kinds() -> Vec<NoticeKind> {
    let notices = [
        NoticeCode::MicDenied,
        NoticeCode::SystemAudioSilent,
        NoticeCode::SystemAudioUnavailable,
        NoticeCode::DownloadFailed,
        NoticeCode::AutoStopped,
        NoticeCode::SleepStopped,
        NoticeCode::EngineFailed,
        NoticeCode::Interrupted,
    ];
    for code in &notices {
        match code {
            NoticeCode::MicDenied
            | NoticeCode::SystemAudioSilent
            | NoticeCode::SystemAudioUnavailable
            | NoticeCode::DownloadFailed
            | NoticeCode::AutoStopped
            | NoticeCode::SleepStopped
            | NoticeCode::EngineFailed
            | NoticeCode::Interrupted => {}
        }
    }
    let errors = [ErrorNotice::WriteFailed, ErrorNotice::CaptureFailed];
    for code in &errors {
        match code {
            ErrorNotice::WriteFailed | ErrorNotice::CaptureFailed => {}
        }
    }
    notices
        .into_iter()
        .map(NoticeKind::Notice)
        .chain(errors.into_iter().map(NoticeKind::Error))
        .collect()
}

/// One sample per payload shape of every broadcast event.
fn events() -> Vec<SupervisorEvent> {
    let events = vec![
        SupervisorEvent::State(Some(status(Phase::Transcribing))),
        SupervisorEvent::State(None),
        SupervisorEvent::Level(LevelPayload {
            me: 0.5,
            them: 0.25,
        }),
        SupervisorEvent::Notice(NoticePayload {
            code: NoticeKind::Notice(NoticeCode::EngineFailed),
            detail: Some("the speech engine failed: …".to_owned()),
            session_id: None,
        }),
        SupervisorEvent::Notice(NoticePayload {
            code: NoticeKind::Notice(NoticeCode::Interrupted),
            detail: None,
            session_id: Some(SESSION_ID.to_owned()),
        }),
        SupervisorEvent::Notice(NoticePayload {
            code: NoticeKind::Error(ErrorNotice::WriteFailed),
            detail: Some("disk full".to_owned()),
            session_id: Some(SESSION_ID.to_owned()),
        }),
        SupervisorEvent::Download(DownloadPayload {
            model_id: "cohere-transcribe-2.0".to_owned(),
            received: 1_048_576,
            total: 4_194_304,
        }),
        SupervisorEvent::Finished(FinishedPayload {
            session_id: SESSION_ID.to_owned(),
            transcript_path: TRANSCRIPT.to_owned(),
            status: FinishStatus::Done,
        }),
        SupervisorEvent::Error(ErrorPayload {
            code: "SESSION_FAILED".to_owned(),
            detail: Some("the speech engine failed; the session is kept for recovery".to_owned()),
            session_id: SESSION_ID.to_owned(),
            transcript_path: TRANSCRIPT.to_owned(),
        }),
        SupervisorEvent::Error(ErrorPayload {
            code: "SESSION_FAILED".to_owned(),
            detail: None,
            session_id: SESSION_ID.to_owned(),
            transcript_path: TRANSCRIPT.to_owned(),
        }),
        SupervisorEvent::Discarded(DiscardedPayload {
            session_id: SESSION_ID.to_owned(),
        }),
        SupervisorEvent::Model(ModelState {
            id: NANO.to_owned(),
            downloaded: false,
            download: Some(DownloadProgress {
                received: 104_857_600,
                total: 527_797_280,
            }),
            error: None,
        }),
        SupervisorEvent::Model(ModelState {
            id: NANO.to_owned(),
            downloaded: true,
            download: None,
            error: None,
        }),
        SupervisorEvent::Model(ModelState {
            id: NANO.to_owned(),
            downloaded: false,
            download: None,
            error: Some(download_failed()),
        }),
    ];
    for event in &events {
        match event {
            SupervisorEvent::State(_)
            | SupervisorEvent::Level(_)
            | SupervisorEvent::Notice(_)
            | SupervisorEvent::Download(_)
            | SupervisorEvent::Finished(_)
            | SupervisorEvent::Error(_)
            | SupervisorEvent::Discarded(_)
            | SupervisorEvent::Model(_) => {}
        }
    }
    events
}

/// A listing with each state of a model: downloaded, downloading, failed.
fn models() -> Vec<ModelInfo> {
    let info = |id: &str, name: &str, bytes| ModelInfo {
        id: id.to_owned(),
        name: name.to_owned(),
        bytes,
        downloaded: false,
        download: None,
        error: None,
    };
    vec![
        ModelInfo {
            downloaded: true,
            ..info(MODEL, "Cohere Transcribe 2", 2_352_361_856)
        },
        ModelInfo {
            download: Some(DownloadProgress {
                received: 104_857_600,
                total: 527_797_280,
            }),
            ..info(NANO, "Cohere Transcribe 2 Nano", 527_797_280)
        },
        ModelInfo {
            error: Some(download_failed()),
            ..info(NANO, "Cohere Transcribe 2 Nano", 527_797_280)
        },
    ]
}

/// The contract as the backend produces it now.
fn contract() -> Value {
    let mut by_name = serde_json::Map::new();
    for event in events() {
        let samples = by_name
            .entry(event.name())
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Value::Array(samples) = samples {
            samples.push(to_value(&event));
        }
    }
    by_name.insert(
        QUIT_REQUESTED.to_owned(),
        Value::Array(vec![quit_requested_payload()]),
    );
    let already_running = TranscriptionError {
        transcript_path: Some(TRANSCRIPT.to_owned()),
        ..TranscriptionError::new("ALREADY_RUNNING", None)
    };
    json!({
        "$comment": [
            "Golden wire contract between Notey's backend (src-tauri/src/transcription*.rs) and the webview.",
            "Checked by src-tauri/src/transcription/wire_tests.rs; keys are camelCase and stable.",
            "events: Tauri event name -> sample payloads (every payload shape).",
            "commands: Tauri command -> args the webview sends (deserialized by the backend) and what it returns.",
            "enums: every value of the enums inside the payloads.",
            "Regenerate on purpose with NOTEY_UPDATE_WIRE_FIXTURE=1 cargo test -p notey --lib wire, then update the frontend."
        ],
        "events": by_name,
        "commands": {
            "transcription_start": {
                "args": {
                    "request": {
                        "transcriptPath": TRANSCRIPT,
                        "source": "../meetings/weekly.md",
                        "model": "cohere-transcribe-2.0",
                        "echoCancellation": true
                    }
                },
                "ok": to_value(&StartResponse { session_id: SESSION_ID.to_owned() }),
                "err": [
                    to_value(&already_running),
                    to_value(&TranscriptionError::new("START_FAILED", Some("the sidecar did not start".to_owned()))),
                ],
            },
            "transcription_status": {
                "args": {},
                "ok": [to_value(&Some(status(Phase::Transcribing))), to_value(&None::<Status>)],
            },
            "transcription_confirm_quit": {
                "args": [{ "choice": "stop_and_finish" }, { "choice": "cancel" }],
            },
            "transcription_models": {
                "args": {},
                "ok": to_value(&models()),
            },
            "transcription_model_download": { "args": { "modelId": NANO } },
            "transcription_model_cancel": { "args": { "modelId": NANO } },
            "transcription_model_delete": {
                "args": { "modelId": NANO },
                "err": [
                    to_value(&TranscriptionError::new("MODEL_IN_USE", None)),
                    to_value(&TranscriptionError::new("MODEL_BUSY", None)),
                ],
            },
        },
        "enums": {
            "phase": phases().iter().map(to_value).collect::<Vec<_>>(),
            "finishStatus": finish_statuses().iter().map(to_value).collect::<Vec<_>>(),
            "noticeCode": notice_kinds().iter().map(to_value).collect::<Vec<_>>(),
        },
    })
}

fn fixture_path() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(FIXTURE)
}

#[test]
fn the_wire_contract_matches_the_golden_fixture() {
    let actual = contract();
    let pretty = serde_json::to_string_pretty(&actual).expect("json") + "\n";
    if std::env::var_os("NOTEY_UPDATE_WIRE_FIXTURE").is_some() {
        std::fs::write(fixture_path(), &pretty).expect("write the fixture");
    }
    let golden: Value =
        serde_json::from_str(&std::fs::read_to_string(fixture_path()).expect("read the fixture"))
            .expect("the fixture is JSON");
    assert!(
        golden == actual,
        "the wire contract changed; if on purpose, regenerate {FIXTURE} (see the module docs).\nNow:\n{pretty}"
    );
}

#[test]
fn the_fixtures_command_args_deserialize_as_the_backend_expects() {
    let golden: Value =
        serde_json::from_str(&std::fs::read_to_string(fixture_path()).expect("read the fixture"))
            .expect("the fixture is JSON");
    let commands = &golden["commands"];
    let request: StartRequest =
        serde_json::from_value(commands["transcription_start"]["args"]["request"].clone())
            .expect("a start request");
    assert_eq!(
        request,
        StartRequest {
            transcript_path: TRANSCRIPT.to_owned(),
            source: Some("../meetings/weekly.md".to_owned()),
            model: "cohere-transcribe-2.0".to_owned(),
            echo_cancellation: true,
        }
    );
    let choices: Vec<QuitChoice> = commands["transcription_confirm_quit"]["args"]
        .as_array()
        .expect("samples")
        .iter()
        .map(|args| serde_json::from_value(args["choice"].clone()).expect("a quit choice"))
        .collect();
    assert_eq!(choices, [QuitChoice::StopAndFinish, QuitChoice::Cancel]);
    // The model commands take `modelId` (Tauri maps it to `model_id`).
    for command in [
        "transcription_model_download",
        "transcription_model_cancel",
        "transcription_model_delete",
    ] {
        let args = commands[command]["args"].as_object().expect("args");
        assert_eq!(args.keys().collect::<Vec<_>>(), ["modelId"], "{command}");
    }
    // The listing round-trips through the type the sidecar's output is read into.
    let listed: Vec<ModelInfo> =
        serde_json::from_value(commands["transcription_models"]["ok"].clone()).expect("listing");
    assert_eq!(listed, models());
}
