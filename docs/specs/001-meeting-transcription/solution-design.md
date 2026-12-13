---
title: "Meeting transcription (macOS)"
status: final
version: "1.0"
---

# Solution Design Document

## Validation Checklist

### CRITICAL GATES (Must Pass)

- [x] All required sections are complete
- [x] No [NEEDS CLARIFICATION] markers remain
- [x] Architecture pattern is clearly stated with rationale
- [x] **All architecture decisions confirmed by user** — ADR-1…ADR-5 in brainstorm, ADR-6 and ADR-7 at the tier question (2026-12-12)
- [x] Every interface has specification
- [x] **Seams confirmed by user** — seams follow from the approach the user chose (sidecar, approach 1); see README decisions log

### QUALITY CHECKS (Should Pass)

- [x] All context sources are listed with relevance ratings
- [x] Project commands are discovered from actual project files
- [x] Constraints → Strategy → Design → Implementation path is logical
- [x] Every component in diagram has directory mapping
- [x] Error handling covers all error types
- [x] Quality requirements are specific and measurable
- [x] Component names consistent across diagrams
- [x] A developer could implement from this design
- [x] Implementation examples use actual schema column names (not pseudocode), verified against migration files — n/a, no database
- [x] Complex queries include traced walkthroughs with example data showing how the logic evaluates
- [x] **MECE: Components** — each component has a single distinct responsibility, every PRD requirement maps to exactly one component
- [x] **MECE: Interfaces** — no duplicate interfaces serving the same path, all communication paths documented
- [x] **MECE: Data Models** — each entity owns a distinct slice of the domain, all required data is modeled
- [x] **MECE: Acceptance Criteria** — each EARS criterion is unique, every PRD criterion has a corresponding system-level criterion
- [x] **Testing decisions** — every test seam has a row, mocked vs faked is decided, out-of-scope is stated

---

## Constraints

