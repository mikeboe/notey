//! Quitting during a transcription (SDD Error Handling › App quit; F8):
//! the decisions, free of Tauri and of the supervisor. `transcription.rs`
//! feeds it the quit requests (⌘Q / `RunEvent::ExitRequested`, closing the
//! last window), the user's answer and the end of the wait, and carries out
//! what it returns.
//!
//! ```text
//!   Idle ──request, session, a window──▶ Asking{window} ──Cancel──▶ Idle
//!    │                                     │
//!    │ request, session, no window         │ Stop & finish
//!    ▼                                     ▼
//!  Finishing ◀─────────────────────────────┘
//!    │ finished / errored / interrupted, or the timeout
//!    ▼
//!  Exiting (every later request is allowed: it is our own `exit`)
//! ```
//!
//! - Without a session a request is allowed: quitting is unchanged.
//! - Repeated requests never open a second dialog and never stop twice:
//!   while asking, the question is re-sent to the window that has it (the
//!   frontend shows one dialog at most, so this only brings back a dialog
//!   lost to a reload); while finishing they are prevented silently.
//! - Nobody can answer (no visible window, e.g. all windows closed on macOS
//!   or the asked window gone with no other one left): the quit goes ahead
//!   as *Stop & finish* without asking. The user asked to quit, and this is
//!   the way of quitting that loses nothing: the transcript is finished
//!   first, and if that takes longer than the timeout the session stays
//!   recoverable. Refusing to quit instead would leave an app that does not
//!   quit and cannot say why.

use serde::Deserialize;

/// The answer to the quit dialog (`transcription_confirm_quit`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuitChoice {
    StopAndFinish,
    Cancel,
}

/// What to do with a quit request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OnRequest {
    /// Let the app quit (or the window close).
    Allow,
    /// Prevent it and send `transcription://quit-requested` to this window.
    Ask(String),
    /// Prevent it; the app quits by itself once the session has finished.
    Prevent,
    /// Prevent it, stop the session, wait for its end, then exit: nobody
    /// can answer the question.
    StopAndFinish,
}

impl OnRequest {
    /// The quit is held back (prevented, or the menu does not exit): true
    /// for everything but [`Allow`](Self::Allow). The custom Quit menu item
    /// exits right away when this is false.
    pub fn holds(&self) -> bool {
        !matches!(self, Self::Allow)
    }
}

/// What to do with the user's answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnChoice {
    /// Keep everything running (Cancel, or an answer nobody asked for).
    Nothing,
    /// Stop the session, wait for its end, then exit.
    StopAndFinish,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
enum State {
    #[default]
    Idle,
    /// The dialog is shown in `window`.
    Asking { window: String },
    /// Stopped; waiting for the session's end (or the timeout).
    Finishing,
    /// Our own `exit` is under way.
    Exiting,
}

/// The quit state of the app; one per app, behind a mutex.
#[derive(Debug, Default)]
pub struct QuitGate {
    state: State,
}

impl QuitGate {
    /// A quit request. `session_running`: a transcription is starting or
    /// running. `windows`: the windows that can show the dialog, the one to
    /// ask first (the focused one).
    pub fn request(&mut self, session_running: bool, windows: &[&str]) -> OnRequest {
        match &self.state {
            State::Exiting => OnRequest::Allow,
            State::Finishing => OnRequest::Prevent,
            // No session (perhaps it ended on its own while the dialog was
            // open): quitting is unchanged.
            _ if !session_running => {
                self.state = State::Idle;
                OnRequest::Allow
            }
            State::Asking { window } if windows.contains(&window.as_str()) => {
                OnRequest::Ask(window.clone())
            }
            State::Idle | State::Asking { .. } => match windows.first() {
                Some(window) => {
                    self.state = State::Asking {
                        window: (*window).to_owned(),
                    };
                    OnRequest::Ask((*window).to_owned())
                }
                None => {
                    self.state = State::Finishing;
                    OnRequest::StopAndFinish
                }
            },
        }
    }

