//! Command line of the sidecar binary: without a subcommand it speaks the
//! JSON-lines protocol on stdin and the protocol fd; `models` prints the
//! model list; `download` and `delete` manage one model for Settings, with
//! [`ModelEvent`] lines on stdout.
//!
//! `download` runs until the model is present, cancelling when its stdin
//! closes (Notey closes it for Cancel, and it closes by itself when Notey
//! is gone): the `.part` is kept for a resume. Killing it (SIGTERM,
//! SIGKILL) is safe as well: the `.part` only ever grows by appends, a
//! resume re-hashes it, and the kernel releases the model's lock.
//!
//! Hidden flags (not in the usage text; tests and development only) swap
//! the seams for fakes in protocol mode:
//! - `--test-sources <me.wav>[,<them.wav>|@zeros]`: paced WAV sources
//!   instead of real capture; `@zeros` makes *Them* exact digital zeros as
//!   long as *Me* (system audio without its permission);
//! - `--test-engine scripted[:<file>]`: a scripted engine (the file's lines,
//!   else `chunk 1`, `chunk 2`, …), or `--test-engine failing`: an engine
//!   whose every call fails; no model is needed unless a test catalog is
//!   given;
//! - `--test-vad energy`: a loudness VAD instead of Silero (test tones);
//! - `--test-model-catalog <file.json>` and `--test-model-base-url <url>`:
//!   download from a fake model server (also for `download` and `delete`);
//! - `--test-stdout-noise`: write garbage to fd 1, as native code may.

use std::ffi::OsString;
use std::fs;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use notey_recorder::models::{ModelError, ModelStore};
use notey_recorder::protocol::{ModelEvent, ModelFailure, encode_line};
use notey_recorder::sidecar::Options;
use notey_recorder::sidecar::factory::{
    EngineMode, SourceFactory, SystemSources, TestThem, VadMode, WavSources,
};
use notey_recorder::sidecar::model::{LOAD_TIMEOUT, ModelSource};

pub const USAGE: &str = "usage: notey-recorder                                         speak the protocol on stdin/stdout\n       notey-recorder models --dir <modelsDir>                 print the model list as JSON\n       notey-recorder download --dir <modelsDir> --model <id>  download a model (closing stdin cancels)\n       notey-recorder delete --dir <modelsDir> --model <id>    delete a downloaded model";

/// `download` progress lines are printed at most this often (plus the last).
const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

/// What the arguments ask for.
#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    /// No subcommand: the protocol loop.
    Protocol(ProtocolArgs),
    /// `models --dir <modelsDir>`: print the model list as JSON.
    Models { dir: PathBuf },
    /// `download --dir <modelsDir> --model <id>`.
    Download(ModelArgs),
    /// `delete --dir <modelsDir> --model <id>`.
    Delete(ModelArgs),
}

/// The arguments of `download` and `delete`.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ModelArgs {
    dir: PathBuf,
    model: String,
    /// `--test-model-catalog`.
    catalog: Option<PathBuf>,
    /// `--test-model-base-url`.
    base_url: Option<String>,
}

impl ModelArgs {
    /// Whether a hidden test flag is set.
    pub fn uses_test_flags(&self) -> bool {
        self.catalog.is_some() || self.base_url.is_some()
    }

    /// The store the flags describe (the compiled-in catalog by default).
    fn store(&self) -> Result<ModelStore, String> {
        let catalog = match &self.catalog {
            Some(file) => {
                let json =
                    fs::read_to_string(file).map_err(|e| format!("{}: {e}", file.display()))?;
                Some(
                    ModelSource::parse_catalog(&json)
                        .map_err(|e| format!("{}: {e}", file.display()))?,
                )
            }
            None => None,
        };
        let source = ModelSource {
            catalog,
            base_url: self.base_url.clone(),
        };
        Ok(source.store(&self.dir))
    }
}

/// The hidden test flags of protocol mode; all off by default.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ProtocolArgs {
    sources: Option<(PathBuf, Option<TestThem>)>,
    engine: Option<TestEngine>,
    energy_vad: bool,
    model_catalog: Option<PathBuf>,
    model_base_url: Option<String>,
    stdout_noise: bool,
}

/// `--test-engine`'s value.
#[derive(Debug, PartialEq, Eq)]
enum TestEngine {
    /// `scripted[:<file>]`.
    Scripted(Option<PathBuf>),
    /// `failing`.
    Failing,
}

