//! The model store: the compiled-in catalog of speech models, their presence
//! in the models directory, and a verified, resumable download.
//!
//! ```text
//! <models_dir>/                      (0700, created by `ensure`)
//!   cohere-transcribe-2.0-Q8_0.gguf  verified weights, only ever renamed into place
//!   <file>.part                      the download in progress, kept for resume
//!   <file>.lock                      flock'ed by the one process writing the model
//! ```
//!
//! # Presence
//!
//! A model counts as downloaded when its final file exists with exactly the
//! catalog size. [`ModelStore::list`] and [`ModelStore::ensure`] do not hash:
//! hashing 2.3 GB on every settings view or session start costs seconds. The
//! hash is checked once, before the file gets its final name, and a file only
//! ever gets that name by a rename after a successful check; the size check
//! catches a truncated or replaced file. A file changed in place to the same
//! size (by someone with write access to the user-only app data) is outside
//! what this guards against.
//!
//! # Download
//!
//! `GET {base}/{repo}/resolve/{revision}/{file}` into `<file>.part`, resumed
//! with `Range: bytes=<len>-` when a `.part` exists, sha256 computed while
//! streaming (an existing prefix is hashed first), then fsync and an atomic
//! rename. The final file is never opened for writing, so a model the engine
//! has memory-mapped is never modified. A hash mismatch deletes the `.part`;
//! it is retried (from byte 0) only when the failed attempt built on a
//! resumed prefix and no `.part` had been discarded before: a fresh download
//! that mismatches will not match when downloaded again, so there are at
//! most two full downloads. Other failures are retried three times with
//! exponential backoff; only an attempt that leaves the `.part` longer than
//! it has ever been (a high-water mark that deleting the `.part` does not
//! lower) resets that count. A long download over a flaky connection is not
//! abandoned while it advances, and no cycle of drops, restarts and
//! deletions can loop forever.
//!
//! # One writer per model
//!
//! Two processes may want the same model at once: a session's sidecar and a
//! `notey-recorder download` started from Settings. [`ModelStore::ensure`]
//! writes the `.part` only while it holds an exclusive `flock` on
//! `<file>.lock` (per open file, so it also excludes a second `ensure` in
//! the same process). A second caller waits for the lock, reporting the
//! `.part`'s growth as its own progress (so a session shows the other
//! download in its Downloading phase), then finds the model present, or,
//! when the other writer was cancelled or failed, resumes the `.part`
//! itself. The kernel releases the lock when its holder dies, so a killed
//! download never blocks the next one. [`ModelStore::delete`] takes the
//! same lock without waiting: a model being written is not deleted. The
//! lock file stays (it is empty); deleting it could let two writers lock
//! two different files.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use reqwest::StatusCode;
use reqwest::blocking::{Client, Response};
use reqwest::header::{CONTENT_RANGE, RANGE};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::spool::create_dirs;

/// Where models are downloaded from in production.
pub const HUGGING_FACE: &str = "https://huggingface.co";

/// Retries after the first failed attempt.
pub const RETRIES: u32 = 3;

/// The first retry waits this long; each further retry doubles it.
pub const DEFAULT_BACKOFF: Duration = Duration::from_secs(1);

/// A stalled connect or read fails the attempt after this long.
const STALL_TIMEOUT: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// Read buffer; also the progress granularity.
const CHUNK: usize = 64 * 1024;

/// How often a caller waiting for another writer's lock looks again (and
/// reports the `.part`'s size).
const LOCK_POLL: Duration = Duration::from_millis(100);

/// A model of the catalog: the ModelEntry entity of the SDD.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelEntry {
    pub id: &'static str,
    /// Display name for Settings.
    pub name: &'static str,
    /// Hugging Face repository.
    pub repo: &'static str,
    /// Pinned commit of the repository.
    pub revision: &'static str,
    /// File name in the repository and in the models directory.
    pub file: &'static str,
    pub bytes: u64,
    /// Lowercase hex sha256 of the file.
    pub sha256: &'static str,
}

