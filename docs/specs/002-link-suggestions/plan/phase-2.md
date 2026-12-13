---
title: "Phase 2: Link-text targets `[text](`"
status: in_progress
version: "1.0"
phase: 2
---

# Phase 2: Link-text targets `[text](`

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: solution/Complex Logic (T2, T3, attachments, ordering); lines: 395-410]`
- `[ref: solution/Primary Flow; lines: 359-384]`
- `[ref: solution/Implementation Gotchas; lines: 615-622]` (`[text](` bracket balance, images, no `validFor`)
- `[ref: requirements/Feature 3; lines: 128-137]`

**Key Decisions**:
- T2 ranks by `[text, p]` as alternative terms; a pick replaces only `p`.
- Attachments: matched only against `p`, relative to the current note, after the notes, max 20.
- `![alt](` behaves like any T2 (notes first, then files).

**Dependencies**: Phase 1 (S1 ranking, S4 suggester, `LinkTargets` contract, `linkInsertion`).

**Suggested waves**:
- Wave 1: T2.1
- Wave 2: T2.2

---

## Tasks

Delivers suggestions from the words of the link the writer is typing: `[the kickoff with ACME](` lists the kickoff note first and fills in only the target.

- [ ] **T2.1 Rank `](` targets by the link text** `[activity: frontend-ui]` `[blocked_by: none]`

  **Slice**: In the app, typing `[some text](` or `[some text](part` shows notes ranked by the terms `[some text, part]`, then matching non-note files; Enter fills only the target with the encoded relative path; bare `](p` still works; no popup without a trigger `[ref: requirements/Feature 3 AC2–AC7]`

  **Interfaces**: Consumes `LinkTargets.suggest`, `LinkTargets.files`, `linkInsertion` (from Phase 1) · Produces triggers `inline-target` (T2) and `bare-target` (T3) in `linkCompletion`; `linkInsertion` for both

  **Prime**: Complex Logic table rows T2/T3 and the attachments rule `[ref: solution/Complex Logic; lines: 395-410]`

  **Test**: through `EditorState` + `CompletionContext`: `[some text](` → `suggest` called with `["some text"]`, completion `from` at the target start (F3 AC2); `[some text](part` → terms `["some text", "part"]` (AC3); `linkInsertion` replaces only `part` and leaves the link text (AC4); `[a \] b](` keeps the escaped bracket in the text; files listed after notes, matched against `p` only, relative to the note (AC5); `![alt](` behaves as T2; no notes and no files → `null` (AC6); plain text, `[text]` without `(`, and a cursor after a closed `)` → `null` (AC7); `](p` without recoverable `[text` → T3 with terms `[p]`

  **Implement**: trigger detection for T2/T3 in `linkCompletion` reusing the `INLINE_LINK` bracket rule; ordered options with `filter: false` (array order); attachment options appended after the notes; note rows show the title as label again (restores the title lost in `](` rows during Phase 1)

  **Validate**: `npm test`; `npm run build`; manual: write `[the kickoff](` in a demo note and pick a suggestion

  **Success**: The link text drives the suggestions and only the target is filled `[ref: requirements/Feature 3]` `[ref: solution/Acceptance Criteria › Editor]`

- [ ] **T2.2 Phase Validation** `[activity: validate]` `[blocked_by: T2.1]`

  - Run all tests and `npm run build`. Re-check that `[[` (Phase 1) behaviour is unchanged. Verify against F3 AC2–AC7.
