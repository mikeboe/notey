//! `notey-recorder`: see `cli.rs` for the command line and
//! `notey_recorder::sidecar` for the protocol.
//!
//! # File descriptors in protocol mode
//!
//! ggml and other native code print to stdout (fd 1) at will, which would
//! corrupt the JSON-lines protocol. So before anything else runs, fd 1 is
//! duplicated to a fresh descriptor that carries the protocol from then on,
//! and fd 1 is pointed at stderr: whatever lands on "stdout" later ends up
//! in Notey's log. Commands still arrive on stdin.

mod cli;

use std::fs::File;
use std::io::{self, BufReader, Write};
use std::process::ExitCode;

use notey_recorder::models::ModelStore;
use notey_recorder::native_engine::init_process;
use notey_recorder::sidecar;

fn main() -> ExitCode {
    let command = match cli::parse(std::env::args_os().skip(1)) {
        Ok(command) => command,
        Err(message) => {
            eprintln!("notey-recorder: {message}\n{}", cli::USAGE);
            return ExitCode::from(2);
        }
    };
    match command {
        cli::Command::Models { dir } => cli::print_models(ModelStore::new(dir)),
        cli::Command::Download(args) => {
            logger::install();
            warn_test_flags(&args);
            cli::download(&args)
        }
        cli::Command::Delete(args) => {
            logger::install();
            warn_test_flags(&args);
            cli::delete(&args)
        }
        cli::Command::Protocol(args) => protocol(args),
    }
}

fn warn_test_flags(args: &cli::ModelArgs) {
    if args.uses_test_flags() {
        log::warn!("test flags active: {args:?}; not for production use");
    }
}

fn protocol(args: cli::ProtocolArgs) -> ExitCode {
    // First, while the process is single-threaded and before any native
    // code: take the protocol fd away from fd 1.
    let output = match take_stdout() {
        Ok(output) => output,
        Err(e) => {
            eprintln!("notey-recorder: cannot set up the protocol fd: {e}");
            return ExitCode::FAILURE;
        }
    };
    // SAFETY: no other thread exists yet: only argument parsing and the fd
    // setup above ran, neither starts threads.
    unsafe { init_process() };
    logger::install();
    if args.uses_test_flags() {
        log::warn!("test flags active: {args:?}; not for production use");
    }
    let options = match args.into_options() {
        Ok(options) => options,
        Err(message) => {
            log::error!("{message}");
            return ExitCode::from(2);
        }
    };
    let code = sidecar::run(options, BufReader::new(io::stdin()), output);
    exit_now(code)
}

/// A duplicate of fd 1 for the protocol; fd 1 then points at stderr.
#[cfg(unix)]
fn take_stdout() -> io::Result<File> {
    use std::os::fd::FromRawFd;

    // SAFETY: fcntl and dup2 only operate on descriptor numbers; fd 1 and 2
    // are the process's standard streams, and their return values are
    // checked before the new descriptor is used.
    unsafe {
        // Close-on-exec, so children never inherit the protocol channel.
        let protocol = libc::fcntl(libc::STDOUT_FILENO, libc::F_DUPFD_CLOEXEC, 3);
        if protocol < 0 {
            return Err(io::Error::last_os_error());
        }
        if libc::dup2(libc::STDERR_FILENO, libc::STDOUT_FILENO) < 0 {
            let e = io::Error::last_os_error();
            libc::close(protocol);
            return Err(e);
        }
        // `protocol` is a fresh descriptor nothing else owns.
        Ok(File::from_raw_fd(protocol))
    }
}

/// Non-Unix builds have no native engine output to fear (the sidecar ships
/// for macOS only); the protocol stays on stdout.
#[cfg(not(unix))]
fn take_stdout() -> io::Result<File> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "protocol mode needs a Unix platform",
    ))
}

/// Ends the process at once with `code`, without running destructors or
/// exit handlers: after `finished` everything is on disk, and ggml-metal's
/// teardown can assert or hang at exit (SDD Implementation Gotchas).
fn exit_now(code: i32) -> ! {
    let _ = io::stderr().flush();
    #[cfg(unix)]
    // SAFETY: `_exit` takes no pointers and never returns; skipping atexit
    // handlers and destructors is the point (the protocol output was flushed
    // by `sidecar::run`, stderr above).
    unsafe {
        libc::_exit(code)
    }
    #[cfg(not(unix))]
    std::process::exit(code)
}

/// A minimal `log` backend on stderr (Notey's log). The level comes from
/// `RUST_LOG` when it is a plain level name (`error` … `trace`), else info.
mod logger {
    use std::io::Write;

    use log::{LevelFilter, Log, Metadata, Record};

    struct Stderr;

    impl Log for Stderr {
        fn enabled(&self, metadata: &Metadata) -> bool {
            metadata.level() <= log::max_level()
        }

        fn log(&self, record: &Record) {
            if !self.enabled(record.metadata()) {
                return;
            }
            // One write per message, so lines from threads do not interleave.
            let line = format!(
                "[notey-recorder {} {}] {}\n",
                record.level(),
                record.target(),
                record.args()
            );
            let _ = std::io::stderr().lock().write_all(line.as_bytes());
        }

        fn flush(&self) {}
    }

    pub fn install() {
        let level = std::env::var("RUST_LOG")
            .ok()
            .and_then(|v| v.trim().parse::<LevelFilter>().ok())
            .unwrap_or(LevelFilter::Info);
        if log::set_logger(&Stderr).is_ok() {
            log::set_max_level(level);
        }
    }
}
