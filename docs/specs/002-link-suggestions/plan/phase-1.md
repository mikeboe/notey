---
title: "Phase 1: Ranked `[[` completion"
status: completed
version: "1.0"
phase: 1
---

# Phase 1: Ranked `[[` completion

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: solution/Building Block View › Seams; lines: 190-202]` (S1, S2, S4)
- `[ref: solution/Application Data Models; lines: 256-281]` (NoteSuggestion, SuggestQuery, LinkTargets)
- `[ref: solution/Example: Ranking walkthrough (S1); lines: 306-339]`
- `[ref: solution/Architecture Decisions; lines: 501-530]` (ADR-2, ADR-3, ADR-6)
- `[ref: solution/User Interface & UX; lines: 441-453]` (row rendering)
- `[ref: requirements/Detailed Feature Specifications; lines: 183-207]` (Rules 1–6, edge cases)

**Key Decisions**:
- ADR-6 scoring, tokenizing and excerpt rules are exact; the walkthrough is the oracle for the first tests.
- ADR-3: suggestions only from the current note's vault; `[[` stops offering other vaults.
- CodeMirror must keep the ranking order: `filter: false` (array order is kept), no `validFor` (Gotchas).

**Dependencies**: none (first phase).

**Suggested waves** (derived from `[blocked_by: ...]`; the executor recomputes the frontier after every completed task):
- Wave 1: T1.1
- Wave 2: T1.2
- Wave 3: T1.3

---

## Tasks

Delivers keyword-ranked `[[` completion in the running app: typing `[[acme pricing` lists notes by title, file name, description, tags and body, with a context line, from the current vault only.

- [x] **T1.1 Rank notes by keyword** `[activity: domain-logic]` `[blocked_by: none]`

  **Slice**: Given a vault fixture and a non-empty query, the note ranking returns qualifying notes in score order with a context line, never the current note, at most 20 `[ref: requirements/Feature 1; lines: 108-118]`

  **Interfaces**: Consumes `conceptMetaOf`, the tags helper behind `noteTags`, `splitFrontmatter`, `basename` (existing) · Produces `suggestNotes(files, { from, terms, limit? }) → NoteSuggestion[]` (`path`, `title`, `context`, `score`) for non-empty `terms`

  **Prime**: Ranking walkthrough and ADR-6 `[ref: solution/Example: Ranking walkthrough (S1); lines: 306-339]`; existing tests style in links.test.ts

  **Test**: walkthrough vault → `concepts/pricing.md`, then kickoff, `customers/acme.md` excluded (F1 AC1, AC2); title beats body (AC3); title prefix +100 beats other matches (AC4, Rule 3); two terms sum, a note matching both ranks first (F3 AC3 at the ranking level); context = first body line with a query word, else type + tags, else description; excerpt ≤ 30 chars before match with `…`, ≤ 120 total (AC5, edge case); `from` never returned (AC6); cap 20 (AC8); punctuation stripped (`acme,`), punctuation-only query → empty words (Rule 1); file name without `.md`; ties → shorter path, then alphabetical; regex characters in the query do not throw; ranking test set of ≥ 10 queries with expected note in top 3 (Quality)

  **Implement**: `suggestNotes` and `NoteSuggestion` in the vault note helpers module, plain `indexOf` on lowercased fields; empty `terms` returns `[]` for now (related notes come in T3.1)

  **Validate**: `npm test`; `npm run build` type-checks

  **Success**: Ranking tests and the top-3 test set pass `[ref: requirements/Feature 1]` `[ref: solution/Quality Requirements; lines: 532-542]`

- [x] **T1.2 `[[` uses the ranking, scoped to the current vault** `[activity: frontend-ui]` `[blocked_by: T1.1]`

  **Slice**: In the app, `[[acme pricing` shows the ranked notes of the current vault with title, path and context line; Enter inserts `[Title](relative.md)` exactly as today `[ref: requirements/Feature 3; lines: 128-137]`

  **Interfaces**: Consumes `suggestNotes` (from T1.1), `vaultFiles(root, tree, docs)`, `useVault.version`, `splitPath`/`join` (existing) · Produces `noteSuggester(root, tree, docs, fromPath) → Promise<{ from, prefix, suggest(terms), files } | null>` (S4) and the new `LinkTargets` contract (same shape, S2), with `linkInsertion(trigger, suggestion, from, state)` for the `wiki` trigger

  **Prime**: S4 row and Gotchas (workspace paths, unsaved buffers) `[ref: solution/Seams; lines: 190-202]` `[ref: solution/Implementation Gotchas; lines: 615-622]`; Complex Logic T1 `[ref: solution/Complex Logic; lines: 395-410]`

  **Test**: completion source tested through `EditorState` + `CompletionContext` with a stub `targets()` over a Map fixture: `[[acme` returns options in the suggester's order with `filter: false` in array order; `linkInsertion` for `wiki` replaces `[[q` plus a following `]]` with `[Title](encoded relative path)` (F3 AC1); `targets()` resolving to `null` → no result (Error Handling)

  **Implement**: `noteSuggester` in the vault cache module (built per request from a snapshot of vault texts and open `docs`; ranking caches records per vault; files and notes filtered to the note's vault prefix; prefix stripped before ranking and re-added after); `LinkTargets` changed from `notes` to `suggest`; T1 in `linkCompletion` calls `suggest([q])`; second row line rendered via `addToOptions`; EditorGroups passes the suggester and its vault-scoped `files`; `activateOnTypingDelay: 50`

  **Validate**: `npm test`; `npm run build`; manual: in `npm run dev`, `[[` + a word found only in a note body lists that note; in a two-vault workspace only the current vault's notes appear (F1 AC7); a tag typed but not saved in the open note counts at once

  **Success**: `[[` is ranked and vault-scoped in the running app `[ref: requirements/Feature 1 AC7; Feature 3 AC1]` `[ref: solution/Acceptance Criteria; lines: 544-578]`

- [x] **T1.3 Phase Validation** `[activity: validate]` `[blocked_by: T1.1, T1.2]`

  - Run all Phase 1 tests and `npm run build`. Verify against the S1/S2/S4 contracts and F1 / F3 AC1. Confirm no remaining caller needs `noteRefs`; remove it if unused (SDD Technical Debt).
