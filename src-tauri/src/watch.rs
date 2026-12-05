//! Vault file watcher. External changes (a `git pull` in a terminal, other editors,
//! agents) are reported to the window as `vault://changed` with vault-relative paths. A window
//! may show several vaults (a workspace); each gets its own watcher.

use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State, WebviewWindow};

struct Watch {
    root: PathBuf,
    _debouncer: Debouncer<RecommendedWatcher>,
}

/// Watchers per window label: each window watches the vault folders it shows.
#[derive(Default)]
pub struct WatchState(Mutex<HashMap<String, Vec<Watch>>>);

impl WatchState {
    /// Label of a window that shows exactly the vault `root` (and nothing else).
    pub fn window_with(&self, root: &Path) -> Option<String> {
        let root = root.canonicalize().ok()?;
        let watches = self.0.lock().ok()?;
        watches
            .iter()
            .find(|(_, w)| w.len() == 1 && w[0].root == root)
            .map(|(label, _)| label.clone())
    }

    /// Stops the watchers of a closed window.
    pub fn forget(&self, label: &str) {
        if let Ok(mut m) = self.0.lock() {
            m.remove(label);
        }
    }
}

#[derive(Serialize, Clone)]
struct Changed {
    /// The vault folder as the window passed it; `paths` are relative to it.
    root: String,
    paths: Vec<String>,
    /// Something in `.git` changed (commit, checkout, fetch from outside).
    git: bool,
}

const SKIP_DIRS: &[&str] = &["node_modules", "target", "dist"];

/// Classifies a vault-relative path: `Some(true)` for git state, `Some(false)` for a vault file,
/// `None` for paths the UI does not care about (hidden folders, build output, git objects and locks).
fn classify(rel: &str) -> Option<bool> {
    if rel == ".git" || rel.starts_with(".git/") {
        let noise = rel.starts_with(".git/objects/") || rel.ends_with(".lock") || rel.starts_with(".git/logs/");
        return (!noise).then_some(true);
    }
    if rel.is_empty() || rel.split('/').any(|s| s.starts_with('.') || SKIP_DIRS.contains(&s)) {
        return None;
    }
    Some(false)
}

fn watch_root(app: AppHandle, label: String, root: String) -> Result<Watch, String> {
    let base = PathBuf::from(&root).canonicalize().map_err(|e| e.to_string())?;
    let prefix = base.clone();
    let mut debouncer = new_debouncer(Duration::from_millis(250), move |res: DebounceEventResult| {
        let Ok(events) = res else { return };
        let mut changed = Changed { root: root.clone(), paths: vec![], git: false };
        for e in events {
            let Ok(rel) = e.path.strip_prefix(&prefix) else { continue };
            let rel = rel.to_string_lossy().replace('\\', "/");
            match classify(&rel) {
                Some(true) => changed.git = true,
                Some(false) if !changed.paths.contains(&rel) => changed.paths.push(rel),
                _ => {}
            }
        }
        if !changed.paths.is_empty() || changed.git {
            let _ = app.emit_to(label.as_str(), "vault://changed", changed);
        }
    })
    .map_err(|e| e.to_string())?;
    debouncer
        .watcher()
        .watch(&base, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    Ok(Watch { root: base, _debouncer: debouncer })
}

/// Starts watching the vault folders `roots` for the calling window (replacing its previous watchers).
/// Changes go to that window only, as `vault://changed`.
#[tauri::command]
pub fn watch_vault(app: AppHandle, window: WebviewWindow, state: State<'_, WatchState>, roots: Vec<String>) -> Result<(), String> {
    let label = window.label().to_string();
    let mut watchers = Vec::new();
    let mut errors = Vec::new();
    for root in roots {
        match watch_root(app.clone(), label.clone(), root.clone()) {
            Ok(w) => watchers.push(w),
            Err(e) => errors.push(format!("{root}: {e}")),
        }
    }
    state.0.lock().map_err(|e| e.to_string())?.insert(label, watchers);
    if errors.is_empty() { Ok(()) } else { Err(errors.join("; ")) }
}

#[tauri::command]
pub fn unwatch_vault(window: WebviewWindow, state: State<'_, WatchState>) -> Result<(), String> {
    state.forget(window.label());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::classify;

    #[test]
    fn classifies_paths() {
        assert_eq!(classify("notes/a.md"), Some(false));
        assert_eq!(classify(".git/HEAD"), Some(true));
        assert_eq!(classify(".git/refs/heads/main"), Some(true));
        assert_eq!(classify(".git/objects/ab/cdef"), None);
        assert_eq!(classify(".git/index.lock"), None);
        assert_eq!(classify(".obsidian/workspace.json"), None);
        assert_eq!(classify("node_modules/x/y.md"), None);
        assert_eq!(classify(""), None);
    }
}
