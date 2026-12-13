---
title: "Phase 3: Notey integration"
status: in_progress
version: "1.0"
phase: 3
---

# Phase 3: Notey integration

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: solution/Internal API Changes › Tauri commands, Events]`
- `[ref: solution/Seams S4, S5, S6]`
- `[ref: solution/Primary Flow; Error Handling]`
- `[ref: solution/User Interface & UX (Discretion D18, transcription bar, wireframe, state diagram)]`
- `[ref: solution/Cross-Cutting › Logging/Auditing]`
- `[ref: requirements/F1, F4, F5, F6, F9]`

**Key Decisions**:
- D18: window chrome never changes; state, notices and actions live in the transcription bar of the source note and the transcript; no toasts while a session runs; toasts only for the launch recovery offer, a failed start with no note open and no session running, and failed recovery actions when no session runs.
- Read-only is derived from store state (`transcription.transcriptPath === tab.path`), not stored on tabs.
- Events are broadcast with `app.emit` to all windows; one session per app.
- The supervisor compiles on every platform so it can be tested on Linux; `transcription_available` is true only on macOS arm64 with the sidecar present — or in debug builds when `NOTEY_RECORDER_PATH` points to a sidecar binary (development and tests with `--test-sources`).

**Dependencies**:
- Phase 2 (`notey-recorder` binary and protocol).

**Suggested waves** (derived from `[blocked_by: ...]`; the executor recomputes the frontier after every completed task):
- Wave 1: T3.1
- Wave 2: T3.2
- Wave 3: T3.3, T3.4, T3.5
- Wave 4: T3.6

---

## Tasks

Connects the sidecar to Notey: start from a note, live read-only transcript, transcription bar, settings, recovery — all testable on Linux with the sidecar's test sources.

- [x] **T3.1 Transcription supervisor in Notey's backend** `[activity: backend-rust]` `[blocked_by: none]`

  **Slice**: `transcription_start/stop/status/pending_sessions/recover/discard/retry_download/models/available` commands spawn and drive the sidecar, enforce one session per app (`ALREADY_RUNNING`), broadcast `transcription://*` events, survive webview reloads, emit `INTERRUPTED` when the sidecar exits without `finished`, and append its stderr to `transcription.log` `[ref: solution/Internal API Changes; Logging/Auditing]` `[ref: requirements/F1 AC one per app; F8 AC reload; F9 AC crash]`

  **Interfaces**: Consumes sidecar contract (T2.3), `notey-recorder-protocol` · Produces Tauri commands and events exactly as specified in the SDD

  **Prime**: `src-tauri/src/term.rs` (child process + events), `lib.rs` (state, handlers)

  **Test**: Rust integration tests with a fake sidecar (small script/binary speaking the protocol): start → state events; second start → `ALREADY_RUNNING`; fake exits mid-session → `INTERRUPTED` and state cleared; `hello` with wrong protocol → `PROTOCOL_MISMATCH`; log file receives stderr and is truncated past 5 MB

  **Implement**: `transcription` module with managed state, reader thread, command handlers; registration in `lib.rs`

  **Validate**: `cargo test --workspace`; Notey's other commands unaffected

  **Success**: A session can be driven entirely through Tauri commands `[ref: solution/Seams S1, S4]`

- [x] **T3.2 Start from a note: prepared vault, transcript to the side, read-only, transcription bar, stop** `[activity: frontend]` `[blocked_by: T3.1]`

  **Slice**: Clicking the neutral *Transcribe* button in the title row with a note open names the file (`YYYY-MM-DD HHmm <title>.md`, unique), ensures `transcripts/` + `.gitignore` entry + bundle exclusion, starts the session, opens the transcript in the group to the right read-only, and shows the transcription bar (timer, phase, *Stop*) in both notes; stopping finalises and makes the transcript editable; the source note's content is untouched `[ref: solution/Primary Flow; UI & UX]` `[ref: requirements/F1 AC note, AC stop, AC discretion; F4 AC name, AC unique, AC folder, AC source unchanged, AC validation; F5 all]`

  **Interfaces**: Consumes Tauri commands/events (T3.1), store `setIgnored`, `setExcluded`, `openFile`, `currentVault` (S5) · Produces `backend.transcription` wrapper with `available`; `transcription.ts` helpers `transcriptName(date, title, exists)`, `relativeSource(transcriptPath, notePath)`; tabs `openToSide(path)`; store `transcription` slice; `TranscriptionBar` component

  **Prime**: `src/lib/backend.ts` (`term.available` pattern), `store.ts` (`setIgnored`, `setExcluded`, `currentVault`, `splitRight`), `tabs.ts`, `EditorGroups.tsx` NoteView, `App.tsx` ViewSwitch

  **Test**: vitest: `transcriptName` (format, ` 2`/` 3` suffixes), `relativeSource` across folders and vaults; `openToSide` creates/uses the right group within `MAX_GROUPS` (right neighbour, else new group, else left neighbour when the source is rightmost of 4); preparation is idempotent (`.gitignore` and `.notey.json` gain one entry once); OKF validation skips `transcripts/` with and without git; read-only flag derives from the slice; manual on Linux with `NOTEY_RECORDER_PATH` + `--test-sources`: title row and status bar look identical before and during a session

  **Implement**: Wrapper, helpers, store actions `startTranscription(fromNote)` / `stopTranscription()`, button, bar, `readOnly` pass-through in NoteView

  **Validate**: `npm test`, `npm run build`, manual run in `tauri dev` with the test sidecar

  **Success**: A transcript fills live next to the note and nothing in the window chrome changed `[ref: requirements/F1, F4, F5; solution/D18]`

