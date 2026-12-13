//! Meeting transcription: Tauri commands and events over the
//! `notey-recorder` sidecar (SDD Internal API Changes). The work happens in
//! [`supervisor`], which knows nothing of Tauri; this module resolves paths,
//! gates the feature, and broadcasts the supervisor's events to every window
//! with `app.emit` (one session per app, F1). The state lives here in the
//! backend, so a reloaded webview gets it back from `transcription_status`
//! (F8).
//!
//! Compiles on every platform; the feature is available only on macOS 14.4
//! or later on arm64 with the bundled sidecar next to the executable (the
//! app itself runs on older macOS, without it), or in debug builds when
//! `NOTEY_RECORDER_PATH` points to a sidecar binary (development and tests
//! with its `--test-*` flags, e.g. through a wrapper script).

mod log;
mod pending;
mod quit;
mod supervisor;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod wire_tests;

use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tauri::path::BaseDirectory;
use tauri::{AppHandle, Emitter, Manager, State, Webview, Window};

use pending::PendingSession;
use quit::{OnChoice, OnRequest, QuitChoice, QuitGate};
use supervisor::{
    EventSink, ModelInfo, SidecarConfig, StartRequest, StartResponse, Status, Supervisor,
    SupervisorEvent, TranscriptionError,
};

/// The bundled VAD model, relative to the resource dir (and to
/// `src-tauri/` in development).
const VAD_RESOURCE: &str = "resources/silero-vad-v6.2-F32.gguf";

/// How long *Stop & finish* waits for the session's end before quitting
/// anyway; the session then stays recoverable at the next launch (SDD
/// Error Handling › App quit).
const QUIT_FINISH_TIMEOUT: Duration = Duration::from_secs(120);

/// The first macOS the sidecar runs on (CON-1; it is built for it, see
/// `scripts/build-recorder.mjs`). The app has no such minimum: before it,
/// transcription is unavailable.
#[cfg(any(target_os = "macos", test))]
const MIN_MACOS: (u32, u32) = (14, 4);

/// Sent to the window that shows the quit dialog.
const QUIT_REQUESTED: &str = "transcription://quit-requested";

/// The [`QUIT_REQUESTED`] payload: nothing to say but the request itself.
fn quit_requested_payload() -> serde_json::Value {
    serde_json::json!({})
}

/// Broadcasts to all windows.
struct TauriSink(AppHandle);

impl EventSink for TauriSink {
    fn emit(&self, event: &SupervisorEvent) {
        if let Err(e) = self.0.emit(event.name(), event) {
            eprintln!("notey: cannot emit {}: {e}", event.name());
        }
    }
}

/// Managed state: the supervisor (`None` when the feature is unavailable
/// here) and the quit state.
pub struct TranscriptionState {
    supervisor: Option<Supervisor<TauriSink>>,
    quit: Mutex<QuitGate>,
}

impl TranscriptionState {
    pub fn new(app: &AppHandle) -> Self {
        let supervisor = sidecar_path()
            .and_then(|program| config(app, program))
            .map(|config| Supervisor::new(config, TauriSink(app.clone())));
        Self {
            supervisor,
            quit: Mutex::default(),
        }
    }

    fn supervisor(&self) -> Result<Supervisor<TauriSink>, TranscriptionError> {
        self.supervisor
            .clone()
            .ok_or_else(|| TranscriptionError::new("UNAVAILABLE", None))
    }

    /// The supervisor for a new session (start, recover).
    ///
    /// # Errors
    /// `QUITTING` while Notey waits for a session to finish before quitting
    /// (*Stop & finish*), `UNAVAILABLE` without the feature.
    fn launcher(&self) -> Result<Supervisor<TauriSink>, TranscriptionError> {
        if self.quit().is_finishing() {
            return Err(TranscriptionError::new("QUITTING", None));
        }
        self.supervisor()
    }

    fn session_running(&self) -> bool {
        self.supervisor
            .as_ref()
            .is_some_and(|supervisor| supervisor.status().is_some())
    }