/// The two supported models, pinned by revision and hash (ADR-3). Updating a
/// model is a code change.
pub const CATALOG: [ModelEntry; 2] = [
    ModelEntry {
        id: "cohere-transcribe-2.0",
        name: "Cohere Transcribe 2",
        repo: "handy-computer/cohere-transcribe-2.0-gguf",
        revision: "c5ee570b152bafdede71a08da15a10526d889209",
        file: "cohere-transcribe-2.0-Q8_0.gguf",
        bytes: 2_352_361_856,
        sha256: "5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca",
    },
    ModelEntry {
        id: "cohere-transcribe-2.0-nano",
        name: "Cohere Transcribe 2 Nano",
        repo: "handy-computer/cohere-transcribe-2.0-nano-gguf",
        revision: "e964315c3683c5c767418452ccce0819f455ac11",
        file: "cohere-transcribe-2.0-nano-Q8_0.gguf",
        bytes: 527_797_280,
        sha256: "2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89",
    },
];

/// A model's state, as `notey-recorder models` prints it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub bytes: u64,
    /// The final file is present with the catalog size (see the module docs).
    pub downloaded: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum ModelError {
    #[error("unknown model: {0}")]
    UnknownModel(String),
    /// The cancel flag was set; the `.part` is kept for a later resume.
    #[error("download of {id} cancelled")]
    Cancelled { id: String },
    /// Network, HTTP or verification failure, after the retries (or at once
    /// for a permanent HTTP error such as 404).
    #[error("download of {id} failed after {attempts} attempt(s): {reason}")]
    DownloadFailed {
        id: String,
        attempts: u32,
        reason: String,
    },
    /// Another process is writing the model (its lock is held): it is not
    /// deleted now.
    #[error("model {id} is being downloaded")]
    Busy { id: String },
    /// A local file system error in the models directory (not retried).
    #[error("{}: {source}", path.display())]
    Io { path: PathBuf, source: io::Error },
}

/// The models directory with its catalog.
#[derive(Debug, Clone)]
pub struct ModelStore {
    dir: PathBuf,
    catalog: Vec<ModelEntry>,
    base_url: String,
    backoff: Duration,
}

impl ModelStore {
    /// The store for `models_dir` with the compiled-in [`CATALOG`],
    /// downloading from Hugging Face. Touches nothing on disk.
    pub fn new(models_dir: impl Into<PathBuf>) -> Self {
        Self::with_catalog(models_dir, CATALOG.to_vec())
    }

    /// A store with another catalog (tests).
    pub fn with_catalog(models_dir: impl Into<PathBuf>, catalog: Vec<ModelEntry>) -> Self {
        Self {
            dir: models_dir.into(),
            catalog,
            base_url: HUGGING_FACE.to_owned(),
            backoff: DEFAULT_BACKOFF,
        }
    }

    /// Downloads from `base_url` instead of Hugging Face (tests and the
    /// sidecar's fake-server integration tests).
    pub fn with_base_url(mut self, base_url: impl Into<String>) -> Self {
        self.base_url = base_url.into().trim_end_matches('/').to_owned();
        self
    }

    /// The first retry's delay; each further retry doubles it.
    pub fn with_backoff(mut self, first: Duration) -> Self {
        self.backoff = first;
        self
    }

    /// Every catalog model with its presence, in catalog order. Never
    /// creates the directory and never hashes (see the module docs).
    pub fn list(&self) -> Vec<ModelInfo> {
        self.catalog
            .iter()
            .map(|e| ModelInfo {
                id: e.id.to_owned(),
                name: e.name.to_owned(),
                bytes: e.bytes,
                downloaded: self.is_present(e),
            })
            .collect()
    }

    /// Where the model's file lives (whether or not it is downloaded).
    pub fn path(&self, id: &str) -> Result<PathBuf, ModelError> {
        Ok(self.dir.join(self.entry(id)?.file))
    }