- [x] **T3.3 No-source start, second-start focus, notices and levels in the bar** `[activity: frontend]` `[blocked_by: T3.2]` `[parallel: true]`

  **Slice**: ⌘K *Start transcription* without an open note creates `YYYY-MM-DD HHmm Transcription.md` in `currentVault()` without `source`; *Start* while running (button or ⌘K) focuses the running transcript; *Stop transcription* in ⌘K while running; the bar shows Me/Them levels (≥ 5 Hz), phase text, notices with actions (`DOWNLOAD_FAILED` → Retry/Stop, `SYSTEM_AUDIO_SILENT`, `ENGINE_FAILED`) and, after the session, a dismissible finished state with the reason (`AUTO_STOPPED`, `SLEEP_STOPPED`); every string says "transcription" `[ref: solution/UI & UX; Events]` `[ref: requirements/F1 AC no note, AC second start, AC wording, AC notices; F4 AC no-source name; F8 AC silence/sleep notices; Should levels]`

  **Interfaces**: Consumes store slice and events (T3.2) · Produces palette commands `transcription.start` / `transcription.stop` (with `when`), bar notice rendering

  **Prime**: `CommandPalette.tsx` COMMANDS + `when`; SDD event list

  **Test**: vitest for the store reducer of events (state, level throttling, notice queue, finished state); string check: no user-visible "record" in the feature's UI strings (simple test over the i18n-free string constants module)

  **Implement**: Commands, bar states, constants module for strings

  **Validate**: `npm test`, `npm run build`, manual run with the test sidecar (incl. forcing each notice via test flags)

  **Success**: All notices appear inside the notes, never as toasts during a session `[ref: requirements/F1 AC notices]`

- [x] **T3.4 Settings → Transcription** `[activity: frontend]` `[blocked_by: T3.2]` `[parallel: true]`

  **Slice**: A *Transcription* section shows the model choice (Cohere Transcribe 2 default, Nano) with sizes and downloaded state from `transcription_models`, and the echo-cancellation switch (default on); both are passed to the next `transcription_start`; the section is hidden when the feature is unavailable `[ref: solution/Settings entity; UI & UX]` `[ref: requirements/F6 AC settings; F2 AC toggle]`

  **Interfaces**: Consumes `transcription_models` (T3.1), Settings (localStorage) · Produces settings keys `transcriptionModel`, `transcriptionEchoCancellation`

  **Prime**: `SettingsDialog.tsx` SECTIONS/Section/Toggle; `store.ts` Settings

  **Test**: vitest: defaults; start request carries the chosen model and echo flag

  **Implement**: SettingsTab entry, section UI (Select + Switch)

  **Validate**: `npm test`, `npm run build`

  **Success**: Switching to Nano makes the next session use Nano `[ref: requirements/F6]`

- [x] **T3.5 Interrupted sessions: finish or discard** `[activity: frontend]` `[blocked_by: T3.2]` `[parallel: true]`

  **Slice**: When the sidecar dies mid-session, the transcript's bar offers *Finish transcription* / *Discard*; at Notey launch, leftover sessions from `transcription_pending_sessions` produce a toast with the same actions; finishing sets `status: recovered`, discarding (after confirm) deletes the audio and leaves the transcript `[ref: solution/Complex Logic › Recovery; Error Handling › Sidecar dies]` `[ref: requirements/F9 AC crash, AC decline]`

  **Interfaces**: Consumes `transcription_pending_sessions/recover/discard` (T3.1), `recover`/`discard` (T1.5 via T2.3) · Produces recovery UI flow

  **Prime**: SDD Recovery algorithm; sonner usage in the app

  **Test**: Manual with the test sidecar: kill it mid-session → bar actions work; quit Notey mid-session via kill → relaunch shows the toast; vitest for the pending-session handling in the store

  **Implement**: Bar interrupted state, launch check, confirm dialog for discard

  **Validate**: `npm test`, manual run

  **Success**: An interrupted meeting is finished without data loss `[ref: requirements/F9]`

- [ ] **T3.6 Phase Validation** `[activity: validate]` `[blocked_by: T3.1, T3.2, T3.3, T3.4, T3.5]`

  - Run `npm test`, `npm run build`, `cargo test --workspace`. In browser dev mode (`npm run dev`) and on Linux without `NOTEY_RECORDER_PATH`, no transcription entry point is visible. Walk F1/F4/F5 acceptance criteria manually with the test sidecar.