    /// Plain data: still usable after a panic elsewhere.
    fn quit(&self) -> MutexGuard<'_, QuitGate> {
        self.quit.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

// ---------------------------------------------------------------- quit (F8)
//
// The decisions are in `quit.rs`; here they are carried out. Entry points:
// the custom Quit menu item (⌘Q, `quit_from_menu`), `RunEvent::ExitRequested`
// (`app.exit`, the last window destroyed, other exit sources) and the last
// window's `CloseRequested`, all from `lib.rs`.

/// A quit request (`RunEvent::ExitRequested`). True: prevent the exit.
pub fn request_quit(app: &AppHandle) -> bool {
    let windows = answering_windows(app);
    let windows: Vec<&str> = windows.iter().map(String::as_str).collect();
    handle_quit_request(app, &windows)
}

/// `CloseRequested` of `window`: closing the last window quits the app, so
/// during a session it asks first, in that window. True: prevent the close.
pub fn request_close(window: &Window) -> bool {
    let app = window.app_handle();
    let last = is_last(window.label(), app.webview_windows().keys());
    last && handle_quit_request(app, &[window.label()])
}

/// Whether `label` is the only window left (closing it quits the app).
fn is_last<L: AsRef<str>>(label: &str, windows: impl IntoIterator<Item = L>) -> bool {
    windows.into_iter().all(|other| other.as_ref() == label)
}

/// A window is gone: a question it was showing is void.
pub fn window_destroyed(app: &AppHandle, label: &str) {
    if let Some(state) = app.try_state::<TranscriptionState>() {
        state.quit().window_destroyed(label);
    }
}

fn handle_quit_request(app: &AppHandle, windows: &[&str]) -> bool {
    let Some(state) = app.try_state::<TranscriptionState>() else {
        return false;
    };
    let running = state.session_running();
    // Bound to a local: the guard is dropped before acting (emitting, the
    // waiting thread) — the gate's lock is never held across either.
    let decision = state.quit().request(running, windows);
    let held = decision.holds();
    match decision {
        OnRequest::Allow | OnRequest::Prevent => {}
        OnRequest::Ask(window) => {
            // `Ok` only means the event was queued: a window whose listener
            // is not mounted (yet, or after a reload) misses it. The next ⌘Q
            // re-sends it to the same window (see `QuitGate::request`).
            if let Err(e) = app.emit_to(window.as_str(), QUIT_REQUESTED, quit_requested_payload()) {
                // Nobody will answer: quit the safe way instead.
                eprintln!("notey: cannot ask {window} about quitting: {e}");
                state.quit().window_destroyed(&window);
                return handle_quit_request(app, &[]);
            }
        }
        OnRequest::StopAndFinish => finish_then_exit(app),
    }
    held
}

/// The custom Quit menu item (⌘Q): quits at once unless a transcription
/// holds the quit (then the dialog or the finish-then-exit takes over).
/// The predefined Quit item would call `terminate:`, which never raises
/// `ExitRequested` on macOS (muda maps it to `terminate:`, tao handles only
/// `applicationWillTerminate:`), so it could not be held.
pub fn quit_from_menu(app: &AppHandle) {
    if !request_quit(app) {
        app.exit(0);
    }
}

/// The visible windows, the focused one first: the one that asks.
fn answering_windows(app: &AppHandle) -> Vec<String> {
    order_answering(app.webview_windows().into_iter().map(|(label, w)| {
        let visible = w.is_visible().unwrap_or(false);
        let focused = w.is_focused().unwrap_or(false);
        (label, visible, focused)
    }))
}

/// `(label, visible, focused)` windows → the labels of the visible ones,
/// the focused first, then by label; hidden windows never answer.
fn order_answering(windows: impl IntoIterator<Item = (String, bool, bool)>) -> Vec<String> {
    let mut answering: Vec<(bool, String)> = windows
        .into_iter()
        .filter(|&(_, visible, _)| visible)
        .map(|(label, _, focused)| (!focused, label))
        .collect();
    answering.sort();
    answering.into_iter().map(|(_, label)| label).collect()
}

/// Stops the session, waits for its end (at most [`QUIT_FINISH_TIMEOUT`])
/// on a thread of its own, then exits. On timeout it exits anyway: the
/// sidecar keeps finishing on its own once Notey is gone, or the session
/// is offered for recovery at the next launch.
fn finish_then_exit(app: &AppHandle) {
    let spawned = std::thread::Builder::new()
        .name("transcription-quit".to_owned())
        .spawn({
            let app = app.clone();
            move || {
                let state = app.state::<TranscriptionState>();
                if let Some(supervisor) = &state.supervisor {
                    // Closed under the slot's lock with the stop: a launch
                    // that passed `launcher` before the quit cannot reserve
                    // a session the wait would then sit out.
                    if let Err(e) = supervisor.close_and_stop() {
                        eprintln!("notey: stop before quitting failed: {e}");
                    }
                    if !supervisor.wait_idle(QUIT_FINISH_TIMEOUT) {
                        eprintln!(
                            "notey: the transcription did not finish within {QUIT_FINISH_TIMEOUT:?}; \
                             quitting, it stays recoverable"
                        );
                    }
                }
                let exit = state.quit().finished();
                if exit {
                    app.exit(0);
                }
            }
        });
    if let Err(e) = spawned {
        // Without the thread nothing would ever exit: quit now, the session
        // stays recoverable.
        eprintln!("notey: cannot wait for the transcription to finish: {e}");
        let exit = app.state::<TranscriptionState>().quit().finished();
        if exit {
            app.exit(0);
        }
    }
}

/// The answer to the quit dialog, from the window that showed it.
#[tauri::command]
pub fn transcription_confirm_quit(
    app: AppHandle,
    webview: Webview,
    state: State<'_, TranscriptionState>,
    choice: QuitChoice,
) {
    let decision = state.quit().choose(webview.label(), choice);
    if decision == OnChoice::StopAndFinish {
        finish_then_exit(&app);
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
    #[cfg(target_os = "macos")]
    {
        let version = macos_version();
        if !version.as_deref().is_some_and(macos_supported) {
            eprintln!(
                "notey: transcription needs macOS {}.{} or later (this is {})",
                MIN_MACOS.0,
                MIN_MACOS.1,
                version.as_deref().map_or("unknown", str::trim)
            );
            return None;
        }
    }
    // Tauri places `externalBin` next to the app executable
    // (SDD Multi-Component Patterns › Service Discovery).
    let path = std::env::current_exe()
        .ok()?
        .parent()?
        .join(format!("notey-recorder{}", std::env::consts::EXE_SUFFIX));
    path.is_file().then_some(path)
}

/// The running macOS's product version (e.g. `14.4.1`), from `sw_vers`.
#[cfg(target_os = "macos")]
fn macos_version() -> Option<String> {
    let output = std::process::Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        // With SYSTEM_VERSION_COMPAT=1 it would report 10.16.
        .env_remove("SYSTEM_VERSION_COMPAT")
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Whether macOS `version` (`major[.minor[.patch]]`) is at least
/// [`MIN_MACOS`]; an unparsable version is not.
#[cfg(any(target_os = "macos", test))]
fn macos_supported(version: &str) -> bool {
    let mut parts = version.trim().split('.');
    let major = parts.next().and_then(|p| p.parse::<u32>().ok());
    let minor = parts.next().map_or(Some(0), |p| p.parse::<u32>().ok());
    match (major, minor) {
        (Some(major), Some(minor)) => (major, minor) >= MIN_MACOS,
        _ => false,
    }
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
        model_args: Vec::new(),
        cancel_grace: Duration::from_secs(5),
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
    state.supervisor.is_some()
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
    let supervisor = state.launcher()?;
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
    state.supervisor.as_ref().and_then(Supervisor::status)
}

#[tauri::command]
pub async fn transcription_pending_sessions(
    state: State<'_, TranscriptionState>,
) -> Result<Vec<PendingSession>, TranscriptionError> {
    let Some(supervisor) = state.supervisor.clone() else {
        return Ok(Vec::new());
    };
    blocking(move || Ok(supervisor.pending_sessions())).await
}

#[tauri::command]
pub async fn transcription_recover(
    state: State<'_, TranscriptionState>,
    session_id: String,
) -> Result<(), TranscriptionError> {
    let supervisor = state.launcher()?;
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

/// Downloads a model from Settings, in the background (`transcription://model`).
#[tauri::command]
pub async fn transcription_model_download(
    state: State<'_, TranscriptionState>,
    model_id: String,
) -> Result<(), TranscriptionError> {
    let supervisor = state.supervisor()?;
    blocking(move || supervisor.download_model(&model_id)).await
}

/// Cancels a Settings download; its `.part` stays for a resume.
#[tauri::command]
pub async fn transcription_model_cancel(
    state: State<'_, TranscriptionState>,
    model_id: String,
) -> Result<(), TranscriptionError> {
    let supervisor = state.supervisor()?;
    blocking(move || supervisor.cancel_download(&model_id)).await
}

/// Deletes a downloaded model unless a session or download uses it.
#[tauri::command]
pub async fn transcription_model_delete(
    state: State<'_, TranscriptionState>,
    model_id: String,
) -> Result<(), TranscriptionError> {
    let supervisor = state.supervisor()?;
    blocking(move || supervisor.delete_model(&model_id)).await
}

#[tauri::command]
pub async fn transcription_retry_download(
    state: State<'_, TranscriptionState>,
) -> Result<(), TranscriptionError> {
    let supervisor = state.supervisor()?;
    blocking(move || supervisor.retry_download()).await
}
