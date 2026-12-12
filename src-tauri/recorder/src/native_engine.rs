//! The real speech engine (seam S3): a transcribe-cpp model such as Cohere
//! Transcribe 2 or its Nano variant, plus [`DeferredEngine`] to load it in the
//! background while the session already captures.
//!
//! # Device
//!
//! Models load with [`Backend::Auto`]: Metal on the macOS arm64 build (the
//! only build with the `metal` feature), the CPU everywhere else. Weights are
//! memory-mapped from the file, so the file must never be rewritten while a
//! model is loaded (the model store downloads to `.part` and renames).
//!
//! # Process setup and native logs
//!
//! Call [`init_process`] once at the top of `main`, before any thread exists:
//! on macOS it sets `GGML_METAL_NO_RESIDENCY=1` (avoids ggml-metal
//! residency-set teardown asserts), and it routes transcribe.cpp and ggml
//! diagnostics into the [`log`] crate under the target `transcribe_cpp`,
//! where they reach whatever logger the binary installed (stderr) or are
//! dropped if none is. Without it the native default sink is stderr, so
//! these diagnostics never go to stdout either way. Protecting the protocol
//! stream against stray native writes to fd 1 is the binary's fd setup, not
//! this module's.
//!
//! # Failure policy
//!
//! A failed run reloads the model once and retries the chunk; if that fails
//! too the error is returned. Further engine errors are returned without
//! another reload until a run succeeds, so the session's own retry of the
//! chunk costs one more run, not another (possibly minutes-long Metal)
//! reload; then the session reports `ENGINE_FAILED`. Errors about the input itself (empty, too
//! long, invalid) are returned without a reload, since a reload cannot fix
//! them; audio too short to transcribe yields an empty transcription.

mod deferred;

use std::path::{Path, PathBuf};
use std::sync::Once;
use std::time::Instant;

use log::{info, warn};
use transcribe_cpp::{Backend, ErrorKind, Model, ModelOptions, RunOptions, Session};

pub use deferred::DeferredEngine;

use crate::engine::{EngineError, SpeechEngine, Transcription};

/// Process-wide setup for the native engine; see the module docs.
///
/// # Safety
///
/// Must be called while no other thread runs (in particular none that reads
/// the environment or uses transcribe-cpp): on macOS it calls
/// [`std::env::set_var`].
pub unsafe fn init_process() {
    #[cfg(target_os = "macos")]
    if std::env::var_os(NO_RESIDENCY).is_none() {
        // SAFETY: the caller guarantees no other thread exists yet.
        unsafe { std::env::set_var(NO_RESIDENCY, "1") };
    }
    init_native_logging();
}

#[cfg(target_os = "macos")]
const NO_RESIDENCY: &str = "GGML_METAL_NO_RESIDENCY";

/// Routes native logs into the `log` crate, once. Safe to call late: the
/// native sink is published atomically and the callback has no userdata, so
/// at worst a message logged concurrently still goes to the stderr default.
fn init_native_logging() {
    static ONCE: Once = Once::new();
    ONCE.call_once(transcribe_cpp::init_logging);
}

/// A transcribe-cpp model and its session, transcribing with automatic
/// language detection.
pub struct TranscribeCppEngine {
    path: PathBuf,
    session: Reloader<Session>,
}

impl std::fmt::Debug for TranscribeCppEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TranscribeCppEngine")
            .field("path", &self.path)
            .field("loaded", &self.session.session.is_some())
            .field("reloaded", &self.session.reloaded)
            .finish()
    }
}

impl TranscribeCppEngine {
    /// Loads the model at `path` and opens a session. Blocks: up to a few
    /// seconds on the CPU, longer on the first Metal use (shader compile); use
    /// [`TranscribeCppEngine::spawn_load`] to load in the background.
    pub fn load(path: impl AsRef<Path>) -> Result<Self, EngineError> {
        let path = path.as_ref().to_path_buf();
        let session = Reloader::new(open(&path)?);
        Ok(Self { path, session })
    }

    /// Loads the model on a background thread; the returned engine's first
    /// `transcribe` waits for it. See [`DeferredEngine`].
    pub fn spawn_load(path: impl Into<PathBuf>) -> DeferredEngine<Self> {
        let path = path.into();
        DeferredEngine::spawn(move || Self::load(&path))
    }
}

