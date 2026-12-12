# Meeting transcription (macOS)

Status: design approved in brainstorm, 2026-12-12. Next step: `/specify`.

## Purpose

Record a meeting (planned or spontaneous) with one click and get a running, offline transcript of **my voice and the other participants** (system audio) next to the meeting note. The transcript is raw material: an agent turns it into OKF notes afterwards. Meetings are mostly German, some English, often mixed.

## Scope

- macOS only, Apple Silicon, macOS 14.4+ (Core Audio process taps need 14.2+).
- Two input streams, recorded separately: microphone ("Me") and system audio ("Them").
- Offline transcription with `transcribe-cpp` (the crate Handy uses), model **Cohere Transcribe 2** (2.1B, Apache-2.0), **Cohere Transcribe 2 Nano** as the lighter alternative. No other models in v1.
- Not in scope: OKF transformation, other platforms, see the parking lot.

Model choice rationale (Handy catalog, FLEURS WER): Cohere 2 de 3.3 % / en 3.3 %; Nano 4.4 / 4.1; Whisper Large v3 Turbo 4.5 / 4.4; Parakeet TDT v3 5.2 / 4.8. Cohere 2 detects the language per chunk, so mixed German/English meetings work.

## Settled decisions

| # | Decision |
|---|---|
| D1 | Transcripts go to `transcripts/` at the root of the **vault of the source note**; file name `YYYY-MM-DD HHmm <source note title>.md`. |
| D2 | One-way link only: transcript frontmatter `source:` (relative path to the note). Notey writes nothing into the source note; the refined OKF note produced later does not point back to the transcript either. |
| D3 | Transcription without an open note is allowed (⌘K, status bar); then `source` is omitted and the file is named `YYYY-MM-DD HHmm Transcription.md`. It goes to the last-used vault of the window (vault of the active tab, else the one last selected in the file tree, else the first vault). *(builder-check call)* |
| D4 | Model: Cohere Transcribe 2 default, Nano selectable in Settings. Downloaded on first use. |
| D5 | Raw audio exists only as a crash safety net in the app-data directory (never in the vault), deleted after the final chunk is transcribed. No setting to keep it. |
| D6 | `transcripts/` is added to the vault's `.gitignore` when the folder is first created. |
| D7 | While transcription runs, the transcript opens in a split to the right of the source note, read-only until transcription stops. |
| D8 | macOS voice-processing echo cancellation on the mic stream, on by default, toggle in Settings. |
| D9 | Stop is manual, plus auto-stop after 15 minutes of silence on both streams, with a notification. |
| D10 | Architecture: separate Rust helper process `notey-recorder` (approach 1). |
| D11 | Consent of participants is the user's responsibility; Notey shows a clearly visible transcription indicator, no consent prompt. |
| D12 | **UI wording says "transcription" / "transcribe" everywhere, never "recording"** (buttons, ⌘K, status bar, notifications, Settings, dialogs). "Recording" stays an internal term in code. |
| D13 | Sidecar is an ordinary child process of Notey. A webview reload does not affect it (the Rust backend lives on). On ⌘Q while transcribing, Notey asks *"Transcription in progress: Stop & finish / Cancel"*. No background mode after Notey quits; after a crash, recovery at next launch. |
| D14 | Personal use only: builds stay unsigned / ad-hoc signed, no notarization. Accepted consequence: macOS may ask for mic and system-audio permission again after a rebuild. Signing parked. |
| D15 | Notey never deletes transcripts; the user deletes them via the agent after refining. |
| D16 | `transcripts/` is also listed as outside the OKF bundle in `.notey.json`, so vaults without git do not validate transcripts (no `type`). *(builder-check call)* |
| D17 | The feature is compiled only for macOS on Apple Silicon (`cfg` gating, macOS-only `externalBin` config) and hidden in the UI elsewhere; Linux, Windows and Intel builds keep building. *(builder-check call)* |

## Architecture

```
Notey UI ──start/stop/status──▶ Notey backend (Tauri)
                                     │ spawns sidecar, JSON lines over stdin/stdout
                                     ▼
                              notey-recorder (Rust sidecar)
   mic (AEC) ───────────┐
   system audio tap ────┴─▶ WAV spool per stream ─▶ VAD + pause chunker ─▶ Cohere 2 ─▶ appends transcripts/<file>.md
```

Why a sidecar: a crash in ggml/the engine (release profile uses `panic = "abort"`) cannot take down the editor; the ~2 GB model is only resident while recording; one language. If Rust bindings to the Core Audio tap / AVAudioEngine prove painful, only the capture module is swapped for a Swift helper (approach 3); the rest stays.

The sidecar writes the transcript file itself. Notey's existing vault watcher (`src-tauri/src/watch.rs`) refreshes the open split, so the transcript keeps growing even if the UI reloads.

## Components

