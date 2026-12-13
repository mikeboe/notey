# Specification: 001-meeting-transcription

## Status

| Field | Value |
|-------|-------|
| **Created** | 2026-12-12 |
| **Current Phase** | Implemented on Linux as far as possible (phases 1–3 done, quality loop done); Mac-only parts of phases 4–5 pending (T4.1 signed build, T4.2, T4.3 tap, T4.4, T5.1 Mac checks, T5.2) |
| **Last Updated** | 2026-12-13 |

## Documents

| Document | Status | Notes |
|----------|--------|-------|
| product-requirements.md | completed | Synthesized from the brainstorm (docs/ideas/2026-12-12-meeting-transcription.md), no re-interview |
| solution-design.md | completed | All ADRs confirmed |

**Status values**: `pending` | `in_progress` | `completed` | `skipped`

## Decomposition

| Field | Value |
|-------|-------|
| **Tier** | Incremental |
| **Status** | completed |

**Tier values**: `Direct` (no artifacts) | `Incremental` (plan/) | `Factory` (manifest.md + units/ + scenarios/) | `None` (not yet chosen)

For Incremental tier, see `plan/README.md`.
For Factory tier, see `manifest.md`, `units/`, `scenarios/`.
For Direct tier, no decomposition artifacts are produced — implement-direct reads product-requirements.md and solution-design.md directly.