    /// The model's file, downloading it first when it is not present.
    ///
    /// `progress(received, total)` is called with the resumed size when a
    /// download starts and after every chunk (64 KiB) written; callers
    /// throttle as they need. `cancel` is checked before every request,
    /// every chunk, during backoff and while waiting for another writer; a
    /// stalled read can delay it by up to the 60 s read timeout. While
    /// another process writes the model (see the module docs), this waits
    /// for it and reports the `.part`'s size.
    pub fn ensure(
        &self,
        id: &str,
        mut progress: impl FnMut(u64, u64),
        cancel: &AtomicBool,
    ) -> Result<PathBuf, ModelError> {
        let entry = *self.entry(id)?;
        let path = self.dir.join(entry.file);
        if self.is_present(&entry) {
            return Ok(path);
        }
        create_dirs(&self.dir, true).map_err(|source| io_error(&self.dir, source))?;
        let part = part_path(&path);
        let _lock = self.wait_for_lock(&entry, &path, &mut progress, cancel)?;
        // The writer we waited for may have finished it.
        if self.is_present(&entry) {
            return Ok(path);
        }
        let url = format!(
            "{}/{}/resolve/{}/{}",
            self.base_url, entry.repo, entry.revision, entry.file
        );
        let client = build_client().map_err(|e| failed(&entry, 1, e.to_string()))?;

        let mut attempts = 0;
        let mut failures = 0;
        // The longest the .part has been: only a new high-water mark is
        // progress, so deleting and re-growing the .part cannot reset the
        // failure count.
        let mut max_len = part_len(&part).map_err(|source| io_error(&part, source))?;
        // Set once any .part was deleted as unusable: from then on a hash
        // mismatch is permanent (at most two full downloads).
        let mut restarted = false;
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(cancelled(&entry));
            }
            attempts += 1;
            let outcome = download(
                &client,
                &url,
                &entry,
                &part,
                &mut progress,
                cancel,
                &mut restarted,
            );
            let reason = match outcome {
                Ok(()) => break,
                Err(Failure::Retry(reason)) => reason,
                Err(Failure::Permanent(reason)) => return Err(failed(&entry, attempts, reason)),
                Err(Failure::Stop(err)) => return Err(err),
            };
            let after = part_len(&part).map_err(|source| io_error(&part, source))?;
            if after > max_len {
                max_len = after;
                failures = 1;
            } else {
                failures += 1;
            }
            if failures > RETRIES {
                return Err(failed(&entry, attempts, reason));
            }
            log::warn!(
                "model download {} attempt {attempts} failed: {reason}",
                entry.id
            );
            if !sleep_unless_cancelled(self.backoff * 2u32.pow(failures - 1), cancel) {
                return Err(cancelled(&entry));
            }
        }

        fs::rename(&part, &path).map_err(|source| io_error(&path, source))?;
        Ok(path)
    }

    /// Deletes the model's file and its `.part` (disk space); nothing to
    /// delete is fine. Never creates the directory.
    ///
    /// # Errors
    /// [`ModelError::Busy`] while another process writes the model (its
    /// download is not touched), `UnknownModel`, or an I/O error.
    pub fn delete(&self, id: &str) -> Result<(), ModelError> {
        let entry = *self.entry(id)?;
        let path = self.dir.join(entry.file);
        if !self.dir.is_dir() {
            return Ok(());
        }
        let lock = open_lock(&path)?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => {
                return Err(ModelError::Busy {
                    id: entry.id.to_owned(),
                });
            }
            Err(fs::TryLockError::Error(source)) => {
                return Err(io_error(&lock_path(&path), source));
            }
        }
        for file in [path.clone(), part_path(&path)] {
            match fs::remove_file(&file) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(source) => return Err(io_error(&file, source)),
            }
        }
        Ok(())
    }

    /// The model's write lock, waited for while another process holds it;
    /// held as long as the returned file is open.
    fn wait_for_lock(
        &self,
        entry: &ModelEntry,
        path: &Path,
        progress: &mut impl FnMut(u64, u64),
        cancel: &AtomicBool,
    ) -> Result<File, ModelError> {
        let lock = open_lock(path)?;
        let part = part_path(path);
        let mut logged = false;
        loop {
            match lock.try_lock() {
                Ok(()) => return Ok(lock),
                Err(fs::TryLockError::WouldBlock) => {}
                Err(fs::TryLockError::Error(source)) => {
                    return Err(io_error(&lock_path(path), source));
                }
            }
            if !logged {
                log::info!(
                    "model {} is being downloaded by another process; waiting",
                    entry.id
                );
                logged = true;
            }
            // The other writer's progress; a missing .part reads as 0.
            progress(part_len(&part).unwrap_or(0).min(entry.bytes), entry.bytes);
            if !sleep_unless_cancelled(LOCK_POLL, cancel) {
                return Err(cancelled(entry));
            }
        }
    }

    fn entry(&self, id: &str) -> Result<&ModelEntry, ModelError> {
        self.catalog
            .iter()
            .find(|e| e.id == id)
            .ok_or_else(|| ModelError::UnknownModel(id.to_owned()))
    }

    fn is_present(&self, entry: &ModelEntry) -> bool {
        fs::metadata(self.dir.join(entry.file)).is_ok_and(|m| m.is_file() && m.len() == entry.bytes)
    }
}