- CON-1 **Platform:** macOS 14.4+ on Apple Silicon (Core Audio process taps need 14.2+; Metal backend). Linux, Windows and Intel macOS builds of Notey must keep building and running with the feature absent, and so must Notey on Apple Silicon Macs before 14.4 (the app has no minimum macOS; the backend reports the feature unavailable there). The current development machine is Linux: everything except audio capture must compile and be testable there.
- CON-2 **Stack:** Tauri 2, Rust edition 2024 (Notey's crate), React 19 + TypeScript + zustand store, vitest for frontend logic, inline `#[cfg(test)]` Rust tests. Release profile uses `panic = "abort"`. No telemetry, no cloud services.
- CON-3 **Privacy:** audio never leaves the Mac and never lands in a vault; audio is deleted once transcribed (or discarded). Only network access: model download from Hugging Face over HTTPS, verified by sha256.
- CON-4 **Permissions:** macOS TCC attributes the sidecar's microphone and system-audio access to the launching app (the "responsible process"); the usage strings must be in Notey's Info.plist. Permission persistence depends on a stable code-signing identity (ADR-6).
- CON-5 **UI language:** every user-visible string of the feature says "transcription"/"transcribe", never "recording" (D12).
- CON-6 **Legal / discretion:** consent of participants is the user's responsibility (D11). Transcription state must not be visible in window chrome (title row, status bar) so it does not show when screen sharing; it is shown only inside the source note and the transcript (D18). macOS's own menu-bar microphone indicator is outside Notey's control.

## Implementation Context

### Required Context Sources

#### Documentation Context
```yaml
- doc: docs/ideas/2026-12-12-meeting-transcription.md
  relevance: CRITICAL
  why: "Brainstorm design and settled decisions D1–D17"

- doc: docs/specs/001-meeting-transcription/product-requirements.md
  relevance: CRITICAL
  why: "Acceptance criteria this design traces to"

- url: https://github.com/handy-computer/transcribe.cpp (tag v0.6.0, README sections Threading, Memory-mapped weights, Packaging)
  relevance: CRITICAL
  why: "Engine API: Model::load_with, Session::run, RunOptions, Transcript, VadSession; one run in flight per model"

- url: https://github.com/cjpais/Handy (src-tauri/src/audio_toolkit/chunking.rs, audio_toolkit/vad/, engine_supervisor/, catalog/catalog.json)
  relevance: HIGH
  why: "MIT-licensed reference for chunking (to be ported and retuned), Silero VAD via transcribe-cpp, model catalog entries, Metal gotchas"

- url: https://github.com/insidegui/AudioCap
  relevance: HIGH
  why: "Canonical process-tap + aggregate-device sequence"

- url: https://docs.rs/objc2-core-audio/latest/objc2_core_audio/ and https://docs.rs/objc2-avf-audio
  relevance: HIGH
  why: "Rust bindings for CATapDescription, AudioHardwareCreateProcessTap, aggregate devices, AVAudioEngine voice processing"

- url: https://developer.apple.com/videos/play/wwdc2023/10235
  relevance: MEDIUM
  why: "Voice-processing ducking control (enableAdvancedDucking, duckingLevel) on macOS 14+"

- url: https://v2.tauri.app/develop/sidecar/ and https://v2.tauri.app/distribute/macos-application-bundle/
  relevance: HIGH
  why: "externalBin naming, platform config merge (tauri.macos.conf.json), Info.plist merge, signingIdentity"
```

#### Code Context
```yaml
- file: src-tauri/src/lib.rs
  relevance: HIGH
  why: "Command registration, managed state, window-destroyed cleanup, macOS app menu (Quit item); exit handling is added here"

- file: src-tauri/src/term.rs
  relevance: HIGH
  why: "Prior art for a backend-managed child process with events to the frontend (term://data)"

- file: src-tauri/src/watch.rs
  relevance: MEDIUM
  why: "Vault watcher refreshes the transcript tab as the sidecar appends; skips dot-folders only"

- file: src/lib/backend.ts
  relevance: HIGH
  why: "call() dispatch (Tauri / dev bridge / mock), typed wrappers, `available` gating pattern (term.available)"

- file: src/lib/store.ts
  relevance: CRITICAL
  why: "setIgnored (.gitignore), setExcluded (.notey.json), currentVault(), openFile, splitRight, watcher reload of unmodified buffers, Settings (localStorage)"

- file: src/lib/tabs.ts
  relevance: HIGH
  why: "Groups and tabs model; needs an 'open path in a group to the right' helper"

- file: src/components/editor/EditorGroups.tsx and src/components/editor/MarkdownEditor.tsx
  relevance: HIGH
  why: "NoteView renders MarkdownEditor, which already accepts readOnly but is never passed it"

- file: src/App.tsx
  relevance: HIGH
  why: "StatusBar() and the title-row ViewSwitch where the Transcribe button goes"

- file: src/components/CommandPalette.tsx and src/components/SettingsDialog.tsx
  relevance: MEDIUM
  why: "Static COMMANDS array with `when`; SECTIONS array for the new Transcription settings section"

- file: src/lib/okf.ts
  relevance: MEDIUM
  why: "outsideBundle = isExcluded || isIgnored; validation skip predicate — held stable"

- file: src-tauri/tauri.conf.json, src-tauri/Cargo.toml, package.json
  relevance: HIGH
  why: "Bundle config (no externalBin yet), single-package crate (no workspace yet), build scripts"
```

#### External APIs (if applicable)
```yaml
- service: Hugging Face Hub (model download)
  doc: https://huggingface.co/{repo}/resolve/{revision}/{filename}
  relevance: HIGH
  why: "Anonymous HTTPS download of the pinned GGUF files; sha256 from the catalog entry verifies them"

- service: macOS Core Audio / AVFAudio / TCC
  doc: see Documentation Context
  relevance: CRITICAL
  why: "Capture of microphone (with voice processing) and system audio (process tap)"
```

### Implementation Boundaries

- **Must Preserve**: all existing Notey behaviour on every platform; OKF validation semantics; the `.gitignore` and `.notey.json` formats; tab serialization of existing tabs; the dev browser mode (`npm run dev`) must keep working with the feature hidden.
- **Can Modify**: `lib.rs` (exit handling, new module, new state); `tabs.ts` (open-to-side helper); `NoteView` (pass read-only); `App.tsx` title row; command palette and settings sections; `tauri.conf.json` / new `tauri.macos.conf.json`; `src-tauri/Cargo.toml` (becomes a workspace root).
- **Must Not Touch**: the CLI/MCP server (`cli/`), git and conflict handling, OKF index/log automation (except that `transcripts/` is excluded through the existing mechanism).

### External Interfaces

#### System Context Diagram

```mermaid
graph TB
    User[Consultant] --> Notey[Notey app]
    Notey -->|spawn, JSON lines| Recorder[notey-recorder sidecar]
    Recorder -->|mic + voice processing| AVF[AVAudioEngine]
    Recorder -->|process tap| CA[Core Audio]
    Recorder -->|HTTPS download| HF[Hugging Face]
    Recorder -->|append lines| Vault[(Vault: transcripts/*.md)]
    Recorder -->|spool WAV, session.json| AppData[(App data: transcription/)]
    Vault -->|file watcher| Notey
    Agent[External agent via CLI/MCP] -->|reads| Vault
```

#### Interface Specifications

```yaml
inbound:
  - name: "Notey UI"
    type: in-process
    format: Tauri commands + events
    authentication: none (local app)
    data_flow: "Start/stop transcription, status, model state, recovery decisions"

outbound:
  - name: "Hugging Face model download"
    type: HTTPS
    format: binary GGUF
    authentication: none (public repos)
    data_flow: "Model weights; sha256-verified"
    criticality: HIGH (first use only)

data:
  - name: "Transcript files"
    type: Markdown with YAML frontmatter in the vault
    data_flow: "Sidecar appends lines; Notey watches; agents read"
  - name: "Session spool"
    type: WAV (16 kHz mono f32→i16) + JSON in the app-data directory
    data_flow: "Crash safety net; deleted after the session ends"
  - name: "Model store"
    type: GGUF files in the app-data directory
    data_flow: "Downloaded once, memory-mapped by the engine"
```

### Cross-Component Boundaries (if applicable)

- **API Contracts**: the sidecar protocol (JSON lines) is internal; Notey and the sidecar are always built and shipped together, so it carries a single `protocol` version number checked at handshake, no compatibility guarantees across versions.
- **Team Ownership**: single developer.
- **Shared Resources**: the transcript file (sidecar writes, Notey reads; the tab is read-only while the session runs); the app-data `transcription/` directory (sidecar owns sessions and models; Notey only lists sessions for recovery and deletes them on discard via the sidecar).
- **Breaking Change Policy**: protocol version mismatch → Notey refuses to start and shows "reinstall" error.

### Project Commands

```bash
Install: npm install
Dev:     npm run tauri dev        # desktop app (beforeDevCommand: npm run dev)
Test:    npm test && (cd src-tauri && cargo test --workspace)   # on macOS run `npm run build:recorder` once first: tauri-build needs the externalBin for any cargo build of the notey crate
Lint:    (none configured; tsc runs in npm run build)
Build:   npm run tauri build      # beforeBuildCommand: npm run build
New:     npm run build:recorder   # NEW: node script; if process.platform === 'darwin' && process.arch === 'arm64': cargo build -p notey-recorder --profile release-recorder (panic = "unwind"; output in target/release-recorder/) and copy to src-tauri/binaries/notey-recorder-aarch64-apple-darwin; otherwise exits 0 without building
Prereq:  CMake + a C++ toolchain on every platform (transcribe-cpp builds ggml for `cargo test --workspace` too; Xcode CLT on macOS, build-essential on Linux)
```

## Solution Strategy

- **Architecture Pattern:** host app + supervised sidecar process. Inside the sidecar a pipeline: two audio sources → spool → pause chunker (VAD) → single engine queue → ordered transcript writer.
- **Integration Approach:** Notey's Rust backend gains a `transcription` module that spawns and supervises the sidecar (like `term.rs` supervises PTYs) and broadcasts its events to all windows. The frontend prepares the vault (folder, `.gitignore`, bundle exclusion, file name) with existing store functions, then asks the backend to start. The sidecar writes the transcript file directly; Notey's existing watcher refreshes the tab.
- **Justification:** an engine abort (ggml asserts, `panic = "abort"`) or a capture hang cannot take down the editor; the 2.35 GB model is only resident while transcribing; capture can be replaced by a Swift helper without touching the rest (ADR-1). The pipeline core is platform-independent, so chunking, ordering, writing and recovery are testable on Linux.
- **Key Decisions:** ADR-1 … ADR-7 below.

## Building Block View

### Components

```mermaid
graph LR
    subgraph Notey frontend
      UI[Transcription UI<br/>button, transcription bar, palette, settings, recovery toast]
      Prep[Transcript preparation<br/>folder, gitignore, exclusion, file name]
    end
    subgraph Notey backend
      Sup[Transcription supervisor]
    end
    subgraph notey-recorder sidecar
      Ctl[Session controller]
      Src[Audio sources<br/>mic, system]
      Spool[Spool]
      Chunk[Chunker + VAD]
      Eng[Speech engine]
      Wr[Transcript writer]
      Mdl[Model store]
    end
    UI --> Prep --> Sup
    UI --> Sup
    Sup <-->|protocol| Ctl
    Ctl --> Src --> Spool --> Chunk --> Eng --> Wr
    Ctl --> Mdl --> Eng
```

| Component | Responsibility (one each) |
|---|---|
| Transcription UI | Entry points (title-row button, ⌘K, Settings), the in-note transcription bar (timer, levels, phase, notices, stop), quit dialog, recovery toast; window chrome never changes; all strings say "transcription" |
| Transcript preparation | Choose vault and file name, create `transcripts/`, add `.gitignore` entry and bundle exclusion, open the transcript to the side read-only |
| Transcription supervisor | Spawn/stop the sidecar, enforce one session per app, forward events to all windows, intercept app exit, detect sidecar death, list leftover sessions at launch |
| Session controller | Own the session lifecycle and session.json; auto-stop on 15 min silence; sleep detection; drive recovery |
| Audio sources | Deliver 16 kHz mono frames per stream: mic (AVAudioEngine, voice processing, ducking minimised) and system (process tap excluding Notey and the sidecar); reconnect on device change |
| Spool | Append frames to a per-stream WAV and track the transcribed-up-to offset; delete on finish/discard |
| Chunker + VAD | Cut each stream at pauses into 5–20 s chunks with Silero VAD |
| Speech engine | Load the model (Metal), transcribe chunks one at a time from a single queue, return text + detected language |
| Transcript writer | Order chunks across streams by start time, drop empty results, append lines, maintain frontmatter, recreate a deleted file |
| Model store | Know the two catalog entries, report presence, download with progress and sha256 verification, one writer per model across processes (flock on `<file>.lock`; a second writer waits and reports the `.part`'s growth), delete when not locked |

### Seams

| Seam | Module | Interface (what a caller must know) | Existing / New | In / Out of change | Test seam |
|------|--------|-------------------------------------|----------------|--------------------|-----------|
| S1 | Sidecar protocol (Transcription supervisor ↔ Session controller) | JSON lines; sidecar sends `hello` first; commands `start`, `stop`, `discard`, `recover`, `status`, `retry`; events per Interface Specifications; invariant: one session per sidecar process; error mode: process exit without `finished` ⇒ session interrupted (except a reported `SESSION_FAILED`, see Error Handling) | New | In | Yes |
| S2 | Audio source | `frames()` stream of `(stream: Me\|Them, t0_samples, Vec<f32>)` at 16 kHz mono, plus `level` and `device_changed` notifications; errors: `PermissionDenied` (mic), `Unavailable` | New | In | Yes (fake: WAV-file source) |
| S3 | Speech engine | `transcribe(chunk: &[f32]) -> Result<{text, language}>`; one call at a time; `load(model_path)` may take up to 180 s on first Metal use | New | In | Yes (fake: scripted engine) |
| S4 | Transcription backend API (`backend.ts` wrapper + Tauri commands) | `transcription.available`, `start`, `stop`, `status`, `models`, `pendingSessions`, `recover`, `discard`, `retryDownload`, event subscription; gated to macOS ARM in Tauri | New | In | No (thin) |
| S5 | Store vault helpers (`setIgnored`, `setExcluded`, `currentVault`, `openFile`) | As today | Existing | In — reused, unchanged | No |
| S6 | Tabs model | New `openToSide(path)`; read-only derived from store state (`transcription.transcriptPath === tab.path`), not stored on the tab | Existing | In | Yes (tabs.test.ts) |
| S7 | Vault watcher, OKF validation, git panel | As today | Existing | Out — held stable | — |

Seam S2 is the one that varies (real mic/tap vs. WAV fake vs. a possible Swift helper); S3 varies between Cohere 2, Nano and the test fake. S1 isolates the editor from crashes.

### Directory Map

**Component**: notey-recorder (new crate, member of a Cargo workspace rooted at `src-tauri/`)
```
.
├── src-tauri/
│   ├── Cargo.toml                 # MODIFY: add [workspace] members = [".", "recorder", "recorder-protocol"]; depend on notey-recorder-protocol
│   ├── Info.plist                 # NEW: NSMicrophoneUsageDescription, NSAudioCaptureUsageDescription
│   ├── Entitlements.plist         # NEW: hardened-runtime entitlement com.apple.security.device.audio-input
│   ├── tauri.macos.conf.json      # NEW: bundle.externalBin, signingIdentity (ADR-6); no minimumSystemVersion
│   ├── binaries/                  # NEW (gitignored): notey-recorder-aarch64-apple-darwin
│   ├── resources/                 # NEW: silero-vad-v6.2-F32.gguf (≈1.2 MB, MIT, copied from Handy src-tauri/resources/models/); listed in tauri.macos.conf.json bundle.resources; the backend resolves it via app.path().resource_dir() and passes it as vadPath
│   ├── recorder-protocol/         # NEW crate: protocol command/event types only (serde); used by both Notey's backend and the sidecar
│   │   └── src/spool.rs           # NEW: session listing shared with the backend (feature `spool`)
│   └── recorder/
│       ├── Cargo.toml             # NEW
│       └── src/
│           ├── main.rs            # NEW: stdout/stderr setup, protocol loop, CLI subcommand `models`
│           ├── session.rs         # NEW: Session controller, session.json, auto-stop, sleep detection
│           ├── source/            # NEW: AudioSource trait; mic.rs + system.rs (cfg macOS); wav.rs (fake/recovery); zeros.rs + zero_watch.rs (silent system-audio detection)
│           ├── spool.rs           # NEW
│           ├── chunker.rs, vad.rs # NEW: ported from Handy (MIT notice), retuned
│           ├── engine.rs          # NEW: SpeechEngine trait + transcribe-cpp impl
│           ├── writer.rs          # NEW
│           └── models.rs          # NEW: catalog of the two models, download, verify
```

**Component**: Notey backend
```
src-tauri/src/
├── lib.rs                         # MODIFY: mod transcription; manage state; commands; RunEvent::ExitRequested; window-destroyed unaffected
├── transcription.rs               # NEW (compiles everywhere; gated at runtime: available only on macOS+aarch64 with the sidecar, or debug + NOTEY_RECORDER_PATH)
└── transcription/                 # NEW: supervisor.rs (sidecar supervisor), log.rs (transcription.log), pending.rs (pending-session listing), tests.rs
```

**Component**: Notey frontend
```
src/
├── lib/backend.ts                 # MODIFY: `transcription` wrapper with `available`
├── lib/transcription.ts           # NEW: pure helpers (file naming, uniqueness, frontmatter reading), zustand slice or store section
├── lib/transcription.test.ts      # NEW (+ transcription.store.test.ts, transcription.settings.test.ts)
├── lib/transcriptionStrings.ts    # NEW: all UI strings of the feature
├── lib/store.ts                   # MODIFY: transcription state, prepare + start/stop actions, settings keys
├── lib/tabs.ts (+ tabs.test.ts)   # MODIFY: openToSide
├── components/editor/EditorGroups.tsx  # MODIFY: pass readOnly to MarkdownEditor
├── components/editor/TranscriptionBar.tsx # NEW: slim bar at the top of the editor of the source note and the transcript (timer, levels, phase, notices, stop)
├── components/TranscriptionRecovery.tsx # NEW: launch-time recovery toast (Finish / Discard)
├── components/confirmDiscard.ts   # NEW: discard confirmation
├── App.tsx                        # MODIFY: neutral Transcribe button in title row (no state change)
├── components/CommandPalette.tsx  # MODIFY: Start/Stop transcription commands
└── components/SettingsDialog.tsx  # MODIFY: Transcription section
package.json                       # MODIFY: build:recorder script, wired into beforeDevCommand/beforeBuildCommand on macOS
scripts/build-recorder.mjs         # NEW: builds the sidecar (profile release-recorder) into src-tauri/binaries
scripts/setup-signing-certificate.sh # NEW: wizard creating the "Notey Local" certificate (ADR-6)
```

### MECE Check: Components
- [x] Each component has a single, distinct responsibility (no overlap)
- [x] Every PRD requirement maps to exactly one component (no gaps, no ambiguity) — see traceability below
- [x] No two components own the same domain logic

Traceability (PRD feature → owner): F1 start/stop → Transcription UI (+ supervisor for one-per-app); F2 streams → Audio sources; F3 live text → Chunker + Speech engine (latency), Transcript writer (empty lines); F4 file → Transcript preparation (name, folder, ignore, exclusion) and Transcript writer (frontmatter, status); F5 live view → Transcript preparation (open to side) + Tabs model (read-only); F6 model → Model store; F7 permissions → Audio sources (detect) + Transcription UI (notices); F8 auto-stop/sleep → Session controller, quit → Transcription supervisor, reload → supervisor (state survives webview); F9 recovery/deletion → Spool (delete) + Session controller (recover) + supervisor (list at launch). Should: levels → Audio sources; recreate file → Transcript writer.

### Interface Specifications

#### Interface Documentation References

```yaml
interfaces:
  - name: "Sidecar protocol"
    doc: this document, Internal API Changes
    relevance: CRITICAL
    why: "Only contract between Notey and notey-recorder"
  - name: "transcribe-cpp Rust API v0.6.0"
    doc: https://github.com/handy-computer/transcribe.cpp
    relevance: HIGH
    sections: [Model::load_with, Session::run, RunOptions, Transcript, VadSession, Threading]
    why: "Engine and VAD"
```

#### Data Storage Changes

No database. Files:

```yaml
App data (Tauri app_data_dir, e.g. ~/Library/Application Support/io.github.mikeboe.notey/transcription/):
  models/<model-id>-Q8_0.gguf            # downloaded, sha256-verified; .part while downloading; .lock flock'ed by the one writer
  sessions/<session-id>/session.json     # see Session entity
  sessions/<session-id>/me.wav           # 16 kHz mono PCM16
  sessions/<session-id>/them.wav

Vault:
  transcripts/YYYY-MM-DD HHmm <title>.md
  .gitignore                             # + "/transcripts/" (via setIgnored)
  .notey.json                            # excluded += "transcripts" (via setExcluded)
```

#### Internal API Changes

**Tauri commands (frontend → Notey backend)**
```yaml
transcription_available: () -> bool                     # false unless macOS + aarch64 and sidecar present (debug builds: NOTEY_RECORDER_PATH)
# when the feature is off, every other command fails with UNAVAILABLE except `transcription_status` (returns null) and `transcription_pending_sessions` (returns []); errors are {code, detail?, transcriptPath?}; any command that runs blocking work can also fail with INTERNAL (the worker task panicked or was cancelled)
transcription_models: () -> [{id, name, bytes, downloaded: bool, download?: {received, total}, error?: {code, detail?}}]   # download: a Settings download runs; error: the last one failed (DOWNLOAD_FAILED, IO_FAILED, UNKNOWN_MODEL, INTERRUPTED); errors: MODELS_FAILED (30 s deadline), SPAWN_FAILED
transcription_model_download: (modelId) -> ()          # Settings: starts `notey-recorder download` in the backend (runs on when the dialog closes); a running download of that model is joined; errors: UNKNOWN_MODEL (not a plain id), SPAWN_FAILED
transcription_model_cancel: (modelId) -> ()            # closes the download's stdin (the sidecar cancels, `.part` kept for a resume; killed after 5 s if stuck); no download → no-op
transcription_model_delete: (modelId) -> ()            # `notey-recorder delete`; errors: MODEL_IN_USE (the running session's model), MODEL_BUSY (being downloaded, here or by another process), UNKNOWN_MODEL, DELETE_FAILED, IO_FAILED, SPAWN_FAILED
transcription_start:
  request: {transcriptPath: abs string, source?: string (relative from transcript), model: "cohere-transcribe-2.0"|"cohere-transcribe-2.0-nano", echoCancellation: bool}
  response: {sessionId}
  errors: ALREADY_RUNNING {transcriptPath}, UNAVAILABLE, PROTOCOL_MISMATCH, SPAWN_FAILED, START_FAILED (no `started` within 120 s), INTERRUPTED (sidecar died before `started`), any fatal sidecar code (e.g. MIC_DENIED, INVALID_TRANSCRIPT_PATH), QUITTING (Notey waits for a session to finish before quitting: *Stop & finish*)
transcription_stop: () -> ()                            # resolves once `stop` is written (no ack in the protocol); completion is signalled by `finished` or `error`; no session → no-op
transcription_status: () -> null | {sessionId, transcriptPath, startedAt, phase: "starting"|"downloading"|"transcribing"|"finishing", backlogSeconds, streams: {me: bool, them: bool}, model}
transcription_pending_sessions: () -> [{sessionId, transcriptPath: string|null, startedAt: string|null, untranscribedSeconds, discardOnly: bool, audioBytes?}]   # recoverable first, then discard-only (unreadable session.json) by id; running session excluded; one shared implementation with the sidecar (notey-recorder-protocol, feature `spool`)
transcription_recover: (sessionId) -> ()                 # errors: RECOVER_FAILED (incl. discard-only), SESSION_BUSY, ALREADY_RUNNING, plus every start error (recover shares the launch path: SPAWN_FAILED, PROTOCOL_MISMATCH, START_FAILED, INTERRUPTED, fatal sidecar codes, QUITTING)
transcription_discard: (sessionId) -> ()                 # errors: DISCARD_FAILED, SESSION_BUSY, SPAWN_FAILED, PROTOCOL_MISMATCH
transcription_confirm_quit: (choice: "stop_and_finish"|"cancel") -> ()
transcription_retry_download: () -> ()                  # resolves once `retry` is written (no ack); errors: NO_SESSION; a sidecar NOTHING_TO_RETRY is only logged — the bar's Retry button is shown only after DOWNLOAD_FAILED
```

**Events (Notey backend → all windows, `app.emit`)**
```yaml
transcription://state     {status as above | null}
transcription://level     {me: 0..1, them: 0..1}          # ≤ 10 Hz
transcription://notice    {code: "MIC_DENIED"|"SYSTEM_AUDIO_SILENT"|"SYSTEM_AUDIO_UNAVAILABLE"|"DOWNLOAD_FAILED"|"AUTO_STOPPED"|"SLEEP_STOPPED"|"ENGINE_FAILED"|"INTERRUPTED"|"WRITE_FAILED"|"CAPTURE_FAILED", detail?, sessionId?}   # sessionId always set for INTERRUPTED, WRITE_FAILED, CAPTURE_FAILED (the last two are non-fatal sidecar errors forwarded as notices)
transcription://download  {modelId, received, total}
transcription://quit-requested {}                          # frontend shows the Stop & finish / Cancel dialog
transcription://finished  {sessionId, transcriptPath, status: "done"|"recovered"}
transcription://error     {code, detail?, sessionId, transcriptPath}   # fatal sidecar error after `started` (e.g. SESSION_FAILED); state cleared, no INTERRUPTED
transcription://discarded {sessionId}                                # after a successful transcription_discard; every window drops that session's ended bar and recovery offer
transcription://model     {id, downloaded, download?: {received, total}, error?: {code, detail?}}   # a model's full state after a Settings download's progress (≤ 4 Hz), its end, a failure, or a delete; merged into the listing
```

The event payloads and the `transcription_start` / `transcription_status` / `transcription_confirm_quit` shapes are pinned by the golden fixture `src-tauri/src/transcription/fixtures/wire.json` (checked by `wire_tests.rs` against the backend's serialization; the frontend reads the same file). Changing a key means regenerating it on purpose and updating both sides.

**Sidecar protocol (Notey backend ↔ notey-recorder, JSON lines)**
```yaml
transport: commands on the sidecar's stdin; events on a dedicated protocol fd (stdout duplicated at startup, then fd 1 redirected to stderr so native ggml output cannot corrupt the protocol); stderr → Notey log
handshake: sidecar emits {"event":"hello","protocol":1,"version":"x.y.z"} first; mismatch ⇒ Notey kills it
commands:
  start:   {sessionId, transcriptPath, source?, startedAt, model, modelsDir, sessionsDir, vadPath, echoCancellation, excludePids: [notey pid]}
  stop:    {}
  recover: {sessionId, sessionsDir, modelsDir, vadPath}
  discard: {sessionId, sessionsDir}
  status:  {}
  retry:   {}                     # retry a failed model download
events:
  started, phase {phase, backlogSeconds}, level {me, them}, download {received,total}, line {stream, t0, text, lang}, notice {code, detail}, finished {status}, error {code, detail}
  # phase is re-sent at most every 5 s when backlogSeconds moved by ≥ 1 s; `status` answers with the current phase event
  # backlogSeconds = max over streams of (chunked − transcribed) audio, the same audio-not-yet-in-the-transcript measure as untranscribedSeconds of pending sessions (live it counts only chunked audio, so it can be lower by up to one chunk, ≤ 20 s)
lifecycle: one session per process; the sidecar exits after `finished` (0) or `discard` (0); a session dir is held by an exclusive flock (`.lock`) while a process works on it; deletion order is WAVs, tmp, `session.json`, then `.lock`, so no second process can open a session that is being removed
fatal errors (error event, then exit 1): INVALID_TRANSCRIPT_PATH (not absolute / parent not `transcripts/`), INVALID_START, UNKNOWN_MODEL, CAPTURE_UNAVAILABLE, MIC_DENIED, START_FAILED, RECOVER_FAILED, SESSION_BUSY (another process holds the session), SPAWN_FAILED, DISCARD_FAILED, SESSION_FAILED (engine never became available: stdin EOF during a download, or stop after DOWNLOAD_FAILED; session kept for recovery)
non-fatal errors (process keeps running): INVALID_COMMAND, ALREADY_RUNNING, NO_SESSION, NOTHING_TO_RETRY, and session-level VAD_FAILED, SOURCE_FAILED, SPOOL_FAILED, WRITE_FAILED, CAPTURE_FAILED, CLEANUP_FAILED — SOURCE_FAILED of the *Them* stream of a live two-stream session comes with `notice SYSTEM_AUDIO_UNAVAILABLE` (user decision 2026-12-13); the error itself stays log-only
stdin EOF (Notey gone): stop the session; a running model download is cancelled
cli: `notey-recorder models --dir <modelsDir>` prints the model list JSON and exits (used by transcription_models)
cli: `notey-recorder download --dir <modelsDir> --model <id>` prints ModelEvent lines — progress {received, total} (also while waiting for another writer's lock), then done | cancelled | failed {code: UNKNOWN_MODEL|DOWNLOAD_FAILED|IO_FAILED, detail}; closing stdin cancels (`.part` kept); exit 0 done/cancelled, 1 failed. SIGTERM/SIGKILL are safe too (append-only `.part`, the kernel drops the lock)
cli: `notey-recorder delete --dir <modelsDir> --model <id>` removes the model file and its `.part`; prints done, or failed {code: MODEL_BUSY (lock held)|UNKNOWN_MODEL|IO_FAILED}
```

#### Application Data Models

```pseudocode
ENTITY: Session (NEW, sidecar, session.json)
  FIELDS:
    id: string (UUID)
    transcriptPath: abs path
    source?: string (relative link written to frontmatter)
    startedAt: RFC3339 with offset
    model: model id
    echoCancellation: bool
    streams: {me: {transcribedSamples: u64}, them: {transcribedSamples: u64, present: bool}}
    state: "running" | "finishing"
  BEHAVIORS:
    checkpoint(): rewrites session.json atomically after each written line
    recover(): resumes chunking each WAV from transcribedSamples

ENTITY: Chunk (NEW, in memory)
  FIELDS: stream: Me|Them; t0: wall-clock time of first sample; samples: Vec<f32> (16 kHz)
  QUEUED: while it waits for the engine a chunk keeps only its span (t0, length) in the stream's spool WAV, flushed before the chunk is queued; its samples are read back when it goes to the engine (held in memory only if the spool failed). A read-back that fails is handled like an engine failure: the chunk stays queued, transcription stops, `notice ENGINE_FAILED` (detail names the unreadable audio), and the session ends with `error SESSION_FAILED`, kept for recovery or discard

ENTITY: TranscriptLine (NEW)
  FIELDS: stream; t0; text
  RENDER: "**[hh:mm:ss] Me:** text" | "**[hh:mm:ss] Them:** text" (local time)

ENTITY: TranscriptFile (NEW, vault)
  FRONTMATTER: type ("Meeting Note"), title (file name without .md), source? (relative link), started, ended?, model, transcription: transcribing|done|recovered (not `status`: OKF reserves it)
  BODY: one TranscriptLine per paragraph (blank line between lines)

ENTITY: ModelEntry (NEW, compiled-in catalog)
  cohere-transcribe-2.0:      repo handy-computer/cohere-transcribe-2.0-gguf,      rev c5ee570b152bafdede71a08da15a10526d889209, file cohere-transcribe-2.0-Q8_0.gguf,      2,352,361,856 B, sha256 5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca
  cohere-transcribe-2.0-nano: repo handy-computer/cohere-transcribe-2.0-nano-gguf, rev e964315c3683c5c767418452ccce0819f455ac11, file cohere-transcribe-2.0-nano-Q8_0.gguf,   527,797,280 B, sha256 2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89

ENTITY: Settings (MODIFIED, frontend localStorage)
  + transcriptionModel: "cohere-transcribe-2.0" (default) | "cohere-transcribe-2.0-nano"
  + transcriptionEchoCancellation: bool (default true)
  Settings → Transcription also lists the models with their backend state (not stored in Settings):
  one row each (name, size, state) and one action button that stays the same element (focus kept):
  Download → progress bar (MB of total, %) + Cancel → Delete (disabled for the running session's model;
  asks first: "Delete <model>?", size named, Cancel focused, focus back on the row's button (set explicitly: the dialog has no trigger); the text stays through the close animation);
  a failed download shows its error in plain words with Retry; a session downloading the model shows
  its progress without a button. The list lives in the store (`transcription.models`), loaded from
  `transcription_models` and kept live by `transcription://model`.
```

#### Integration Points

```yaml
- from: Notey frontend
  to: Notey backend
    - protocol: Tauri invoke + events
    - endpoints: transcription_* commands, transcription://* events
    - data_flow: "Start/stop, status, levels, notices, recovery"

- from: Notey backend
  to: notey-recorder
    - protocol: child process, JSON lines (stdin / protocol fd)
    - data_flow: "Session commands and events"

- from: notey-recorder
  to: Vault
    - protocol: file append (open-append-close per line, fsync not required)
    - data_flow: "Transcript lines and frontmatter updates; Notey's watcher reloads the read-only tab"

Hugging_Face:
  - integration: "GET https://huggingface.co/{repo}/resolve/{rev}/{file} with Range resume into .part, sha256 verify, rename"
  - critical_data: [model weights]
```

### MECE Check: Interfaces & Data Models
- [x] No two interfaces serve the same consumer-to-provider path (no overlap)
- [x] All component-to-component and component-to-external communication paths are documented (no gaps)
- [x] Each data entity owns a distinct slice of the domain (no duplicate business data across entities)
- [x] All data referenced in interfaces and acceptance criteria is modeled in an entity

### Implementation Examples

#### Example: Ordering lines across two streams

**Why this example**: the writer must interleave two independently chunked streams by start time without waiting forever on a silent stream.

```rust
// Guidance, not prescriptive. Each stream reports a watermark: the time up to which
// all of its audio has been chunked (a chunk can no longer start before it).
// A finished chunk is written once every *other* stream's watermark has passed its t0.
fn flush(pending: &mut Vec<Done>, watermark: &HashMap<Stream, Time>, out: &mut Writer) {
    pending.sort_by_key(|d| d.t0);
    while let Some(d) = pending.first() {
        let safe = watermark.iter().all(|(s, w)| *s == d.stream || *w >= d.t0);
        if !safe { break; }
        let d = pending.remove(0);
        if !d.text.trim().is_empty() { out.append_line(d.stream, d.t0, &d.text)?; }
    }
}
```

Traced walkthrough: *Me* speaks 14:30:12–14:30:18, *Them* 14:30:15–14:30:40.
- 14:30:19: Me chunk [12–18] closes (pause) and is transcribed. Them's watermark is 14:30:15 (its speech started at 15 and is still open) ⇒ 15 ≥ 12 ⇒ write "Me 14:30:12".
- 14:30:35: Them hits the 20 s maximum ⇒ chunk [15–35] closes; Me's watermark is 14:30:35 (silence is chunked up to now) ⇒ write "Them 14:30:15".
- A silent stream advances its watermark with the clock (VAD sees no speech), so it never blocks; a stream that is absent (system audio unavailable) is removed from the watermark map.

#### Example: Chunker retuning

**Why this example**: Handy's chunker targets 30 s with a 5 s lookahead (≈45 s until the first output), far from the PRD's "within 10 s after a pause".

```
Constant          Handy → here    Meaning
TARGET_SECONDS    30 → 12 s       preferred chunk length: among candidate pauses, the cut closest to 12 s wins
MIN_CHUNK         5 s (same)      a chunk is never cut shorter than 5 s of audio …
MAX_CHUNK         40 → 20 s       … and never longer: at 20 s of continuous speech it is cut at the quietest frame
LOOKAHEAD         5 → 0.8 s       how long the chunker waits after a pause before the cut is final

Rules, in plain words:
1. Once a chunk holds ≥ 5 s of audio, a pause of ≥ 0.8 s closes it.
2. A pause before 5 s does not close it; the next speech is appended to the same chunk.
3. Exception to rule 2: if the stream then stays silent for 2 s, the short chunk is closed anyway, so a short remark ("Ja, passt.") is not held back until someone speaks again.
4. Chunks without any VAD speech frames are dropped before reaching the engine.
```

#### Test Examples as Interface Documentation

```rust
// Pipeline test through seams S2 and S3 (runs on Linux).
#[test]
fn interleaves_me_and_them_by_start_time() {
    let me = WavSource::new("fixtures/me_12s_pause_30s.wav", Stream::Me);
    let them = WavSource::new("fixtures/them_15s_to_40s.wav", Stream::Them);
    let engine = ScriptedEngine::new(["Hallo zusammen", "Quick update from our side"]);
    let dir = tempdir();
    run_session(vec![me, them], engine, dir.path().join("t.md"), Clock::fixed("2026-12-12T14:30:00+01:00"));
    assert_eq!(body(dir.path().join("t.md")), "**[14:30:12] Me:** Hallo zusammen\n\n**[14:30:15] Them:** Quick update from our side\n");
}
```

## Runtime View

### Primary Flow

#### Primary Flow: Transcribe a meeting from a note
1. User clicks *Transcribe* (title row) with `meetings/weekly.md` open.
2. Frontend (Transcript preparation): vault = vault of the note (these vault changes are idempotent and stay even if the start then fails, e.g. with MIC_DENIED; only the transcript file is created by the sidecar after a successful start); ensure `transcripts/`; `setIgnored(transcripts)`, `setExcluded(+transcripts)` if missing; name `2026-12-12 1430 Weekly.md`, made unique with ` 2`, ` 3` …; source link `../meetings/weekly.md`.
3. Frontend calls `transcription_start`; backend spawns the sidecar, checks `hello`, sends `start`.
4. Sidecar: writes session.json, creates the transcript with frontmatter (`transcription: transcribing`), opens sources, emits `started`; starts model load (or download) in parallel.
5. Frontend opens the transcript to the side (read-only, derived) and shows the transcription bar in the source note's and the transcript's editor.
6. Loop: frames → spool → chunker → engine queue → writer → `line` event + file append → watcher → tab refresh.
7. Stop: sidecar closes sources, flushes chunker, drains the queue, writes `ended` + `transcription: done`, deletes the session directory, emits `finished`, exits.

```mermaid
sequenceDiagram
    actor User
    participant UI as Notey UI
    participant Sup as Supervisor (backend)
    participant Rec as notey-recorder
    participant Vault
    User->>UI: Transcribe
    UI->>Vault: transcripts/, .gitignore, .notey.json
    UI->>Sup: transcription_start
    Sup-->>UI: transcription://state (starting, at reservation)
    Sup->>Rec: spawn, hello, start
    Rec->>Vault: create transcript (status transcribing)
    Rec-->>Sup: started
    Sup-->>UI: transcription://state
    UI->>UI: open transcript to the side (read-only)
    loop each chunk
      Rec->>Vault: append line
      Vault-->>UI: watcher reload
    end
    User->>UI: Stop
    UI->>Sup: transcription_stop
    Sup->>Rec: stop
    Rec->>Vault: status done, ended
    Rec-->>Sup: finished, exit
    Sup-->>UI: transcription://finished
```

### Error Handling

- **Mic permission denied** (AVAudioEngine start fails / authorization status denied): sidecar emits `error MIC_DENIED` before `started`, deletes the session, exits; UI shows how to grant it (System Settings → Privacy & Security → Microphone). The transcript file is not created.
- **System audio silent**: macOS delivers zeros instead of an error when the permission is missing. If the *Them* stream has delivered only exact-zero samples for 60 s while *Me* has detected speech, the system source is rebuilt once (tap + aggregate); if it is still exact zeros for another 60 s with *Me* speech, emit `notice SYSTEM_AUDIO_SILENT` once per session (a failed rebuild ends *Them* with `SOURCE_FAILED` instead; detection is off in recovery and single-stream sessions): "No system audio received — if others are speaking, allow Notey under Screen & System Audio Recording". Transcription continues with *Me*.
- **Model missing**: phase `downloading`; capture and spooling continue; the backlog is transcribed after verification. Download failure (network, sha mismatch): the sidecar retries 3× with backoff, then emits `notice DOWNLOAD_FAILED` and waits; the transcription bar offers *Retry* (→ `transcription_retry_download` → sidecar `retry`) and *Stop*. Captured audio is kept either way. *Stop* while the download is still running keeps downloading and finishes after the backlog is transcribed; *Stop* after DOWNLOAD_FAILED ends with `error SESSION_FAILED` and the session stays recoverable. A download makes at most two full passes (a hash mismatch from byte 0 is final); retries reset only when the partial file reaches a new maximum length. If Settings is downloading the same model, the session's sidecar waits for that download's lock (phase `downloading`, the other writer's progress) and then uses the model; no second download.
- **Settings download failure**: the same retries in `notey-recorder download`; then the model's row shows the failure in plain words (`DOWNLOAD_FAILED`: check the connection; `IO_FAILED`: check free disk space; anything else: try again, details in transcription.log) with *Retry*, which downloads again (resuming a kept `.part`). The technical detail goes to transcription.log only.
- **Engine failure** (load error, run error): one reload attempt; then `notice ENGINE_FAILED`; capture continues so the session is recoverable later. For a run error the engine owns this rule (a failing chunk runs twice with one reload in between); the session controller never retries a chunk on top of it. For a load error the sidecar's model thread loads once more, then fails the session's engine gate; a load still running after 180 s fails the gate from the protocol loop's tick, so a `stop` during a hung load ends within that bound.
- **Sidecar dies** (exit without `finished`): supervisor emits `notice INTERRUPTED` with action *Finish transcription* (→ `transcription_recover`), clears the running state.
- **Session could not finish** (`error SESSION_FAILED`, exit 1 — stop after DOWNLOAD_FAILED, after ENGINE_FAILED, or a capture/write failure at finish): not shown as a crash; the bar says "Transcription ended before it could finish — audio kept" with *Finish transcription* (→ `transcription_recover`) and *Discard*; state cleared. The session stays in the pending list.
- **System audio unavailable** (the *Them* source fails, at start, e.g. the process tap cannot be created, or mid-session, e.g. a failed rebuild): the sidecar ends *Them* with `error SOURCE_FAILED` (log) and emits `notice SYSTEM_AUDIO_UNAVAILABLE` (bar, dismissible): "System audio can't be transcribed — only your microphone is used. If others are speaking, allow Notey under Screen & System Audio Recording". Transcription continues with *Me*; nothing is kept for later. A failing *Me* source keeps `SOURCE_FAILED` log-only. (User decision 2026-12-13.)
- **Device change**: mic: AVAudioEngineConfigurationChange → rebuild engine with voice processing; system: default-output change → rebuild tap + aggregate. Gap produces no line.
- **Transcript deleted/renamed**: writer recreates it at the original path with the original frontmatter before appending.
- **App quit while transcribing**: `RunEvent::ExitRequested` → `prevent_exit`, emit `quit-requested` to the focused window; *Stop & finish* → stop, wait for `finished` (timeout 120 s, then quit anyway leaving the session recoverable), then exit; *Cancel* → nothing.
- **Mac sleep**: see Complex Logic.
- **Second start**: `ALREADY_RUNNING` → UI points to the running transcript.

### Complex Logic (if applicable)

```
ALGORITHM: Auto-stop and sleep detection (Session controller, ticks every 5 s)
1. silence: if neither stream's VAD reported speech for 15 min → stop(reason=AUTO_STOPPED)
2. sleep: d = (mach_continuous_time − mach_absolute_time) delta since last tick;
   the two clocks diverge only while the Mac sleeps; if d > 2 s →
   keep audio delivered before the jump was observed (capture threads also check before every frame batch), drop audio after it, stop(reason=SLEEP_STOPPED)
3. stop(reason): same path as a user stop; emit notice reason
```

```
ALGORITHM: Recovery
1. At Notey launch the supervisor lists sessions/*/session.json (no sidecar needed).
2. UI toast: "An interrupted transcription was found: <transcript>. Finish transcription / Discard". The same toast (in the launch window only) also offers a session that ended during this run with audio kept (interrupted/failed) when its transcript is not open, titled by how it ended.
3. Finish: spawn sidecar with `recover` → WAV sources from transcribedSamples → same pipeline → status recovered → delete session.
4. Discard (after confirm): sidecar `discard` deletes the session dir; transcript untouched.
```

## Deployment View

### Single Application Deployment
- **Environment**: user's Mac (Apple Silicon; transcription needs macOS 14.4+, the app runs on older macOS without it), local builds only.
- **Configuration**: `tauri.macos.conf.json` adds `bundle.externalBin: ["binaries/notey-recorder"]`, `bundle.macOS.signingIdentity` (ADR-6), resources (Silero VAD gguf). `src-tauri/Info.plist` adds the two usage strings. Settings live in localStorage (model, echo cancellation). No `minimumSystemVersion`: only the sidecar targets macOS 14.4 (`MACOSX_DEPLOYMENT_TARGET` in `scripts/build-recorder.mjs`); before 14.4 (`sw_vers -productVersion`) `transcription_available` is false.
- **Dependencies**: Xcode Command Line Tools + CMake (transcribe-cpp builds ggml with Metal); Hugging Face reachable on first use.
- **Performance**: model resident only during a session (~2.4 GB mapped for Cohere 2, ~0.5 GB for Nano); first Metal use compiles shaders (~15 s) — overlapped with capture start.

### Multi-Component Coordination (if applicable)
- **Deployment Order**: `build:recorder` runs before the Tauri build/dev (externalBin must exist).
- **Version Dependencies**: protocol version handshake; both built from the same commit.
- **Feature Flags**: compile-time `cfg(all(target_os = "macos", target_arch = "aarch64"))`; runtime `transcription_available`.
- **Rollback Strategy**: none needed (local app); the feature is additive.
- **Data Migration Sequencing**: none.

## Cross-Cutting Concepts

### Pattern Documentation

```yaml
- pattern: backend-supervised child process with events (src-tauri/src/term.rs)
  relevance: HIGH
  why: "Same shape as the PTY supervisor: spawn, reader thread, emit events, cleanup"
- pattern: feature gating via `available` in backend.ts (term.available)
  relevance: HIGH
  why: "Hide the feature in browser dev mode and on other platforms"
- pattern: vault config via setIgnored / setExcluded (store.ts)
  relevance: HIGH
  why: "Reuse for transcripts/ instead of new config code"
- pattern: sidecar engine isolation (Handy engine_supervisor)
  relevance: MEDIUM
  why: "fd juggling, _exit on shutdown, GGML_METAL_NO_RESIDENCY"
```

### User Interface & UX (if applicable)

**Information Architecture:**
- Entry points: title-row *Transcribe* button (next to the view switch; neutral icon, identical look whether or not a session runs — clicking it while running opens or focuses the running transcript instead of starting a second one; if that transcript belongs to another window's vaults, the clicked note's bar says "A transcription is running in another window" and no window is focused; the button is disabled without an open note and is not enabled during a session, since D18 requires an unchanged look; ⌘K *Start transcription* with no note open in that case does nothing visible, as no toast appears while a session runs), ⌘K *Start transcription* / *Stop transcription* (shown via `when`), Settings → *Transcription*.
- **Discretion (D18):** no transcription state in the title row or status bar. State lives in the *transcription bar*, a slim strip rendered by NoteView above the editor content (UI only, never written to the file) of the source note and of the transcript. Without a source note, only the transcript shows it. Muted colours, no red, no animation.
- The transcript opens in the group to the right of the source note (the right neighbour if one exists; else a new group if under MAX_GROUPS; else the left neighbour — the transcript never hides the source note, and focus stays on the source).

**Design System:** existing shadcn/Base UI components (Button, Tooltip, AlertDialog for quit, notices inside the transcription bar while a session runs, sonner toasts only outside a session (launch recovery offer; failed start with no note open; failed recovery actions), Select + Switch in Settings); lucide icons (`AudioLines` for transcribe, `Square` for stop).

**Interaction Design:**
- State: `transcription` slice in the store fed by `transcription://state`; on webview reload the frontend calls `transcription_status` to rehydrate.
- After a session ends, the transcript's transcription bar stays visible in a finished state until dismissed (×) or the tab is closed: "Transcription finished", or the reason (`AUTO_STOPPED`, `SLEEP_STOPPED`) or, for `INTERRUPTED`, *Finish transcription* / *Discard*. The source note's bar disappears at the end — except that a finished state with a reason (`AUTO_STOPPED`, `SLEEP_STOPPED`) moves to the source note's bar when the transcript is not open; kept audio (interrupted/failed) of a transcript that is not open goes to the recovery toast, shown by the launch window only (also for a session outside its vaults). With several windows, the same session may show as the toast in the launch window and as a bar in another window where its transcript is open; this overlap is accepted — Finish in either runs the session (both drop it), Discard in either sends `transcription://discarded` (both drop it). There is no finished toast. Toasts are used only when no session runs: the recovery offer at launch, a failed start with no note open (⌘K), and a failed recovery action.
- Feedback (transcription bar): small muted dot + "Transcribing 00:12:31" + two small level bars (Me/Them) + stop button; phase text "Downloading model 43 %" / "Finishing…"; notices with their actions (Retry, Stop) inline.
- Accessibility: buttons have labels ("Start transcription", "Stop transcription"); the transcription bar has `aria-live="polite"` for phase changes only.

```
┌─ title row (unchanged look while transcribing) ───────────┐
│ … [Edit|Split|Preview] [≋]  [terminal] [panel]             │  ← NEW neutral button
└───────────────────────────────────────────────────────────┘
┌─ weekly.md ─────────────────┬─ 2026-12-12 1430 Weekly.md ──┐
│ · Transcribing 00:12:31     │ · Transcribing 00:12:31      │  ← transcription bar
│   Me ▮▮▯ Them ▮▯▯   [Stop]  │   Me ▮▮▯ Them ▮▯▯   [Stop]   │    (UI only)
│─────────────────────────────│──────────────────────────────│
│ # Weekly                    │ **[14:30:12] Me:** Okay, …   │
│ - Agenda …                  │ **[14:30:19] Them:** Sure, … │
└─────────────────────────────┴──────────────────────────────┘
status bar: unchanged
```

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Starting: Transcribe
    Starting --> Transcribing: started
    Starting --> Idle: MIC_DENIED / SPAWN_FAILED
    Starting --> Idle: died with kept audio, Finish / Discard in the source note's bar
    Transcribing --> Finishing: Stop / auto-stop / sleep / quit-finish
    Finishing --> Idle: finished
    Transcribing --> Interrupted: sidecar died
    Transcribing --> Failed: SESSION_FAILED
    Failed --> Starting: Finish transcription
    Failed --> Idle: Discard
    Interrupted --> Starting: Finish transcription (recover)
    Interrupted --> Idle: Discard
```

### System-Wide Patterns
- Security: no secrets; anonymous HTTPS download with sha256 verification; audio confined to app data with user-only permissions (0700 dir); paths passed to the sidecar are absolute and produced by Notey.
- Error Handling: sidecar errors become `notice`/`error` events; during a session the transcription bar shows them with actions, outside a session sonner toasts are used.
- Performance: one engine, sequential queue; level events throttled to 10 Hz; file appends per line.
- i18n/L10n: UI is English like the rest of Notey; transcript labels "Me"/"Them".
- Logging/Auditing: the Notey backend appends the sidecar's stderr to `transcription.log` in Tauri's app log directory (`app.path().app_log_dir()`, e.g. ~/Library/Logs/io.github.mikeboe.notey/), truncated when it exceeds 5 MB; it includes per-line latency (`t_written − end of the chunk's audio`, i.e. including the VAD hangover; recovery lines are tagged `recovery` and excluded from the metric) for the PRD quality metric. No transcript text in logs.

### Multi-Component Patterns (if applicable)
- **Communication Patterns**: async events + request/response commands over JSON lines.
- **Data Consistency**: session.json checkpoint after each written line ⇒ recovery re-transcribes at most one chunk (may duplicate one line; accepted).
- **Shared Code**: protocol types live in a tiny `notey-recorder-protocol` crate (serde only) that both Notey's backend and the sidecar depend on, so Notey never links objc2 or transcribe-cpp.
- **Service Discovery**: sidecar path = directory of `current_exe()` + `notey-recorder`.
- **Circuit Breakers**: n/a.
- **Distributed Tracing**: sessionId in every log line.

## Architecture Decisions

- [x] ADR-1 Sidecar process `notey-recorder` in Rust for capture + transcription
  - Rationale: crash and memory isolation from the editor; one language; capture swappable for Swift
  - Trade-offs: process supervision, protocol, bundling
  - User confirmed: Yes (brainstorm, approach 1)

- [x] ADR-2 Two separate streams labelled Me/Them, ordered by start time; no diarization
  - Rationale: attribution for free; agent gets better input
  - Trade-offs: echo duplicates on speakers (mitigated by voice processing)
  - User confirmed: Yes (brainstorm)

- [x] ADR-3 Cohere Transcribe 2 (Q8_0) default, Nano alternative, via transcribe-cpp 0.6 with Metal
  - Rationale: best German/English WER among local models; language detection per chunk
  - Trade-offs: 2.35 GB download, ~15 s first Metal compile
  - User confirmed: Yes (Q3, model discussion)

- [x] ADR-4 Sidecar writes the transcript file directly; Notey refreshes via its watcher; tab read-only while running
  - Rationale: transcript keeps growing independent of the UI; reuses the watcher
  - Trade-offs: two writers must not overlap → read-only tab
  - User confirmed: Yes (D7, brainstorm design)

- [x] ADR-5 Transcripts in `transcripts/`, gitignored and excluded from the OKF bundle; audio only in app data and deleted after use; only the transcript links to the source
  - Rationale: privacy; clean validation; agent workflow
  - User confirmed: Yes (D1, D2, D5, D6, D16)

- [x] ADR-6 Code signing: sign local builds with a stable code-signing certificate set as `bundle.macOS.signingIdentity`; no notarization. Amended 2026-12-13 (user): the user's Developer ID Application certificate, by SHA-1; a self-signed "Notey Local" certificate (wizard) remains the option for others
  - Rationale: research shows TCC ties permissions to the signature; ad-hoc builds lose mic/system-audio permission on every rebuild, unsigned builds may not get a TCC identity at all. A self-signed identity costs nothing and keeps permissions across rebuilds. Under `tauri dev`, permissions go to the terminal/IDE instead
  - Trade-offs: one-time certificate setup, guided by a wizard script (created with the wizard skill during implementation); replaces "unsigned is fine" (D14)
  - User confirmed: Yes (2026-12-12)

- [x] ADR-7 New dependencies
  - Sidecar: `transcribe-cpp` 0.6 (feature `metal`; CPU on other platforms for tests), `objc2`, `objc2-core-audio`, `objc2-core-audio-types`, `objc2-avf-audio`, `objc2-foundation`, `block2`, `hound` (WAV), `rubato` (resample 48 kHz → 16 kHz), `reqwest` (blocking, rustls) + `sha2` (download), `serde`/`serde_json`, `uuid`, `chrono`, `anyhow`, `log`/`env_logger`, `libc` (fd duplication, `_exit`, flock, sleep clocks — already named by the plan). As built: `thiserror` instead of `anyhow`, no `uuid`/`env_logger` (ids from Notey, tiny stderr logger); reqwest's `rustls` feature brings the aws-lc-rs provider; `jiff` 0.2 instead of `chrono` (RUSTSEC-2026-0543, chrono unmaintained), version 0.2.38 as already in the lockfile. Silero VAD GGUF (≈1.2 MB, MIT) vendored as a resource.
  - Notey: the internal `notey-recorder-protocol` crate (spawns with `std::process`), plus direct `uuid` (v4 session ids), already in the lockfile through tauri-utils, so no new crate enters the build; `startedAt` with the local offset comes from the protocol crate's `time::OffsetTime` (feature `spool`, on `jiff` 0.2.38, already in the lockfile through serde_with), which also carries every RFC 3339 time of the sidecar (session.json, frontmatter, line times); `hound` as a dev-dependency (spool WAV fixtures in tests); frontend: none.
  - Rationale: objc2 crates cover every needed Apple API (verified on docs.rs); `cidre` is the alternative (used by Hyprnote) but is a large single-author crate
  - Trade-offs: objc2 tap APIs are less battle-tested than Swift; fallback is a Swift capture helper behind seam S2
  - User confirmed: Yes (2026-12-12)

## Quality Requirements

- Performance: a line appears ≤ 10 s after the pause that closes its chunk (p90) with Cohere 2 on an M-series Mac with Metal; engine real-time factor must stay < 0.5 so the backlog does not grow over a 60 min meeting; start → indicator visible ≤ 2 s; level updates ≥ 5 Hz.
- Usability: one click to start/stop; every failure has a notice with a next step; all strings say "transcription".
- Security: no audio outside the app-data session directory; session directories deleted within 5 s of `finished`/`discard`; model files sha256-verified.
- Reliability: after a crash at any point, recovery yields every chunk that reached the spool; at most one duplicated line; no transcript overwritten (unique names).

## Acceptance Criteria

**Main Flow Criteria: PRD F1, F4, F5 – start, file, live view**
- [ ] WHEN the user triggers *Transcribe* with a note open, THE SYSTEM SHALL create `transcripts/<YYYY-MM-DD HHmm> <title>.md` in that note's vault with frontmatter `source`, `started`, `model`, `transcription: transcribing` and open it read-only in the group to the right
- [ ] WHEN transcription starts without an open note, THE SYSTEM SHALL use `currentVault()` and name the file `<YYYY-MM-DD HHmm> Transcription.md` without `source`
- [ ] IF the file name exists, THEN THE SYSTEM SHALL append ` 2`, ` 3`, … until unique
- [ ] WHEN `transcripts/` is created, THE SYSTEM SHALL add `/transcripts/` to the vault's `.gitignore` and `transcripts` to `.notey.json` `excluded`
- [ ] THE SYSTEM SHALL NOT modify the source note
- [ ] WHILE a session runs, THE SYSTEM SHALL refuse a second start in any window with ALREADY_RUNNING
- [ ] THE SYSTEM SHALL use "transcription"/"transcribe" in every user-visible string of the feature
- [ ] WHILE a session runs, THE SYSTEM SHALL leave the title row, status bar and toolbar button visually unchanged and show session state only in the transcription bar of the source note and the transcript
- [ ] WHILE a session runs, THE SYSTEM SHALL show notices in the transcription bar instead of toasts

**Main Flow Criteria: PRD F2, F3 – streams and live text**
- [ ] WHILE a session runs, THE SYSTEM SHALL capture the microphone as *Me* and the system output (excluding Notey and the sidecar) as *Them*
- [ ] WHEN a chunk closes at a pause or after 20 s of continuous speech, THE SYSTEM SHALL append `**[hh:mm:ss] Me:** text` / `**[hh:mm:ss] Them:** text` within 10 s (p90)
- [ ] THE SYSTEM SHALL write lines in start-time order across both streams
- [ ] IF a transcription result is empty or whitespace, THEN THE SYSTEM SHALL write no line
- [ ] THE SYSTEM SHALL pass no language hint so each chunk is transcribed in its detected language
- [ ] WHERE echo cancellation is enabled, THE SYSTEM SHALL enable voice processing on the mic and set other-audio ducking to minimum
- [ ] WHEN the user stops, THE SYSTEM SHALL transcribe the remaining audio, set `transcription: done` and `ended`, and delete the session's audio

**Error Handling Criteria: PRD F6, F7, F9**
- [ ] IF the model is missing, THEN THE SYSTEM SHALL start capturing immediately, download with progress, verify sha256, and transcribe the backlog afterwards
- [ ] IF the download fails, THEN THE SYSTEM SHALL keep the audio and offer *Retry* / *Stop*
- [ ] IF microphone access is denied, THEN THE SYSTEM SHALL not start and explain how to grant it
- [ ] IF the *Them* stream delivers only zeros for 60 s while *Me* has speech, THEN THE SYSTEM SHALL show the system-audio notice once and continue
- [ ] IF the sidecar exits without `finished`, THEN THE SYSTEM SHALL offer *Finish transcription* immediately; IF Notey itself crashed, THEN at next launch
- [ ] WHEN recovery completes, THE SYSTEM SHALL set `transcription: recovered` and delete the session's audio; WHEN the user discards, THE SYSTEM SHALL delete the audio and leave the transcript unchanged
- [ ] THE SYSTEM SHALL never store audio inside a vault

**Edge Case Criteria: PRD F8, Should-haves**
- [ ] IF neither stream detected speech for 15 min, THEN THE SYSTEM SHALL stop and notify
- [ ] WHEN the Mac wakes from sleep during a session, THE SYSTEM SHALL finalise the transcript with the audio up to sleep and notify
- [ ] WHEN the user quits Notey during a session, THE SYSTEM SHALL ask *Stop & finish* / *Cancel* and act accordingly
- [ ] WHEN the webview reloads, THE SYSTEM SHALL keep the session running and restore the transcription bar via `transcription_status`
- [ ] WHILE a session runs, THE SYSTEM SHALL show per-stream levels in the transcription bar updating at ≥ 5 Hz
- [ ] IF the transcript file disappears during a session, THEN THE SYSTEM SHALL recreate it at its original path and continue
- [ ] WHERE the platform is not macOS on Apple Silicon or Notey runs in browser dev mode, THE SYSTEM SHALL hide every transcription entry point

### MECE Check: Acceptance Criteria
- [x] Each EARS criterion specifies a unique system behavior (no two criteria verify the same thing)
- [x] Every PRD acceptance criterion has a corresponding EARS criterion (no gaps)
- [x] Criteria collectively cover happy path, error handling, and edge cases for every component

## Testing Decisions

**What makes a good test here**: it exercises external behaviour through a seam listed in Building Block View › Seams — never implementation details. A test that has to reach past the interface signals the module is the wrong shape.

### Seams Under Test

| Seam | Test type | Mocked (stubbed out) | Faked (in-memory adapter) | Prior art |
|------|-----------|----------------------|---------------------------|-----------|
| S1 | integration (Rust, Notey backend) | — | a fake sidecar binary/script speaking the protocol (hello, started, line, finished; crash mid-session) | `term.rs` tests (inline `#[cfg(test)]`) |
| S2 + S3 (pipeline) | integration (Rust, recorder; runs on Linux) | — | `WavSource` fixtures per stream; `ScriptedEngine`; fixed clock; temp dir for transcript + spool | `fsops.rs` / `watch.rs` inline tests |
| S3 real engine | integration, opt-in (`--ignored`, needs model) | — | Nano on CPU with a short German/English fixture; assert key words present | — |
| Chunker + VAD | unit (Rust) | — | synthetic audio (tone/noise + silence) with real Silero VAD | Handy chunking.rs tests (ported) |
| Model store | unit (Rust) | HTTP via a local test server | temp dir | Handy download tests |
| S6 Tabs | unit (vitest) | — | — | `src/lib/tabs.test.ts` |
| Transcript preparation | unit (vitest) | — | in-memory fs (mock backend in backend.ts) | `src/lib/workspace.test.ts`, `lib.test.ts` |

**Mock vs fake rule**: fake what you own and can run in-process (repositories, clocks, queues); mock only what you cannot run (third-party gateways, the network).

### Out of Scope for Testing

- Real Core Audio / AVAudioEngine capture, TCC prompts, voice processing and ducking: hardware- and permission-bound; covered by a manual checklist on the Mac (fresh TCC state via `tccutil reset`, headphones vs. speakers, device switch, sleep, kill the sidecar, ⌘Q).
- React components (transcription bar, settings section): no component test setup exists; logic lives in testable helpers and the store.
- Transcription accuracy beyond a smoke check: model quality is the vendor's.

## Risks and Technical Debt

### Known Technical Issues
- System-audio permission cannot be queried; denial looks like silence (heuristic notice only). A forum report mentions all-zero taps even with permission until tap + aggregate are rebuilt — the source should rebuild once after 60 s of exact zeros before emitting the notice.
- Voice processing may change device gain/volume and duck other audio unless ducking is minimised after enabling it.
- `ExitRequested` from the predefined macOS Quit item must be verified in Tauri 2; if it is not raised, replace the predefined Quit with a custom menu item that routes through the supervisor.

### Technical Debt
- Chunker and VAD wrapper are copied from Handy (MIT); upstream fixes will not flow in automatically. Keep the attribution header and note the upstream commit.
- Model catalog entries (revisions, sha256) are hard-coded; updating models means a code change.

### Implementation Gotchas
- ggml writes to stdout: duplicate stdout to the protocol fd first, then redirect fd 1 to stderr, before any engine call.
- Set `GGML_METAL_NO_RESIDENCY=1` before Metal initialises; exit the sidecar with `_exit` after `finished` to avoid ggml-metal teardown asserts.
- Metal weights are memory-mapped: never write to a model file while loaded; download to `.part` and rename.
- First Metal open compiles shaders (~15 s); load the model in parallel with capture start, never on the protocol thread (it loads on the sidecar's model thread, after the download; the session's gated engine stays pending until then).
- Process tap teardown order: stop IO proc → destroy IO proc → destroy aggregate device → destroy tap. Exclude both Notey's and the sidecar's process objects from the tap.
- Voice-processing input has an unusual channel layout: tap with the input node's own output format and downmix.
- AVAudioEngine needs a run loop / its own thread; Core Audio IO procs run on real-time threads — no allocation or locks there; hand frames to a ring buffer.
- TCC attributes the sidecar's access to Notey only when launched from the bundled app; under `tauri dev` the terminal/IDE gets the permission prompts.
- Tauri requires `externalBin` to exist at dev and build time; `build:recorder` must run first on macOS, and the externalBin entry must live only in `tauri.macos.conf.json`.
- Making `src-tauri` a Cargo workspace changes `target/` layout for both crates; Tauri finds the workspace target dir automatically.
- Events must use `app.emit` (broadcast), not `emit_to`, since one session spans all windows.
- The watcher only reloads unmodified buffers; the read-only flag guarantees the transcript buffer stays unmodified while running.

## Glossary

### Domain Terms

| Term | Definition | Context |
|------|------------|---------|
| OKF / OKF bundle | Open Knowledge Format: Notey's convention for typed Markdown notes; the bundle is the set of vault files Notey indexes and validates (repository README) | Transcripts are excluded from it |
| Title row | The window's top row holding the edit/split/preview switch (`ViewSwitch` in App.tsx) | Location of the *Transcribe* button |
| Transcription bar | Slim UI strip above the editor content of the source note and the transcript, never written to the file | Only place showing session state (D18) |
| D1–D18 | Decision IDs from the spec README decisions log; restated inline in this document | Traceability |
| Transcription (session) | One run from *Transcribe* to finished, producing one transcript | UI wording, Session entity |
| Transcript | Markdown file in `transcripts/` with frontmatter and Me/Them lines | Vault, agent input |
| Source note | The note that was open when transcription started | `source` frontmatter |
| Me / Them | Labels for the microphone stream and the system-audio stream | Transcript lines |
| Recovery | Finishing an interrupted session from its spooled audio | Crash handling |

### Technical Terms

| Term | Definition | Context |
|------|------------|---------|
| Sidecar | Helper executable bundled with the Tauri app (`externalBin`) | notey-recorder |
| Process tap | Core Audio object (macOS 14.2+) that captures audio output of processes | System stream |
| Aggregate device | Virtual Core Audio device; hosts the tap for IO | System stream |
| Voice processing | Apple's echo cancellation / noise suppression on the input node | Mic stream |
| Ducking | Automatic lowering of other audio while voice processing is active | Must be minimised |
| TCC | Transparency, Consent, Control — macOS permission system | Mic / system-audio permission |
| VAD | Voice activity detection (Silero) | Chunk cutting |
| Spool | Per-stream WAV written during a session | Crash safety net |
| Watermark | Time up to which a stream's audio has been chunked | Line ordering |
| GGUF / ggml | Model file format / tensor library used by transcribe-cpp | Engine |
| WER | Word error rate | Model choice |

### API/Interface Terms

| Term | Definition | Context |
|------|------------|---------|
| Protocol fd | File descriptor carrying sidecar events, separate from native stdout | S1 |
| `hello` | First event, carries the protocol version | Handshake |
| `transcription://*` | Tauri events broadcast to all windows | Frontend state |
