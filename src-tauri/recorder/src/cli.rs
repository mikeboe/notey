//! Command-line subcommands of the sidecar binary. Without a subcommand the
//! binary does nothing yet (T2.3 adds the protocol loop).

use std::ffi::OsString;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use notey_recorder::models::ModelStore;

const USAGE: &str = "usage: notey-recorder models --dir <modelsDir>";

/// What the arguments ask for.
#[derive(Debug, PartialEq, Eq)]
enum Command {
    /// No subcommand.
    None,
    /// `models --dir <modelsDir>`: print the model list as JSON.
    Models { dir: PathBuf },
}

/// Runs the subcommand named by `args` (without the program name).
pub fn run(args: impl IntoIterator<Item = OsString>) -> ExitCode {
    match parse(args) {
        Ok(Command::None) => ExitCode::SUCCESS,
        Ok(Command::Models { dir }) => print_models(ModelStore::new(dir)),
        Err(message) => {
            eprintln!("notey-recorder: {message}\n{USAGE}");
            ExitCode::from(2)
        }
    }
}

fn parse(args: impl IntoIterator<Item = OsString>) -> Result<Command, String> {
    let mut args = args.into_iter();
    let Some(first) = args.next() else {
        return Ok(Command::None);
    };
    if first != "models" {
        // Unknown invocations keep the pre-protocol behaviour: exit 0.
        return Ok(Command::None);
    }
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

/// Prints `[{id, name, bytes, downloaded}]` and a newline to stdout.
fn print_models(store: ModelStore) -> ExitCode {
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
    fn no_or_unknown_subcommand_is_none() {
        assert_eq!(parse(args(&[])), Ok(Command::None));
        assert_eq!(parse(args(&["--test-sources", "x"])), Ok(Command::None));
    }

    #[test]
    fn models_argument_errors() {
        assert!(parse(args(&["models"])).is_err());
        assert!(parse(args(&["models", "--dir"])).is_err());
        assert!(parse(args(&["models", "--dir", "/m", "--x"])).is_err());
    }
}