impl ProtocolArgs {
    /// Whether any hidden test flag is set.
    pub fn uses_test_flags(&self) -> bool {
        *self != Self::default()
    }

    /// Reads the files the flags name and builds the loop's options.
    pub fn into_options(self) -> Result<Options, String> {
        let read = |path: &PathBuf| {
            fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))
        };
        let sources: Box<dyn SourceFactory> = match self.sources {
            Some((me, them)) => Box::new(WavSources { me, them }),
            None => Box::new(SystemSources),
        };
        let engine = match &self.engine {
            None => EngineMode::Native,
            Some(TestEngine::Scripted(None)) => EngineMode::Scripted(None),
            Some(TestEngine::Scripted(Some(file))) => {
                EngineMode::Scripted(Some(read(file)?.lines().map(str::to_owned).collect()))
            }
            Some(TestEngine::Failing) => EngineMode::Failing,
        };
        let catalog = match &self.model_catalog {
            Some(file) => Some(
                ModelSource::parse_catalog(&read(file)?)
                    .map_err(|e| format!("{}: {e}", file.display()))?,
            ),
            None => None,
        };
        Ok(Options {
            sources,
            engine,
            vad: if self.energy_vad {
                VadMode::Energy
            } else {
                VadMode::Silero
            },
            models: ModelSource {
                catalog,
                base_url: self.model_base_url,
            },
            stdout_noise: self.stdout_noise,
            load_timeout: LOAD_TIMEOUT,
        })
    }
}

/// Parses `args` (without the program name).
pub fn parse(args: impl IntoIterator<Item = OsString>) -> Result<Command, String> {
    let mut args = args.into_iter().peekable();
    if args.peek().is_some_and(|a| a == "models") {
        args.next();
        return parse_models(args);
    }
    for (name, command) in [
        ("download", Command::Download as fn(ModelArgs) -> Command),
        ("delete", Command::Delete),
    ] {
        if args.peek().is_some_and(|a| a == name) {
            args.next();
            return parse_model_args(name, args).map(command);
        }
    }
    let mut parsed = ProtocolArgs::default();
    while let Some(arg) = args.next() {
        let arg = arg.to_string_lossy().into_owned();
        let mut value = || {
            args.next()
                .map(|v| v.to_string_lossy().into_owned())
                .ok_or(format!("{arg} needs a value"))
        };
        match arg.as_str() {
            "--test-sources" => {
                let value = value()?;
                let mut files = value.split(',');
                let me = files
                    .next()
                    .map(PathBuf::from)
                    .ok_or("--test-sources needs a file")?;
                let them = files.next().map(|them| match them {
                    TestThem::ZEROS => TestThem::Zeros,
                    file => TestThem::Wav(PathBuf::from(file)),
                });
                if files.next().is_some() {
                    return Err("--test-sources takes at most two files".to_owned());
                }
                parsed.sources = Some((me, them));
            }
            "--test-engine" => {
                let value = value()?;
                parsed.engine = Some(match value.split_once(':') {
                    None if value == "scripted" => TestEngine::Scripted(None),
                    None if value == "failing" => TestEngine::Failing,
                    Some(("scripted", file)) => TestEngine::Scripted(Some(PathBuf::from(file))),
                    _ => return Err(format!("unknown test engine {value}")),
                });
            }
            "--test-vad" => {
                let value = value()?;
                if value != "energy" {
                    return Err(format!("unknown test VAD {value}"));
                }
                parsed.energy_vad = true;
            }
            "--test-model-catalog" => parsed.model_catalog = Some(PathBuf::from(value()?)),
            "--test-model-base-url" => parsed.model_base_url = Some(value()?),
            "--test-stdout-noise" => parsed.stdout_noise = true,
            _ => return Err(format!("unexpected argument {arg}")),
        }
    }
    Ok(Command::Protocol(parsed))
}

fn parse_models(mut args: impl Iterator<Item = OsString>) -> Result<Command, String> {
    let mut dir = None;
    while let Some(arg) = args.next() {
        if arg == "--dir" {
            dir = Some(PathBuf::from(args.next().ok_or("--dir needs a value")?));
        } else {
            return Err(format!("unexpected argument {}", arg.to_string_lossy()));
        }
    }
    let dir = dir.ok_or("models needs --dir")?;
    Ok(Command::Models { dir })
}

