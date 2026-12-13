//! Queued chunks live in the spool, not in memory (perf finding F2): while
//! the engine is pending for minutes, the controller's queue holds only
//! `(t0, len)` per chunk and reads the audio back when it hands the chunk to
//! the engine.

use std::path::Path;
use std::sync::Mutex;

use super::*;
use crate::engine::{self, EngineError, Transcription};
use crate::source::WavSource;

/// Minutes of audio the engine stays pending for.
const MINUTES: u64 = 3;
const SAMPLES: u64 = MINUTES * 60 * SAMPLE_RATE as u64;
/// Peak amplitude of the fixture: below half of i16's range, so the spool's
/// PCM16 round trip gives back exactly the samples the source delivered.
const AMPLITUDE: i32 = 3000;

/// Speech when a frame's RMS is over 0.01 (the sidecar's energy VAD).
struct Energy;

impl SpeechScorer for Energy {
    fn frame_samples(&self) -> usize {
        512
    }

    fn score(&mut self, pcm: &[f32]) -> Result<Vec<f32>, VadError> {
        Ok(pcm
            .chunks(512)
            .map(|f| {
                let power = f.iter().map(|s| s * s).sum::<f32>() / f.len() as f32;
                if power.sqrt() > 0.01 { 0.9 } else { 0.0 }
            })
            .collect())
    }
}

/// Noise (so every slice of the clip is unique) for 8 s of every 10 s, then
/// 2 s of silence; returns the samples as [`WavSource`] delivers them.
fn write_clip(path: &Path) -> Vec<f32> {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: SAMPLE_RATE as u32,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec).expect("create clip");
    let mut seed: u32 = 0x2545_f491;
    let mut samples = Vec::with_capacity(SAMPLES as usize);
    for i in 0..SAMPLES {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let speech = (i / SAMPLE_RATE as u64) % 10 < 8;
        let s = if speech {
            i16::try_from(i64::from(seed >> 16) % i64::from(2 * AMPLITUDE) - i64::from(AMPLITUDE))
                .expect("in range")
        } else {
            0
        };
        w.write_sample(s).expect("write clip");
        samples.push(f32::from(s) / 32768.0);
    }
    w.finalize().expect("finalize clip");
    samples
}

/// Records every chunk it is given; answers with the chunk's number.
#[derive(Clone, Default)]
struct Recording(Arc<Mutex<Vec<Vec<f32>>>>);

impl SpeechEngine for Recording {
    fn transcribe(&mut self, samples: &[f32]) -> Result<Transcription, EngineError> {
        let mut chunks = self.0.lock().expect("chunks");
        chunks.push(samples.to_vec());
        Ok(Transcription {
            text: format!("chunk {}", chunks.len()),
            language: None,
        })
    }
}

/// Whether `chunk` is a slice of `clip`: found by its first noise samples
/// (unique in the clip), then compared whole.
fn in_clip(clip: &[f32], chunk: &[f32]) -> bool {
    let Some(k) = chunk.iter().position(|&s| s != 0.0) else {
        return false;
    };
    let key = &chunk[k..chunk.len().min(k + 16)];
    clip.windows(key.len())
        .position(|w| w == key)
        .and_then(|p| p.checked_sub(k))
        .and_then(|t0| clip.get(t0..t0 + chunk.len()))
        .is_some_and(|slice| slice == chunk)
}

struct Run {
    chunks: Vec<Vec<f32>>,
    body: String,
    peak_resident: u64,
}

