---
title: "Meeting transcription (macOS)"
status: final
version: "1.0"
---
<!-- portions adapted from mattpocock/skills @3cca18b (MIT, Matt Pocock). See THIRD-PARTY-NOTICES.md §4. -->

# Implementation Plan

## Validation Checklist

### CRITICAL GATES (Must Pass)

- [x] All `[NEEDS CLARIFICATION: ...]` markers have been addressed
- [x] All specification file paths are correct and exist
- [x] Each phase follows TDD: Prime → Test → Implement → Validate
- [x] Every task has verifiable success criteria
- [x] Every task is a vertical tracer bullet — one thin behaviour through every layer, demonstrable on its own
- [x] Every task declares `[blocked_by: ...]` (or `none`) and an `Interfaces` block (Consumes / Produces)
- [x] A developer could follow this plan independently

### QUALITY CHECKS (Should Pass)

- [x] Context priming section is complete
- [x] All implementation phases are defined with linked phase files
- [x] Dependencies between phases are clear (no circular dependencies)
- [x] Suggested waves are derived from `blocked_by`; `[parallel: true]` marks tasks that share a wave
- [x] Prefactor tasks precede the tasks they make easy; wide refactors are sequenced expand–contract
- [x] Activity hints provided for specialist selection `[activity: type]`
- [x] Every phase references relevant solution-design.md sections
- [x] Every test references product-requirements.md acceptance criteria
- [x] Integration & E2E tests defined in final phase
- [x] Project commands match actual project setup

---

## Output Schema

### Plan Status Report

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| specId | string | Yes | Spec identifier (NNN-name format) |
| title | string | Yes | Feature title |
| status | enum: `DRAFT`, `IN_REVIEW`, `COMPLETE` | Yes | Document readiness |
| phases | PhaseStatus[] | Yes | Status of each implementation phase |
| totalTasks | number | Yes | Total tasks across all phases |
| parallelTasks | number | Yes | Tasks marked `[parallel: true]` (share a wave) |
| blockedTasks | number | Yes | Tasks with a non-empty `[blocked_by: ...]` |
| specReferences | number | Yes | Count of `[ref: ...]` specification links |
| clarificationsRemaining | number | Yes | Count of `[NEEDS CLARIFICATION]` markers |

### PhaseStatus

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| phase | number | Yes | Phase number |
| name | string | Yes | Phase name |
| status | enum: `COMPLETE`, `NEEDS_CLARIFICATION`, `IN_PROGRESS` | Yes | Current state |
| tasks | number | Yes | Task count in this phase |
| file | string | Yes | Path to phase file (phase-N.md) |
| detail | string | No | What needs clarification or what's in progress |

---

## Specification Compliance Guidelines

### How to Ensure Specification Adherence

1. **Before Each Phase**: Complete the Pre-Implementation Specification Gate
2. **During Implementation**: Reference specific solution-design.md sections in each task
3. **After Each Task**: Run Specification Compliance checks
4. **Phase Completion**: Verify all specification requirements are met

### Deviation Protocol

When implementation requires changes from the specification:
1. Document the deviation with clear rationale
2. Obtain approval before proceeding
3. Update solution-design.md when the deviation improves the design
4. Record all deviations in this plan for traceability

## Metadata Reference

- `[blocked_by: T1.1, T1.2 | none]` - Tasks in the same phase that must complete first; earlier phases are implicit blockers
- `[parallel: true]` - Rendered hint: the task shares a suggested wave with another task
- `[component: component-name]` - For multi-component features
- `[ref: document/section; lines: 1, 2-3]` - Links to specifications, patterns, or interfaces and (if applicable) line(s)
- `[activity: type]` - Activity hint for specialist agent selection

### Interfaces Block

Every task names what it consumes and produces, in the SDD's seam vocabulary:

```markdown
**Interfaces**: Consumes `SqlParser.parse` (from T1.1) · Produces `POST /api/v1/sql/validate → 200 {valid}`
```

### Success Criteria

**Validate** = Process verification ("did we follow TDD?")
**Success** = Outcome verification ("does it work correctly?")

```markdown
# Single-line format
- Success: [Criterion] `[ref: requirements/AC-X.Y]`

# Multi-line format
- Success:
  - [ ] [Criterion 1] `[ref: requirements/AC-X.Y]`
  - [ ] [Criterion 2] `[ref: solution/Section]`
```

---

## Context Priming

*GATE: Read all files in this section before starting any implementation.*

**Specification**:

