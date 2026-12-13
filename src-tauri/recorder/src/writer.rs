//! Writes the transcript file: frontmatter, then one line per finished chunk,
//! ordered by start time across streams.
//!
//! # File layout
//!
//! The writer owns this format exactly:
//!
//! ```text
//! ---
//! type: "Meeting Note"
//! title: "2026-12-12 1430 Weekly"
//! source: "../meetings/weekly.md"
//! started: 2026-12-12T14:30:00+01:00
//! ended: 2026-12-12T15:02:07+01:00
//! model: "cohere-transcribe-2.0"
//! transcription: done
//! ---
//!
//! **[14:30:12] Me:** Hallo zusammen
//!
//! **[14:30:15] Them:** Quick update from our side
//! ```
//!
//! - Frontmatter keys in this order: `type` (always `"Meeting Note"`) and
//!   `title` (the file name without `.md`), so the transcript is a valid OKF
//!   concept, `source` (omitted when there is none), `started`, `ended` (only
//!   once finished), `model`, `transcription`
//!   (`transcribing`, then `done` or `recovered`). Times are RFC 3339 with
//!   offset, whole seconds; `title`, `source` and `model` are YAML double-quoted. The state is
//!   not called `status`: OKF reserves that key for draft/stable/deprecated.
//! - The frontmatter ends with `---\n`. Each line is appended as
//!   `\n**[hh:mm:ss] Me:** text\n`, so the body is a blank line, then lines
//!   separated by one blank line, ending in a single newline. A transcript
//!   without lines is the frontmatter alone.
//! - `hh:mm:ss` is the line's start in the offset its timestamp carries (the
//!   session's local offset). Text is trimmed and whitespace runs, line breaks
//!   included, collapse to one space, so every line stays one paragraph.
//!
//! # Ordering
//!
//! Each stream reports a watermark `t`, a promise: every result of that
//! stream that starts before `t` has already been submitted. With an
//! asynchronous engine queue that is *not* "audio chunked up to `t`": a chunk
//! cut but still waiting for the engine starts before the chunker's position,
//! so the caller passes the start of its oldest unsubmitted chunk (or the
//! chunker's watermark when none is outstanding). A line is written once
//! every *other* present stream's watermark has reached its start; pending
//! lines are written in start order, ties in arrival order. A silent stream
//! keeps advancing its watermark and so never blocks; an absent stream is
//! removed.
//!
//! Each line is appended with open-append-close. If the file has disappeared
//! (deleted or renamed by the user), it is recreated at its original path with
//! the original frontmatter first. [`TranscriptWriter::finish`] writes what is
//! pending, then rewrites the frontmatter atomically (temp file + rename,
//! keeping the file's permissions), keeping the body byte for byte. A failed
//! finish loses nothing and can be called again.

use notey_recorder_protocol::time::OffsetTime;
use notey_recorder_protocol::{FinishStatus, Stream};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

/// What the transcript's frontmatter records about the session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frontmatter {
    /// Relative link to the source note, if transcription started from one.
    pub source: Option<String>,
    pub started: OffsetTime,
    /// Model id, e.g. `cohere-transcribe-2.0`.
    pub model: String,
}

/// A transcribed chunk: `t0` is the wall-clock time of its first sample.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptLine {
    pub stream: Stream,
    pub t0: OffsetTime,
    pub text: String,
}

#[derive(Debug, thiserror::Error)]
pub enum WriterError {
    #[error("the transcript already exists: {}", .0.display())]
    Exists(PathBuf),
    #[error("the transcript is already finished")]
    Finished,
    #[error("failed to write the transcript {}: {source}", path.display())]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
}

/// Writes one session's transcript; see the [module docs](self) for the
/// file layout and ordering.
#[derive(Debug)]
pub struct TranscriptWriter {
    path: PathBuf,
    frontmatter: Frontmatter,
    /// Present streams and their watermarks; a stream starts at `started`.
    watermarks: Vec<(Stream, OffsetTime)>,
    /// Lines not yet written, sorted by `t0` (stable: ties keep arrival order).
    pending: Vec<TranscriptLine>,
    /// Set once `finish` has succeeded.
    finished: bool,
}