/// How one download attempt ended, when it did not complete.
enum Failure {
    /// Network trouble, a 5xx/408/429, a short body, or a hash mismatch of
    /// a download that built on a resumed prefix before any restart.
    Retry(String),
    /// Will not change on retry: an HTTP status such as 404, or a hash
    /// mismatch of a download from byte 0.
    Permanent(String),
    /// Cancellation or a local I/O error: returned as is.
    Stop(ModelError),
}

/// One attempt: brings `part` to the full, verified content.
fn download(
    client: &Client,
    url: &str,
    entry: &ModelEntry,
    part: &Path,
    progress: &mut impl FnMut(u64, u64),
    cancel: &AtomicBool,
    restarted: &mut bool,
) -> Result<(), Failure> {
    let io = |source| Failure::Stop(io_error(part, source));
    // A mismatch (or oversized body) is retried only if no .part was
    // discarded as unusable before this attempt; see `discard`.
    let may_retry = !*restarted;
    let mut have = part_len(part).map_err(io)?;
    if have > entry.bytes {
        discard(part, restarted)?;
        have = 0;
    }
    let mut hasher = Sha256::new();
    if have > 0 {
        hash_file(part, &mut hasher).map_err(io)?;
    }
    // Whether the content to verify starts with bytes from an earlier
    // attempt (which may be stale): only then is a mismatch worth a retry.
    let mut resumed = have > 0 && may_retry;
    progress(have, entry.bytes);

    if have < entry.bytes {
        let mut request = client.get(url);
        if have > 0 {
            request = request.header(RANGE, format!("bytes={have}-"));
        }
        let mut response = request.send().map_err(|e| Failure::Retry(e.to_string()))?;
        let status = response.status();
        let append = match status {
            StatusCode::PARTIAL_CONTENT if have > 0 => {
                if !content_range_matches(&response, have, entry.bytes) {
                    discard(part, restarted)?;
                    return Err(Failure::Retry("unexpected Content-Range".to_owned()));
                }
                true
            }
            StatusCode::OK => {
                // No (honoured) Range: the body is the whole file.
                if have > 0 {
                    have = 0;
                    hasher = Sha256::new();
                    resumed = false;
                    progress(0, entry.bytes);
                }
                false
            }
            StatusCode::RANGE_NOT_SATISFIABLE => {
                discard(part, restarted)?;
                return Err(Failure::Retry(format!("HTTP {status}")));
            }
            s if s.is_server_error()
                || s == StatusCode::TOO_MANY_REQUESTS
                || s == StatusCode::REQUEST_TIMEOUT =>
            {
                return Err(Failure::Retry(format!("HTTP {status}")));
            }
            _ => return Err(Failure::Permanent(format!("HTTP {status}"))),
        };
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .append(append)
            .truncate(!append)
            .open(part)
            .map_err(io)?;
        let streamed = stream(
            &mut response,
            &mut file,
            &mut hasher,
            &mut have,
            entry,
            part,
            progress,
            cancel,
        );
        match streamed {
            // Oversized body: `stream` deleted the .part.
            Err(Failure::Permanent(reason)) => {
                *restarted = true;
                return Err(if resumed {
                    Failure::Retry(reason)
                } else {
                    Failure::Permanent(reason)
                });
            }
            other => other?,
        }
        file.sync_all().map_err(io)?;
        if have < entry.bytes {
            return Err(Failure::Retry(format!(
                "connection closed after {have} of {} bytes",
                entry.bytes
            )));
        }
    }

    let actual = hex(&hasher.finalize());
    if !actual.eq_ignore_ascii_case(entry.sha256) {
        discard(part, restarted)?;
        let reason = format!("sha256 mismatch: expected {}, got {actual}", entry.sha256);
        return Err(if resumed {
            Failure::Retry(reason)
        } else {
            Failure::Permanent(reason)
        });
    }
    Ok(())
}

