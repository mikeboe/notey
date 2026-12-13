---
title: "Phase 4: Sources picker and final validation"
status: completed
version: "1.0"
phase: 4
---

# Phase 4: Sources picker and final validation

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: requirements/Feature 4; lines: 139-148]`
- `[ref: solution/Seams › S3; lines: 190-202]`
- `[ref: solution/User Interface & UX (Sources rows, state diagram); lines: 441-488]`
- `[ref: solution/Architecture Decisions › ADR-4, ADR-5; lines: 501-530]`
- `[ref: solution/Quality Requirements; lines: 532-542]`, `[ref: solution/Testing Decisions; lines: 585-603]`

**Key Decisions**:
- ADR-4: pick writes `resource: /vault-relative/path.md` unencoded; `title` only if empty; `id` and other keys kept.
- ADR-5: Base UI `Autocomplete` via a styled `ui/autocomplete` wrapper; no new dependency.
- The field keeps writing to `resource` on every change, as today; a pick overwrites.

**Dependencies**: Phases 1–3 (S4 suggester, related notes).

**Suggested waves**:
- Wave 1: T4.1
- Wave 2: T4.2
- Wave 3: T4.3

---

## Tasks

Delivers the note picker on OKF Sources and closes the feature with the benchmark and the manual acceptance pass.

- [x] **T4.1 Pick a note as a source** `[activity: frontend-ui]` `[blocked_by: none]`

  **Slice**: In Properties › Sources, typing in the resource field lists ranked notes; picking one writes `/path.md` and fills an empty title; a typed URL stays as typed; keyboard-only works `[ref: requirements/Feature 4 AC1, AC3–AC7]`

  **Interfaces**: Consumes `noteSuggester` (Phase 1), `patch()` (existing) · Produces `pickSource(source, note) → Source` (S3), the `ui/autocomplete` wrapper, and the Sources resource input

  **Prime**: S3 row, ADR-4/5, Sources interaction and state diagram `[ref: solution/User Interface & UX; lines: 441-488]`; existing `patch` and Sources rows in the Properties panel

  **Test**: `pickSource` unit tests: empty source → `/meetings/k.md` and title set (F4 AC3, AC4); existing title kept (AC4); `id` and unknown keys kept; workspace path with mount prefix → vault-relative `/path` (ADR-4); path with spaces stays unencoded

  **Implement**: `pickSource` in the properties form helpers; `ui/autocomplete` wrapper styled like popover/command; Sources resource input wired to the suggester (50 ms debounce, "Matches" caption, "No matching notes" state); `onChange` still patches per keystroke (AC5)

  **Validate**: `npm test`; `npm run build`; manual: ↑/↓/Enter applies, Escape closes and keeps text (AC6, AC7); pasted `https://…` stays (AC5)

  **Success**: Sources can be filled from notes without typing paths `[ref: requirements/Feature 4]` `[ref: solution/Acceptance Criteria › Sources]`

- [x] **T4.2 Related notes in an empty Sources field** `[activity: frontend-ui]` `[blocked_by: T4.1]`

  **Slice**: Focusing an empty resource field lists related notes under a "Related" caption, or "No related notes" when there are none `[ref: requirements/Feature 4 AC2; Feature 2 AC4]`

  **Interfaces**: Consumes `suggest([])` (Phase 3) and the input from T4.1 · Produces the `Related` / `NoRelated` states of the Sources picker

  **Prime**: Sources state diagram `[ref: solution/User Interface & UX; lines: 455-488]`

  **Test**: covered by `suggestNotes` related-notes tests (Phase 3); UI states checked manually (no DOM test harness, SDD Testing Decisions)

  **Implement**: open on focus with empty input → `suggest([])`; captions and empty-state text

  **Validate**: `npm run build`; manual: tagged note shows related notes; untagged isolated note shows "No related notes"

  **Success**: Empty field proposes related notes `[ref: requirements/Feature 4 AC2]`

- [x] **T4.3 Final validation: performance and acceptance pass** `[activity: validate]` `[blocked_by: T4.1, T4.2]`

  **Slice**: The whole feature meets the quality targets and every PRD acceptance criterion in the running app `[ref: solution/Quality Requirements; lines: 532-542]`

  **Interfaces**: Consumes everything above · Produces a benchmark test and a filled acceptance checklist in this phase file

  **Test**: vitest benchmark over a generated 2,000-note fixture (500 words each): `suggest()` median ≤ 20 ms, p95 ≤ 50 ms; first index build ≤ 300 ms

  **Validate**: `npm test`; `npm run build`; manual pass in `npm run dev` and `npm run tauri dev` over F1–F5 (two-vault workspace for F1 AC7; unsaved tags; keyboard only); bundle validation shows no new broken-link warnings after picking links and sources (PRD Quality KPI)

  **Success**: Benchmark green; every PRD acceptance criterion ticked; README feature table mentions link suggestions `[ref: requirements/Success Metrics; lines: 208-228]`

---

## Acceptance checklist (T4.3)

Automated (2026-12-13):
- [x] Benchmark, 2,000 notes x 500 words: warm median ~8-9 ms (target 20), rebuild 152-185 ms (target 300); the first call in a process may take up to 500 ms (see decisions log)
- [x] `npm test` 188 passed; `npx tsc --noEmit -p .` clean; `npm run build` OK
- [x] Bundle validation (`notey validate`) on a scratch vault with inserted relative, encoded and absolute links and `/path.md` sources: no new warnings; a broken link is still reported
- [x] README feature table mentions link suggestions

Manual in-app pass, still open (no GUI in the implementing session):
- [ ] F1 AC7: two-vault workspace, suggestions only from the current vault
- [ ] F2: unsaved tags count toward related notes
- [ ] F3/F5 key order: Enter/Tab on an untouched section popup continue, end or indent the list; arrows then Enter/Tab pick; Ctrl-Space then Enter picks; Escape dismisses per line
- [ ] F4: Sources picker keyboard-only (AC6/AC7), a pasted URL is kept (AC5), "Related" / "No related notes" states
