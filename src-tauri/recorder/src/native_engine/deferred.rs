//! An engine that is still loading: lets a session start capturing before
//! the model is ready.
//!
//! [`DeferredEngine::spawn`] runs the loader on its own thread and returns at
//! once. The first [`SpeechEngine::transcribe`] call blocks until loading has
//! finished; the session calls the engine only from its controller thread,
//! so capture threads keep spooling and chunking meanwhile, and the chunks
//! queue up in the controller in start order.
//!
//! A failed load (an error, or a loader that panicked) fails that call. The
//! next call loads again, synchronously on the caller's thread. Together with
//! the session's retry of a failed chunk this is the SDD's "one reload
//! attempt, then `ENGINE_FAILED`".

use std::panic::{self, AssertUnwindSafe};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};
use std::thread;

use log::{info, warn};

use crate::engine::{EngineError, SpeechEngine, Transcription};

type Loader<E> = Arc<dyn Fn() -> Result<E, EngineError> + Send + Sync>;

/// A [`SpeechEngine`] whose inner engine is loaded on a background thread.
pub struct DeferredEngine<E> {
    engine: Option<E>,
    /// The background load, until it has been waited for.
    pending: Option<Receiver<Result<E, EngineError>>>,
    loader: Loader<E>,
}

impl<E: SpeechEngine + 'static> DeferredEngine<E> {
    /// Starts `loader` on a thread named `engine-load` and returns without
    /// waiting. Dropping the engine while it loads detaches the thread; the
    /// loaded engine is then dropped as soon as loading ends.
    pub fn spawn<F>(loader: F) -> Self
    where
        F: Fn() -> Result<E, EngineError> + Send + Sync + 'static,
    {
        let loader: Loader<E> = Arc::new(loader);
        let (tx, rx) = mpsc::sync_channel(1);
        let background = Arc::clone(&loader);
        let spawned = thread::Builder::new()
            .name("engine-load".to_owned())
            .spawn(move || {
                // Nobody waiting any more (the engine was dropped) is fine.
                let _ = tx.send(load(background.as_ref()));
            });
        let pending = match spawned {
            Ok(_) => Some(rx),
            Err(e) => {
                // No thread: the first call loads synchronously instead.
                warn!("could not start the engine-load thread, loading on first use: {e}");
                None
            }
        };
        Self {
            engine: None,
            pending,
            loader,
        }
    }

    /// The ready engine, loading it first if needed (waiting for the
    /// background load, or loading again after a failure).
    fn ready(&mut self) -> Result<&mut E, EngineError> {
        if self.engine.is_none() {
            let loaded = match self.pending.take() {
                Some(rx) => rx.recv().unwrap_or_else(|_| {
                    Err(EngineError::Failed(
                        "the engine-load thread ended without a result".to_owned(),
                    ))
                }),
                None => {
                    info!("loading the speech engine again");
                    load(self.loader.as_ref())
                }
            };
            // On error nothing is kept, so the next call loads again.
            self.engine = Some(loaded?);
        }
        self.engine
            .as_mut()
            .ok_or_else(|| EngineError::Failed("the speech engine is not loaded".to_owned()))
    }
}

/// Runs the loader, turning a panic into an error so a broken loader fails
/// one call instead of the controller thread.
fn load<E>(loader: &(dyn Fn() -> Result<E, EngineError> + Send + Sync)) -> Result<E, EngineError> {
    panic::catch_unwind(AssertUnwindSafe(loader))
        .unwrap_or_else(|_| Err(EngineError::Failed("the engine loader panicked".to_owned())))
}

impl<E: SpeechEngine + 'static> SpeechEngine for DeferredEngine<E> {
    fn transcribe(&mut self, samples: &[f32]) -> Result<Transcription, EngineError> {
        self.ready()?.transcribe(samples)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use super::*;
    use crate::engine::ScriptedEngine;

    /// Counts loader calls; the first `failures` of them fail.
    fn counting_loader(
        failures: usize,
        texts: &'static [&'static str],
    ) -> (
        Arc<AtomicUsize>,
        impl Fn() -> Result<ScriptedEngine, EngineError> + Send + Sync + 'static,
    ) {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let loader = move || {
            let n = counter.fetch_add(1, Ordering::SeqCst);
            if n < failures {
                Err(EngineError::Failed(format!("load {n} failed")))
            } else {
                Ok(ScriptedEngine::new(texts.iter().copied()))
            }
        };
        (calls, loader)
    }

    #[test]
    fn spawn_returns_before_loading_finishes_and_transcribe_waits() {
        let (gate_tx, gate_rx) = mpsc::channel::<()>();
        let gate = Mutex::new(gate_rx);
        let mut engine = DeferredEngine::spawn(move || {
            gate.lock()
                .map_err(|_| EngineError::Failed("poisoned".to_owned()))?
                .recv()
                .map_err(|_| EngineError::Failed("gate closed".to_owned()))?;
            Ok(ScriptedEngine::new(["hallo"]))
        });

        // `spawn` returned while the loader is still blocked on the gate.
        let opener = thread::spawn(move || {
            thread::sleep(Duration::from_millis(30));
            gate_tx.send(()).expect("loader waits on the gate");
        });
        let text = engine.transcribe(&[0.0; 16]).expect("loaded").text;
        assert_eq!(text, "hallo");
        opener.join().expect("opener");
    }

    #[test]
    fn a_successful_load_runs_once() {
        let (calls, loader) = counting_loader(0, &["a", "b", "c"]);
        let mut engine = DeferredEngine::spawn(loader);
        for want in ["a", "b", "c"] {
            assert_eq!(engine.transcribe(&[]).expect("text").text, want);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_failed_load_fails_the_call_and_the_next_call_reloads() {
        let (calls, loader) = counting_loader(1, &["nach dem reload"]);
        let mut engine = DeferredEngine::spawn(loader);

        let err = engine.transcribe(&[]).expect_err("background load failed");
        assert!(err.to_string().contains("load 0 failed"), "{err}");
        assert_eq!(
            engine.transcribe(&[]).expect("reloaded").text,
            "nach dem reload"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn repeated_load_failures_keep_failing_with_one_load_per_call() {
        let (calls, loader) = counting_loader(usize::MAX, &[]);
        let mut engine = DeferredEngine::spawn(loader);
        assert!(engine.transcribe(&[]).is_err());
        assert!(engine.transcribe(&[]).is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_panicking_loader_is_an_error_not_a_panic() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let mut engine = DeferredEngine::spawn(move || {
            if counter.fetch_add(1, Ordering::SeqCst) == 0 {
                panic!("model file vanished");
            }
            Ok(ScriptedEngine::new(["ok"]))
        });
        let err = engine.transcribe(&[]).expect_err("panicked load");
        assert!(err.to_string().contains("panicked"), "{err}");
        assert_eq!(engine.transcribe(&[]).expect("reloaded").text, "ok");
    }

    #[test]
    fn a_failing_inner_engine_does_not_trigger_a_reload() {
        // Run errors are the inner engine's business (it reloads itself);
        // the wrapper only loads again after a failed load.
        let (calls, loader) = counting_loader(0, &["only one"]);
        let mut engine = DeferredEngine::spawn(loader);
        engine.transcribe(&[]).expect("first");
        assert!(engine.transcribe(&[]).is_err(), "script exhausted");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}