## Decisions Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-12-12 | Mode: run through; start point: Requirements | User choice |
| 2026-12-12 | Brainstorm decisions D1–D17 adopted as settled | Grilled and confirmed in brainstorm; see docs/ideas/2026-12-12-meeting-transcription.md |
| 2026-12-12 | Research: Standard mode, 3 parallel agents (Notey integration, transcribe-cpp/Handy pipeline, macOS audio capture from Rust) | Narrow, independent questions; Agent Team not needed. Class A |
| 2026-12-12 | D3 refined: no-source transcripts go to `currentVault()` (vault of the open note, else first vault); the "last selected in file tree" fallback is dropped | The file tree has no selection state; building one adds scope for no user-visible gain. Class A, reversible |
| 2026-12-12 | *Transcribe* button sits in the window title row next to the view switch | Notey has no per-editor toolbar (App.tsx ViewSwitch). Class A |
| 2026-12-12 | D18 (user, mid-spec): no transcription state in window chrome (title row, status bar) so nothing shows when screen sharing; state only in an in-note *transcription bar* (UI only) in the source note and the transcript; notices go there instead of toasts during a session. Replaces the status-bar indicator and D11's "clearly visible" | User request |
| 2026-12-12 | Silero VAD via transcribe-cpp's VadSession (GGUF vendored, ≈1.2 MB) instead of earshot | Handy's default; one engine library for VAD and ASR. Class A |
| 2026-12-12 | Chunker ported from Handy and retuned (target 12 s, max 20 s, lookahead 0.8 s) | Handy's 30 s / 5 s lookahead gives ≈45 s to first output; PRD needs ≤10 s. Class A |
| 2026-12-12 | Model download by the sidecar over plain HTTPS (HF resolve URL, pinned revision) with sha256, no hf-hub fork | Fewer dependencies; integrity via catalog hashes. Class A |
| 2026-12-12 | Protocol on a dedicated fd; native stdout redirected to stderr | ggml writes to stdout (Handy worker.rs). Class A |
| 2026-12-12 | Sleep detected after wake via divergence of continuous vs absolute mach clocks; transcript finalised with audio up to sleep | No extra AppKit dependency; same user-visible result as stopping before sleep. Class A |
| 2026-12-12 | System-audio permission detected heuristically (60 s exact zeros while Me has speech → rebuild tap once → notice) | macOS returns silence, not an error, when denied. Refines PRD F7. Class A |
| 2026-12-12 | Sidecar crash while Notey runs → *Finish transcription* offered immediately (not only at next launch) | Same recovery path, earlier. Class A |
| 2026-12-12 | Notey's backend depends on the recorder crate's `protocol` module as a library | One definition of protocol types. Class A |
| 2026-12-12 | Fresh read: 1 FAIL (ADR-6/7 pending → asked with tier question), 19 WARN; fixed: OKF/title-row/bar terms defined, line format unified (bold labels), latency p90 after the pause in both docs, sleep wording, toolbar click while running focuses the transcript, post-session notices stay in the transcript's bar, `sourceTitle` removed, model sha256 recorded, VAD resource path, build:recorder platform check, CMake prerequisite on all platforms | Reader findings; no new product decisions |
| 2026-12-12 | Protocol types moved to a separate `notey-recorder-protocol` crate | Notey must not link objc2/transcribe-cpp. Class A |
| 2026-12-12 | Sidecar stderr → `transcription.log` in the app log dir (truncate at 5 MB) | Notey had no log; needed for the latency metric. Class A |
| 2026-12-12 | Vault preparation (folder, .gitignore, exclusion) stays even if the start fails | Idempotent and harmless; the transcript file is only created after a successful start. Class A |
| 2026-12-12 | Decomposition tier: Incremental (override) | Classifier recommended Factory (9 PRD features, ≥3 new components). User chose Incremental: one coherent feature, one developer, macOS capture must be validated on a real Mac in sequence |
| 2026-12-12 | ADR-6: local builds signed with a stable self-signed certificate ("Notey Local"), set up once via a wizard; no notarisation. Replaces D14 "unsigned" | User decision after research: ad-hoc signing loses TCC permissions per rebuild |
| 2026-12-12 | ADR-7: dependency list approved (transcribe-cpp, objc2 family, hound, rubato, reqwest+sha2, serde, uuid, chrono, anyhow, log; Silero VAD GGUF vendored) | User decision |
| 2026-12-12 | Plan: 5 phases, 24 tasks; phases 1–3 testable on Linux, 4–5 on the user's Mac | Matches the Incremental override rationale. Class A |
| 2026-12-12 | Plan discovery agents skipped | Seams, risks and test strategy already settled by the research and fresh read. Class A |
| 2026-12-12 | Sidecar gets hidden dev/test flags (`--test-sources`, `--test-engine scripted`); debug builds of Notey honour `NOTEY_RECORDER_PATH`, so the full flow runs on Linux with WAV sources | Makes phases 1–3 verifiable without a Mac. Class A, dev-only |
| 2026-12-12 | The supervisor compiles on every platform (for tests); availability is gated at runtime | Testability on Linux. Class A |
| 2026-12-12 | Specification finalized; committed on branch spec/001-meeting-transcription with a PR | User choice |
| 2026-12-12 | Implementation: branch feat/001-meeting-transcription from 38d73f5 (diff base); Standard mode, tasks run sequentially (one Cargo workspace, 2 CPUs, tight disk); builds with CARGO_PROFILE_DEV_DEBUG=0 | Class A |
| 2026-12-12 | Phase 1 refinements accepted: protocol JSON stream "me"/"them", t0 RFC3339 string, optional detail, free-form error.code; writer normalises whitespace; watermark = start of oldest unsubmitted chunk; idle sources report time via empty frames; WAV header flushed every ≥0.1 s; engine fed strictly in start order; list_pending returns Recoverable/DiscardOnly; discard(sessions_dir, id) validates contents; recovery skips already-finished transcripts | Reviewed and approved per task. Class A |
| 2026-12-12 | Phase 1 drift fixes: spool refused anywhere inside the vault (not only transcripts/); VAD failure keeps degraded 20 s cuts but emits error VAD_FAILED once; untranscribedSeconds = max over streams | Drift check; privacy rule; Class A |
| 2026-12-12 | Ledgered drift: extra error codes SOURCE_FAILED/SPOOL_FAILED/CAPTURE_FAILED/WRITE_FAILED/CLEANUP_FAILED/VAD_FAILED (non-terminal); `present` on both streams; engine retries a chunk once (model reload comes in T2.1); `recover` signature aligned with discard in T2.3; SDD to be synced with the implemented API after Phase 2 | Class A |
| 2026-12-12 | Open (non-blocking review nits): finish fails permanently if the user writes invalid UTF-8 into a running transcript; NotASession doc wording; extra symlink tests for discard; non-UTF-8 session dir names are not offered for discard | Left for the quality loop |
| 2026-12-12 | T2.1/T2.2 decisions: TLS via reqwest's standard `rustls` feature (aws-lc-rs provider) — reading of ADR-7 "reqwest (blocking, rustls)", no ring/openssl; download retry budget = first try + 3 retries since the last new high-water mark of the .part, hash mismatch from byte 0 is permanent, at most two full downloads; model presence = exact size (hash verified before the atomic rename); engine reloads at most once per failure episode; `init_process()` sets GGML_METAL_NO_RESIDENCY and log routing from main before threads; too-short audio yields empty text | Reviewed and approved. Class A |
| 2026-12-12 | Not verified on Linux: real-speech German/English transcription and language detection (no TTS/sample clips; downloading public samples was declined) — run the ignored `native_engine` test with NOTEY_TEST_CLIP_DE/EN on the Mac | Mac checklist |
| 2026-12-12 | T2.3/T2.4 decisions: protocol `phase` carries backlogSeconds (v1 unreleased); start/recover errors before `started` exit 1, list of fatal/non-fatal codes in the SDD protocol section; stdin EOF cancels a model download (SESSION_FAILED, session kept), explicit stop waits for the download and finishes; session dirs locked with flock `.lock`, deleted last; transcript path must be absolute and inside `transcripts/`; auto-stop also checks sleep in capture threads (exact cut-off), recovery never auto-stops, failed-VAD streams count as speaking; hidden --test-* flags compiled in but warn when used | Reviewed and approved; SDD updated. Class A |
| 2026-12-12 | Not compiled on Linux: macOS mach clock code in autostop.rs (≈20 lines, reviewed by reading) — compile on the Mac | Mac checklist |
| 2026-12-12 | Phase 2 drift: `libc` added to ADR-7 (plan named it; needed for fds, _exit, flock, clocks); a reported SESSION_FAILED is shown as "ended before it could finish — audio kept" with Finish/Discard, not as a crash (F6 AC3); SDD synced (S1 commands, backlogSeconds vs untranscribedSeconds, sleep cut-off); fixes: model load timeout 180 s, busy discard → SESSION_BUSY, line latency logged without text, missing binary tests; Linux sleep detection via BOOTTIME−MONOTONIC and extra hidden --test-* flags accepted | Drift check; Class A |
| 2026-12-12 | PRD: no telemetry; metrics read from local transcript files and a local debug log | Notey has no telemetry; personal tool. Class A |
| 2026-12-13 | T3.1 review: `transcription_retry_download` resolves once `retry` is written (no ack, like stop); a sidecar NOTHING_TO_RETRY is only logged; Retry is offered only after DOWNLOAD_FAILED. Pending listing shared via notey-recorder-protocol feature `spool` | Protocol has no ack; correlating would be racy. Class A |
| 2026-12-13 | Line latency measured from the end of the chunk's audio (includes VAD hangover, stricter than pause detection); recovery lines tagged | Phase-2 review nit; SDD wording aligned. Class A |
| 2026-12-13 | Workspace release profile has `panic = "abort"`, which disables the sidecar's catch_unwind/LostGuard: the sidecar ships with its own profile `release-recorder` (inherits release, `panic = "unwind"`), used by build:recorder | Phase-2 review finding. Class A |
| 2026-12-13 | Transcript placement: right neighbour, else new group (< MAX_GROUPS), else left neighbour; never hides the source note; focus stays on the source. `source:` frontmatter is a raw relative path (not percent-encoded), read back raw. A failed start is shown in the source note's bar, not a toast | T3.2 review; F5 "keep typing" intent beats the literal "rightmost of 4". Class A |
| 2026-12-13 | T3.2 overran the 3 review cycles (all findings Low/Medium, none spec-level); the fourth fix (ended-state cleanup centralised in `commit()`) was verified by the orchestrator (diff read + npm test/build) instead of a fourth review | Time-box; Class A |
| 2026-12-13 | INTERRUPTED notice carries `sessionId`. A start that dies before `started` and leaves a session folder: the frontend refreshes pending sessions and offers Finish/Discard in the source note's bar | T3.3/T3.5 contract gap; Class A |
| 2026-12-13 | A failed start while no session runs and no note is open (⌘K no-source start) is shown as a toast — D18 forbids chrome/toasts that reveal a running session, and none runs. Recovery-toast action failures also toast (only when no session runs) | T3.3 open question; Class A |
| 2026-12-13 | The macOS setting name "Screen & System Audio Recording" is the one allowed occurrence of "record" in UI strings (quoted OS label) | Wording rule exception; Class A |
| 2026-12-13 | Recovery offer: a launch-toast session whose Finish fails is not offered again until the next launch (once per launch); `answering` is cleared when `recover` resolves because the supervisor emits `state` before the command returns (reserve) | T3.3–T3.5 review nits; Class A |
| 2026-12-13 | macOS bundle keeps Tauri's hardened runtime and adds `Entitlements.plist` (`com.apple.security.device.audio-input`); if library validation blocks the self-signed sidecar on the Mac, add `cs.disable-library-validation` (Mac checklist). `build:recorder` uses `--locked` | T4.1; not in the plan but required for mic access under the hardened runtime. Class A |
| 2026-12-13 | Phase-3 drift: when the running transcript belongs to another window's vaults, the clicked note's bar says "A transcription is running in another window" (no cross-window focus); ⌘K Start with no note open does nothing visible (no toast while a session runs); the title-row button is disabled without an open note and not enabled during a session | PRD F1 AC4 and SDD amended; D18 requires an unchanged look. Class A |
| 2026-12-13 | Phase-3 drift: with the feature off, `transcription_status` returns null and `transcription_pending_sessions` returns [] instead of UNAVAILABLE | Callers poll them at startup on every platform; SDD amended. Class A |
| 2026-12-13 | Phase-3 drift: extra error codes INTERNAL (blocking task failed); SPAWN_FAILED from models and discard; PROTOCOL_MISMATCH from discard; recover can return start's codes (shares launch) | SDD command list amended. Class A |
| 2026-12-13 | Toast rule settled: no toasts while a session runs; toasts only for the launch recovery offer, for a failed start with no note open and no session running, and for failed recovery actions when no session runs; no finished toast | SDD, plan/phase-3.md and code comments aligned with the 2026-12-13 rows above. Class A |
| 2026-12-13 | Phase-3 drift, extras kept: "running in another window" message; Settings refreshes models on phase change; pending sessions are offered only in the launch window and re-offered after a webview reload; excluding transcripts/ the first time can rebuild the vault-root index.md when auto-index is on | Harmless or useful; Class A |
| 2026-12-13 | Open nit: model display names are duplicated in TS (transcription.ts) and recorder/src/models.rs; the frontend ignores ModelInfo.name | Accepted; left for the quality loop. Class A |
| 2026-12-13 | Phase-3 drift: non-fatal sidecar errors WRITE_FAILED/CAPTURE_FAILED will be surfaced as a bar notice (quality goal "every failure has a notice"); SOURCE_FAILED/SPOOL_FAILED/VAD_FAILED/CLEANUP_FAILED stay log-only | Implemented 2026-12-13; Class A |
| 2026-12-13 | Phase-3 drift: an interrupted/failed/ended state when the transcript tab is closed is offered via the recovery toast (no session runs) | Bar is gone with the tab; the pending list covers it. Class A |
| 2026-12-13 | T5.1: the predefined macOS Quit item (muda `terminate:`; tao implements only applicationWillTerminate) does not raise ExitRequested → replaced by a custom "Quit Notey" item (⌘Q) routed through the quit gate; ExitRequested handling kept for other exit paths. No answering window → Stop & finish without asking (loses nothing); a second ⌘Q during the ≤120 s wait is ignored (force quit remains); with no focused window the first visible window is asked | Source reading of muda 0.20 / tao 0.37; plan's documented fallback taken before the Mac check. Class A |
| 2026-12-13 | T5.1 accepted edges: a start racing Stop & finish can leave a session that Notey exits on (recoverable, nothing lost); QUITTING refuses start/recover during the ≤120 s wait; a prompt displaced by another resolves as cancelled | Review nits; Class A |
| 2026-12-13 | Phase-3 drift fixes done: kept audio of a transcript not open is offered via the launch-window toast (also across vaults); a reasoned finish moves to the source note's bar; `transcription://discarded` syncs windows; WRITE_FAILED/CAPTURE_FAILED are bar notices; only fatal errors fail a start. Open nits: offerKept may drop an offer if state:null arrives after the listing; untested `!prev.starting` guard; merge keeps offers the backend no longer lists | Drift resolution; Class A |
| 2026-12-13 | Quality loop round 1: saving never writes the running transcript; Finish saves unsaved transcript edits first; when a session starts writing a transcript, another window's unsaved edits to it are dropped and the buffer reloaded (they would conflict with the sidecar's appends); notices/ended message announced via one role=status per bar (source bar silent while the transcript is visible; a background-only transcript tab is not announced); Intel/universal macOS builds get a stub sidecar (CON-1) | Verified High findings; Class A |
| 2026-12-13 | Accepted (nit): another window's already-queued autosave (≤800 ms) of the transcript can fire before that window sees the session start; window is tiny, logged instead of a backend write guard. Open (Mac): codesign of the Intel shell stub inside Contents/MacOS and the TAURI_ENV_TARGET_TRIPLE value for universal builds are unverified | Re-review nits; Class A |
| 2026-12-13 | Quality loop done: 10 reviewers, 3 High verified and fixed (transcript overwrite via save, a11y announcements, Intel build CON-1) in 2 rounds; simplify pass (shared session-id check, ReadError transparent, test-only pid, single libc). Open Medium/Low findings listed in the completion report; restore of the running transcript is disabled (no toast, D18) | Class A |
| 2026-12-13 | A vault's own top-level `transcripts/` folder with files in git, not yet excluded and gitignored, is not taken over: the start fails with frontend code TRANSCRIPTS_TRACKED ("rename or move that folder") and nothing is changed. A folder that is absent, untracked, or already excluded and ignored is used as before | Review finding: the first Transcribe gitignored and untracked user notes. Class A |
| 2026-12-13 | `transcription_status` / `transcription_pending_sessions` replies are snapshots: dropped when a state/finished/error/discarded event arrived while they were in flight (level and notice events do not count). The launch pending list is asked again (≤ 3 tries, then not offered this launch) instead of dropped, since events do not carry it. The source-note lookup memo resets when no session runs | Review finding: a late reply resurrected an ended session. Class A |
| 2026-12-13 | "Could not start" for SPAWN_FAILED, START_FAILED, PROTOCOL_MISMATCH, INTERNAL and UNKNOWN adds "try again; details are in transcription.log"; MIC_DENIED keeps its own guidance; INTERRUPTED/QUITTING keep their wording | Review finding: no next step. INTERNAL added (same nature as START_FAILED). Class A |
| 2026-12-13 | Accepted (Low): a user who un-ignores Notey's own transcripts/ and commits it gets the generic "rename or move that folder" refusal; only the exact `/transcripts/` ignore line counts as set up (refusing is the safe side) | Re-review; Class A |
| 2026-12-13 | macOS 14.4 is the feature's minimum, not the app's: `minimumSystemVersion` removed from tauri.macos.conf.json; the sidecar keeps `MACOSX_DEPLOYMENT_TARGET` 14.4; the backend treats macOS < 14.4 (or an unreadable version) as unavailable | Review finding: the whole app refused older Macs. Class A |
| 2026-12-13 | Recovery backpressure: a recovery capture thread (no live audio) waits while its stream has more than 60 s queued (sent, not yet at the engine), so a long recovery holds ~80 s per stream instead of the whole spool (230–460 MB per hour); released when the engine fails or the controller ends. Live capture never waits | Review finding: unpaced spool read into memory. Class A |
| 2026-12-13 | ⌘K *Start transcription* always starts without a source note (PRD Secondary Journey "Spontaneous call … no note open, or a note unrelated to the call"); the note's *Transcribe* button is the way to link a note. Resolves the PRD journey vs F1 AC2/T3.3 mismatch in favour of the journey | Spec review Low; Class A, reversible — user may override |
| 2026-12-13 | Concurrency hardening: (1) *Stop & finish* closes the supervisor and stops under the slot lock (`close_and_stop`), so a launch past the quit gate gets `QUITTING` instead of a session the quit waits out; (2) slot changes and their broadcasts run under an emit-order lock (taken before the slot lock), so a session's `state: null` never follows the next session's state; (3) `SessionDir::open` never creates `.lock` (missing = removal under way = not a session) and every lock checks after `flock` that the held file is still `dir/.lock` (dev+ino); (4) pending lists skip directories whose `.lock` a live process holds (non-blocking probe) | Concurrency review, four Low findings. Class A |
| 2026-12-13 | Lockfile: aws-lc-rs 1.20.0→1.19.0, aws-lc-sys 0.48.0→0.47.0, rustls 0.23.49→0.23.48 (newer ones were inside the 7/14-day release cooldown; no advisories on the older ones). Recorder builds and its sidecar tests pass; real HTTPS download first exercised on the Mac | Security review SEC-001; Class A |

## Context

macOS-only meeting transcription: mic ("Me") and system audio ("Them") captured as separate streams by a Rust sidecar, transcribed offline with transcribe-cpp + Cohere Transcribe 2, written to `transcripts/` in the vault. Design origin: docs/ideas/2026-12-12-meeting-transcription.md (brainstorm + builder check, 2026-12-12).

---
*This file is managed by the specify-meta skill.*
