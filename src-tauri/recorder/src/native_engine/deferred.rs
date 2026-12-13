//! An engine that is still loading: lets a session start capturing before
//! the model is ready, without ever blocking the session on the load.
//!
//! [`DeferredEngine::spawn`] runs the loader on its own `engine-load` thread
//! and returns at once. While the load is in flight the engine is
//! [`Availability::Pending`] (a non-blocking check, like the download gate):
//! the controller does not dispatch chunks, they queue up in start order, and
//! `stop`, the auto-stop ticks and capture go on. Once loaded it is
//! [`Availability::Ready`].
//!
//! # Failures
//!
//! - A load that ends with an error (or a loader that panicked) is followed
//!   by one fresh load, started only after the first has ended; if that one
//!   fails too the engine is [`Availability::Failed`] and the session reports
//!   `ENGINE_FAILED`. This is the SDD's "one reload attempt, then
//!   `ENGINE_FAILED`".
//! - A load still running after the load timeout ([`LOAD_TIMEOUT`], SDD S3:
//!   up to 180 s) makes the engine [`Availability::Failed`] at once: no
//!   second load is started next to it, so there is never more than one
//!   load, and one model in memory. The hung thread is detached; whatever it
//!   returns later is dropped.
//!
//! [`SpeechEngine::transcribe`] stays safe to call while loading: it blocks
//! until the load ends, at most until the load timeout, then follows the
//! same rules (a failed load fails the call and the next call starts the
//! fresh load).

use std::panic::{self, AssertUnwindSafe};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
use std::thread;
use std::time::{Duration, Instant};

use log::{info, warn};

use crate::engine::{Availability, EngineError, SpeechEngine, Transcription};

type Loader<E> = Arc<dyn Fn() -> Result<E, EngineError> + Send + Sync>;

/// How long a load may take before the engine counts as failed (SDD S3:
/// loading may take up to 180 s).
pub const LOAD_TIMEOUT: Duration = Duration::from_secs(180);

/// Loads in all: the first one and one fresh attempt after it failed.
const MAX_LOADS: u32 = 2;

/// Where the engine is.
enum State<E> {
    /// A load is in flight since `since`.
    Loading {
        rx: Receiver<Result<E, EngineError>>,
        since: Instant,
    },
    Loaded(E),
    /// The last load ended with this error; the fresh attempt is still due.
    LoadFailed(String),
    /// Given up (every attempt failed, or the load timed out): this error.
    Failed(String),
}

/// A [`SpeechEngine`] whose inner engine is loaded on a background thread.
pub struct DeferredEngine<E> {
    state: State<E>,
    loader: Loader<E>,
    timeout: Duration,
    /// Loads started so far.
    loads: u32,
}

