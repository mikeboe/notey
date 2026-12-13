use super::*;
use chrono::DateTime;
use std::os::unix::fs::PermissionsExt;

fn mode(path: &Path) -> u32 {
    fs::metadata(path).expect("metadata").permissions().mode() & 0o777
}

fn record() -> SessionRecord {
    SessionRecord {
        id: "s1".to_owned(),
        transcript_path: PathBuf::from("/vault/transcripts/t.md"),
        source: Some("../meetings/weekly.md".to_owned()),
        started_at: DateTime::parse_from_rfc3339("2026-12-12T14:30:00+01:00").expect("time"),
        model: "cohere-transcribe-2.0".to_owned(),
        echo_cancellation: true,
        streams: StreamRecords {
            me: StreamRecord {
                transcribed_samples: 16_000,
                present: true,
            },
            them: StreamRecord {
                transcribed_samples: 0,
                present: false,
            },
        },
        state: SessionState::Running,
    }
}

#[test]
fn session_and_sessions_dirs_are_user_only() {
    let root = tempfile::tempdir().expect("temp dir");
    let sessions = root.path().join("app").join("sessions");
    let dir = SessionDir::create(&sessions, "s1").expect("create");
    assert_eq!(dir.path(), sessions.join("s1"));
    assert_eq!(mode(&sessions), 0o700);
    assert_eq!(mode(&root.path().join("app")), 0o700);
    assert_eq!(mode(dir.path()), 0o700);
}

#[test]
fn an_existing_session_dir_is_never_reused() {
    let root = tempfile::tempdir().expect("temp dir");
    SessionDir::create(root.path(), "s1").expect("create");
    assert!(matches!(
        SessionDir::create(root.path(), "s1"),
        Err(SpoolError::Io { .. })
    ));
}

#[test]
fn ids_that_are_not_a_plain_name_are_rejected() {
    let root = tempfile::tempdir().expect("temp dir");
    for id in ["", ".", "..", "a/b", "../x", "/abs"] {
        assert!(
            matches!(
                SessionDir::create(root.path(), id),
                Err(SpoolError::InvalidId(_))
            ),
            "{id:?} accepted"
        );
    }
}

#[test]
fn checkpoint_writes_the_documented_json_atomically() {
    let root = tempfile::tempdir().expect("temp dir");
    let dir = SessionDir::create(root.path(), "s1").expect("create");
    dir.checkpoint(&record()).expect("checkpoint");
    let json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("session.json")).expect("read"))
            .expect("json");
    assert_eq!(
        json,
        serde_json::json!({
            "id": "s1",
            "transcriptPath": "/vault/transcripts/t.md",
            "source": "../meetings/weekly.md",
            "startedAt": "2026-12-12T14:30:00+01:00",
            "model": "cohere-transcribe-2.0",
            "echoCancellation": true,
            "streams": {
                "me": {"transcribedSamples": 16000, "present": true},
                "them": {"transcribedSamples": 0, "present": false}
            },
            "state": "running"
        })
    );
    let mut next = record();
    next.state = SessionState::Finishing;
    dir.checkpoint(&next).expect("checkpoint again");
    let mut names: Vec<_> = fs::read_dir(dir.path())
        .expect("list")
        .map(|e| e.expect("entry").file_name())
        .collect();
    names.sort();
    assert_eq!(
        names,
        vec![LOCK_FILE, "session.json"],
        "no temp file left behind"
    );
    let read: SessionRecord =
        serde_json::from_slice(&fs::read(dir.path().join("session.json")).expect("read"))
            .expect("parse");
    assert_eq!(read, next);
}

fn read_wav(path: &Path) -> (hound::WavSpec, Vec<i16>) {
    let mut reader = hound::WavReader::open(path).expect("open wav");
    let spec = reader.spec();
    let samples = reader
        .samples::<i16>()
        .map(|s| s.expect("sample"))
        .collect();
    (spec, samples)
}

#[test]
fn spool_writes_pcm16_16k_mono() {
    let root = tempfile::tempdir().expect("temp dir");
    let dir = SessionDir::create(root.path(), "s1").expect("create");
    let mut spool = dir.spool(Stream::Them).expect("spool");
    spool
        .append(&[0.0, 0.5, -0.5, 1.0, -1.0, 2.0])
        .expect("append");
    assert_eq!(spool.finalize().expect("finalize"), 6);

    let (spec, samples) = read_wav(&dir.path().join("them.wav"));
    assert_eq!(
        (spec.channels, spec.sample_rate, spec.bits_per_sample),
        (1, 16_000, 16)
    );
    assert_eq!(samples, vec![0, 16384, -16384, 32767, -32767, 32767]);
}