fn open(path: &Path) -> Result<Session, EngineError> {
    init_native_logging();
    #[cfg(target_os = "macos")]
    if std::env::var_os(NO_RESIDENCY).is_none() {
        warn!("{NO_RESIDENCY} is not set; call native_engine::init_process at startup");
    }

    let start = Instant::now();
    let model = Model::load_with(
        path,
        &ModelOptions {
            backend: Backend::Auto,
            ..Default::default()
        },
    )
    .map_err(|e| EngineError::Failed(format!("failed to load {}: {e}", path.display())))?;
    let session = model
        .session()
        .map_err(|e| EngineError::Failed(format!("failed to open a session: {e}")))?;
    info!(
        "loaded {} ({} {}) on {} in {:.1} s",
        path.display(),
        model.arch(),
        model.variant(),
        model.backend(),
        start.elapsed().as_secs_f64()
    );
    Ok(session)
}

/// Why a run failed, and whether a reload might help.
#[derive(Debug)]
enum RunError {
    /// The input is the problem; a reload would fail the same way.
    Input(EngineError),
    /// The engine is the problem; worth one reload.
    Engine(EngineError),
}

impl From<RunError> for EngineError {
    fn from(e: RunError) -> Self {
        match e {
            RunError::Input(e) | RunError::Engine(e) => e,
        }
    }
}

fn run(session: &mut Session, samples: &[f32]) -> Result<Transcription, RunError> {
    if samples.is_empty() {
        return Ok(Transcription::default());
    }
    let options = RunOptions {
        language: None,
        ..Default::default()
    };
    match session.run(samples, &options) {
        Ok(transcript) => Ok(Transcription {
            text: transcript.text.trim().to_owned(),
            language: transcript.language.filter(|l| !l.is_empty()),
        }),
        // Too short to hold words: nothing to transcribe, not a failure.
        Err(e) if e.kind() == ErrorKind::InputTooShort => Ok(Transcription::default()),
        Err(e) => {
            let input = matches!(
                e.kind(),
                ErrorKind::InvalidArgument | ErrorKind::InputTooLong
            );
            let e = EngineError::Failed(format!("transcription failed: {e}"));
            Err(if input {
                RunError::Input(e)
            } else {
                RunError::Engine(e)
            })
        }
    }
}

/// A session plus the one-reload rule: an engine error drops the session,
/// opens a fresh one and runs once more, but only once per failure episode.
/// After a reload, further engine errors are returned as they are until a run
/// succeeds again; a failed reload leaves no session, and every later call
/// fails (the session reports `ENGINE_FAILED` and stops calling; recovery
/// starts with a new engine). Generic so the rule is testable without a model.
struct Reloader<S> {
    session: Option<S>,
    /// A reload happened and no run has succeeded since.
    reloaded: bool,
}

impl<S> Reloader<S> {
    fn new(session: S) -> Self {
        Self {
            session: Some(session),
            reloaded: false,
        }
    }

    fn run<T>(
        &mut self,
        open: impl Fn() -> Result<S, EngineError>,
        run: impl Fn(&mut S) -> Result<T, RunError>,
    ) -> Result<T, EngineError> {
        let Some(session) = self.session.as_mut() else {
            return Err(EngineError::Failed(
                "the model could not be reloaded; not trying again".to_owned(),
            ));
        };
        let e = match run(session) {
            Ok(out) => {
                self.reloaded = false;
                return Ok(out);
            }
            Err(RunError::Input(e)) => return Err(e),
            Err(RunError::Engine(e)) if self.reloaded => return Err(e),
            Err(RunError::Engine(e)) => e,
        };

        warn!("{e}; reloading the model and retrying once");
        self.reloaded = true;
        // Free the old model before mapping a new one.
        self.session = None;
        let session = self.session.insert(open()?);
        let out = run(session).map_err(EngineError::from)?;
        self.reloaded = false;
        Ok(out)
    }
}