impl<E: SpeechEngine + 'static> DeferredEngine<E> {
    /// Starts `loader` on a thread named `engine-load` and returns without
    /// waiting; a load may take up to [`LOAD_TIMEOUT`]. Dropping the engine
    /// while it loads detaches the thread; the loaded engine is then dropped
    /// as soon as loading ends.
    pub fn spawn<F>(loader: F) -> Self
    where
        F: Fn() -> Result<E, EngineError> + Send + Sync + 'static,
    {
        Self::spawn_with_timeout(loader, LOAD_TIMEOUT)
    }

    /// [`Self::spawn`] with a load timeout of `timeout` instead.
    pub fn spawn_with_timeout<F>(loader: F, timeout: Duration) -> Self
    where
        F: Fn() -> Result<E, EngineError> + Send + Sync + 'static,
    {
        let mut engine = Self {
            state: State::LoadFailed(String::new()),
            loader: Arc::new(loader),
            timeout,
            loads: 0,
        };
        engine.start_load();
        engine
    }

    /// Starts a load on a new `engine-load` thread.
    fn start_load(&mut self) {
        if self.loads > 0 {
            info!("loading the speech engine again");
        }
        self.loads += 1;
        let (tx, rx) = mpsc::sync_channel(1);
        let background = Arc::clone(&self.loader);
        let spawned = thread::Builder::new()
            .name("engine-load".to_owned())
            .spawn(move || {
                // Nobody waiting any more (timed out, or the engine was
                // dropped) is fine: the result is dropped.
                let _ = tx.send(load(background.as_ref()));
            });
        match spawned {
            Ok(_) => {
                self.state = State::Loading {
                    rx,
                    since: Instant::now(),
                }
            }
            Err(e) => self.load_ended(format!("could not start the engine-load thread: {e}")),
        }
    }

    /// A load ended with `error`: the fresh attempt is due, or, after the
    /// last one, the engine has failed.
    fn load_ended(&mut self, error: String) {
        warn!("loading the speech engine failed: {error}");
        self.state = if self.loads < MAX_LOADS {
            State::LoadFailed(error)
        } else {
            State::Failed(error)
        };
    }

    /// Settles a load in flight: waits for it up to its timeout if `block`,
    /// else only looks. Returns whether it is still in flight.
    fn settle(&mut self, block: bool) -> bool {
        let State::Loading { rx, since } = &self.state else {
            return false;
        };
        let received = if block {
            rx.recv_timeout(self.timeout.saturating_sub(since.elapsed()))
        } else {
            rx.try_recv().map_err(|e| match e {
                TryRecvError::Empty => RecvTimeoutError::Timeout,
                TryRecvError::Disconnected => RecvTimeoutError::Disconnected,
            })
        };
        match received {
            Ok(Ok(engine)) => self.state = State::Loaded(engine),
            Ok(Err(EngineError::Failed(error))) => self.load_ended(error),
            Err(RecvTimeoutError::Disconnected) => {
                self.load_ended("the engine-load thread ended without a result".to_owned());
            }
            Err(RecvTimeoutError::Timeout) => {
                if since.elapsed() < self.timeout {
                    return true;
                }
                let error = format!(
                    "loading the speech engine timed out after {} s",
                    self.timeout.as_secs_f64()
                );
                warn!("{error}; the load is abandoned");
                // Drops the receiver: a late result is dropped with it.
                self.state = State::Failed(error);
            }
        }
        false
    }
}

/// Runs the loader, turning a panic into an error so a broken loader fails
/// one load instead of a thread.
///
/// Needs `panic = "unwind"`: the workspace `release` profile aborts on panic,
/// so release builds of the sidecar use `--profile release-recorder` (see
/// the workspace Cargo.toml), without which a loader panic ends the process.
fn load<E>(loader: &(dyn Fn() -> Result<E, EngineError> + Send + Sync)) -> Result<E, EngineError> {
    panic::catch_unwind(AssertUnwindSafe(loader))
        .unwrap_or_else(|_| Err(EngineError::Failed("the engine loader panicked".to_owned())))
}

