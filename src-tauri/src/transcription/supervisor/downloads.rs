//! Model management for Settings → Transcription: downloads that run in the
//! backend, independent of any window, and deleting a downloaded model.
//!
//! # Process model
//!
//! Each download is a `notey-recorder download --dir <models> --model <id>`
//! process whose [`ModelEvent`] lines a reader thread turns into
//! `transcription://model` broadcasts (every window stays in sync; a
//! reopened Settings gets the live state from `transcription_models`).
//! Cancel closes its stdin, which the sidecar takes as cancel (the `.part`
//! stays for a resume); a sidecar stuck in a stalled read is killed after
//! the config's `cancel_grace` (5 s), which is just as safe (see the sidecar's `cli.rs`).
//! When Notey quits, the pipe closes and the download cancels by itself.
//!
//! # One writer per model
//!
//! In this process, a second download of a model that is downloading joins
//! the running one (nothing is spawned). Across processes, the sidecar's
//! model store holds an exclusive lock on the model while it writes it: a
//! session that needs the model while Settings downloads it, or a Settings
//! download while a session downloads it, waits for the lock (reporting the
//! other writer's progress) and then finds the model present.
//!
//! # Delete
//!
//! `notey-recorder delete` refuses a model whose lock is held (a download
//! anywhere), and this module refuses the running session's model
//! (`MODEL_IN_USE`) and a model Settings is downloading (`MODEL_BUSY`).
//! A session starting in the moment a delete runs can still lose the race:
//! its engine then fails to load and the session keeps its audio
//! (`ENGINE_FAILED`, recoverable), nothing is lost.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::process::{Child, ChildStdin, Command as Process, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;

use notey_recorder_protocol::{ModelEvent, ModelFailure, decode_line};
use serde::{Deserialize, Serialize};

use super::{
    EventSink, Exit, Inner, ModelInfo, Msg, Result, Supervisor, SupervisorEvent,
    TranscriptionError, kill_and_reap, lock, spawn_stderr_reader, spawn_stdout_reader,
};

/// Longest model id accepted from the webview (the catalog's are ~30).
const MAX_MODEL_ID: usize = 64;

/// Bytes of a running download; `total` 0 until the sidecar reported it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct DownloadProgress {
    pub received: u64,
    pub total: u64,
}

/// Why the last Settings download of a model failed: the sidecar's
/// [`ModelFailure`] code (`DOWNLOAD_FAILED`, `IO_FAILED`, …) or
/// `INTERRUPTED` when the sidecar died; `detail` is technical.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelFailurePayload {
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// The `transcription://model` payload: one model's state as Settings
/// shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ModelState {
    pub id: String,
    pub downloaded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download: Option<DownloadProgress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ModelFailurePayload>,
}

/// The Settings downloads, by model id.
#[derive(Default)]
pub(super) struct Downloads {
    generation: u64,
    by_model: HashMap<String, Entry>,
}

enum Entry {
    Running(Active),
    Failed(ModelFailurePayload),
}

struct Active {
    /// Tells this download's reader thread from a later one's.
    generation: u64,
    progress: DownloadProgress,
    /// Closed (taken) to cancel.
    stdin: Option<ChildStdin>,
    child: Arc<Mutex<Child>>,
}

impl Downloads {
    /// Adds the running downloads and failures to a listing.
    pub(super) fn annotate(&self, models: &mut [ModelInfo]) {
        for model in models {
            match self.by_model.get(&model.id) {
                Some(Entry::Running(active)) => model.download = Some(active.progress),
                Some(Entry::Failed(failure)) => model.error = Some(failure.clone()),
                None => {}
            }
        }
    }

    /// The state to broadcast after a delete of `id`: a failure is
    /// forgotten; a download that started after the delete's checks keeps
    /// its entry and its progress is what every window should show.
    fn after_delete(&mut self, id: &str) -> ModelState {
        let mut state = ModelState {
            id: id.to_owned(),
            downloaded: false,
            download: None,
            error: None,
        };
        match self.by_model.get(id) {
            Some(Entry::Running(active)) => state.download = Some(active.progress),
            Some(Entry::Failed(_)) => {
                self.by_model.remove(id);
            }
            None => {}
        }
        state
    }