impl SpeechEngine for TranscribeCppEngine {
    fn transcribe(&mut self, samples: &[f32]) -> Result<Transcription, EngineError> {
        let path = &self.path;
        self.session.run(|| open(path), |s| run(s, samples))
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::fs;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    /// A fake session: its id says which open produced it (0 = the initial
    /// load).
    struct Fake(usize);

    fn failed(msg: &str) -> EngineError {
        EngineError::Failed(msg.to_owned())
    }

    /// Opens fake sessions numbered 1, 2, ... and counts the opens; the opens
    /// numbered in `failing` fail.
    fn opener(
        opens: &Cell<usize>,
        failing: &'static [usize],
    ) -> impl Fn() -> Result<Fake, EngineError> {
        move || {
            opens.set(opens.get() + 1);
            if failing.contains(&opens.get()) {
                Err(failed("reload failed"))
            } else {
                Ok(Fake(opens.get()))
            }
        }
    }

    /// Fails on the sessions numbered in `failing`, else answers the id.
    fn runner(failing: &'static [usize]) -> impl Fn(&mut Fake) -> Result<usize, RunError> {
        move |s| {
            if failing.contains(&s.0) {
                Err(RunError::Engine(failed(&format!("boom {}", s.0))))
            } else {
                Ok(s.0)
            }
        }
    }

    #[test]
    fn a_good_run_does_not_reload() {
        let opens = Cell::new(0);
        let mut r = Reloader::new(Fake(0));
        assert_eq!(r.run(opener(&opens, &[]), runner(&[])).expect("ok"), 0);
        assert_eq!(opens.get(), 0);
    }

    #[test]
    fn an_engine_error_reloads_once_and_retries_on_the_fresh_session() {
        let opens = Cell::new(0);
        let mut r = Reloader::new(Fake(0));
        assert_eq!(
            r.run(opener(&opens, &[]), runner(&[0])).expect("retried"),
            1
        );
        assert_eq!(opens.get(), 1);
    }

    #[test]
    fn a_failure_after_the_reload_is_returned_without_another_reload() {
        let opens = Cell::new(0);
        let mut r = Reloader::new(Fake(0));
        let err = r
            .run(opener(&opens, &[]), runner(&[0, 1]))
            .expect_err("failed twice");
        assert_eq!(err.to_string(), "the speech engine failed: boom 1");
        assert_eq!(opens.get(), 1);
    }

    #[test]
    fn two_consecutive_failing_calls_reload_exactly_once() {
        // The session retries a failed chunk once: that second call must not
        // reload again (SDD: one reload attempt per failure).
        let opens = Cell::new(0);
        let mut r = Reloader::new(Fake(0));
        assert!(r.run(opener(&opens, &[]), runner(&[0, 1])).is_err());
        assert!(r.run(opener(&opens, &[]), runner(&[0, 1])).is_err());
        assert_eq!(opens.get(), 1);
    }

    #[test]
    fn a_successful_run_after_a_reload_allows_a_reload_for_the_next_failure() {
        let opens = Cell::new(0);
        let mut r = Reloader::new(Fake(0));
        // Fails on 0, reload to 1 succeeds: a new episode may reload again.
        assert_eq!(r.run(opener(&opens, &[]), runner(&[0])).expect("first"), 1);
        assert_eq!(r.run(opener(&opens, &[]), runner(&[1])).expect("second"), 2);
        assert_eq!(opens.get(), 2);
    }

    #[test]
    fn an_input_error_is_returned_without_a_reload() {
        let opens = Cell::new(0);
        let mut r = Reloader::new(Fake(0));
        let err = r
            .run(opener(&opens, &[]), |_| -> Result<(), _> {
                Err(RunError::Input(failed("too long")))
            })
            .expect_err("input error");
        assert!(err.to_string().contains("too long"));
        assert_eq!(opens.get(), 0);
    }

    #[test]
    fn a_failed_reload_is_not_retried_by_the_next_call() {
        let opens = Cell::new(0);
        let mut r = Reloader::new(Fake(0));
        let err = r
            .run(opener(&opens, &[1]), runner(&[0]))
            .expect_err("reload failed");
        assert!(err.to_string().contains("reload failed"));
        assert!(r.run(opener(&opens, &[1]), runner(&[0])).is_err());
        assert_eq!(opens.get(), 1);
    }

    #[test]
    fn loading_a_missing_file_is_an_error() {
        let err = TranscribeCppEngine::load("/nonexistent/notey/model.gguf").expect_err("missing");
        assert!(err.to_string().contains("model.gguf"), "{err}");
    }

    #[test]
    fn loading_a_file_that_is_not_a_model_is_an_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("broken.gguf");
        fs::write(&path, b"not a gguf file").expect("write");
        assert!(TranscribeCppEngine::load(&path).is_err());
    }

    #[test]
    fn deferred_load_of_a_missing_file_loads_once_in_the_background_and_once_more() {
        // What `spawn_load` does, with the loads counted: the background
        // load fails the first call, the session's retry reloads once.
        let loads = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&loads);
        let mut engine = DeferredEngine::spawn(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            TranscribeCppEngine::load("/nonexistent/notey/model.gguf")
        });
        assert!(engine.transcribe(&[0.0; 1600]).is_err());
        assert!(engine.transcribe(&[0.0; 1600]).is_err());
        assert_eq!(loads.load(Ordering::SeqCst), 2);
    }
}
