//! `transcription.log`: the sidecar's stderr, one tagged line per line, in
//! the app log directory (SDD Cross-Cutting › Logging). Best effort: a log
//! that cannot be written never affects the session.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

/// The SDD's limit: the file is truncated once it exceeds 5 MB.
pub const MAX_BYTES: u64 = 5 * 1024 * 1024;

pub struct SidecarLog {
    path: PathBuf,
    max_bytes: u64,
    /// Serialises writers (session and one-shot sidecars), so the size check
    /// and the write belong together and lines never interleave.
    lock: Mutex<()>,
}

impl SidecarLog {
    pub fn new(path: PathBuf, max_bytes: u64) -> Self {
        Self {
            path,
            max_bytes,
            lock: Mutex::new(()),
        }
    }

    /// Appends `[tag] line\n` (a trailing line break in `line` is dropped).
    /// Once the file has reached the limit it is emptied first.
    ///
    /// Only the sidecar's stderr and the supervisor's own notes come here,
    /// never protocol events: transcript text is not logged.
    pub fn append(&self, tag: &str, line: &[u8]) {
        let line = line.strip_suffix(b"\n").unwrap_or(line);
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let mut entry = Vec::with_capacity(tag.len() + line.len() + 4);
        entry.push(b'[');
        entry.extend_from_slice(tag.as_bytes());
        entry.extend_from_slice(b"] ");
        entry.extend_from_slice(line);
        entry.push(b'\n');
        // A poisoned lock only means another writer panicked mid-line.
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = self.write(&entry) {
            eprintln!("notey: cannot write {}: {e}", self.path.display());
        }
    }

    fn write(&self, entry: &[u8]) -> std::io::Result<()> {
        if let Some(dir) = self.path.parent() {
            fs::create_dir_all(dir)?;
        }
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        if file.metadata()?.len() >= self.max_bytes {
            // Append mode writes at the (new) end, i.e. from the start.
            file.set_len(0)?;
        }
        file.write_all(entry)
    }
}
