//! Extra windows: "New window" (welcome screen) and "Open folder in new window" start a
//! window with its own vaults.

use std::sync::atomic::{AtomicU32, Ordering};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

static NEXT: AtomicU32 = AtomicU32::new(1);

/// Opens a new window showing the vault folders `roots` (read by the UI as `window.__NOTEY_WORKSPACE__`);
/// no roots opens the welcome screen. A single vault that is already open on its own in another
/// window focuses that window instead.
pub fn new_window(app: &AppHandle, roots: Vec<String>) -> Result<(), String> {
    if let [only] = roots.as_slice() {
        if let Some(label) = app.state::<crate::watch::WatchState>().window_with(std::path::Path::new(only)) {
            if let Some(w) = app.get_webview_window(&label) {
                let _ = w.unminimize();
                return w.set_focus().map_err(|e| e.to_string());
            }
        }
    }
    let label = loop {
        let l = format!("vault-{}", NEXT.fetch_add(1, Ordering::Relaxed));
        if app.get_webview_window(&l).is_none() {
            break l;
        }
    };
    let roots_json = serde_json::to_string(&roots).map_err(|e| e.to_string())?;
    let title = roots
        .first()
        .and_then(|r| std::path::Path::new(r).file_name())
        .map(|n| format!("Notey — {}", n.to_string_lossy()))
        .unwrap_or_else(|| "Notey".into());
    // The new window learns its vaults before the UI starts.
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(1400.0, 900.0)
        .min_inner_size(900.0, 560.0)
        .initialization_script(&format!("window.__NOTEY_WORKSPACE__ = {roots_json};"));
    // Same chrome as the main window (tauri.conf.json): the traffic lights sit in the app's top bar.
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(16.0, 20.0));
    }
    // Cascade from the focused window (or any) so the new one does not hide it exactly.
    let windows = app.webview_windows();
    if let Some(w) = windows.values().find(|w| w.is_focused().unwrap_or(false)).or_else(|| windows.values().next()) {
        if let (Ok(pos), Ok(scale)) = (w.outer_position(), w.scale_factor()) {
            let pos = pos.to_logical::<f64>(scale);
            builder = builder.position(pos.x + 28.0, pos.y + 28.0);
        }
    }
    builder.build().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn open_window(app: AppHandle, roots: Vec<String>) -> Result<(), String> {
    new_window(&app, roots)
}
