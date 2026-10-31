//! Vault file watcher. External changes (a `git pull` in a terminal, other editors,
//! agents) are reported to the UI as `vault://changed` with vault-relative paths.

use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

#[derive(Default)]
pub struct WatchState(Mutex<Option<Debouncer<RecommendedWatcher>>>);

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

/// Starts watching `root` (replacing any previous watcher).
#[tauri::command]
pub fn watch_vault(app: AppHandle, state: State<'_, WatchState>, root: String) -> Result<(), String> {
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
            let _ = app.emit("vault://changed", changed);
        }
    })
    .map_err(|e| e.to_string())?;
    debouncer
        .watcher()
        .watch(&base, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    *state.0.lock().map_err(|e| e.to_string())? = Some(debouncer);
    Ok(())
}

#[tauri::command]
pub fn unwatch_vault(state: State<'_, WatchState>) -> Result<(), String> {
    *state.0.lock().map_err(|e| e.to_string())? = None;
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
