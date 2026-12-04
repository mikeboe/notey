//! Extra windows: "Open folder in new window" starts a window with its own vaults.

use std::sync::atomic::{AtomicU32, Ordering};
use tauri::{AppHandle, WebviewUrl, WebviewWindowBuilder};

static NEXT: AtomicU32 = AtomicU32::new(1);

/// Opens a new window showing the vault folders `roots` (read by the UI as `window.__NOTEY_WORKSPACE__`).
#[tauri::command]
pub async fn open_window(app: AppHandle, roots: Vec<String>) -> Result<(), String> {
    let label = format!("vault-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    let roots_json = serde_json::to_string(&roots).map_err(|e| e.to_string())?;
    let title = roots
        .first()
        .and_then(|r| std::path::Path::new(r).file_name())
        .map(|n| format!("Notey — {}", n.to_string_lossy()))
        .unwrap_or_else(|| "Notey".into());
    WebviewWindowBuilder::new(&app, label, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(1400.0, 900.0)
        .min_inner_size(900.0, 560.0)
        .initialization_script(&format!("window.__NOTEY_WORKSPACE__ = {roots_json};"))
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}