/// Runs a session over `clip`; with `pending`, the engine stays pending
/// until the whole clip is captured and queued. Without `spool`, the stream
/// has no spool writer, as after a failed spool: its chunks are held in
/// memory ([`ChunkAudio::Held`]).
fn run(dir: &Path, clip: &Path, pending: bool, spool: bool) -> Run {
    let transcript = dir.join("vault/transcripts/t.md");
    fs::create_dir_all(transcript.parent().expect("parent")).expect("vault");
    let config = SessionConfig {
        id: "s1".to_owned(),
        transcript_path: transcript.clone(),
        source: None,
        started_at: DateTime::parse_from_rfc3339("2026-12-12T14:30:00+01:00").expect("time"),
        model: "test".to_owned(),
        echo_cancellation: false,
        sessions_dir: dir.join("sessions"),
    };
    let recording = Recording::default();
    let (gate, gated) = engine::gate();
    let engine: Box<dyn SpeechEngine> = if pending {
        Box::new(gated)
    } else {
        Box::new(recording.clone())
    };
    let source = WavSource::open(clip, Stream::Me).expect("clip");
    let (session, _events) = if spool {
        Session::start(config, vec![Box::new(source)], engine, |_| {
            Ok::<_, VadError>(Energy)
        })
        .expect("start")
    } else {
        let dir = SessionDir::create(&config.sessions_dir, &config.id).expect("session dir");
        let (spools, record, writer) = prepare(&dir, &config, &[Stream::Me]).expect("prepare");
        // Nothing reaches the spool any more, as after an append failed.
        drop(spools);
        let plan = StreamPlan {
            source: Box::new(source) as Box<dyn AudioSource>,
            scorer: Energy,
            spool: None,
            origin: 0,
        };
        Session::launch_with(
            dir,
            record,
            writer,
            vec![plan],
            engine,
            FinishStatus::Done,
            Some(AutoStop::default()),
        )
        .expect("launch")
    };
    if pending {
        // Every chunk of the clip queued: the backlog reaches the last
        // chunk's end (the clip ends in 2 s of silence).
        let deadline = Instant::now() + Duration::from_secs(60);
        let want = (SAMPLES - 2 * SAMPLE_RATE as u64) as f64 / SAMPLE_RATE as f64 - 1.0;
        while session.backlog_seconds() < want {
            assert!(Instant::now() < deadline, "{}", session.backlog_seconds());
            thread::sleep(Duration::from_millis(20));
        }
        gate.open(Box::new(recording.clone()));
    }
    let peak = Arc::clone(&session.resident_peak);
    assert_eq!(session.wait().expect("finishes"), FinishStatus::Done);
    let contents = fs::read_to_string(&transcript).expect("transcript");
    let body = contents
        .split_once("\n---\n")
        .map(|(_, body)| body.to_owned())
        .expect("frontmatter");
    let chunks = recording.0.lock().expect("chunks").clone();
    Run {
        chunks,
        body,
        peak_resident: peak.load(Ordering::Relaxed),
    }
}

#[test]
fn a_pending_engine_holds_minutes_of_queued_chunks_without_their_audio() {
    let dir = tempfile::tempdir().expect("tempdir");
    let clip_path = dir.path().join("clip.wav");
    let clip = write_clip(&clip_path);

    let pending = run(&dir.path().join("pending"), &clip_path, true, true);
    let ready = run(&dir.path().join("ready"), &clip_path, false, true);

    // 8 s of speech every 10 s: one chunk each.
    assert_eq!(pending.chunks.len() as u64, MINUTES * 6);
    assert_eq!(
        pending.peak_resident, 0,
        "queued chunks keep no audio in memory"
    );
    // The engine got exactly the source's audio, and the transcript is the
    // one a ready engine writes.
    for chunk in &pending.chunks {
        assert!(
            in_clip(&clip, chunk),
            "a chunk of {} samples is not in the clip",
            chunk.len()
        );
    }
    assert_eq!(pending.chunks, ready.chunks);
    assert_eq!(pending.body, ready.body);
}

#[test]
fn without_a_spool_queued_chunks_are_held_in_memory_and_transcribed_the_same() {
    let dir = tempfile::tempdir().expect("tempdir");
    let clip_path = dir.path().join("clip.wav");
    write_clip(&clip_path);

    let held = run(&dir.path().join("held"), &clip_path, true, false);
    let spooled = run(&dir.path().join("spooled"), &clip_path, true, true);

    assert!(
        held.peak_resident > 0,
        "the audio is held when the spool cannot give it back"
    );
    assert_eq!(spooled.peak_resident, 0);
    assert_eq!(held.chunks.len() as u64, MINUTES * 6);
    assert_eq!(held.chunks, spooled.chunks);
    assert_eq!(held.body, spooled.body);
}
