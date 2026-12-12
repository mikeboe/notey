---
title: "Phase 1: Transcription pipeline core"
status: in_progress
version: "1.0"
phase: 1
---

# Phase 1: Transcription pipeline core

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: solution/Building Block View › Components, Seams (S2, S3)]`
- `[ref: solution/Directory Map › notey-recorder]`
- `[ref: solution/Application Data Models (Session, Chunk, TranscriptLine, TranscriptFile)]`
- `[ref: solution/Implementation Examples (ordering walkthrough, chunker retuning, pipeline test)]`
- `[ref: solution/Complex Logic › Recovery]`
- `[ref: requirements/Detailed Feature Specifications › Business Rules 1–6]`

**Key Decisions**:
- ADR-1 sidecar crate; protocol types in their own crate so Notey never links the engine.
- Chunker and VAD wrapper ported from Handy (MIT, keep attribution + upstream commit), retuned to 5–20 s chunks with 0.8 s lookahead; Silero VAD via transcribe-cpp `VadSession` (GGUF vendored).
- Everything in this phase is platform-independent and must pass `cargo test --workspace` on Linux.

**Dependencies**:
- None (first phase).

**Suggested waves** (derived from `[blocked_by: ...]`; the executor recomputes the frontier after every completed task):
- Wave 1: T1.1
- Wave 2: T1.2, T1.3
- Wave 3: T1.4
- Wave 4: T1.5
- Wave 5: T1.6

---

## Tasks

Establishes the sidecar's pipeline — audio source → spool → chunker → engine queue → ordered transcript writer — end to end with fakes, including recovery from the spool.

- [x] **T1.1 Prefactor: Cargo workspace with recorder and protocol crates** `[activity: prefactor]` `[blocked_by: none]`

  **Slice**: `src-tauri` becomes a workspace root with members `.`, `recorder` (binary `notey-recorder` + lib) and `recorder-protocol` (serde types only); Notey builds and behaves exactly as before `[ref: solution/Directory Map; Cross-Cutting › Shared Code]`

  **Interfaces**: Consumes existing `notey_lib` crate · Produces workspace layout; `notey-recorder-protocol` crate with the command/event enums from `[ref: solution/Internal API Changes › Sidecar protocol]` (serde round-trip only, no transport yet)

  **Prime**: Read `src-tauri/Cargo.toml`, `src-tauri/src/lib.rs`, the protocol section of the SDD

  **Test**: Protocol types serialize to the documented JSON (`{"event":"hello","protocol":1,...}`, `{"cmd":"start",...}`) and round-trip; existing `cargo test` in Notey stays green

  **Implement**: Workspace manifest, two crates, protocol enums with `#[serde(tag=...)]`

  **Validate**: `cargo test --workspace`, `cargo clippy --workspace`, `npm run tauri dev` still starts on Linux

  **Success**: Notey unchanged; protocol crate compiles without objc2/transcribe-cpp `[ref: solution/ADR-7]`

- [x] **T1.2 Pause chunker with Silero VAD** `[activity: backend-rust]` `[blocked_by: T1.1]` `[parallel: true]`

  **Slice**: Feeding 16 kHz mono audio produces chunks cut at pauses per the retuned rules (≥5 s then ≥0.8 s pause; hard cut at 20 s; short remark closed after 2 s silence; no-speech chunks dropped) `[ref: solution/Implementation Examples › Chunker retuning]` `[ref: requirements/F3 AC "more than 20 seconds", AC "only silence or noise"]`

  **Interfaces**: Consumes transcribe-cpp `VadSession` + vendored `silero-vad-v6.2-F32.gguf` · Produces `Chunker::new(vad) / push(&[f32]) -> Vec<Chunk{t0_samples, samples}> / finish() -> Vec<Chunk>` and a per-stream watermark (samples chunked so far)

  **Prime**: Handy `audio_toolkit/chunking.rs`, `vad/mod.rs`, `vad/silero.rs`

  **Test**: Synthetic audio (speech-like noise bursts + silence): 7 s speech + 1 s pause → one chunk; 3 s + 1 s pause + 4 s → one chunk; 25 s continuous → cut at ≤ 20 s; 1.5 s remark + 3 s silence → closed; pure silence → no chunk; watermark advances during silence

  **Implement**: Port with MIT header, retune constants, add the 2 s rule and watermark

  **Validate**: Unit tests pass on Linux; clippy clean

  **Success**: Chunk boundaries match the rules; first chunk is emitted ≤ 1 s after the pause `[ref: solution/Quality Requirements › Performance]`