impl TranscriptWriter {
    /// Creates the transcript at `path` with `transcription: transcribing`. Fails
    /// with [`WriterError::Exists`] if anything is already there: the writer
    /// never overwrites a file.
    pub fn create(
        path: &Path,
        frontmatter: Frontmatter,
        streams: &[Stream],
    ) -> Result<Self, WriterError> {
        create_with_frontmatter(path, &frontmatter).map_err(|source| match source.kind() {
            io::ErrorKind::AlreadyExists => WriterError::Exists(path.to_owned()),
            _ => io_error(path, source),
        })?;
        Ok(Self::new(path, frontmatter, streams))
    }

    /// Attaches to a transcript an earlier writer created (recovery after a
    /// crash): its content stays as it is and lines are appended after it.
    /// If the file is gone, it is recreated with `frontmatter`, as a live
    /// writer recreates a deleted transcript.
    pub fn open_existing(
        path: &Path,
        frontmatter: Frontmatter,
        streams: &[Stream],
    ) -> Result<Self, WriterError> {
        match create_with_frontmatter(path, &frontmatter) {
            Ok(_) => log::warn!("transcript to recover was missing; recreated it"),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(io_error(path, e)),
        }
        Ok(Self::new(path, frontmatter, streams))
    }

    /// A writer for a transcript that is already finished (a crash hit
    /// after `finish` but before the session was cleaned up): [`finish`]
    /// is a no-op, so the file stays exactly as it is.
    ///
    /// [`finish`]: Self::finish
    pub(crate) fn already_finished(path: &Path, frontmatter: Frontmatter) -> Self {
        let mut writer = Self::new(path, frontmatter, &[]);
        writer.finished = true;
        writer
    }

    fn new(path: &Path, frontmatter: Frontmatter, streams: &[Stream]) -> Self {
        let mut watermarks = Vec::with_capacity(streams.len());
        for &stream in streams {
            if !watermarks.iter().any(|(s, _)| *s == stream) {
                watermarks.push((stream, frontmatter.started));
            }
        }
        Self {
            path: path.to_owned(),
            frontmatter,
            watermarks,
            pending: Vec::new(),
            finished: false,
        }
    }

    /// Queues a transcribed chunk and writes every line that is now safe.
    ///
    /// A result starting before its own stream's watermark breaks the
    /// watermark contract (see [`watermark`](Self::watermark)); it is still
    /// written, but possibly out of order, and a warning is logged.
    pub fn submit(&mut self, line: TranscriptLine) -> Result<(), WriterError> {
        self.ensure_running()?;
        if let Some((_, w)) = self.watermarks.iter().find(|(s, _)| *s == line.stream)
            && line.t0 < *w
        {
            log::warn!(
                "{:?} result starts at {} before its watermark {}; it may be out of order",
                line.stream,
                rfc3339(line.t0),
                rfc3339(*w)
            );
        }
        let at = self.pending.partition_point(|p| p.t0 <= line.t0);
        self.pending.insert(at, line);
        self.flush()
    }

    /// Promises that every result of `stream` starting before `t` has
    /// already been [submitted](Self::submit). That is the start of the
    /// stream's oldest chunk not yet submitted (cut but queued for or inside
    /// the engine), or the chunker's watermark when none is outstanding —
    /// never just "audio chunked up to `t`". Watermarks never move back; a
    /// stream that is not present is ignored.
    pub fn watermark(&mut self, stream: Stream, t: OffsetTime) -> Result<(), WriterError> {
        self.ensure_running()?;
        if let Some((_, w)) = self.watermarks.iter_mut().find(|(s, _)| *s == stream) {
            *w = (*w).max(t);
        }
        self.flush()
    }

    /// Stops waiting for `stream` (e.g. system audio is unavailable).
    pub fn remove_stream(&mut self, stream: Stream) -> Result<(), WriterError> {
        self.ensure_running()?;
        self.watermarks.retain(|(s, _)| *s != stream);
        self.flush()
    }

    /// Writes everything pending in start order, then rewrites the
    /// frontmatter with `ended` and `status`.
    ///
    /// On error nothing pending is lost: call `finish` again (e.g. once the
    /// disk has space). After a successful finish, `finish` is a no-op and
    /// every other call fails with [`WriterError::Finished`].
    pub fn finish(&mut self, status: FinishStatus, ended: OffsetTime) -> Result<(), WriterError> {
        if self.finished {
            return Ok(());
        }
        // Ordering is kept for a live writer: if this fails, later results
        // must still wait for the other streams.
        self.flush_all()?;
        self.rewrite_frontmatter(status, ended)?;
        self.finished = true;
        Ok(())
    }