    /// The answer from `window`. Only the window that was asked can answer,
    /// once: a late or repeated answer changes nothing (no double stop).
    pub fn choose(&mut self, window: &str, choice: QuitChoice) -> OnChoice {
        match &self.state {
            State::Asking { window: asked } if asked == window => match choice {
                QuitChoice::Cancel => {
                    self.state = State::Idle;
                    OnChoice::Nothing
                }
                QuitChoice::StopAndFinish => {
                    self.state = State::Finishing;
                    OnChoice::StopAndFinish
                }
            },
            _ => OnChoice::Nothing,
        }
    }

    /// The wait after *Stop & finish* is over (the session ended, or the
    /// timeout passed and it stays recoverable). True: exit now.
    pub fn finished(&mut self) -> bool {
        if self.state == State::Finishing {
            self.state = State::Exiting;
            true
        } else {
            false
        }
    }

    /// *Stop & finish* is under way: Notey quits once the session ended, so
    /// no new session may start (`QUITTING`).
    pub fn is_finishing(&self) -> bool {
        self.state == State::Finishing
    }

    /// A window was destroyed: if it had the dialog, the question is void
    /// and the next request asks again (elsewhere).
    pub fn window_destroyed(&mut self, window: &str) {
        if matches!(&self.state, State::Asking { window: asked } if asked == window) {
            self.state = State::Idle;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAIN: &str = "main";
    const OTHER: &str = "vault-1";

    fn asking() -> QuitGate {
        let mut gate = QuitGate::default();
        assert_eq!(
            gate.request(true, &[MAIN, OTHER]),
            OnRequest::Ask(MAIN.into())
        );
        gate
    }

    fn finishing() -> QuitGate {
        let mut gate = asking();
        assert_eq!(
            gate.choose(MAIN, QuitChoice::StopAndFinish),
            OnChoice::StopAndFinish
        );
        gate
    }

    #[test]
    fn without_a_session_quitting_is_unchanged() {
        let mut gate = QuitGate::default();
        assert_eq!(gate.request(false, &[MAIN]), OnRequest::Allow);
        assert_eq!(gate.request(false, &[]), OnRequest::Allow);
    }

    #[test]
    fn a_session_asks_the_first_window() {
        let mut gate = QuitGate::default();
        assert_eq!(
            gate.request(true, &[OTHER, MAIN]),
            OnRequest::Ask(OTHER.into())
        );
    }

    #[test]
    fn cancel_keeps_running_and_the_next_quit_asks_again() {
        let mut gate = asking();
        assert_eq!(gate.choose(MAIN, QuitChoice::Cancel), OnChoice::Nothing);
        assert_eq!(gate.request(true, &[OTHER]), OnRequest::Ask(OTHER.into()));
    }

    #[test]
    fn stop_and_finish_waits_then_exits_and_lets_its_own_exit_through() {
        let mut gate = finishing();
        assert!(gate.finished());
        assert_eq!(gate.request(true, &[MAIN]), OnRequest::Allow);
        assert_eq!(gate.request(false, &[]), OnRequest::Allow);
        assert!(!gate.finished(), "exits once");
    }

    #[test]
    fn repeated_quit_while_asking_re_sends_to_the_same_window_only() {
        let mut gate = asking();
        // Focus moved: still the window that has the dialog, no second one.
        assert_eq!(
            gate.request(true, &[OTHER, MAIN]),
            OnRequest::Ask(MAIN.into())
        );
        assert_eq!(gate.request(true, &[MAIN]), OnRequest::Ask(MAIN.into()));
        // And one answer still stops.
        assert_eq!(
            gate.choose(MAIN, QuitChoice::StopAndFinish),
            OnChoice::StopAndFinish
        );
    }

    #[test]
    fn repeated_quit_or_answers_while_finishing_never_stop_twice() {
        let mut gate = finishing();
        assert_eq!(gate.request(true, &[MAIN]), OnRequest::Prevent);
        assert_eq!(gate.request(true, &[]), OnRequest::Prevent);
        assert_eq!(gate.request(false, &[MAIN]), OnRequest::Prevent);
        assert_eq!(
            gate.choose(MAIN, QuitChoice::StopAndFinish),
            OnChoice::Nothing
        );
        assert_eq!(gate.choose(MAIN, QuitChoice::Cancel), OnChoice::Nothing);
        assert!(gate.finished());
    }

    #[test]
    fn only_the_asked_window_can_answer() {
        let mut gate = asking();
        assert_eq!(
            gate.choose(OTHER, QuitChoice::StopAndFinish),
            OnChoice::Nothing
        );
        assert_eq!(gate.choose(MAIN, QuitChoice::Cancel), OnChoice::Nothing);
        // Not asked at all.
        let mut idle = QuitGate::default();
        assert_eq!(
            idle.choose(MAIN, QuitChoice::StopAndFinish),
            OnChoice::Nothing
        );
        assert!(!idle.finished());
    }

    #[test]
    fn nobody_to_ask_stops_and_finishes_without_a_dialog() {
        let mut gate = QuitGate::default();
        assert_eq!(gate.request(true, &[]), OnRequest::StopAndFinish);
        assert_eq!(gate.request(true, &[]), OnRequest::Prevent, "stops once");
        assert!(gate.finished());
        assert_eq!(gate.request(true, &[]), OnRequest::Allow);
    }

    #[test]
    fn the_asked_window_gone_asks_another_or_falls_back() {
        let mut gate = asking();
        gate.window_destroyed(OTHER);
        assert_eq!(gate.request(true, &[MAIN]), OnRequest::Ask(MAIN.into()));
        gate.window_destroyed(MAIN);
        assert_eq!(gate.request(true, &[OTHER]), OnRequest::Ask(OTHER.into()));
        // Not destroyed yet (event order), but not among the windows either.
        assert_eq!(gate.request(true, &[]), OnRequest::StopAndFinish);
    }

    #[test]
    fn a_session_that_ended_while_asking_quits_unchanged() {
        let mut gate = asking();
        assert_eq!(gate.request(false, &[MAIN]), OnRequest::Allow);
        // A late answer from the stale dialog does nothing.
        assert_eq!(
            gate.choose(MAIN, QuitChoice::StopAndFinish),
            OnChoice::Nothing
        );
    }

    /// The custom Quit menu item (⌘Q) exits at once unless the request is
    /// held: unchanged without a session, asks with one, and stays held
    /// (no second dialog, no second stop) until our own exit.
    #[test]
    fn the_quit_menu_item_exits_at_once_only_without_a_session() {
        let mut gate = QuitGate::default();
        assert!(
            !gate.request(false, &[MAIN]).holds(),
            "no session: quit now"
        );
        assert!(!gate.request(false, &[]).holds());

        assert!(gate.request(true, &[MAIN]).holds(), "session: ask");
        assert!(
            gate.request(true, &[MAIN]).holds(),
            "second ⌘Q while asking"
        );
        gate.choose(MAIN, QuitChoice::StopAndFinish);
        assert!(
            gate.request(true, &[MAIN]).holds(),
            "second ⌘Q while waiting"
        );
        assert!(gate.finished());
        // `app.exit(0)` raises ExitRequested once more: let it through.
        assert!(!gate.request(true, &[MAIN]).holds());
    }

    #[test]
    fn only_the_wait_after_stop_and_finish_is_finishing() {
        let mut gate = QuitGate::default();
        assert!(!gate.is_finishing());
        gate.request(true, &[MAIN]);
        assert!(!gate.is_finishing(), "asking");
        gate.choose(MAIN, QuitChoice::StopAndFinish);
        assert!(gate.is_finishing());
        gate.finished();
        assert!(!gate.is_finishing(), "exiting");
        let mut fallback = QuitGate::default();
        fallback.request(true, &[]);
        assert!(fallback.is_finishing());
    }

    #[test]
    fn the_choice_reads_the_command_values() {
        let parse = |s: &str| serde_json::from_str::<QuitChoice>(s).ok();
        assert_eq!(
            parse(r#""stop_and_finish""#),
            Some(QuitChoice::StopAndFinish)
        );
        assert_eq!(parse(r#""cancel""#), Some(QuitChoice::Cancel));
        assert_eq!(parse(r#""quit""#), None);
    }
}