**`notey-recorder` (new binary crate in the Cargo workspace, bundled via Tauri `externalBin`)**
- `capture/mic.rs` – AVAudioEngine input with voice processing (AEC) enabled; follows default-device changes.
- `capture/system.rs` – Core Audio process tap (`CATapDescription`, global tap excluding Notey's own process) on an aggregate device.
- `spool.rs` – writes each stream to a 16 kHz mono WAV in the app-data directory (`recordings/<session-id>/{mic,system}.wav`) plus a `session.json` (transcript path, source, model, started).
- `chunker.rs` – port of Handy's `audio_toolkit/chunking.rs` (MIT, attribution) with VAD (`earshot`), tuned to 5–20 s chunks cut at pauses.
- `transcriber.rs` – `transcribe-cpp` with Metal; one engine instance, chunks from both streams queued in start-time order.
- `writer.rs` – reorders finished chunks by start time and appends lines; updates frontmatter `status`/`ended` on stop.
- Protocol (stdin/stdout, JSON lines): commands `start`, `stop`, `status`; events `started`, `level` (per stream, for the indicator), `chunk_written`, `model_progress`, `permission_denied`, `stopped`, `error`.

**Notey backend (`src-tauri/src/transcribe.rs`)**
- Commands: `transcribe_start(vault, source?)`, `transcribe_stop()`, `transcribe_status()`, `transcribe_recover(session)`; forwards sidecar events as Tauri events.
- Model management: download from the Hugging Face repos used by Handy's catalog (pinned revision), progress events, stored in app-data `models/`.
- One transcription at a time per app (across windows).

**Frontend**
- *Transcribe* button in the editor toolbar (current note becomes `source`).
- Status bar: red *Transcribing* indicator, elapsed time, per-stream level, stop button.
- ⌘K: *Start transcription*, *Stop transcription*.
- *Settings → Transcription*: model (Cohere 2 / Nano), download status, echo cancellation toggle.
- On start: create `transcripts/` + `.gitignore` entry (reuse the `.gitignore` logic in `src/lib/store.ts`) + bundle exclusion in `.notey.json` (D16), open the transcript in a split (D7). The source note is not modified (D2).

## Transcript format

```markdown
---
source: ../meetings/weekly.md
started: 2026-12-12T14:30:00+01:00
ended: 2026-12-12T15:12:41+01:00
model: cohere-transcribe-2.0
status: transcribing     # transcribing | done | recovered
---
**[14:30:12] Me:** Okay, lasst uns anfangen …
**[14:30:19] Them:** Sure, quick update from our side …
```

Deliberately not OKF (no `type`); the agent converts it later.

## Data flow

1. Start → sidecar opens both streams, starts spooling, emits `started`.
2. Each stream: 16 kHz mono → VAD → chunk closed at a pause (min 5 s, max 20 s, hard cut at 20 s).
3. Chunk → transcription queue → text with detected language.
4. Writer holds a chunk until the other stream has been chunked past its start time (or is silent), then appends in start-time order. Empty / non-speech results are dropped.
5. Stop → flush open chunks → finish the queue → set `status: done`, `ended` → delete the session's WAVs.

## Error handling

| Case | Behaviour |
|---|---|
| System-audio permission denied | Continue mic-only, banner with how to grant it (System Settings → Privacy → Screen & System Audio Recording). |
| Mic permission denied | Do not start; explain. |
| ⌘Q while transcribing | Confirm dialog: *Stop & finish* / *Cancel* (D13). |
| Model not downloaded | Start capturing anyway (spooling), download with progress, transcribe the backlog once ready. |
| Mic device change | Reopen on the new default device; gap noted as nothing. |
| Mac sleeps | Clean stop before sleep. |
| Sidecar or app crash | WAVs + `session.json` remain; at next launch Notey offers *Finish transcription* → transcribes the remainder, `status: recovered`, deletes WAVs. |
| Transcript file deleted/renamed during recording | Recreate at the original path and continue. |

## Testing

- Unit: chunker on synthetic audio with known pauses; writer ordering across two streams; frontmatter updates; `.gitignore` entry.
- Integration (macOS only, may be manual in CI): a short mixed German/English fixture WAV through chunker + Cohere Nano, transcript compared with tolerance.
- Manual checklist: permission prompts (fresh TCC state), headphones vs. speakers (AEC), device switch, sleep, kill sidecar mid-recording → recovery.

## Parking lot

- Dedupe mic vs. system lines when echo cancellation is not enough.
- Speaker separation within "Them" (diarization).
- *Process with agent* button for the OKF transformation.
- Windows (WASAPI loopback) and Linux (PipeWire monitor).
- Per-app capture (only Zoom/Teams).
- Calendar-triggered auto-start.
- Consent reminder before starting a transcription.
- Developer ID signing and notarization, if Notey is ever distributed.
