//! Getting the session's engine ready: download the model if it is missing
//! ([`ModelStore::ensure`]), then open the session's [`EngineGate`] with the
//! engine for it. Runs on its own thread so capture starts at once.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc::Sender;
use std::thread;
use std::time::{Duration, Instant};

use log::{info, warn};
use serde::Deserialize;

use super::Input;
use super::factory::EngineMode;
use crate::engine::EngineGate;
use crate::models::{ModelEntry, ModelStore};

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
    /// The gate is open: the engine is available.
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
                info!("model {} ready", self.model);
                self.open(path);
                ModelUpdate::Ready
            }
            Err(e) => {
                warn!("model {} unavailable: {e}", self.model);
                ModelUpdate::Failed(e.to_string())
            }
        }
    }

    fn open(&self, path: PathBuf) {
        if self.stdout_noise {
            super::write_stdout_noise();
        }
        self.gate.open(self.engine.engine(path));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
