//! Integrated terminal: the user's login shell in a pseudo terminal, started in a vault
//! folder. Output is streamed to the window that opened it as `term://data` events, exit as
//! `term://exit`. Closing a window ends its shells.

use crate::fsops::resolve;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State, WebviewWindow};

struct Session {
    /// Label of the window the terminal belongs to; it gets the output and closing it ends the shell.
    owner: String,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

#[derive(Default)]
pub struct TermState {
    sessions: Arc<Mutex<HashMap<u32, Session>>>,
    next: AtomicU32,
}

#[derive(Serialize, Clone)]
struct Data {
    id: u32,
    data: String,
}

fn shell() -> String {
    std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| {
        if cfg!(windows) { "powershell.exe".into() } else { "/bin/zsh".into() }
    })
}

/// Spawns a shell in `cwd` and calls `on_output` for every chunk it prints (on a reader thread).
fn spawn(
    cwd: &std::path::Path,
    cols: u16,
    rows: u16,
    on_output: impl Fn(String) + Send + 'static,
    on_exit: impl FnOnce() + Send + 'static,
) -> Result<Session, String> {
    let pair = native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())?;
    let mut cmd = CommandBuilder::new(shell());
    if !cfg!(windows) {
        cmd.arg("-l");
    }
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "notey");
    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        // Bytes of a UTF-8 sequence split across reads are carried over.
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let valid = match std::str::from_utf8(&pending) {
                        Ok(_) => pending.len(),
                        Err(e) if e.error_len().is_none() => e.valid_up_to(),
                        Err(_) => pending.len(),
                    };
                    let chunk: Vec<u8> = pending.drain(..valid).collect();
                    on_output(String::from_utf8_lossy(&chunk).into_owned());
                }
            }
        }
        on_exit();
    });
    Ok(Session { owner: String::new(), master: pair.master, writer, child })
}

/// Opens a terminal in the vault folder `dir` (relative, "" = vault root). Returns its id.
#[tauri::command]
pub fn term_open(app: AppHandle, window: WebviewWindow, state: State<'_, TermState>, root: String, dir: String, cols: u16, rows: u16) -> Result<u32, String> {
    let cwd = resolve(&root, &dir)?;
    let cwd = if cwd.is_dir() { cwd } else { std::path::PathBuf::from(&root) };
    let id = state.next.fetch_add(1, Ordering::Relaxed) + 1;
    let label = window.label().to_string();
    let out = app.clone();
    let out_label = label.clone();
    let exit_label = label.clone();
    let sessions = state.sessions.clone();
    let mut session = spawn(
        &cwd,
        cols.max(2),
        rows.max(2),
        move |data| {
            let _ = out.emit_to(out_label.as_str(), "term://data", Data { id, data });
        },
        move || {
            sessions.lock().map(|mut s| s.remove(&id)).ok();
            let _ = app.emit_to(exit_label.as_str(), "term://exit", id);
        },
    )?;
    session.owner = label;
    state.sessions.lock().map_err(|e| e.to_string())?.insert(id, session);
    Ok(id)
}

#[tauri::command]
pub fn term_write(state: State<'_, TermState>, id: u32, data: String) -> Result<(), String> {
    let mut sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    let s = sessions.get_mut(&id).ok_or("terminal closed")?;
    s.writer.write_all(data.as_bytes()).map_err(|e| e.to_string())?;
    s.writer.flush().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn term_resize(state: State<'_, TermState>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    let s = sessions.get(&id).ok_or("terminal closed")?;
    s.master
        .resize(PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn term_close(state: State<'_, TermState>, id: u32) -> Result<(), String> {
    if let Some(mut s) = state.sessions.lock().map_err(|e| e.to_string())?.remove(&id) {
        let _ = s.child.kill();
    }
    Ok(())
}

impl TermState {
    /// Ends the shells of a closed window.
    pub fn close_window(&self, label: &str) {
        if let Ok(mut sessions) = self.sessions.lock() {
            let ids: Vec<u32> = sessions.iter().filter(|(_, s)| s.owner == label).map(|(id, _)| *id).collect();
            for id in ids {
                if let Some(mut s) = sessions.remove(&id) {
                    let _ = s.child.kill();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::spawn;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn runs_a_shell_in_the_folder() {
        let dir = std::env::temp_dir().join(format!("notey-term-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (tx, rx) = mpsc::channel::<String>();
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let mut s = spawn(&dir, 80, 24, move |d| drop(tx.send(d)), move || drop(done_tx.send(()))).unwrap();
        s.writer.write_all(b"pwd; echo marker-$((40+2)); exit\n").unwrap();
        s.writer.flush().unwrap();
        done_rx.recv_timeout(Duration::from_secs(10)).expect("shell exits");
        let out: String = rx.try_iter().collect();
        assert!(out.contains("marker-42"), "{out}");
        let name = dir.file_name().unwrap().to_string_lossy().to_string();
        assert!(out.contains(&name), "{out}");
        std::fs::remove_dir_all(&dir).ok();
    }

    use std::io::Write;
}
