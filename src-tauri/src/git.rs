//! Thin wrapper around the `git` CLI. The CLI (rather than libgit2) gives us the
//! user's credentials helpers, hooks, merge drivers and config for free.

use serde::Serialize;
use std::io::Write;
use std::process::{Command, Stdio};

#[derive(Serialize)]
pub struct GitOutput {
    code: i32,
    stdout: String,
    stderr: String,
}

/// Subcommands the frontend may run. Anything else is rejected.
const ALLOWED: &[&str] = &[
    "init", "status", "add", "rm", "restore", "reset", "commit", "log", "show", "diff",
    "branch", "checkout", "switch", "merge", "pull", "push", "fetch", "rev-parse",
    "ls-files", "remote", "stash", "config", "cat-file",
];

#[tauri::command]
pub async fn git(root: String, args: Vec<String>, stdin: Option<String>) -> Result<GitOutput, String> {
    let sub = args.first().ok_or("missing git subcommand")?;
    if !ALLOWED.contains(&sub.as_str()) {
        return Err(format!("git subcommand not allowed: {sub}"));
    }
    tauri::async_runtime::spawn_blocking(move || run(&root, &args, stdin.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

fn run(root: &str, args: &[String], stdin: Option<&str>) -> Result<GitOutput, String> {
    let mut child = Command::new("git")
        .args(["-c", "core.quotepath=off", "-c", "color.ui=false"])
        .args(args)
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        // `git status` must not rewrite .git/index: the file watcher would report it and refresh again.
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to start git: {e}"))?;
    if let (Some(input), Some(mut pipe)) = (stdin, child.stdin.take()) {
        pipe.write_all(input.as_bytes()).map_err(|e| e.to_string())?;
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    Ok(GitOutput {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}
