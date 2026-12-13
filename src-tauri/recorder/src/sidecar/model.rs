//! Getting the session's engine ready: download the model if it is missing
//! ([`ModelStore::ensure`]), load the engine for it, then open the session's
//! [`EngineGate`] with it. Runs on its own thread so capture starts at once;
//! the session sees the gated engine as pending all along.
//!
//! # Load failures
//!
//! A load that fails (or panics) is followed by one fresh load; if that one
//! fails too the gate is [failed](EngineGate::fail) and the session reports
//! `ENGINE_FAILED` (SDD: one reload attempt, then `ENGINE_FAILED`). A load
//! that hangs is not waited out here: the protocol loop fails the gate once
//! the load has run for [`LOAD_TIMEOUT`] (on its own tick, so a `stop`
//! stays bounded), and whatever the load returns later is dropped.

use std::panic::{self, AssertUnwindSafe};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc::Sender;
use std::thread;
use std::time::{Duration, Instant};

use log::{info, warn};
use serde::Deserialize;

use super::Input;
use super::factory::EngineMode;
use crate::engine::{EngineError, EngineGate};
use crate::models::{ModelEntry, ModelStore};

/// How long a model load may take before the engine counts as failed (SDD
/// S3: loading may take up to 180 s on the first Metal use). It covers both
/// attempts together: it runs from the first load's start, and the fresh
/// load after a failed one gets only what is left of it.
pub const LOAD_TIMEOUT: Duration = Duration::from_secs(180);

/// Loads in all: the first one and one fresh attempt after it failed.
const MAX_LOADS: u32 = 2;

/// `download` events are sent at most this often (plus the last one).
const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

/// Retry backoff against a test model server: no reason to wait seconds.
const TEST_BACKOFF: Duration = Duration::from_millis(10);

/// Where models come from: the compiled-in catalog on Hugging Face, or what
/// the hidden `--test-model-*` flags say.
#[derive(Debug, Clone, Default)]
pub struct ModelSource {
    /// `--test-model-catalog <file.json>`: replaces the catalog.
    pub catalog: Option<Vec<ModelEntry>>,
    /// `--test-model-base-url <url>`: replaces Hugging Face (and the backoff).
    pub base_url: Option<String>,
}

/// One entry of a `--test-model-catalog` file.
#[derive(Deserialize)]
struct CatalogEntry {
    id: String,
    repo: String,
    revision: String,
    file: String,
    bytes: u64,
    sha256: String,
}

impl ModelSource {
    /// Parses a `--test-model-catalog` file: a JSON array of
    /// `{id, repo, revision, file, bytes, sha256}`.
    pub fn parse_catalog(json: &str) -> Result<Vec<ModelEntry>, serde_json::Error> {
        let entries: Vec<CatalogEntry> = serde_json::from_str(json)?;
        // Leaked once at startup: catalog entries are 'static like the
        // compiled-in ones.
        let leak = |s: String| -> &'static str { Box::leak(s.into_boxed_str()) };
        Ok(entries
            .into_iter()
            .map(|e| ModelEntry {
                id: leak(e.id),
                name: "Test model",
                repo: leak(e.repo),
                revision: leak(e.revision),
                file: leak(e.file),
                bytes: e.bytes,
                sha256: leak(e.sha256),
            })
            .collect())
    }

    /// The store for `models_dir`.
    pub(super) fn store(&self, models_dir: &Path) -> ModelStore {
        let store = match &self.catalog {
            Some(catalog) => ModelStore::with_catalog(models_dir, catalog.clone()),
            None => ModelStore::new(models_dir),
        };
        match &self.base_url {
            Some(url) => store.with_base_url(url).with_backoff(TEST_BACKOFF),
            None => store,
        }
    }
}

/// How the engine of a session gets ready.
#[derive(Clone)]
pub(super) struct ModelJob {
    pub store: ModelStore,
    pub model: String,
    pub engine: EngineMode,
    pub gate: EngineGate,
    /// Set when Notey is gone: the download stops (its `.part` is kept).
    pub cancel: Arc<AtomicBool>,
    /// `--test-stdout-noise`: write garbage to fd 1 before the engine opens,
    /// as ggml does while loading.
    pub stdout_noise: bool,
}

/// What the model thread reports to the protocol loop.
#[derive(Debug)]
pub(super) enum ModelUpdate {
    Progress {
        received: u64,
        total: u64,
    },
    /// The model is there; the engine load begins (the load timeout runs
    /// from here).
    Loading,
    /// The load ended: the gate is open, or failed (the session reports
    /// that itself).
    Ready,
    /// The download failed after its retries; a `retry` runs the job again.
    Failed(String),
}

impl ModelJob {
    /// Whether the model still has to be downloaded.
    pub fn missing(&self) -> bool {
        !self
            .store
            .list()
            .iter()
            .any(|m| m.id == self.model && m.downloaded)
    }

    /// Runs the job on a thread; it reports through `tx`.
    pub fn spawn(self, tx: Sender<Input>) -> std::io::Result<()> {
        thread::Builder::new()
            .name("model".to_owned())
            .spawn(move || {
                let update = self.run(&tx);
                let _ = tx.send(Input::Model(update));
            })
            .map(|_| ())
    }

