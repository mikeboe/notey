---
title: "Phase 2: Engine, models and sidecar protocol"
status: in_progress
version: "1.0"
phase: 2
---

# Phase 2: Engine, models and sidecar protocol

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: solution/Internal API Changes › Sidecar protocol]`
- `[ref: solution/Application Data Models › ModelEntry]`
- `[ref: solution/Integration Points › Hugging_Face]`
- `[ref: solution/Error Handling (model missing, download failure, engine failure)]`
- `[ref: solution/Complex Logic › Auto-stop and sleep detection]`
- `[ref: solution/Risks and Technical Debt › Implementation Gotchas]`

**Key Decisions**:
- ADR-3 Cohere Transcribe 2 Q8_0 default, Nano alternative; pinned revisions and sha256 in a compiled-in catalog; plain HTTPS download with Range resume, no hf-hub.
- Protocol events go to a dedicated fd; native stdout is redirected to stderr before any engine call; `GGML_METAL_NO_RESIDENCY=1`; `_exit` after `finished`.
- Real capture is not part of this phase: the sidecar runs with WAV sources through hidden test flags (`--test-sources <dir>`, `--test-engine scripted`), which later stay available for development only.

**Dependencies**:
- Phase 1 (pipeline, Session, protocol types).

**Suggested waves** (derived from `[blocked_by: ...]`; the executor recomputes the frontier after every completed task):
- Wave 1: T2.1, T2.2, T2.4
- Wave 2: T2.3
- Wave 3: T2.5

---

## Tasks

Makes `notey-recorder` a working process: real engine, model download, the JSON-lines protocol and the session controller's automatic stops.

- [ ] **T2.1 Real speech engine (transcribe-cpp)** `[activity: backend-rust]` `[blocked_by: none]` `[parallel: true]`

  **Slice**: `TranscribeCppEngine` loads a GGUF model (Metal on macOS ARM, CPU elsewhere) on a background thread and transcribes chunks with no language hint, returning text and detected language `[ref: solution/ADR-3; Seams S3]` `[ref: requirements/F3 AC languages, AC offline]`

  **Interfaces**: Consumes transcribe-cpp `Model::load_with`, `Session::run(&pcm, &RunOptions{language: None})` · Produces `SpeechEngine` impl with `load(path) -> Result` (up to 180 s allowed) and `transcribe(&[f32])`

  **Prime**: transcribe.cpp README (Threading, Memory-mapped weights), Handy `engine_supervisor/worker.rs`

  **Test**: Opt-in (`#[ignore]`) test with Nano on CPU and a short mixed German/English fixture: German chunk contains expected key words and `de`, English chunk `en`; a load error surfaces as `Err` (one reload attempt in the session, then `ENGINE_FAILED`)

  **Implement**: Engine wrapper, env var before init, logging to stderr only

  **Validate**: `cargo test -p notey-recorder -- --ignored` with a downloaded Nano model; default suite stays model-free

  **Success**: Both languages transcribed without a hint `[ref: requirements/F3]`

- [ ] **T2.2 Model store: catalog, presence, verified download** `[activity: backend-rust]` `[blocked_by: none]` `[parallel: true]`

  **Slice**: The sidecar knows both models, reports presence and size, downloads `https://huggingface.co/{repo}/resolve/{rev}/{file}` into `.part` with Range resume and progress, verifies sha256, renames; `notey-recorder models --dir <modelsDir>` prints the list as JSON `[ref: solution/ModelEntry; Integration Points]` `[ref: requirements/F6 AC settings state]`

  **Interfaces**: Consumes HTTPS (reqwest, rustls) · Produces `ModelStore::list() / ensure(id, progress_cb) -> Result<path>`; CLI `models` JSON `[{id, name, bytes, downloaded}]`

  **Prime**: SDD ModelEntry (repos, revisions, sizes, sha256)

  **Test**: Against a local test HTTP server: full download verifies and renames; interrupted download resumes with Range; sha mismatch deletes the file and errors; 3 retries with backoff then `DownloadFailed`; `models` CLI lists `downloaded: true` only for verified files

  **Implement**: Catalog constants, downloader, CLI subcommand

  **Validate**: Unit/integration tests on Linux (no real network)

  **Success**: A tampered file is never used `[ref: solution/Quality Requirements › Security]`

- [ ] **T2.3 Sidecar protocol loop end to end** `[activity: backend-rust]` `[blocked_by: T2.1, T2.2]`

  **Slice**: Spawning `notey-recorder` yields `hello`; `start` creates the transcript and emits `started`, `phase`, `line`, `level`, `download`, `notice`, `finished`; `stop`, `status`, `recover`, `discard`, `retry` behave per the protocol; with the model missing, capture starts and the backlog is transcribed after the download `[ref: solution/Sidecar protocol; Error Handling › Model missing]` `[ref: requirements/F6 AC download, AC failure]`

  **Interfaces**: Consumes `Session` (P1), `ModelStore` (T2.2), `SpeechEngine` (T2.1), protocol crate · Produces the `notey-recorder` binary contract (stdin commands, protocol-fd events), hidden flags `--test-sources`, `--test-engine scripted`

  **Prime**: Handy worker.rs fd handling; SDD protocol section

  **Test**: Integration test spawns the built binary with test sources + scripted engine: event sequence `hello → started → line… → finished`, exit code 0, session dir removed; a fake model server that fails → `notice DOWNLOAD_FAILED`, then `retry` succeeds and the backlog is written in order; anything printed to fd 1 by native code does not corrupt protocol parsing; protocol version mismatch is detectable from `hello`

  **Implement**: `main.rs` fd setup, command reader thread, event writer, phase tracking, `_exit` after `finished`

  **Validate**: Integration tests on Linux

  **Success**: A full session runs through the binary using only the documented protocol `[ref: solution/Seams S1]`

- [ ] **T2.4 Auto-stop on silence and sleep detection** `[activity: backend-rust]` `[blocked_by: none]` `[parallel: true]`

  **Slice**: The session controller stops itself after 15 min without speech on either stream (`AUTO_STOPPED`) and after a sleep (`SLEEP_STOPPED`, detected by the continuous-vs-absolute clock divergence > 2 s), finalising the transcript with the audio up to the event `[ref: solution/Complex Logic › Auto-stop and sleep detection]` `[ref: requirements/F8 AC silence, AC sleep]`

  **Interfaces**: Consumes `Session` (P1) · Produces `Clock` trait (`now`, `sleep_offset`) with a mach-based impl on macOS and a fake for tests; `notice{AUTO_STOPPED|SLEEP_STOPPED}` events

  **Prime**: SDD Complex Logic; PRD F8

  **Test**: Fake clock: 15 min of VAD-silence → stop with notice; speech at 14:59 resets; a 30 s sleep offset jump → stop with notice and audio after the jump ignored

  **Implement**: 5 s tick in the controller; mach clocks via libc on macOS only

  **Validate**: Unit tests on Linux with the fake clock; macOS impl compiles under `cfg(target_os = "macos")`

  **Success**: Forgotten sessions end themselves `[ref: requirements/F8]`

- [ ] **T2.5 Phase Validation** `[activity: validate]` `[blocked_by: T2.1, T2.2, T2.3, T2.4]`

  - Run `cargo test --workspace` (+ the opt-in engine test once with Nano). Verify protocol messages against solution-design.md field by field. Confirm no transcript text appears in stderr logs.
