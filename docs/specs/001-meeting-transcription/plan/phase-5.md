---
title: "Phase 5: Lifecycle and end-to-end validation"
status: pending
version: "1.0"
phase: 5
---

# Phase 5: Lifecycle and end-to-end validation

## Phase Context

**GATE**: Read all referenced files before starting this phase. **Runs on the user's Mac.**

**Specification References**:
- `[ref: solution/Error Handling › App quit while transcribing]`
- `[ref: solution/Known Technical Issues (ExitRequested from the predefined Quit item)]`
- `[ref: solution/Quality Requirements]`
- `[ref: solution/Testing Decisions › Out of Scope for Testing (manual checklist)]`
- `[ref: requirements/Success Metrics]`

**Key Decisions**:
- D13: on quit during a session ask *Stop & finish* / *Cancel*; no background mode; 120 s finishing timeout, after which Notey quits and the session stays recoverable.
- Final acceptance is a manual checklist on the Mac plus the automated suites.

**Dependencies**:
- Phases 1–4.

**Suggested waves** (derived from `[blocked_by: ...]`; the executor recomputes the frontier after every completed task):
- Wave 1: T5.1
- Wave 2: T5.2
- Wave 3: T5.3

---

## Tasks

Closes the lifecycle (quit) and proves the whole feature against the PRD on real meetings.

- [ ] **T5.1 Quit during a transcription** `[activity: backend-rust]` `[blocked_by: none]`

  **Slice**: ⌘Q (and closing the last window) during a session raises `quit-requested`; the focused window shows *Transcription in progress: Stop & finish / Cancel*; *Stop & finish* stops, waits for `finished` (max 120 s) and quits; *Cancel* keeps everything running; without a session quitting is unchanged `[ref: solution/Error Handling › App quit]` `[ref: requirements/F8 AC quit]`

  **Interfaces**: Consumes supervisor (T3.1) · Produces `RunEvent::ExitRequested` handling with `prevent_exit`, `transcription://quit-requested`, `transcription_confirm_quit(choice)`

  **Prime**: `lib.rs` (`.run(generate_context!())`, predefined Quit item); Tauri 2 RunEvent docs

  **Test**: Verify on the Mac that the predefined Quit item raises `ExitRequested`; if not, replace it with a custom Quit item routed through the supervisor (deviation logged in this file); manual: both choices, timeout path leaves a recoverable session; Rust unit test for the decision logic (session/no session/choice)

  **Implement**: Builder `.build()` + `.run(|app, ev| …)`, dialog (AlertDialog), command

  **Validate**: Manual on the Mac; `cargo test --workspace`

  **Success**: Quitting never silently loses a running transcription `[ref: requirements/F8]`

  **Deviation (2026-12-13)**: the predefined Quit item is replaced by a custom "Quit Notey" item (⌘Q) routed through the quit gate, because muda 0.20 maps the predefined item to `terminate:` and tao 0.37.2 only implements `applicationWillTerminate:`, which bypasses `ExitRequested`. Quit from the Dock menu and logout still go through `terminate:` and are not held: the sidecar sees stdin EOF and finishes the session if the engine is ready, otherwise the session stays recoverable at next launch. Mac check: ⌘Q / menu / Dock / logout.

- [ ] **T5.2 End-to-end acceptance on real meetings** `[activity: validate]` `[blocked_by: T5.1]`

  **Slice**: Run the complete manual checklist and measurements on the Mac: planned meeting from a note, spontaneous call via ⌘K, 60-minute session (backlog stays bounded, real-time factor < 0.5 from the log), latency p90 ≤ 10 s after the pause, auto-stop after 15 min silence (shortened via a debug env for the test), sleep mid-session, kill sidecar → finish, kill Notey → relaunch → finish, discard, screen sharing check (title row/status bar unchanged), Nano switch, offline run, first-run download `[ref: solution/Quality Requirements; Acceptance Criteria]` `[ref: requirements/F1–F9; Success Metrics › Quality]`

  **Interfaces**: Consumes the whole feature · Produces a filled checklist with measured numbers appended to this file

  **Prime**: PRD acceptance criteria; SDD EARS criteria

  **Test**: Each PRD acceptance criterion ticked with evidence (transcript snippet, log line, screenshot)

  **Implement**: Fix findings (each fix as its own small change with a test where possible)

  **Validate**: All automated suites green; checklist complete

  **Success**: Every PRD Must-have acceptance criterion passes on the Mac `[ref: requirements/Feature Requirements]`

- [ ] **T5.3 Phase Validation and documentation** `[activity: validate]` `[blocked_by: T5.1, T5.2]`

  - Run `npm test`, `npm run build`, `cargo test --workspace`, `cargo clippy --workspace`. Add a *Transcription* row to the Features table in the repository README (macOS only, how to set up the certificate, where transcripts and logs go). Verify the spec's Implementation Gotchas were honoured.
