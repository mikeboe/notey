use notey_recorder_protocol::{
    Command, Event, FinishStatus, NoticeCode, PROTOCOL_VERSION, Phase, Stream, decode_line,
    encode_line,
};
use serde_json::{Value, json};

fn to_value<T: serde::Serialize>(v: &T) -> Value {
    serde_json::to_value(v).expect("serialize")
}

#[test]
fn hello_serializes_to_documented_json() {
    let hello = Event::Hello {
        protocol: PROTOCOL_VERSION,
        version: "0.1.0".into(),
    };
    assert_eq!(
        to_value(&hello),
        json!({"event": "hello", "protocol": 1, "version": "0.1.0"})
    );
}

#[test]
fn start_command_parses_from_sdd_shape() {
    let line = r#"{"cmd":"start","sessionId":"8f1c","transcriptPath":"/v/transcripts/a.md","source":"../notes/a.md","startedAt":"2026-12-12T14:30:00+01:00","model":"cohere-transcribe-2.0","modelsDir":"/m","sessionsDir":"/s","vadPath":"/r/silero-vad-v6.2-F32.gguf","echoCancellation":true,"excludePids":[4242]}"#;
    let cmd: Command = decode_line(line).expect("decode");
    assert_eq!(
        cmd,
        Command::Start {
            session_id: "8f1c".into(),
            transcript_path: "/v/transcripts/a.md".into(),
            source: Some("../notes/a.md".into()),
            started_at: "2026-12-12T14:30:00+01:00".into(),
            model: "cohere-transcribe-2.0".into(),
            models_dir: "/m".into(),
            sessions_dir: "/s".into(),
            vad_path: "/r/silero-vad-v6.2-F32.gguf".into(),
            echo_cancellation: true,
            exclude_pids: vec![4242],
        }
    );
}

#[test]
fn start_without_source_omits_the_field() {
    let cmd = Command::Start {
        session_id: "x".into(),
        transcript_path: "/t.md".into(),
        source: None,
        started_at: "2026-12-12T14:30:00Z".into(),
        model: "cohere-transcribe-2.0-nano".into(),
        models_dir: "/m".into(),
        sessions_dir: "/s".into(),
        vad_path: "/v".into(),
        echo_cancellation: false,
        exclude_pids: vec![],
    };
    let v = to_value(&cmd);
    assert_eq!(v["cmd"], "start");
    assert!(v.get("source").is_none());
}

#[test]
fn unit_commands_are_bare_tags() {
    assert_eq!(to_value(&Command::Stop), json!({"cmd": "stop"}));
    assert_eq!(to_value(&Command::Status), json!({"cmd": "status"}));
    assert_eq!(to_value(&Command::Retry), json!({"cmd": "retry"}));
    assert_eq!(to_value(&Event::Started), json!({"event": "started"}));
}

#[test]
fn notice_codes_use_screaming_snake_case() {
    let cases = [
        (NoticeCode::MicDenied, "MIC_DENIED"),
        (NoticeCode::SystemAudioSilent, "SYSTEM_AUDIO_SILENT"),
        (
            NoticeCode::SystemAudioUnavailable,
            "SYSTEM_AUDIO_UNAVAILABLE",
        ),
        (NoticeCode::DownloadFailed, "DOWNLOAD_FAILED"),
        (NoticeCode::AutoStopped, "AUTO_STOPPED"),
        (NoticeCode::SleepStopped, "SLEEP_STOPPED"),
        (NoticeCode::EngineFailed, "ENGINE_FAILED"),
        (NoticeCode::Interrupted, "INTERRUPTED"),
    ];
    for (code, spelling) in cases {
        assert_eq!(to_value(&code), json!(spelling));
    }
    let notice = Event::Notice {
        code: NoticeCode::MicDenied,
        detail: None,
    };
    assert_eq!(
        to_value(&notice),
        json!({"event": "notice", "code": "MIC_DENIED"})
    );
}

#[test]
fn line_event_uses_camel_case_and_stream_names() {
    let line = Event::Line {
        stream: Stream::Them,
        t0: "2026-12-12T14:30:15+01:00".into(),
        text: "Hallo".into(),
        lang: "de".into(),
    };
    assert_eq!(
        to_value(&line),
        json!({"event": "line", "stream": "them", "t0": "2026-12-12T14:30:15+01:00", "text": "Hallo", "lang": "de"})
    );
}

#[test]
fn encode_line_is_one_newline_terminated_line() {
    let line = encode_line(&Event::Started).expect("encode");
    assert_eq!(line, "{\"event\":\"started\"}\n");
    assert_eq!(line.matches('\n').count(), 1);
}

