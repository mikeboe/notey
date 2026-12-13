//! Meeting transcription: Tauri commands and events over the
//! `notey-recorder` sidecar (SDD Internal API Changes). The work happens in
//! [`supervisor`], which knows nothing of Tauri; this module resolves paths,
//! gates the feature, and broadcasts the supervisor's events to every window
//! with `app.emit` (one session per app, F1). The state lives here in the
//! backend, so a reloaded webview gets it back from `transcription_status`
//! (F8).
//!
//! Compiles on every platform; the feature is available only on macOS arm64
//! with the bundled sidecar next to the executable, or in debug builds when
//! `NOTEY_RECORDER_PATH` points to a sidecar binary (development and tests
//! with its `--test-*` flags, e.g. through a wrapper script).

mod log;
mod pending;
mod supervisor;
#[cfg(test)]
mod tests;

use std::path::PathBuf;
use std::time::Duration;

use tauri::path::BaseDirectory;
use tauri::{AppHandle, Emitter, Manager, State};

use pending::PendingSession;
use supervisor::{
    EventSink, ModelInfo, SidecarConfig, StartRequest, StartResponse, Status, Supervisor,
    SupervisorEvent, TranscriptionError,
};

/// The bundled VAD model, relative to the resource dir (and to
/// `src-tauri/` in development).
const VAD_RESOURCE: &str = "resources/silero-vad-v6.2-F32.gguf";

/// Broadcasts to all windows.
struct TauriSink(AppHandle);

impl EventSink for TauriSink {
    fn emit(&self, event: &SupervisorEvent) {
        if let Err(e) = self.0.emit(event.name(), event) {
            eprintln!("notey: cannot emit {}: {e}", event.name());
        }
    }
}

/// Managed state: `None` when the feature is unavailable here.
pub struct TranscriptionState(Option<Supervisor<TauriSink>>);

impl TranscriptionState {
    pub fn new(app: &AppHandle) -> Self {
        let supervisor = sidecar_path()
            .and_then(|program| config(app, program))
            .map(|config| Supervisor::new(config, TauriSink(app.clone())));
        Self(supervisor)
    }

    fn supervisor(&self) -> Result<Supervisor<TauriSink>, TranscriptionError> {
        self.0
            .clone()
            .ok_or_else(|| TranscriptionError::new("UNAVAILABLE", None))
    }
}

/// The sidecar to run, if this build and platform have one.
fn sidecar_path() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("NOTEY_RECORDER_PATH") {
        let path = PathBuf::from(path);
        return path.is_file().then_some(path);
    }
    if !cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        return None;
    }
    // Tauri places `externalBin` next to the app executable
    // (SDD Multi-Component Patterns › Service Discovery).
    let path = std::env::current_exe()
        .ok()?
        .parent()?
        .join(format!("notey-recorder{}", std::env::consts::EXE_SUFFIX));
    path.is_file().then_some(path)
}

fn config(app: &AppHandle, program: PathBuf) -> Option<SidecarConfig> {
    let paths = app.path();
    let data = match paths.app_data_dir() {
        Ok(dir) => dir.join("transcription"),
        Err(e) => {
            eprintln!("notey: transcription unavailable, no app data dir: {e}");
            return None;
        }
    };
    let log_dir = paths.app_log_dir().unwrap_or_else(|_| data.clone());
    let mut vad_path = paths
        .resolve(VAD_RESOURCE, BaseDirectory::Resource)
        .unwrap_or_else(|_| PathBuf::from(VAD_RESOURCE));
    // `tauri dev` only copies resources the config lists (macOS, T4.1).
    if cfg!(debug_assertions) && !vad_path.is_file() {
        vad_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(VAD_RESOURCE);
    }
    Some(SidecarConfig {
        program,
        protocol_args: Vec::new(),
        sessions_dir: data.join("sessions"),
        models_dir: data.join("models"),
        vad_path,
        log_path: log_dir.join("transcription.log"),
        log_max_bytes: log::MAX_BYTES,
        exclude_pids: vec![std::process::id()],
        hello_timeout: Duration::from_secs(10),
        start_timeout: Duration::from_secs(120),
        models_timeout: Duration::from_secs(30),
    })
}

/// Runs blocking supervisor work off the async runtime's worker threads.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, TranscriptionError> + Send + 'static,
) -> Result<T, TranscriptionError> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| TranscriptionError::new("INTERNAL", e.to_string()))?
}

#[tauri::command]
pub fn transcription_available(state: State<'_, TranscriptionState>) -> bool {
    state.0.is_some()
}

#[tauri::command]
pub async fn transcription_models(
    state: State<'_, TranscriptionState>,
) -> Result<Vec<ModelInfo>, TranscriptionError> {
    let supervisor = state.supervisor()?;
    blocking(move || supervisor.models()).await
}

#[tauri::command]
pub async fn transcription_start(
    state: State<'_, TranscriptionState>,
    request: StartRequest,
) -> Result<StartResponse, TranscriptionError> {
    let supervisor = state.supervisor()?;
    blocking(move || supervisor.start(request)).await
}

#[tauri::command]
pub async fn transcription_stop(
    state: State<'_, TranscriptionState>,
) -> Result<(), TranscriptionError> {
    let supervisor = state.supervisor()?;
    blocking(move || supervisor.stop()).await
}

#[tauri::command]
pub fn transcription_status(state: State<'_, TranscriptionState>) -> Option<Status> {
    state.0.as_ref().and_then(Supervisor::status)
}

#[tauri::command]
pub async fn transcription_pending_sessions(
    state: State<'_, TranscriptionState>,
) -> Result<Vec<PendingSession>, TranscriptionError> {
    let Some(supervisor) = state.0.clone() else {
        return Ok(Vec::new());
    };
    blocking(move || Ok(supervisor.pending_sessions())).await
}

#[tauri::command]
pub async fn transcription_recover(
    state: State<'_, TranscriptionState>,
    session_id: String,
) -> Result<(), TranscriptionError> {
    let supervisor = state.supervisor()?;
    blocking(move || supervisor.recover(&session_id)).await
}

#[tauri::command]
pub async fn transcription_discard(
    state: State<'_, TranscriptionState>,
    session_id: String,
) -> Result<(), TranscriptionError> {
    let supervisor = state.supervisor()?;
    blocking(move || supervisor.discard(&session_id)).await
}

#[tauri::command]
pub async fn transcription_retry_download(
    state: State<'_, TranscriptionState>,
) -> Result<(), TranscriptionError> {
    let supervisor = state.supervisor()?;
    blocking(move || supervisor.retry_download()).await
}
