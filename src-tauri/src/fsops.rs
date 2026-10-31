//! Vault file system access. Every path coming from the frontend is relative to
//! the vault root and is checked to stay inside it.

use serde::Serialize;
use std::fs;
use std::path::{Component, Path, PathBuf};

#[derive(Serialize)]
pub struct TreeNode {
    name: String,
    path: String,
    is_dir: bool,
    children: Vec<TreeNode>,
}

const SKIP_DIRS: &[&str] = &["node_modules", "target", "dist"];

pub fn resolve(root: &str, rel: &str) -> Result<PathBuf, String> {
    let rel_path = Path::new(rel.trim_start_matches('/'));
    for c in rel_path.components() {
        match c {
            Component::Normal(_) | Component::CurDir => {}
            _ => return Err(format!("path escapes vault: {rel}")),
        }
    }
    Ok(Path::new(root).join(rel_path))
}

fn rel_of(root: &Path, p: &Path) -> String {
    p.strip_prefix(root)
        .unwrap_or(p)
        .to_string_lossy()
        .replace('\\', "/")
}

fn walk(root: &Path, dir: &Path) -> Vec<TreeNode> {
    let Ok(entries) = fs::read_dir(dir) else {
        return vec![];
    };
    let mut nodes: Vec<TreeNode> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                return None;
            }
            let path = e.path();
            let is_dir = path.is_dir();
            if is_dir && SKIP_DIRS.contains(&name.as_str()) {
                return None;
            }
            Some(TreeNode {
                children: if is_dir { walk(root, &path) } else { vec![] },
                path: rel_of(root, &path),
                name,
                is_dir,
            })
        })
        .collect();
    nodes.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    nodes
}

#[tauri::command]
pub fn list_tree(root: String) -> Result<Vec<TreeNode>, String> {
    let r = PathBuf::from(&root);
    if !r.is_dir() {
        return Err(format!("not a directory: {root}"));
    }
    Ok(walk(&r, &r))
}

#[tauri::command]
pub fn read_text(root: String, path: String) -> Result<String, String> {
    fs::read_to_string(resolve(&root, &path)?).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn write_text(root: String, path: String, content: String) -> Result<(), String> {
    let p = resolve(&root, &path)?;
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(p, content).map_err(|e| e.to_string())
}

/// Binary files (pasted images, attachments) travel as base64 over IPC.
#[tauri::command]
pub fn write_binary(root: String, path: String, base64: String) -> Result<(), String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(base64).map_err(|e| e.to_string())?;
    let p = resolve(&root, &path)?;
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(p, bytes).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn read_binary(root: String, path: String) -> Result<String, String> {
    use base64::Engine;
    let bytes = fs::read(resolve(&root, &path)?).map_err(|e| e.to_string())?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Copies a file from anywhere on disk (drag & drop from Finder) into the vault.
#[tauri::command]
pub fn copy_into_vault(root: String, source: String, path: String) -> Result<(), String> {
    let src = PathBuf::from(&source);
    if !src.is_file() {
        return Err(format!("not a file: {source}"));
    }
    let dst = resolve(&root, &path)?;
    if dst.exists() {
        return Err(format!("already exists: {path}"));
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::copy(src, dst).map(|_| ()).map_err(|e| e.to_string())
}

/// Absolute path of a vault file, for "open with default app" / "reveal in Finder".
#[tauri::command]
pub fn absolute_path(root: String, path: String) -> Result<String, String> {
    Ok(resolve(&root, &path)?.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn path_exists(root: String, path: String) -> Result<bool, String> {
    Ok(resolve(&root, &path)?.exists())
}

#[tauri::command]
pub fn create_dir(root: String, path: String) -> Result<(), String> {
    fs::create_dir_all(resolve(&root, &path)?).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn rename_path(root: String, from: String, to: String) -> Result<(), String> {
    let dst = resolve(&root, &to)?;
    if dst.exists() {
        return Err(format!("already exists: {to}"));
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::rename(resolve(&root, &from)?, dst).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_path(root: String, path: String) -> Result<(), String> {
    if path.trim_matches('/').is_empty() {
        return Err("refusing to delete the vault root".into());
    }
    let p = resolve(&root, &path)?;
    if p.is_dir() {
        fs::remove_dir_all(p)
    } else {
        fs::remove_file(p)
    }
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_escaping_paths() {
        assert!(resolve("/vault", "../etc/passwd").is_err());
        assert!(resolve("/vault", "a/../../b").is_err());
        assert_eq!(resolve("/vault", "/a/b.md").unwrap(), PathBuf::from("/vault/a/b.md"));
        assert_eq!(resolve("/vault", "a/b.md").unwrap(), PathBuf::from("/vault/a/b.md"));
    }
}