#[test]
fn a_crashed_spool_is_still_readable_up_to_the_last_tenth_of_a_second() {
    let root = tempfile::tempdir().expect("temp dir");
    let dir = SessionDir::create(root.path(), "s1").expect("create");
    let mut spool = dir.spool(Stream::Me).expect("spool");
    let total = 16_800;
    for _ in 0..total / 160 {
        spool.append(&[0.25; 160]).expect("append");
    }
    // A crash: no finalize, no drop (hound's drop would finalize).
    std::mem::forget(spool);

    let (_, samples) = read_wav(&dir.path().join("me.wav"));
    assert!(
        samples.len() >= total - FLUSH_SAMPLES,
        "only {} of {total} samples readable",
        samples.len()
    );
    assert!(samples.iter().all(|&s| s == 8192));
}

#[test]
fn remove_deletes_the_whole_session_dir() {
    let root = tempfile::tempdir().expect("temp dir");
    let dir = SessionDir::create(root.path(), "s1").expect("create");
    dir.checkpoint(&record()).expect("checkpoint");
    dir.spool(Stream::Me)
        .expect("spool")
        .finalize()
        .expect("finalize");
    let path = dir.path().to_owned();
    dir.remove().expect("remove");
    assert!(!path.exists());
    assert!(root.path().exists());
}

#[test]
fn remove_deletes_session_json_after_the_audio() {
    let root = tempfile::tempdir().expect("temp dir");
    let dir = SessionDir::create(root.path(), "s1").expect("create");
    dir.checkpoint(&record()).expect("checkpoint");
    // A WAV that can't be removed as a file.
    fs::create_dir_all(dir.path().join("me.wav").join("x")).expect("blocker");
    let path = dir.path().to_owned();

    assert!(dir.remove().is_err());

    assert!(
        path.join(SESSION_FILE).exists(),
        "still recoverable or discardable"
    );
}

#[test]
fn remove_leaves_a_dir_with_foreign_entries() {
    let root = tempfile::tempdir().expect("temp dir");
    let dir = SessionDir::create(root.path(), "s1").expect("create");
    dir.checkpoint(&record()).expect("checkpoint");
    fs::write(dir.path().join("notes.txt"), "x").expect("write");
    let path = dir.path().to_owned();

    assert!(dir.remove().is_err());
    assert!(path.join("notes.txt").exists());
}

#[test]
fn a_session_dir_is_locked_while_open() {
    let root = tempfile::tempdir().expect("temp dir");
    let dir = SessionDir::create(root.path(), "s1").expect("create");
    dir.checkpoint(&record()).expect("checkpoint");
    let path = dir.path().to_owned();
    assert!(path.join(LOCK_FILE).exists());

    assert!(matches!(SessionDir::open(&path), Err(SpoolError::Busy(_))));
    drop(dir);
    let (again, _) = SessionDir::open(&path).expect("free once the first is gone");
    assert!(matches!(SessionDir::open(&path), Err(SpoolError::Busy(_))));
    again.remove().expect("remove deletes the lock file too");
    assert!(!path.exists());
}

#[test]
fn the_lock_file_is_deleted_last_after_session_json() {
    // While deleting, the lock stays held on the same inode until the
    // record is gone: a concurrent `open` is either Busy (record still
    // there) or fails to read the record; it never locks a fresh `.lock`
    // next to a record whose audio is being deleted.
    let n = SESSION_ENTRIES.len();
    assert_eq!(&SESSION_ENTRIES[n - 2..], &[SESSION_FILE, LOCK_FILE]);
}

#[test]
fn open_during_a_removal_never_succeeds() {
    let root = tempfile::tempdir().expect("temp dir");
    let dir = SessionDir::create(root.path(), "s1").expect("create");
    dir.checkpoint(&record()).expect("checkpoint");
    let path = dir.path().to_owned();
    // Removal under way: audio gone, record still there, lock held.
    fs::write(path.join("me.wav"), b"x").expect("wav");
    fs::remove_file(path.join("me.wav")).expect("delete audio");
    assert!(matches!(SessionDir::open(&path), Err(SpoolError::Busy(_))));
    // Record gone, lock file still there (and held).
    fs::remove_file(path.join(SESSION_FILE)).expect("delete record");
    assert!(SessionDir::open(&path).is_err());
    drop(dir);
    // Even with the lock free, a directory without a record is no session.
    assert!(SessionDir::open(&path).is_err());
    assert!(!path.join(SESSION_FILE).exists());
}

#[test]
fn a_record_that_vanished_before_the_lock_is_not_a_session() {
    let root = tempfile::tempdir().expect("temp dir");
    let dir = SessionDir::create(root.path(), "s1").expect("create");
    let path = dir.path().to_owned();
    drop(dir);
    // As if the record had been read, then deleted by a finishing owner,
    // before this process locked: the re-read under the lock decides.
    let lock = lock(&path).expect("lock");
    assert!(matches!(
        reread_locked(&path),
        Err(SpoolError::NotASession(_))
    ));
    drop(lock);
}

#[test]
fn the_shared_listing_reads_spools_at_this_sample_rate() {
    assert_eq!(
        notey_recorder_protocol::spool::SAMPLE_RATE as usize,
        SAMPLE_RATE
    );
}