    fn run(&self, tx: &Sender<Input>) -> ModelUpdate {
        let mut last: Option<Instant> = None;
        let progress = |received: u64, total: u64| {
            let due = last.is_none_or(|t| t.elapsed() >= PROGRESS_INTERVAL);
            if due || received == total {
                last = Some(Instant::now());
                let _ = tx.send(Input::Model(ModelUpdate::Progress { received, total }));
            }
        };
        // Not cancelled by `stop` (the backlog still needs the model), only
        // when Notey is gone.
        match self.store.ensure(&self.model, progress, &self.cancel) {
            Ok(path) => {
                info!("model {} ready; loading the engine", self.model);
                let _ = tx.send(Input::Model(ModelUpdate::Loading));
                self.open(&path);
                ModelUpdate::Ready
            }
            Err(e) => {
                warn!("model {} unavailable: {e}", self.model);
                ModelUpdate::Failed(e.to_string())
            }
        }
    }

    /// Loads the engine (blocking) and opens the gate with it, or fails
    /// the gate. Either is ignored once the loop gave up on the load.
    fn open(&self, path: &Path) {
        if self.stdout_noise {
            super::write_stdout_noise();
        }
        let started = Instant::now();
        match load_with_retry(|| self.engine.load(path)) {
            Ok(engine) => {
                info!(
                    "speech engine loaded in {:.1} s",
                    started.elapsed().as_secs_f64()
                );
                self.gate.open(engine);
            }
            Err(EngineError::Failed(detail)) => {
                if self.gate.fail(detail.clone()) {
                    warn!("loading the speech engine failed: {detail}");
                } else {
                    info!(
                        "loading the speech engine failed after the loop gave up on it: {detail}"
                    );
                }
            }
        }
    }
}

/// Runs `load` once more after it failed (or panicked); see the module
/// docs. Returns the last error after [`MAX_LOADS`] failed loads.
///
/// Catching a panic needs `panic = "unwind"`: the workspace `release`
/// profile aborts on panic, so release builds of the sidecar use
/// `--profile release-recorder` (see the workspace Cargo.toml).
pub(super) fn load_with_retry<E>(
    load: impl Fn() -> Result<E, EngineError>,
) -> Result<E, EngineError> {
    let mut loads = 0;
    loop {
        loads += 1;
        let result = panic::catch_unwind(AssertUnwindSafe(&load))
            .unwrap_or_else(|_| Err(EngineError::Failed("the engine loader panicked".to_owned())));
        match result {
            Ok(engine) => return Ok(engine),
            Err(e) if loads >= MAX_LOADS => return Err(e),
            Err(e) => warn!("{e}; loading the speech engine again"),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;
    use crate::engine::EngineError;

    /// Counts the calls; the calls numbered in `failing` fail (or panic,
    /// if `panics`), the others return their number.
    fn loader(
        calls: &Cell<usize>,
        failing: &'static [usize],
        panics: bool,
    ) -> impl Fn() -> Result<usize, EngineError> {
        move || {
            calls.set(calls.get() + 1);
            let n = calls.get();
            if !failing.contains(&n) {
                return Ok(n);
            }
            assert!(!panics, "model file vanished");
            Err(EngineError::Failed(format!("load {n} failed")))
        }
    }

    #[test]
    fn a_good_load_runs_once() {
        let calls = Cell::new(0);
        assert_eq!(
            load_with_retry(loader(&calls, &[], false)).expect("loaded"),
            1
        );
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn a_failed_load_is_followed_by_one_fresh_load() {
        let calls = Cell::new(0);
        assert_eq!(
            load_with_retry(loader(&calls, &[1], false)).expect("reloaded"),
            2
        );
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn two_failed_loads_return_the_last_error() {
        let calls = Cell::new(0);
        let err = load_with_retry(loader(&calls, &[1, 2], false)).expect_err("failed");
        assert_eq!(err.to_string(), "the speech engine failed: load 2 failed");
        assert_eq!(calls.get(), 2, "one reload attempt, no more");
    }

    #[test]
    fn a_panicking_load_is_a_failed_load() {
        let calls = Cell::new(0);
        assert_eq!(
            load_with_retry(loader(&calls, &[1], true)).expect("reloaded"),
            2
        );
        let calls = Cell::new(0);
        let err = load_with_retry(loader(&calls, &[1, 2], true)).expect_err("failed");
        assert!(err.to_string().contains("panicked"), "{err}");
    }

    #[test]
    fn a_test_catalog_parses_into_entries() {
        let catalog = ModelSource::parse_catalog(
            r#"[{"id":"t","repo":"a/b","revision":"r","file":"t.gguf","bytes":3,"sha256":"ab"}]"#,
        )
        .expect("parses");
        assert_eq!(catalog.len(), 1);
        assert_eq!((catalog[0].id, catalog[0].bytes), ("t", 3));
        assert!(ModelSource::parse_catalog("{}").is_err());
    }
}