- [ ] **T1.3 Transcript writer with cross-stream ordering** `[activity: backend-rust]` `[blocked_by: T1.1]` `[parallel: true]`

  **Slice**: Given finished chunks from two streams plus watermarks, the writer creates the transcript with frontmatter, appends `**[hh:mm:ss] Me:** …` / `**[hh:mm:ss] Them:** …` lines in start-time order, drops empty text, recreates a deleted file, and finalises `status`/`ended` `[ref: solution/Implementation Examples › Ordering]` `[ref: requirements/F2 AC order; F3 AC empty; F4 AC frontmatter, finalise; Should "recreated"]`

  **Interfaces**: Consumes chunk results `{stream, t0, text, lang}` · Produces `TranscriptWriter::create(path, Frontmatter) / submit(result) / watermark(stream, t) / remove_stream(stream) / finish(status, ended)`

  **Prime**: SDD TranscriptFile + TranscriptLine entities and the traced walkthrough

  **Test**: The walkthrough (Me 14:30:12, Them 14:30:15) produces exactly the two documented lines; a silent stream never blocks; an absent stream is removed; whitespace result writes nothing; file deleted mid-run is recreated with original frontmatter; `finish("done")` sets `status: done` and `ended`; `source` omitted when absent; local-time rendering with a fixed clock

  **Implement**: Writer with pending queue + watermark map; append via open-append-close

  **Validate**: Unit tests pass; clippy clean

  **Success**: Output byte-identical to the SDD examples `[ref: requirements/Business Rule 3]`

- [ ] **T1.4 Session pipeline with spool, using fake source and engine** `[activity: backend-rust]` `[blocked_by: T1.2, T1.3]`

  **Slice**: `run_session` takes audio sources (seam S2) and a speech engine (seam S3), spools each stream to `me.wav`/`them.wav` (PCM16 16 kHz), chunks, transcribes through one sequential queue, writes ordered lines, checkpoints `session.json` after every line, and on stop drains everything, finalises and deletes the session directory `[ref: solution/Primary Flow steps 4–7; Data Storage Changes]` `[ref: requirements/F1 AC stop; F9 AC deleted, never in vault]`

  **Interfaces**: Consumes `Chunker` (T1.2), `TranscriptWriter` (T1.3) · Produces `trait AudioSource { frames() }` with `WavSource` fake, `trait SpeechEngine { transcribe(&[f32]) -> {text, language} }` with `ScriptedEngine` fake, `Session::start(config) / stop() / events()`

  **Prime**: SDD Session entity, Test Examples as Interface Documentation

  **Test**: The SDD pipeline test (`interleaves_me_and_them_by_start_time`) passes; `session.json` holds `transcribedSamples` after each line; after stop the session dir is gone; a slow engine (backlog) still yields ordered output; spool and session dirs are created with mode 0700; the spool path is never under the transcript's vault

  **Implement**: Session controller, spool, engine queue thread, event channel

  **Validate**: Integration tests on Linux; clippy clean

  **Success**: End-to-end transcript from two WAV fixtures matches expected text `[ref: requirements/Detailed Feature Specifications › User Flow]`

- [ ] **T1.5 Recovery and discard from the spool** `[activity: backend-rust]` `[blocked_by: T1.4]`

  **Slice**: A session killed mid-run can be finished from its spool (`recover`: continue from `transcribedSamples`, `status: recovered`, delete audio) or discarded (delete audio, transcript untouched) `[ref: solution/Complex Logic › Recovery]` `[ref: requirements/F9 AC crash, AC decline]`

  **Interfaces**: Consumes `Session`, `WavSource` (T1.4) · Produces `Session::recover(session_dir) / discard(session_dir)`; `list_pending(sessions_dir) -> [{id, transcriptPath, startedAt, untranscribedSeconds}]`

  **Prime**: SDD Session entity, Data Consistency note (at most one duplicated line)

  **Test**: Interrupt after N lines (drop the session without stop) → recover appends only the missing lines (≤ 1 duplicate) and sets `recovered`; discard removes the dir and leaves the transcript byte-identical; `list_pending` reports untranscribed seconds

  **Implement**: Recovery entry point reusing the pipeline with WAV sources at an offset

  **Validate**: Integration tests on Linux

  **Success**: No chunk that reached the spool is lost `[ref: solution/Quality Requirements › Reliability]`

- [ ] **T1.6 Phase Validation** `[activity: validate]` `[blocked_by: T1.1, T1.2, T1.3, T1.4, T1.5]`

  - Run `cargo test --workspace` and clippy on Linux. Verify writer output and chunk rules against solution-design.md and the PRD business rules. Notey's existing tests (`npm test`) still pass.
