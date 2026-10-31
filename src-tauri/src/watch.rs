//! Vault file watcher. External changes (a `git pull` in a terminal, other editors,
//! agents) are reported to the UI as `vault://changed` with vault-relative paths.
//! Every window watches its own vault and only receives the changes of that vault.

use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State, Window};

struct Watch {
    root: PathBuf,
    _debouncer: Debouncer<RecommendedWatcher>,
}

/// Watchers by window label.
#[derive(Default)]
pub struct WatchState(Mutex<HashMap<String, Watch>>);

impl WatchState {
    /// Label of a window that has `root` open.
    pub fn window_with(&self, root: &Path) -> Option<String> {
        let root = root.canonicalize().ok()?;
        let watches = self.0.lock().ok()?;
        watches.iter().find(|(_, w)| w.root == root).map(|(label, _)| label.clone())
    }

    /// Stops the watcher of a closed window.
    pub fn drop_window(&self, label: &str) {
        if let Ok(mut w) = self.0.lock() {
            w.remove(label);
        }
    }
}

#[derive(Serialize, Clone)]
struct Changed {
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

/// Starts watching `root` for the calling window (replacing its previous watcher).
#[tauri::command]
pub fn watch_vault(app: AppHandle, window: Window, state: State<'_, WatchState>, root: String) -> Result<(), String> {
    let label = window.label().to_string();
    let target = label.clone();
    let base = PathBuf::from(&root).canonicalize().map_err(|e| e.to_string())?;
    let prefix = base.clone();
    let mut debouncer = new_debouncer(Duration::from_millis(250), move |res: DebounceEventResult| {
        let Ok(events) = res else { return };
        let mut changed = Changed { paths: vec![], git: false };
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
            let _ = app.emit_to(target.as_str(), "vault://changed", changed);
        }
    })
    .map_err(|e| e.to_string())?;
    debouncer
        .watcher()
        .watch(&base, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    state.0.lock().map_err(|e| e.to_string())?.insert(label, Watch { root: base, _debouncer: debouncer });
    Ok(())
}

#[tauri::command]
pub fn unwatch_vault(window: Window, state: State<'_, WatchState>) -> Result<(), String> {
    state.drop_window(window.label());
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