- `docs/specs/001-meeting-transcription/product-requirements.md` - Product Requirements (features F1–F9, Should-haves)
- `docs/specs/001-meeting-transcription/solution-design.md` - Solution Design (seams S1–S7, interfaces, ADR-1…7)
- `docs/specs/001-meeting-transcription/README.md` - Decisions log (D1–D18 and implementation-relevant Class A decisions)
- Reference implementation (MIT): https://github.com/cjpais/Handy — `src-tauri/src/audio_toolkit/{chunking.rs,vad/}`, `engine_supervisor/worker.rs`, `catalog/catalog.json`

**Key Design Decisions**:
- **ADR-1**: Rust sidecar `notey-recorder` owns capture, VAD, transcription, spool and transcript writing; Notey's backend only supervises it over a JSON-lines protocol (types in `notey-recorder-protocol`).
- **ADR-2/3**: Two streams (Me = mic, Them = system tap) ordered by start time; Cohere Transcribe 2 Q8_0 (Nano alternative) through transcribe-cpp 0.6 with Metal; no language hint.
- **ADR-4/5**: The sidecar appends to `transcripts/*.md` directly; the tab is read-only while running; `transcripts/` is gitignored and excluded from the OKF bundle; audio only in app data, deleted after use.
- **D18**: No transcription state in window chrome; everything visible lives in the in-note transcription bar.
- **ADR-6/7**: Local builds signed with a stable self-signed certificate; dependency list approved.

**Implementation Context**:

```bash
# Testing
npm test                                   # vitest: src/**/*.test.ts, cli/**/*.test.ts
(cd src-tauri && cargo test --workspace)   # Rust unit + integration (needs CMake + C++ toolchain)
(cd src-tauri && cargo test -p notey-recorder -- --ignored)   # opt-in: real engine with a downloaded Nano model

# Quality
npm run build                              # tsc type check + vite build
(cd src-tauri && cargo clippy --workspace)

# App
npm run build:recorder                     # NEW (Phase 4): builds + places the sidecar on macOS arm64, no-op elsewhere
npm run tauri dev / npm run tauri build
```

Phases 1–3 build and test on Linux. Phases 4–5 need the user's Apple Silicon Mac (capture, TCC permissions, signing, sleep).

---

## Implementation Phases

Each phase is defined in a separate file. Every task is a vertical tracer bullet — one thin behaviour through every layer, demonstrable on its own — with `[blocked_by: ...]` edges; each phase renders suggested waves derived from those edges. Tasks follow red-green-refactor: **Prime** (understand context), **Test** (red), **Implement** (green), **Validate** (refactor + verify).

> **Tracking Principle**: Track logical units that produce verifiable outcomes. The TDD cycle is the method, not separate tracked items.

- [ ] [Phase 1: Transcription pipeline core](phase-1.md)
- [ ] [Phase 2: Engine, models and sidecar protocol](phase-2.md)
- [ ] [Phase 3: Notey integration](phase-3.md)
- [ ] [Phase 4: macOS capture and packaging](phase-4.md)
- [ ] [Phase 5: Lifecycle and end-to-end validation](phase-5.md)

---

## Plan Verification

Before this plan is ready for implementation, verify:

| Criterion | Status |
|-----------|--------|
| A developer can follow this plan without additional clarification | ✅ |
| Every task produces a verifiable deliverable | ✅ |
| All product-requirements.md acceptance criteria map to specific tasks | ✅ |
| All solution-design.md components have implementation tasks | ✅ |
| Dependencies are explicit with no circular references | ✅ |
| Every task is a tracer bullet with `[blocked_by: ...]` and an Interfaces block | ✅ |
| Suggested waves match the `blocked_by` graph; `[parallel: true]` marks shared waves | ✅ |
| Each task has specification references `[ref: ...]` | ✅ |
| Project commands in Context Priming are accurate | ✅ |
| All phase files exist and are linked from this manifest as `[Phase N: Title](phase-N.md)` | ✅ |

### Traceability (PRD → tasks)

| PRD | Tasks |
|---|---|
| F1 start/stop, one per app, wording, discretion, notices in bar | T3.1, T3.2, T3.3 |
| F2 two streams, order, echo cancellation, toggle | T1.3, T1.4, T4.2, T4.3, T3.4 |
| F3 latency, languages, offline, 20 s cut, no empty lines | T1.2, T1.3, T2.1, T5.2 |
| F4 file name, no-source name, uniqueness, gitignore/exclusion, source untouched, finalise, validation clean | T1.3, T3.2, T3.3 |
| F5 live view read-only, editable after | T3.2 |
| F6 model download, settings, download failure | T2.2, T2.3, T3.4 |
| F7 mic denied, system audio silent | T4.2, T4.3 |
| F8 auto-stop, quit, sleep, reload | T2.4, T5.1, T3.1 |
| F9 deletion, crash recovery, discard, never in vault | T1.4, T1.5, T3.5 |
| Should: levels, recreate deleted transcript | T1.3, T3.3, T4.2, T4.3 |