    fn is_running(&self, id: &str) -> bool {
        matches!(self.by_model.get(id), Some(Entry::Running(_)))
    }

    fn running(&mut self, id: &str, generation: u64) -> Option<&mut Active> {
        match self.by_model.get_mut(id) {
            Some(Entry::Running(active)) if active.generation == generation => Some(active),
            _ => None,
        }
    }
}

/// How a download process ended, from its last line.
enum Outcome {
    Done,
    Cancelled,
    Failed(ModelFailurePayload),
}

/// A model id from the webview: a plain catalog-like name. Anything else
/// is refused before it reaches a process argument or the downloads map.
fn checked_id(id: &str) -> Result<&str> {
    let plain = !id.is_empty()
        && id.len() <= MAX_MODEL_ID
        && !id.starts_with(['-', '.'])
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b));
    if plain {
        Ok(id)
    } else {
        Err(TranscriptionError::new(
            "UNKNOWN_MODEL",
            format!("invalid model id {id:?}"),
        ))
    }
}

fn failure_code(code: ModelFailure) -> &'static str {
    match code {
        ModelFailure::UnknownModel => "UNKNOWN_MODEL",
        ModelFailure::DownloadFailed => "DOWNLOAD_FAILED",
        ModelFailure::Busy => "MODEL_BUSY",
        ModelFailure::Io => "IO_FAILED",
    }
}

impl<S: EventSink> Supervisor<S> {
    /// Downloads a model in the background; progress, the end and a
    /// failure arrive as `transcription://model`. Returns once the download
    /// runs; a model already downloading here is joined (nothing new runs).
    ///
    /// # Errors
    /// `UNKNOWN_MODEL` for an id that is not a plain name, `SPAWN_FAILED`.
    pub fn download_model(&self, id: &str) -> Result<()> {
        let id = checked_id(id)?;
        let inner = &self.inner;
        let config = &inner.config;
        let _order = lock(&inner.emit_order);
        let mut downloads = lock(&inner.downloads);
        if downloads.is_running(id) {
            return Ok(());
        }
        let tag = format!("download {id}");
        let spawn_failed =
            |e: std::io::Error| TranscriptionError::new("SPAWN_FAILED", e.to_string());
        let mut child = Process::new(&config.program)
            .arg("download")
            .arg("--dir")
            .arg(&config.models_dir)
            .args(["--model", id])
            .args(&config.model_args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(spawn_failed)?;
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            kill_and_reap(&mut child);
            return Err(TranscriptionError::new(
                "SPAWN_FAILED",
                "no pipes to the sidecar".to_owned(),
            ));
        };
        let child = Arc::new(Mutex::new(child));
        let (tx, rx) = mpsc::channel::<Msg<ModelEvent>>();
        downloads.generation += 1;
        let generation = downloads.generation;
        let pump = Arc::clone(inner);
        let model = id.to_owned();
        let threads = spawn_stderr_reader(stderr, Arc::clone(&inner.log), tag.clone())
            .and_then(|()| {
                spawn_stdout_reader(stdout, Arc::clone(&child), tx, Arc::clone(&inner.log), tag)
            })
            .and_then(|()| {
                thread::Builder::new()
                    .name("transcription-download".to_owned())
                    .spawn(move || pump.pump_download(&model, generation, rx))
                    .map(drop)
            });
        if let Err(e) = threads {
            kill_and_reap(&mut lock(&child));
            return Err(spawn_failed(e));
        }
        let progress = DownloadProgress {
            received: 0,
            total: 0,
        };
        downloads.by_model.insert(
            id.to_owned(),
            Entry::Running(Active {
                generation,
                progress,
                stdin: Some(stdin),
                child,
            }),
        );
        drop(downloads);
        inner.emit(&SupervisorEvent::Model(ModelState {
            id: id.to_owned(),
            downloaded: false,
            download: Some(progress),
            error: None,
        }));
        Ok(())
    }

