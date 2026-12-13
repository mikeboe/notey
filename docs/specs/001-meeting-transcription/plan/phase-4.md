---
title: "Phase 4: macOS capture and packaging"
status: in_progress
version: "1.0"
phase: 4
---

# Phase 4: macOS capture and packaging

## Phase Context

**GATE**: Read all referenced files before starting this phase. **Runs on the user's Apple Silicon Mac (macOS 14.4+).**

**Specification References**:
- `[ref: solution/Deployment View; Directory Map (Info.plist, tauri.macos.conf.json, binaries/, resources/)]`
- `[ref: solution/ADR-6 signing; ADR-7 dependencies]`
- `[ref: solution/Components › Audio sources; Seams S2]`
- `[ref: solution/Error Handling (mic denied, system audio silent, device change)]`
- `[ref: solution/Risks and Technical Debt › Known Technical Issues, Implementation Gotchas]`
- External: insidegui/AudioCap README (tap sequence), WWDC23 10235 (ducking), Tauri sidecar + macOS bundle docs

**Key Decisions**:
- ADR-6: stable self-signed certificate ("Notey Local") set as `bundle.macOS.signingIdentity`; permissions survive rebuilds; under `tauri dev` the terminal/IDE receives the prompts.
- Mic via AVAudioEngine with voice processing (objc2-avf-audio), ducking minimised after enabling; system audio via Core Audio process tap + private aggregate device (objc2-core-audio), excluding Notey's and the sidecar's processes.
- Swift fallback stays behind seam S2 if objc2 bindings block progress (deviation protocol applies).

**Dependencies**:
- Phases 1–3.

**Suggested waves** (derived from `[blocked_by: ...]`; the executor recomputes the frontier after every completed task):
- Wave 1: T4.1
- Wave 2: T4.2, T4.3
- Wave 3: T4.4

---

## Tasks

Makes the feature real on the Mac: signed bundle with the sidecar, microphone with echo cancellation, system audio via process tap.

- [x] **T4.1 Signed bundle that launches the sidecar** `[activity: devops]` `[blocked_by: none]`

  **Slice**: A wizard script guides creating the "Notey Local" code-signing certificate once; `npm run build:recorder` builds with `--profile release-recorder` (never the abort-on-panic release profile) and places `notey-recorder-aarch64-apple-darwin`; `tauri.macos.conf.json` adds `externalBin`, the Silero resource, `minimumSystemVersion: "14.4"` and `signingIdentity`; `Info.plist` adds `NSMicrophoneUsageDescription` and `NSAudioCaptureUsageDescription`; the built app finds the sidecar next to its executable and `transcription_available` is true `[ref: solution/Deployment View; Project Commands; ADR-6]` `[ref: requirements/Constraints]`

  **Interfaces**: Consumes the sidecar binary (P2), supervisor (T3.1) · Produces bundled app layout `Contents/MacOS/notey-recorder`, resource path for `vadPath`

  **Prime**: Tauri sidecar and macOS bundle docs; the wizard skill for the certificate script

  **Test**: `npm run tauri build` produces a signed app (`codesign -dv` shows "Notey Local"); launching it and starting a session with `--test-sources` disabled reaches `hello`; on Linux `npm run build:recorder` exits 0 without building and `tauri build` still works

  **Implement**: Wizard script, node build script with platform check, config files, plist

  **Validate**: Build on the Mac; Linux build unchanged

  **Success**: Rebuilding the app does not change its signing identity `[ref: solution/ADR-6]`