fn parse_model_args(
    name: &str,
    mut args: impl Iterator<Item = OsString>,
) -> Result<ModelArgs, String> {
    let mut parsed = ModelArgs::default();
    let (mut dir, mut model) = (None, None);
    while let Some(arg) = args.next() {
        let arg = arg.to_string_lossy().into_owned();
        let value = args
            .next()
            .map(|v| v.to_string_lossy().into_owned())
            .ok_or(format!("{arg} needs a value"));
        match arg.as_str() {
            "--dir" => dir = Some(PathBuf::from(value?)),
            "--model" => model = Some(value?),
            "--test-model-catalog" => parsed.catalog = Some(PathBuf::from(value?)),
            "--test-model-base-url" => parsed.base_url = Some(value?),
            _ => return Err(format!("unexpected argument {arg}")),
        }
    }
    parsed.dir = dir.ok_or(format!("{name} needs --dir"))?;
    parsed.model = model.ok_or(format!("{name} needs --model"))?;
    Ok(parsed)
}

/// Writes one event line to stdout; false when stdout is gone.
fn print_event(event: &ModelEvent) -> bool {
    let Ok(line) = encode_line(event) else {
        return false;
    };
    let mut out = io::stdout().lock();
    out.write_all(line.as_bytes())
        .and_then(|()| out.flush())
        .is_ok()
}

/// What a failed `ensure` or `delete` prints.
fn failure(e: &ModelError) -> ModelEvent {
    let code = match e {
        ModelError::UnknownModel(_) => ModelFailure::UnknownModel,
        ModelError::DownloadFailed { .. } => ModelFailure::DownloadFailed,
        ModelError::Busy { .. } => ModelFailure::Busy,
        ModelError::Io { .. } | ModelError::Cancelled { .. } => ModelFailure::Io,
    };
    ModelEvent::Failed {
        code,
        detail: e.to_string(),
    }
}