impl<E: SpeechEngine + 'static> SpeechEngine for DeferredEngine<E> {
    fn transcribe(&mut self, samples: &[f32]) -> Result<Transcription, EngineError> {
        if matches!(self.state, State::LoadFailed(_)) {
            self.start_load();
        }
        self.settle(true);
        match &mut self.state {
            State::Loaded(engine) => engine.transcribe(samples),
            State::LoadFailed(error) | State::Failed(error) => {
                Err(EngineError::Failed(error.clone()))
            }
            // Unreachable: a blocking settle ends the wait.
            State::Loading { .. } => Err(EngineError::Failed(
                "the speech engine is still loading".to_owned(),
            )),
        }
    }

    fn availability(&mut self) -> Availability {
        if matches!(self.state, State::LoadFailed(_)) {
            self.start_load();
        }
        if self.settle(false) {
            return Availability::Pending;
        }
        match &mut self.state {
            State::Loaded(engine) => engine.availability(),
            // The fresh load starts at the next look.
            State::LoadFailed(_) => Availability::Pending,
            State::Failed(error) => Availability::Failed(error.clone()),
            State::Loading { .. } => Availability::Pending,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::engine::ScriptedEngine;

    /// Generous: for tests that are not about the timeout.
    const LONG: Duration = Duration::from_secs(5);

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

    /// A loader whose first call waits for the returned sender (a send, or
    /// its drop), then returns `first`; later calls return `later` at once.
    fn gated_loader(
        first: fn() -> Result<ScriptedEngine, EngineError>,
        later: fn() -> Result<ScriptedEngine, EngineError>,
    ) -> (
        mpsc::Sender<()>,
        Arc<AtomicUsize>,
        impl Fn() -> Result<ScriptedEngine, EngineError> + Send + Sync + 'static,
    ) {
        let (gate_tx, gate_rx) = mpsc::channel::<()>();
        let gate = Mutex::new(gate_rx);
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let loader = move || {
            if counter.fetch_add(1, Ordering::SeqCst) > 0 {
                return later();
            }
            let _ = gate.lock().map(|rx| rx.recv());
            first()
        };
        (gate_tx, calls, loader)
    }

    fn engine(text: &'static str) -> Result<ScriptedEngine, EngineError> {
        Ok(ScriptedEngine::new([text]))
    }

    fn failure() -> Result<ScriptedEngine, EngineError> {
        Err(EngineError::Failed("gated load failed".to_owned()))
    }

    /// Polls `availability` until it is no longer pending (at most 5 s).
    fn settled(engine: &mut DeferredEngine<ScriptedEngine>) -> Availability {
        let deadline = Instant::now() + LONG;
        loop {
            let availability = engine.availability();
            if availability != Availability::Pending || Instant::now() > deadline {
                return availability;
            }
            thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn spawn_returns_before_loading_finishes_and_transcribe_waits() {
        let (gate, calls, loader) = gated_loader(|| engine("hallo"), failure);
        let mut engine = DeferredEngine::spawn_with_timeout(loader, LONG);

        // `spawn` returned while the loader is still blocked on the gate.
        let opener = thread::spawn(move || {
            thread::sleep(Duration::from_millis(30));
            gate.send(()).expect("loader waits on the gate");
        });
        let text = engine.transcribe(&[0.0; 16]).expect("loaded").text;
        assert_eq!(text, "hallo");
        opener.join().expect("opener");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn pending_while_loading_then_ready_without_blocking() {
        let (gate, calls, loader) = gated_loader(|| engine("hallo"), failure);
        let mut engine = DeferredEngine::spawn_with_timeout(loader, LONG);

        let looked = Instant::now();
        assert_eq!(engine.availability(), Availability::Pending);
        assert_eq!(engine.availability(), Availability::Pending);
        assert!(looked.elapsed() < Duration::from_secs(1), "never blocks");

        gate.send(()).expect("loader waits on the gate");
        assert_eq!(settled(&mut engine), Availability::Ready);
        assert_eq!(engine.transcribe(&[]).expect("loaded").text, "hallo");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_failed_load_is_followed_by_one_fresh_load_after_it_ended() {
        let (gate, calls, loader) = gated_loader(failure, || engine("nach dem reload"));
        let mut engine = DeferredEngine::spawn_with_timeout(loader, LONG);
        assert_eq!(engine.availability(), Availability::Pending);
        // The first load may not have begun yet; there is never a second.
        assert!(
            calls.load(Ordering::SeqCst) <= 1,
            "no load next to the first"
        );

        drop(gate); // the first load fails
        assert_eq!(settled(&mut engine), Availability::Ready);
        assert_eq!(
            engine.transcribe(&[]).expect("reloaded").text,
            "nach dem reload"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn two_failed_loads_fail_the_engine_for_good() {
        let (calls, loader) = counting_loader(usize::MAX, &[]);
        let mut engine = DeferredEngine::spawn_with_timeout(loader, LONG);
        match settled(&mut engine) {
            Availability::Failed(error) => assert!(error.contains("load 1 failed"), "{error}"),
            other => panic!("{other:?}"),
        }
        assert!(matches!(engine.availability(), Availability::Failed(_)));
        assert!(engine.transcribe(&[]).is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_hung_load_fails_the_engine_after_the_timeout_without_a_second_load() {
        let (gate, calls, loader) = gated_loader(|| engine("zu spät"), || engine("zweiter"));
        let mut engine = DeferredEngine::spawn_with_timeout(loader, Duration::from_millis(50));
        assert_eq!(engine.availability(), Availability::Pending);

        let begun = Instant::now();
        match settled(&mut engine) {
            Availability::Failed(error) => assert!(error.contains("timed out"), "{error}"),
            other => panic!("{other:?}"),
        }
        assert!(
            begun.elapsed() < Duration::from_secs(1),
            "{:?}",
            begun.elapsed()
        );

        // The late result is dropped; nothing loads again.
        gate.send(()).expect("loader waits on the gate");
        thread::sleep(Duration::from_millis(50));
        assert!(matches!(engine.availability(), Availability::Failed(_)));
        let err = engine.transcribe(&[]).expect_err("failed for good");
        assert!(err.to_string().contains("timed out"), "{err}");
        assert_eq!(calls.load(Ordering::SeqCst), 1, "never a second load");
    }

    #[test]
    fn transcribe_on_a_hung_load_blocks_at_most_until_the_timeout() {
        let (gate, calls, loader) = gated_loader(|| engine("zu spät"), || engine("zweiter"));
        let mut engine = DeferredEngine::spawn_with_timeout(loader, Duration::from_millis(50));

        let begun = Instant::now();
        let err = engine.transcribe(&[]).expect_err("load hangs");
        assert!(err.to_string().contains("timed out"), "{err}");
        let err = engine.transcribe(&[]).expect_err("failed for good");
        assert!(err.to_string().contains("timed out"), "{err}");
        assert!(
            begun.elapsed() < Duration::from_secs(1),
            "{:?}",
            begun.elapsed()
        );
        drop(gate);
        assert_eq!(calls.load(Ordering::SeqCst), 1, "never a second load");
    }

    #[test]
    fn a_failed_load_fails_the_call_and_the_next_call_reloads() {
        let (gate, calls, loader) = gated_loader(failure, || engine("nach dem reload"));
        let mut engine = DeferredEngine::spawn_with_timeout(loader, LONG);
        drop(gate); // the first load fails

        let err = engine.transcribe(&[]).expect_err("background load failed");
        assert!(err.to_string().contains("gated load failed"), "{err}");
        assert_eq!(
            engine.transcribe(&[]).expect("reloaded").text,
            "nach dem reload"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_panicking_loader_is_an_error_not_a_panic() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let mut engine = DeferredEngine::spawn_with_timeout(
            move || {
                if counter.fetch_add(1, Ordering::SeqCst) == 0 {
                    panic!("model file vanished");
                }
                Ok(ScriptedEngine::new(["ok"]))
            },
            LONG,
        );
        let err = engine.transcribe(&[]).expect_err("panicked load");
        assert!(err.to_string().contains("panicked"), "{err}");
        assert_eq!(engine.transcribe(&[]).expect("reloaded").text, "ok");
    }

    #[test]
    fn a_successful_load_runs_once() {
        let (calls, loader) = counting_loader(0, &["a", "b", "c"]);
        let mut engine = DeferredEngine::spawn_with_timeout(loader, LONG);
        for want in ["a", "b", "c"] {
            assert_eq!(engine.transcribe(&[]).expect("text").text, want);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn the_default_load_timeout_is_the_sdds_180_seconds() {
        assert_eq!(LOAD_TIMEOUT, Duration::from_secs(180));
    }

    #[test]
    fn a_failing_inner_engine_does_not_trigger_a_reload() {
        // Run errors are the inner engine's business (it reloads itself);
        // the wrapper only loads again after a failed load.
        let (calls, loader) = counting_loader(0, &["only one"]);
        let mut engine = DeferredEngine::spawn_with_timeout(loader, LONG);
        engine.transcribe(&[]).expect("first");
        assert!(engine.transcribe(&[]).is_err(), "script exhausted");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}