/// Copies the body into `file`, hashing and reporting as it goes. A body
/// longer than the catalog size deletes the `.part` and is `Permanent`
/// (the caller downgrades it to `Retry` when a resumed prefix was involved).
#[allow(clippy::too_many_arguments)]
fn stream(
    response: &mut Response,
    file: &mut File,
    hasher: &mut Sha256,
    have: &mut u64,
    entry: &ModelEntry,
    part: &Path,
    progress: &mut impl FnMut(u64, u64),
    cancel: &AtomicBool,
) -> Result<(), Failure> {
    let mut buf = vec![0u8; CHUNK];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(Failure::Stop(cancelled(entry)));
        }
        let n = match response.read(&mut buf) {
            Ok(0) => return Ok(()),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(Failure::Retry(e.to_string())),
        };
        if *have + n as u64 > entry.bytes {
            remove(part)?;
            return Err(Failure::Permanent(
                "more data than the catalog size".to_owned(),
            ));
        }
        file.write_all(&buf[..n])
            .map_err(|source| Failure::Stop(io_error(part, source)))?;
        hasher.update(&buf[..n]);
        *have += n as u64;
        progress(*have, entry.bytes);
    }
}

fn build_client() -> reqwest::Result<Client> {
    Client::builder()
        .user_agent(concat!("notey-recorder/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(CONNECT_TIMEOUT)
        // Per connect/read operation in the blocking client, not in total.
        .timeout(STALL_TIMEOUT)
        .build()
}

/// `Content-Range: bytes <start>-<end>/<total>` with the expected start and
/// the catalog size as total.
fn content_range_matches(response: &Response, start: u64, total: u64) -> bool {
    let Some(value) = response
        .headers()
        .get(CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().strip_prefix("bytes "))
    else {
        return false;
    };
    let Some((range, len)) = value.split_once('/') else {
        return false;
    };
    let first = range.split_once('-').map(|(first, _)| first.trim());
    first.and_then(|f| f.parse::<u64>().ok()) == Some(start)
        && len.trim().parse::<u64>().ok() == Some(total)
}

/// The `.part`'s length; 0 when it does not exist.
fn part_len(part: &Path) -> io::Result<u64> {
    match fs::metadata(part) {
        Ok(m) => Ok(m.len()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(e),
    }
}

fn hash_file(path: &Path, hasher: &mut Sha256) -> io::Result<()> {
    let mut file = File::open(path)?;
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        match file.read(&mut buf)? {
            0 => return Ok(()),
            n => hasher.update(&buf[..n]),
        }
    }
}

/// Sleeps `total` in short slices; false when `cancel` got set.
fn sleep_unless_cancelled(total: Duration, cancel: &AtomicBool) -> bool {
    const SLICE: Duration = Duration::from_millis(100);
    let mut left = total;
    while !left.is_zero() {
        if cancel.load(Ordering::Relaxed) {
            return false;
        }
        let step = left.min(SLICE);
        std::thread::sleep(step);
        left -= step;
    }
    !cancel.load(Ordering::Relaxed)
}

fn lock_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".lock");
    PathBuf::from(name)
}

/// Opens (creating) the model's lock file; see the module docs.
fn open_lock(path: &Path) -> Result<File, ModelError> {
    let lock = lock_path(path);
    OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock)
        .map_err(|source| io_error(&lock, source))
}

fn part_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".part");
    PathBuf::from(name)
}

/// Deletes an unusable `.part` and records that the download restarted, so
/// that a later mismatch is permanent and the restarts stay bounded.
fn discard(part: &Path, restarted: &mut bool) -> Result<(), Failure> {
    *restarted = true;
    remove(part)
}

fn remove(part: &Path) -> Result<(), Failure> {
    match fs::remove_file(part) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(source) => Err(Failure::Stop(io_error(part, source))),
    }
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
}

fn io_error(path: &Path, source: io::Error) -> ModelError {
    ModelError::Io {
        path: path.to_owned(),
        source,
    }
}

fn cancelled(entry: &ModelEntry) -> ModelError {
    ModelError::Cancelled {
        id: entry.id.to_owned(),
    }
}

fn failed(entry: &ModelEntry, attempts: u32, reason: String) -> ModelError {
    ModelError::DownloadFailed {
        id: entry.id.to_owned(),
        attempts,
        reason,
    }
}

#[cfg(test)]
mod tests;