    /// Start of the earliest line of `stream` not yet written (still waiting
    /// for another stream, or for a failed append to be retried). Lines leave
    /// in start order, so every line of `stream` before it is in the file,
    /// or was dropped as empty.
    pub fn oldest_pending(&self, stream: Stream) -> Option<OffsetTime> {
        self.pending
            .iter()
            .find(|line| line.stream == stream)
            .map(|line| line.t0)
    }

    fn ensure_running(&self) -> Result<(), WriterError> {
        if self.finished {
            return Err(WriterError::Finished);
        }
        Ok(())
    }

    /// Writes pending lines from the front while every other present stream
    /// has passed their start. A line leaves the queue only once written, so
    /// a failed append is retried on the next call.
    fn flush(&mut self) -> Result<(), WriterError> {
        self.flush_pending(false)
    }

    /// Writes every pending line in start order, regardless of watermarks.
    fn flush_all(&mut self) -> Result<(), WriterError> {
        self.flush_pending(true)
    }

    fn flush_pending(&mut self, ignore_watermarks: bool) -> Result<(), WriterError> {
        while let Some(line) = self.pending.first() {
            let safe = ignore_watermarks
                || self
                    .watermarks
                    .iter()
                    .all(|(s, w)| *s == line.stream || *w >= line.t0);
            if !safe {
                break;
            }
            if let Some(rendered) = render_line(line) {
                self.append(&rendered)?;
            }
            self.pending.remove(0);
        }
        Ok(())
    }

    /// Open-append-close; recreates a missing file with the original
    /// frontmatter first. A failed write is truncated away, so a retry never
    /// appends after a fragment.
    fn append(&self, text: &str) -> Result<(), WriterError> {
        let path = &self.path;
        let mut file = match OpenOptions::new().append(true).open(path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                match create_with_frontmatter(path, &self.frontmatter) {
                    Ok(file) => {
                        log::warn!("transcript disappeared; recreated it");
                        file
                    }
                    // Someone recreated it in between: append to theirs.
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => OpenOptions::new()
                        .append(true)
                        .open(path)
                        .map_err(|e| io_error(path, e))?,
                    Err(e) => return Err(io_error(path, e)),
                }
            }
            Err(e) => return Err(io_error(path, e)),
        };
        let len = file.metadata().map_err(|e| io_error(path, e))?.len();
        if let Err(e) = file.write_all(text.as_bytes()) {
            if let Err(trunc) = file.set_len(len) {
                log::warn!("failed to truncate a partly written line: {trunc}");
            }
            return Err(io_error(path, e));
        }
        Ok(())
    }

    fn rewrite_frontmatter(
        &self,
        status: FinishStatus,
        ended: OffsetTime,
    ) -> Result<(), WriterError> {
        let path = &self.path;
        let current = match fs::read_to_string(path) {
            Ok(current) => current,
            Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(io_error(path, e)),
        };
        let mut out = render_frontmatter(path, &self.frontmatter, Some((status, ended)));
        out.push_str(body(&current));
        write_atomically(path, out.as_bytes())
    }
}

/// The state a finished transcript's frontmatter records, or `None` while it
/// is `transcribing`, has no recognisable frontmatter, or is missing. Reads
/// the `status` key of transcripts written before it was renamed, too.
pub fn finished_status(path: &Path) -> Result<Option<FinishStatus>, WriterError> {
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io_error(path, e)),
    };
    let Some(rest) = content.strip_prefix("---\n") else {
        return Ok(None);
    };
    let Some(end) = rest.find("\n---\n") else {
        return Ok(None);
    };
    Ok(rest[..end].lines().find_map(|line| match line {
        "transcription: done" | "status: done" => Some(FinishStatus::Done),
        "transcription: recovered" | "status: recovered" => Some(FinishStatus::Recovered),
        _ => None,
    }))
}

/// Creates `path` (never replacing anything) holding the transcribing
/// frontmatter, open for appending. If the frontmatter can't be written, the
/// partial file is removed: it is ours, and left behind it would block
/// `create` with `Exists` or put lines below a broken header.
fn create_with_frontmatter(path: &Path, frontmatter: &Frontmatter) -> io::Result<File> {
    let mut file = OpenOptions::new()
        .append(true)
        .create_new(true)
        .open(path)?;
    if let Err(e) = file.write_all(render_frontmatter(path, frontmatter, None).as_bytes()) {
        drop(file);
        if let Err(rm) = fs::remove_file(path) {
            log::warn!("failed to remove the partial transcript: {rm}");
        }
        return Err(e);
    }
    Ok(file)
}