- [x] **T4.2 Microphone source with echo cancellation** `[activity: backend-rust]` `[blocked_by: T4.1]` `[parallel: true]`

  **Slice**: Starting a session in the bundled app captures the default mic through AVAudioEngine with voice processing (when enabled), other-audio ducking set to minimum, downmixed and resampled to 16 kHz mono; *Me* lines appear in the transcript; levels flow; denied permission → `MIC_DENIED` before `started` and no transcript file; default-input change rebuilds the engine `[ref: solution/Components › Audio sources; Error Handling › Mic permission denied, Device change]` `[ref: requirements/F2 AC Me, AC echo, AC toggle; F7 AC mic denied; Detailed Spec edge case microphone switched]`

  **Interfaces**: Consumes `AudioSource` trait (T1.4) · Produces `MicSource` (macOS) delivering `(Me, t0, frames)` + `level`

  **Prime**: objc2-avf-audio `AVAudioIONode::setVoiceProcessingEnabled_error`, `installTapOnBus…`; WWDC23 ducking; gotchas (odd channel layout, real-time threads → ring buffer)

  **Test**: Manual checklist on the Mac: speak → *Me* lines; echo on with speakers + a YouTube clip → clip not transcribed as *Me* in normal cases, clip volume not ducked noticeably; echo off → raw capture; plug/unplug headset → continues; `tccutil reset Microphone io.github.mikeboe.notey` + deny → `MIC_DENIED` notice and no file

  **Implement**: Mic source on its own thread with run loop, resampler (rubato), ring buffer

  **Validate**: Manual checklist; `cargo test --workspace` still green on Linux (source behind cfg)

  **Success**: Real *Me* lines with acceptable latency `[ref: requirements/F2, F7]`

- [x] **T4.3 System audio source via process tap** `[activity: backend-rust]` `[blocked_by: T4.1]` `[parallel: true]`

  **Slice**: The session captures all system output except Notey and the sidecar through a private global tap on a private aggregate device; *Them* lines appear; levels flow; default-output change rebuilds tap + aggregate; 60 s of exact zeros while *Me* has speech → rebuild once, then `SYSTEM_AUDIO_SILENT` notice, transcription continues with *Me* `[ref: solution/Components › Audio sources; Error Handling › System audio silent; Known Technical Issues]` `[ref: requirements/F2 AC Them; F7 AC system audio; Detailed Spec edge cases output device switched, Notey plays sounds]`

  **Interfaces**: Consumes `AudioSource` trait (T1.4) · Produces `SystemSource` (macOS) delivering `(Them, t0, frames)` + `level`

  **Prime**: AudioCap sequence (PID → AudioObjectID, `CATapDescription` exclude list, `privateTap`, aggregate dict with tap list, `kAudioTapPropertyFormat`, IO proc), teardown order

  **Test**: Manual checklist on the Mac: a Teams/Zoom/YouTube voice → *Them* lines; Notey's own sounds not captured; switch to AirPods mid-call → continues; `tccutil reset AudioCapture io.github.mikeboe.notey` + deny → notice after 60 s, *Me* continues; unit test (Linux) for the zero-detection logic with synthetic buffers

  **Implement**: System source with IO proc → ring buffer → resampler; rebuild on device change; zero detector

  **Validate**: Manual checklist; unit tests on Linux

  **Success**: Both sides of a real call land in the transcript, labelled `[ref: requirements/F2]`

- [ ] **T4.4 Phase Validation** `[activity: validate]` `[blocked_by: T4.1, T4.2, T4.3]`

  - Run a 10-minute real call (German with some English) on the Mac with headphones and once with speakers. Check ordering, labels, latency (from `transcription.log`), and that no audio exists outside the app-data session dir during and after the session.

## Progress (2026-12-13, on the Mac)

- T4.1: `npm run tauri build` signs with the Developer ID certificate (ADR-6 amended); `codesign --verify --deep --strict` passes; `Contents/MacOS/notey-recorder` and the Silero resource are bundled; usage strings in Info.plist; designated requirement pins team HY656TC3B7 (stable across rebuilds); hardened runtime with `audio-input` on app and sidecar. Open: launch the app and start a session (`hello`, `transcription_available`).
- T4.2 / T4.3: implemented and reviewed (3 review rounds, approved). Verified on hardware with a probe: mic 48 kHz (9-channel VP input, averaged), tap captures `say` output, excluded pid captured 0 samples, full sidecar session with real sources and the scripted engine. Open: the manual checklists (real speech, echo/ducking, headset/AirPods switch, denied permissions, Notey's own sounds incl. WebKit helpers).
- T4.4: open (10-minute real call).