#[test]
fn decode_line_tolerates_trailing_newline_and_rejects_garbage() {
    let ev: Event = decode_line("{\"event\":\"started\"}\r\n").expect("decode");
    assert_eq!(ev, Event::Started);
    assert!(decode_line::<Event>("{\"event\":\"nope\"}").is_err());
    assert!(decode_line::<Command>("not json").is_err());
}

fn all_commands() -> Vec<Command> {
    vec![
        Command::Start {
            session_id: "s".into(),
            transcript_path: "/t.md".into(),
            source: Some("n.md".into()),
            started_at: "2026-12-12T14:30:00Z".into(),
            model: "cohere-transcribe-2.0".into(),
            models_dir: "/m".into(),
            sessions_dir: "/s".into(),
            vad_path: "/v".into(),
            echo_cancellation: true,
            exclude_pids: vec![1, 2],
        },
        Command::Stop,
        Command::Recover {
            session_id: "s".into(),
            sessions_dir: "/s".into(),
            models_dir: "/m".into(),
            vad_path: "/v".into(),
        },
        Command::Discard {
            session_id: "s".into(),
            sessions_dir: "/s".into(),
        },
        Command::Status,
        Command::Retry,
    ]
}

fn all_events() -> Vec<Event> {
    let mut events = vec![
        Event::Hello {
            protocol: PROTOCOL_VERSION,
            version: "1.2.3".into(),
        },
        Event::Started,
        Event::Level {
            me: 0.25,
            them: 1.0,
        },
        Event::Download {
            received: 10,
            total: 2_352_361_856,
        },
        Event::Line {
            stream: Stream::Me,
            t0: "2026-12-12T14:30:12+01:00".into(),
            text: "Hi".into(),
            lang: "en".into(),
        },
        Event::Notice {
            code: NoticeCode::DownloadFailed,
            detail: Some("sha mismatch".into()),
        },
        Event::Finished {
            status: FinishStatus::Done,
        },
        Event::Finished {
            status: FinishStatus::Recovered,
        },
        Event::Error {
            code: "ENGINE_LOAD".into(),
            detail: Some("bad file".into()),
        },
    ];
    for phase in [
        Phase::Starting,
        Phase::Downloading,
        Phase::Transcribing,
        Phase::Finishing,
    ] {
        events.push(Event::Phase {
            phase,
            backlog_seconds: 2.5,
        });
    }
    events
}

#[test]
fn every_command_round_trips() {
    for cmd in all_commands() {
        let line = encode_line(&cmd).expect("encode");
        assert_eq!(
            decode_line::<Command>(&line).expect("decode"),
            cmd,
            "{line}"
        );
    }
}

#[test]
fn every_event_round_trips() {
    for ev in all_events() {
        let line = encode_line(&ev).expect("encode");
        assert_eq!(decode_line::<Event>(&line).expect("decode"), ev, "{line}");
    }
}

#[test]
fn phase_and_status_spelling() {
    assert_eq!(
        to_value(&Event::Phase {
            phase: Phase::Downloading,
            backlog_seconds: 12.5,
        }),
        json!({"event": "phase", "phase": "downloading", "backlogSeconds": 12.5})
    );
    assert_eq!(
        to_value(&Event::Finished {
            status: FinishStatus::Recovered
        }),
        json!({"event": "finished", "status": "recovered"})
    );
}

#[test]
fn model_events_of_the_download_and_delete_subcommands() {
    use notey_recorder_protocol::{ModelEvent, ModelFailure};
    let cases = [
        (
            ModelEvent::Progress {
                received: 5,
                total: 10,
            },
            json!({"event": "progress", "received": 5, "total": 10}),
        ),
        (ModelEvent::Done, json!({"event": "done"})),
        (ModelEvent::Cancelled, json!({"event": "cancelled"})),
        (
            ModelEvent::Failed {
                code: ModelFailure::DownloadFailed,
                detail: "HTTP 404".to_owned(),
            },
            json!({"event": "failed", "code": "DOWNLOAD_FAILED", "detail": "HTTP 404"}),
        ),
    ];
    for (event, wire) in cases {
        assert_eq!(to_value(&event), wire);
        assert_eq!(
            decode_line::<ModelEvent>(&encode_line(&event).expect("encode")).expect("decode"),
            event
        );
    }
    let codes: Vec<Value> = [
        ModelFailure::UnknownModel,
        ModelFailure::DownloadFailed,
        ModelFailure::Busy,
        ModelFailure::Io,
    ]
    .iter()
    .map(to_value)
    .collect();
    assert_eq!(
        codes,
        [
            json!("UNKNOWN_MODEL"),
            json!("DOWNLOAD_FAILED"),
            json!("MODEL_BUSY"),
            json!("IO_FAILED")
        ]
    );
}