/// The part of `content` after its frontmatter, untouched. Without a
/// recognisable frontmatter the whole content is body, so nothing is lost.
fn body(content: &str) -> &str {
    content
        .strip_prefix("---\n")
        .and_then(|rest| {
            if let Some(after) = rest.strip_prefix("---\n") {
                return Some(after);
            }
            rest.find("\n---\n")
                .map(|end| &rest[end + "\n---\n".len()..])
        })
        .unwrap_or(content)
}

/// Writes `bytes` to a temp file next to `path`, then renames it over
/// `path`, carrying over `path`'s permissions when it exists.
fn write_atomically(path: &Path, bytes: &[u8]) -> Result<(), WriterError> {
    let tmp = temp_path(path);
    let permissions = match fs::metadata(path) {
        Ok(meta) => Some(meta.permissions()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(io_error(path, e)),
    };
    let result = (|| {
        let mut file = File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        if let Some(permissions) = permissions {
            fs::set_permissions(&tmp, permissions)?;
        }
        fs::rename(&tmp, path)
    })();
    if let Err(e) = result {
        // Best effort: the temp file is ours and useless after a failure.
        let _ = fs::remove_file(&tmp);
        return Err(io_error(path, e));
    }
    Ok(())
}

/// `.<name>.tmp` in the same directory, so the rename stays on one
/// filesystem and is atomic.
fn temp_path(path: &Path) -> PathBuf {
    let mut name = std::ffi::OsString::from(".");
    name.push(path.file_name().unwrap_or_else(|| "transcript".as_ref()));
    name.push(".tmp");
    path.with_file_name(name)
}

fn render_frontmatter(
    path: &Path,
    fm: &Frontmatter,
    finished: Option<(FinishStatus, OffsetTime)>,
) -> String {
    let mut out = String::from("---\ntype: \"Meeting Note\"\n");
    let title = path
        .file_stem()
        .map(|s| s.to_string_lossy())
        .unwrap_or_default();
    out.push_str(&format!("title: {}\n", yaml_quote(&title)));
    if let Some(source) = &fm.source {
        out.push_str(&format!("source: {}\n", yaml_quote(source)));
    }
    out.push_str(&format!("started: {}\n", rfc3339(fm.started)));
    if let Some((_, ended)) = finished {
        out.push_str(&format!("ended: {}\n", rfc3339(ended)));
    }
    out.push_str(&format!("model: {}\n", yaml_quote(&fm.model)));
    let status = match finished {
        None => "transcribing",
        Some((FinishStatus::Done, _)) => "done",
        Some((FinishStatus::Recovered, _)) => "recovered",
    };
    out.push_str(&format!("transcription: {status}\n---\n"));
    out
}

fn rfc3339(t: OffsetTime) -> String {
    t.to_rfc3339_secs()
}

/// `\n**[hh:mm:ss] Me:** text\n`, or `None` when the text is only whitespace.
fn render_line(line: &TranscriptLine) -> Option<String> {
    let text = normalize_text(&line.text)?;
    let who = match line.stream {
        Stream::Me => "Me",
        Stream::Them => "Them",
    };
    Some(format!("\n**[{}] {who}:** {text}\n", line.t0.hms()))
}

/// A line's text as written: trimmed, whitespace runs (line breaks included)
/// collapsed to one space; `None` when nothing is left.
pub(crate) fn normalize_text(text: &str) -> Option<String> {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    (!text.is_empty()).then_some(text)
}

/// A YAML double-quoted scalar: escapes `\`, `"`, and every character YAML
/// does not allow unescaped or would fold (C0/C1 controls, DEL, the Unicode
/// line/paragraph separators, BOM and non-characters).
fn yaml_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\0'..='\u{1f}' | '\u{7f}'..='\u{9f}' => {
                out.push_str(&format!("\\x{:02x}", u32::from(c)));
            }
            '\u{2028}' | '\u{2029}' | '\u{feff}' | '\u{fffe}' | '\u{ffff}' => {
                out.push_str(&format!("\\u{:04x}", u32::from(c)));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn io_error(path: &Path, source: io::Error) -> WriterError {
    WriterError::Io {
        path: path.to_owned(),
        source,
    }
}

#[cfg(test)]
mod tests;