/// `download`: [`ModelStore::ensure`] with progress lines; cancelled when
/// stdin reaches its end (or stdout is gone). Exits 0 for `done` and
/// `cancelled`, 1 for `failed`, 2 for bad flags.
pub fn download(args: &ModelArgs) -> ExitCode {
    let store = match args.store() {
        Ok(store) => store,
        Err(message) => {
            eprintln!("notey-recorder: {message}");
            return ExitCode::from(2);
        }
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let watcher = Arc::clone(&cancel);
    let spawned = thread::Builder::new()
        .name("stdin".to_owned())
        .spawn(move || {
            // Commands are not expected: any input is drained, its end cancels.
            let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
            watcher.store(true, Ordering::Relaxed);
        });
    if let Err(e) = spawned {
        eprintln!("notey-recorder: cannot watch stdin: {e}");
        return ExitCode::FAILURE;
    }
    let mut last: Option<Instant> = None;
    let progress = |received: u64, total: u64| {
        let due = last.is_none_or(|t| t.elapsed() >= PROGRESS_INTERVAL);
        if (due || received == total) && !print_event(&ModelEvent::Progress { received, total }) {
            cancel.store(true, Ordering::Relaxed);
        }
        if due {
            last = Some(Instant::now());
        }
    };
    let (event, code) = match store.ensure(&args.model, progress, &cancel) {
        Ok(_) => (ModelEvent::Done, ExitCode::SUCCESS),
        Err(ModelError::Cancelled { .. }) => (ModelEvent::Cancelled, ExitCode::SUCCESS),
        Err(e) => {
            log::warn!("model {} not downloaded: {e}", args.model);
            (failure(&e), ExitCode::FAILURE)
        }
    };
    print_event(&event);
    code
}

/// `delete`: [`ModelStore::delete`]; prints `done` (exit 0) or `failed`
/// (exit 1).
pub fn delete(args: &ModelArgs) -> ExitCode {
    let store = match args.store() {
        Ok(store) => store,
        Err(message) => {
            eprintln!("notey-recorder: {message}");
            return ExitCode::from(2);
        }
    };
    match store.delete(&args.model) {
        Ok(()) => {
            print_event(&ModelEvent::Done);
            ExitCode::SUCCESS
        }
        Err(e) => {
            log::warn!("model {} not deleted: {e}", args.model);
            print_event(&failure(&e));
            ExitCode::FAILURE
        }
    }
}

/// Prints `[{id, name, bytes, downloaded}]` and a newline to stdout.
pub fn print_models(store: ModelStore) -> ExitCode {
    let written = serde_json::to_writer(io::stdout().lock(), &store.list())
        .map_err(io::Error::from)
        .and_then(|()| writeln!(io::stdout().lock()));
    match written {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("notey-recorder: failed to write the model list: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<OsString> {
        list.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_models_with_dir() {
        assert_eq!(
            parse(args(&["models", "--dir", "/m"])),
            Ok(Command::Models { dir: "/m".into() })
        );
    }

    #[test]
    fn no_subcommand_is_the_protocol_loop() {
        assert_eq!(
            parse(args(&[])),
            Ok(Command::Protocol(ProtocolArgs::default()))
        );
    }

    #[test]
    fn parses_the_hidden_test_flags() {
        let parsed = parse(args(&[
            "--test-sources",
            "/a.wav,/b.wav",
            "--test-engine",
            "scripted:/s.txt",
            "--test-vad",
            "energy",
            "--test-model-base-url",
            "http://x",
            "--test-model-catalog",
            "/c.json",
            "--test-stdout-noise",
        ]));
        assert_eq!(
            parsed,
            Ok(Command::Protocol(ProtocolArgs {
                sources: Some(("/a.wav".into(), Some(TestThem::Wav("/b.wav".into())))),
                engine: Some(TestEngine::Scripted(Some("/s.txt".into()))),
                energy_vad: true,
                model_catalog: Some("/c.json".into()),
                model_base_url: Some("http://x".to_owned()),
                stdout_noise: true,
            }))
        );
        assert_eq!(
            parse(args(&["--test-sources", "/a.wav,@zeros"])),
            Ok(Command::Protocol(ProtocolArgs {
                sources: Some(("/a.wav".into(), Some(TestThem::Zeros))),
                ..ProtocolArgs::default()
            }))
        );
        assert_eq!(
            parse(args(&["--test-engine", "scripted"])),
            Ok(Command::Protocol(ProtocolArgs {
                engine: Some(TestEngine::Scripted(None)),
                ..ProtocolArgs::default()
            }))
        );
        assert_eq!(
            parse(args(&["--test-engine", "failing"])),
            Ok(Command::Protocol(ProtocolArgs {
                engine: Some(TestEngine::Failing),
                ..ProtocolArgs::default()
            }))
        );
    }

    #[test]
    fn parses_download_and_delete() {
        assert_eq!(
            parse(args(&["download", "--dir", "/m", "--model", "nano"])),
            Ok(Command::Download(ModelArgs {
                dir: "/m".into(),
                model: "nano".to_owned(),
                ..ModelArgs::default()
            }))
        );
        assert_eq!(
            parse(args(&[
                "delete",
                "--model",
                "nano",
                "--dir",
                "/m",
                "--test-model-catalog",
                "/c.json",
                "--test-model-base-url",
                "http://x",
            ])),
            Ok(Command::Delete(ModelArgs {
                dir: "/m".into(),
                model: "nano".to_owned(),
                catalog: Some("/c.json".into()),
                base_url: Some("http://x".to_owned()),
            }))
        );
    }

    #[test]
    fn argument_errors() {
        for bad in [
            &["models"][..],
            &["models", "--dir"],
            &["models", "--dir", "/m", "--x"],
            &["download", "--dir", "/m"],
            &["download", "--model", "nano"],
            &["delete", "--dir", "/m", "--model"],
            &["delete", "--dir", "/m", "--model", "nano", "--x"],
            &["--x"],
            &["--test-sources"],
            &["--test-sources", "a,b,c"],
            &["--test-engine", "real"],
            &["--test-engine", "failing:/x"],
            &["--test-vad", "silero"],
        ] {
            assert!(parse(args(bad)).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn the_usage_hides_the_test_flags() {
        assert!(!USAGE.contains("--test"));
        assert!(!ProtocolArgs::default().uses_test_flags());
        let Ok(Command::Protocol(args)) = parse(args(&["--test-stdout-noise"])) else {
            panic!("parses");
        };
        assert!(args.uses_test_flags());
    }
}