    /// Cancels the model's Settings download (its `.part` stays for a
    /// resume); the end arrives as `transcription://model`. Without one
    /// this does nothing.
    ///
    /// # Errors
    /// `UNKNOWN_MODEL` for an id that is not a plain name.
    pub fn cancel_download(&self, id: &str) -> Result<()> {
        let id = checked_id(id)?;
        let grace = self.inner.config.cancel_grace;
        let child = {
            let mut downloads = lock(&self.inner.downloads);
            let Some(Entry::Running(active)) = downloads.by_model.get_mut(id) else {
                return Ok(());
            };
            // End of input: the sidecar cancels and says so.
            if active.stdin.take().is_none() {
                return Ok(());
            }
            Arc::clone(&active.child)
        };
        let watchdog = thread::Builder::new()
            .name("transcription-cancel".to_owned())
            .spawn(move || {
                thread::sleep(grace);
                // A no-op once the reader reaped it.
                let _ = lock(&child).kill();
            });
        if let Err(e) = watchdog {
            self.inner.note(
                &format!("download {id}"),
                &format!("no cancel watchdog: {e}"),
            );
        }
        Ok(())
    }

    /// Deletes a downloaded model (its file and any `.part`); every window
    /// gets `transcription://model`.
    ///
    /// # Errors
    /// `UNKNOWN_MODEL`, `MODEL_IN_USE` (the running session's model),
    /// `MODEL_BUSY` (being downloaded, here or by another process),
    /// `SPAWN_FAILED`, `DELETE_FAILED` or `IO_FAILED`.
    pub fn delete_model(&self, id: &str) -> Result<()> {
        let id = checked_id(id)?;
        let inner = &self.inner;
        if lock(&inner.slot)
            .running
            .as_ref()
            .is_some_and(|running| running.status.model == id)
        {
            return Err(TranscriptionError::new("MODEL_IN_USE", None));
        }
        if lock(&inner.downloads).is_running(id) {
            return Err(TranscriptionError::new("MODEL_BUSY", None));
        }
        let config = &inner.config;
        let args: [&OsStr; 5] = [
            "delete".as_ref(),
            "--dir".as_ref(),
            config.models_dir.as_os_str(),
            "--model".as_ref(),
            id.as_ref(),
        ];
        let (status, stdout) = self.run_subcommand(
            &args,
            &config.model_args,
            &format!("delete {id}"),
            "DELETE_FAILED",
        )?;
        let last = String::from_utf8_lossy(&stdout)
            .lines()
            .rev()
            .find_map(|line| decode_line::<ModelEvent>(line).ok());
        match last {
            Some(ModelEvent::Done) if status.success() => {}
            Some(ModelEvent::Failed { code, detail }) => {
                return Err(TranscriptionError::new(failure_code(code), detail));
            }
            _ => return Err(TranscriptionError::new("DELETE_FAILED", status.to_string())),
        }
        let _order = lock(&inner.emit_order);
        let state = lock(&inner.downloads).after_delete(id);
        inner.emit(&SupervisorEvent::Model(state));
        Ok(())
    }
}

impl<S: EventSink> Inner<S> {
    /// The reader of one download process: progress until its end.
    fn pump_download(&self, id: &str, generation: u64, rx: mpsc::Receiver<Msg<ModelEvent>>) {
        let mut outcome = None;
        for msg in rx {
            match msg {
                Msg::Event(ModelEvent::Progress { received, total }) => {
                    self.download_progress(id, generation, DownloadProgress { received, total });
                }
                Msg::Event(ModelEvent::Done) => outcome = Some(Outcome::Done),
                Msg::Event(ModelEvent::Cancelled) => outcome = Some(Outcome::Cancelled),
                Msg::Event(ModelEvent::Failed { code, detail }) => {
                    outcome = Some(Outcome::Failed(ModelFailurePayload {
                        code: failure_code(code).to_owned(),
                        detail: Some(detail),
                    }));
                }
                Msg::Exited(exit) => {
                    self.download_ended(id, generation, outcome.take(), &exit);
                    return;
                }
            }
        }
    }

    fn download_progress(&self, id: &str, generation: u64, progress: DownloadProgress) {
        let _order = lock(&self.emit_order);
        {
            let mut downloads = lock(&self.downloads);
            let Some(active) = downloads.running(id, generation) else {
                return;
            };
            if active.progress == progress {
                return;
            }
            active.progress = progress;
        }
        self.emit(&SupervisorEvent::Model(ModelState {
            id: id.to_owned(),
            downloaded: false,
            download: Some(progress),
            error: None,
        }));
    }

