---
title: "Phase 3: Related notes and reference sections"
status: completed
version: "1.0"
phase: 3
---

# Phase 3: Related notes and reference sections

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: requirements/Feature 2; lines: 120-126]`, `[ref: requirements/Feature 5; lines: 152-159]`
- `[ref: requirements/Detailed Feature Specifications › Rule 5; lines: 183-207]`
- `[ref: solution/Example: Ranking walkthrough (empty terms); lines: 306-339]`
- `[ref: solution/Complex Logic (T4, activation, dismissal, heading lookup); lines: 395-410]`
- `[ref: solution/Architecture Decisions › ADR-7; lines: 501-530]`

**Key Decisions**:
- Empty terms → shared tags (more first), then backlinks, then same folder; notes already linked from the current note excluded; each once.
- T4 headings: Links, Related, Related terms, References, Sources (any level, case-insensitive); bullets `-`, `*`, `+`; skip fenced code.
- T4 opens via `startCompletion`; Escape dismissal per line in a `StateField`.

**Dependencies**: Phases 1–2.

**Suggested waves**:
- Wave 1: T3.1
- Wave 2: T3.2
- Wave 3: T3.3

---

## Tasks

Delivers suggestions before anything is typed: an empty bullet under `## Related terms` lists related notes, and picking one writes `- [Title](path.md)`.

- [x] **T3.1 Related notes for an empty query** `[activity: domain-logic]` `[blocked_by: none]`

  **Slice**: The note ranking returns related notes when `terms` is empty, and `[[` with nothing typed shows them in the app `[ref: requirements/Feature 2 AC1–AC4]`

  **Interfaces**: Consumes `localLinks`, `resolveLink`, cached record tags (existing) · Produces `suggestNotes(files, { from, terms: [] })` → related notes (extends S1)

  **Prime**: Rule 5 and the empty-terms walkthrough `[ref: requirements/Detailed Feature Specifications; lines: 183-207]`

  **Test**: shared tags first, ordered by count (F2 AC1); then backlinks, then same folder, no duplicates (AC2); notes the current note links to excluded, including links written as `/abs.md` and `../rel.md` (AC3); no tags, backlinks or siblings → `[]` (AC4); unsaved tags of the current note count (via S4 `docs` overlay, checked manually); context line = type and tags

  **Implement**: related-notes branch in `suggestNotes`

  **Validate**: `npm test`; `npm run build`; manual: `[[` then nothing in a tagged demo note

  **Success**: Related-notes tests pass and `[[` shows them `[ref: requirements/Feature 2]`

- [x] **T3.2 Suggestions on empty bullets in reference sections** `[activity: frontend-ui]` `[blocked_by: T3.1]`

  **Slice**: In the app, pressing Enter on a list under `## Related terms` opens related notes on the new empty bullet; typing narrows by keyword; Tab (or arrows + Enter) turns the item into `- [Title](relative.md)`, while Enter on the untouched popup still ends the list; Escape keeps it closed on that item; other headings stay quiet `[ref: requirements/Feature 5 AC1–AC5]`

  **Interfaces**: Consumes `LinkTargets.suggest` (empty and non-empty terms), `linkInsertion` (Phase 1) · Produces trigger `section-item` (T4), its update listener calling `startCompletion`, and the dismissal `StateField`

  **Prime**: T4 row, Activation and Dismissal `[ref: solution/Complex Logic; lines: 395-410]`

  **Test**: through `EditorState`: an empty `- ` under `## Related terms` → T4 with terms `[]` (F5 AC1); `+ ` and `* ` bullets and `### References` also match; typed words → terms `[words]` (AC2); `linkInsertion` keeps the bullet marker and replaces the item content (AC3); the same bullet under `## Notes` → no T4 (AC4); a bullet inside a fenced code block → no T4; dismissal field: after an Escape transaction on that line, T4 returns `null` until the cursor leaves the line or another line changes (AC5); `[[` and `](` inside such an item still use T1–T3; no related notes → no popup (F2 AC4, editor half)

  **Implement**: T4 detection with the forward heading scan from the top (fence and frontmatter aware), the `startCompletion` listener for empty items, the dismissal `StateField` and an Escape hook that records it

  **Validate**: `npm test`; `npm run build`; manual: create a Glossary Term note, fill `## Related terms` using only the keyboard

  **Success**: Reference sections fill from suggestions without typing link syntax `[ref: requirements/Feature 5]` `[ref: solution/Acceptance Criteria › Section items]`

- [x] **T3.3 Phase Validation** `[activity: validate]` `[blocked_by: T3.1, T3.2]`

  - Run all tests and `npm run build`. Verify F2 and F5 and that T1–T3 behaviour from Phases 1–2 is unchanged.
