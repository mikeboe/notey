//! Opt-in test of the real engine (seam S3) with a downloaded model.
//!
//! ```sh
//! NOTEY_TEST_MODEL=/path/to/cohere-transcribe-2.0-nano-Q8_0.gguf \
//!   cargo test -p notey-recorder --test native_engine -- --ignored --nocapture
//! ```
//!
//! Speech clips: `NOTEY_TEST_CLIP_DE` and `NOTEY_TEST_CLIP_EN` name WAV files
//! (any sample rate, mono or multi-channel; they are mixed down and resampled
//! to 16 kHz). Unset, the test generates them with `espeak-ng` when it is
//! installed (and then also checks key words); otherwise it skips that
//! language. The test fails unless at least one language was exercised, and
//! each exercised clip must report its language (`de` / `en`).

use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

use notey_recorder::engine::SpeechEngine;
use notey_recorder::native_engine::TranscribeCppEngine;
use notey_recorder::vad::SAMPLE_RATE;

struct Clip {
    samples: Vec<f32>,
    /// Lower-case words the transcript must contain (generated clips only).
    words: &'static [&'static str],
    origin: String,
}

const DE_TEXT: &str = "Guten Morgen, wir besprechen heute das Budget für das nächste Jahr.";
const DE_WORDS: &[&str] = &["morgen", "budget"];
const EN_TEXT: &str = "Good morning, today we are discussing the budget for next year.";
const EN_WORDS: &[&str] = &["morning", "budget"];

#[test]
#[ignore = "needs a downloaded model in NOTEY_TEST_MODEL"]
fn real_model_transcribes_german_and_english_without_a_hint() {
    let model = env::var_os("NOTEY_TEST_MODEL")
        .map(PathBuf::from)
        .expect("set NOTEY_TEST_MODEL to a transcribe-cpp GGUF (e.g. Cohere Transcribe 2 Nano)");
    let scratch = tempfile::tempdir().expect("tempdir");

    // Loads like the sidecar's model thread does.
    let start = Instant::now();
    let mut engine = TranscribeCppEngine::load(model).expect("the model loads");
    println!("load took {:?}", start.elapsed());

    let silence = vec![0.0_f32; SAMPLE_RATE * 2];
    let out = engine.transcribe(&silence).expect("silence run");
    println!(
        "first call (load + 2 s silence) after {:.2} s: text={:?} language={:?}",
        start.elapsed().as_secs_f64(),
        out.text,
        out.language
    );

    let mut exercised = 0;
    for (lang, var, text, words) in [
        ("de", "NOTEY_TEST_CLIP_DE", DE_TEXT, DE_WORDS),
        ("en", "NOTEY_TEST_CLIP_EN", EN_TEXT, EN_WORDS),
    ] {
        let Some(clip) = clip(var, lang, text, words, scratch.path()) else {
            println!("{lang}: no clip ({var} unset, espeak-ng not installed); skipped");
            continue;
        };
        exercised += 1;
        let t = Instant::now();
        let out = engine.transcribe(&clip.samples).expect("transcribe");
        println!(
            "{lang} ({}, {:.1} s audio) in {:.2} s: text={:?} language={:?}",
            clip.origin,
            clip.samples.len() as f64 / SAMPLE_RATE as f64,
            t.elapsed().as_secs_f64(),
            out.text,
            out.language
        );
        assert!(!out.text.trim().is_empty(), "{lang}: empty transcript");
        assert_eq!(
            out.language.as_deref(),
            Some(lang),
            "{lang}: detected language"
        );
        let lower = out.text.to_lowercase();
        for word in clip.words {
            assert!(
                lower.contains(word),
                "{lang}: {word:?} missing in {:?}",
                out.text
            );
        }
    }
    println!("speech clips exercised: {exercised}");
    assert!(
        exercised > 0,
        "no speech was transcribed: set NOTEY_TEST_CLIP_DE / NOTEY_TEST_CLIP_EN or install espeak-ng"
    );
}

/// The clip from `var`, else one generated with espeak-ng, else `None`.
fn clip(
    var: &str,
    lang: &str,
    text: &str,
    words: &'static [&'static str],
    scratch: &Path,
) -> Option<Clip> {
    if let Some(path) = env::var_os(var).map(PathBuf::from) {
        return Some(Clip {
            samples: read_16k_mono(&path),
            words: &[],
            origin: path.display().to_string(),
        });
    }
    let path = scratch.join(format!("{lang}.wav"));
    let generated = Command::new("espeak-ng")
        .args(["-v", lang, "-s", "150", "-w"])
        .arg(&path)
        .arg(text)
        .status()
        .is_ok_and(|s| s.success());
    generated.then(|| Clip {
        samples: read_16k_mono(&path),
        words,
        origin: "espeak-ng".to_owned(),
    })
}

/// Reads a WAV, mixes it down to mono and resamples it linearly to 16 kHz
/// (good enough for a speech test).
fn read_16k_mono(path: &Path) -> Vec<f32> {
    let mut reader = hound::WavReader::open(path).expect("readable WAV");
    let spec = reader.spec();
    let interleaved: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader
            .samples::<f32>()
            .map(|s| s.expect("sample"))
            .collect(),
        hound::SampleFormat::Int => {
            let scale = (1_i64 << (spec.bits_per_sample - 1)) as f32;
            reader
                .samples::<i32>()
                .map(|s| s.expect("sample") as f32 / scale)
                .collect()
        }
    };
    let channels = usize::from(spec.channels);
    let mono: Vec<f32> = interleaved
        .chunks_exact(channels)
        .map(|frame| frame.iter().sum::<f32>() / channels as f32)
        .collect();

    let ratio = spec.sample_rate as f64 / SAMPLE_RATE as f64;
    let out_len = (mono.len() as f64 / ratio) as usize;
    (0..out_len)
        .map(|i| {
            let pos = i as f64 * ratio;
            let j = pos as usize;
            let frac = (pos - j as f64) as f32;
            let a = mono[j];
            let b = mono.get(j + 1).copied().unwrap_or(a);
            a + (b - a) * frac
        })
        .collect()
}