    fn download_ended(&self, id: &str, generation: u64, outcome: Option<Outcome>, exit: &Exit) {
        let _order = lock(&self.emit_order);
        let state = {
            let mut downloads = lock(&self.downloads);
            let Some(active) = downloads.running(id, generation) else {
                return;
            };
            let cancelled = active.stdin.is_none();
            let outcome = match outcome {
                Some(outcome) => outcome,
                // Killed after a cancel (the watchdog), or died on its own.
                None if cancelled => Outcome::Cancelled,
                None => Outcome::Failed(ModelFailurePayload {
                    code: "INTERRUPTED".to_owned(),
                    detail: Some(exit.detail.clone()),
                }),
            };
            let mut state = ModelState {
                id: id.to_owned(),
                downloaded: false,
                download: None,
                error: None,
            };
            match outcome {
                Outcome::Done => {
                    downloads.by_model.remove(id);
                    state.downloaded = true;
                }
                Outcome::Cancelled => {
                    downloads.by_model.remove(id);
                }
                Outcome::Failed(failure) => {
                    state.error = Some(failure.clone());
                    downloads
                        .by_model
                        .insert(id.to_owned(), Entry::Failed(failure));
                }
            }
            state
        };
        if let Some(failure) = &state.error {
            let detail = failure.detail.as_deref().unwrap_or_default();
            self.note(
                &format!("download {id}"),
                &format!(
                    "download failed: {} {detail} ({})",
                    failure.code, exit.detail
                ),
            );
        }
        self.emit(&SupervisorEvent::Model(state));
    }
}

#[cfg(test)]
mod tests {
    use std::process::{Command, Stdio};
    use std::sync::{Arc, Mutex};

    use super::{Active, DownloadProgress, Downloads, Entry, ModelFailurePayload, checked_id};

    fn running(downloads: &mut Downloads, id: &str, progress: DownloadProgress) {
        let mut child = Command::new("/bin/cat")
            .stdin(Stdio::piped())
            .spawn()
            .expect("cat");
        let stdin = child.stdin.take();
        downloads.by_model.insert(
            id.to_owned(),
            Entry::Running(Active {
                generation: 1,
                progress,
                stdin,
                child: Arc::new(Mutex::new(child)),
            }),
        );
    }

    #[test]
    fn after_a_delete_a_download_started_meanwhile_keeps_its_state() {
        let mut downloads = Downloads::default();
        let progress = DownloadProgress {
            received: 5,
            total: 10,
        };
        running(&mut downloads, "m", progress);
        let state = downloads.after_delete("m");
        assert!(!state.downloaded);
        assert_eq!(state.download, Some(progress));
        assert!(downloads.is_running("m"), "the download is not dropped");
        if let Some(Entry::Running(active)) = downloads.by_model.remove("m") {
            drop(active.stdin);
            let _ = super::lock(&active.child).wait();
        }
    }

    #[test]
    fn after_a_delete_a_failure_is_forgotten() {
        let mut downloads = Downloads::default();
        downloads.by_model.insert(
            "m".to_owned(),
            Entry::Failed(ModelFailurePayload {
                code: "DOWNLOAD_FAILED".to_owned(),
                detail: None,
            }),
        );
        let state = downloads.after_delete("m");
        assert!(!state.downloaded && state.download.is_none() && state.error.is_none());
        assert!(downloads.by_model.is_empty());
        let state = downloads.after_delete("other");
        assert!(!state.downloaded && state.download.is_none() && state.error.is_none());
    }

    #[test]
    fn model_ids_must_be_plain_names() {
        for ok in ["cohere-transcribe-2.0", "cohere-transcribe-2.0-nano", "m_1"] {
            assert_eq!(checked_id(ok).ok(), Some(ok));
        }
        for bad in [
            "",
            "-x",
            "--dir",
            ".",
            "..",
            "../etc",
            "a/b",
            "a b",
            &"x".repeat(65),
        ] {
            assert_eq!(
                checked_id(bad).map_err(|e| e.code).expect_err(bad),
                "UNKNOWN_MODEL"
            );
        }
    }
}
