# Specification: 002-link-suggestions

## Status

| Field | Value |
|-------|-------|
| **Created** | 2026-12-13 |
| **Current Phase** | Implemented |
| **Last Updated** | 2026-12-13 |
| **Mode** | run through |

## Documents

| Document | Status | Notes |
|----------|--------|-------|
| product-requirements.md | completed | Synthesized from the approved brainstorm design; 5 features, 31 AC |
| solution-design.md | completed | 4 in-change seams (S1–S4), ADR-1..7 |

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
| 2026-12-13 | Spec numbered 002 (scaffolded as 001, renamed) | Branch was cut from `main`, which has no `docs/specs/`; spec 001 (meeting transcription) lives on `feat/001-meeting-transcription`, so 001 would collide on merge |
| 2026-12-13 | Start at Requirements, mode "run through" | User choice |
| 2026-12-13 | Keyword ranking only; semantic / embedding search parked | User choice in brainstorm |
| 2026-12-13 | Scope covers editor body (incl. Links / Related / References / Sources sections) and the OKF `sources` field | User choice in brainstorm |
| 2026-12-13 | Client-side ranking over the in-memory vault texts, no Rust index | Brainstorm recommendation, accepted: vault text is already loaded by `vaultFiles`; pure function is unit-testable and reusable by the CLI later |
| 2026-12-13 | Research: Standard mode, Technical + UX perspectives only | Single-feature, client-only change; no auth, no external integration, no personal data beyond existing note content |
| 2026-12-13 | PRD completed; transition to Solution | Run-through mode, no markers left |
| 2026-12-13 | No telemetry; success via ranking test set, benchmark and dogfooding | Notey is local/offline with no analytics; adding telemetry is out of scope |
| 2026-12-13 | Scoping to current vault narrows today's `[[` (lists all vaults) | Follows approved design (ADR-3); cross-vault links climb out of the vault anyway |
| 2026-12-13 | ADR-4 Sources `resource` stored as vault-absolute `/path.md`, unencoded | YAML value, readable, matches placeholder; resolveLink accepts it (Class A) |
| 2026-12-13 | ADR-5 Base UI Autocomplete for the Sources input (no new dependency) | Free text (URLs) must survive; cmdk is a closed picker (Class A) |
| 2026-12-13 | ADR-6 scoring weights title 8 / file 6 / description 4 / tag 3 / body 1, +10 title prefix | Simplest model meeting PRD rules 1–3, tunable via test set (Class A) |
| 2026-12-13 | ADR-7 section-item trigger via explicit startCompletion + per-line Escape dismissal | Empty-query suggestions need explicit activation (Class A) |
| 2026-12-13 | No jsdom; editor tested via EditorState in node, UI rendering verified manually | Keeps test setup unchanged (CON-3) |
| 2026-12-13 | SDD completed; transition to Decomposition | Run-through mode |
| 2026-12-13 | Fresh read run (new subagent): no FAIL, 9 WARN, 8 INFO; all fixed in PRD/SDD | Fixes are clarifications of the approved design, no new scope |
| 2026-12-13 | S4 re-overlays open buffers per `suggest` call and returns vault-scoped `files` | Fresh read: unsaved edits would go stale; `files` had no producer (Class A) |
| 2026-12-13 | CodeMirror typing delay lowered to 50 ms | Fresh read: 100 ms default left no budget for the 100 ms latency target (Class A) |
| 2026-12-13 | Title-prefix bonus +100 (was +10); query punctuation stripped; excerpt ≤30 chars before match, ≤120 total; file name = basename without extension | Fresh read: PRD Rule 3 not guaranteed with summed terms; vague tokenizing/excerpt (Class A) |
| 2026-12-13 | Sources input keeps saving on every keystroke (as today); "No related notes" state added | Fresh read: commit-on-blur was ambiguous; empty-related state missing from the diagram (Class A) |
| 2026-12-13 | `NoteSuggestion.detail` renamed `context`; rendered via `addToOptions`, path in CodeMirror `detail` | Fresh read: two meanings of "detail" (Class A) |
| 2026-12-13 | Decomposition tier: Incremental (override) | Classifier recommended Factory (5 PRD features); the features are one capability on a single ranking with a strict S1→S4→S2/S3 order. User chose Incremental |
| 2026-12-13 | ADR-4..7 and seams confirmed | User confirmation at tier choice |
| 2026-12-13 | Plan: 4 phases / 11 tasks, cut by behaviour (`[[` → `[text](` → related + sections → Sources) instead of by seam | Tracer-bullet rule: each phase is demonstrable in the app; discovery agents skipped (context already gathered by research + fresh read) |
| 2026-12-13 | No prefactor / expand–contract tasks | Only contract change (`LinkTargets`) has a single caller (EditorGroups) |
| 2026-12-13 | Specification finalized; commit + PR, no GitHub sub-issues | User choice |
| 2026-12-13 | Sort by number of qualifying terms before score; `exclude?` removed from S1 row | T1.1 implementer found ADR-6's +100 prefix let a one-term match outrank a two-term match, contradicting F3 AC3; both rules now hold (Class A spec fix) |
| 2026-12-13 | Cold index build target relaxed from 150 ms to 300 ms; per-note record cache keyed by text | Measured ~150 ms (YAML parse dominates, shared parser out of scope); the cache re-parses only changed notes, so the cold build happens once per session (Class A) |
| 2026-12-13 | Parsed-record cache lives in S1 (by path + text); S4 only scopes and overlays buffers; unparseable note is skipped | T1.1 review: avoids two caches doing the same job (Class A, SDD updated) |
| 2026-12-13 | T1.1 APPROVED (review round 2) | 91 tests, warm suggest ~9 ms median on 2,000 notes |
| 2026-12-13 | S4 unmemoised per request (snapshot of `docs`), extra `prefix` field; S1 gets optional `scope` so caches of different vaults don't evict each other; ordering relies on `filter: false` array order, not boost | T1.2 review findings (Class A, SDD updated) |
| 2026-12-13 | T1.2 APPROVED; follow-ups (per-vault cache scope, boost removed) applied | 102 tests; manual app checks deferred to T4.3 (no browser in this run) |
| 2026-12-13 | Phase 1 drift check (Drift, Alignment, Consistency validators): no code defects; spec text aligned (memoisation, boost, prefix/scope, linkInsertion `state`, okf.ts additions, noteRefs removed, 300 ms in phase 4) | Consistency FAILs were spec-internal contradictions left by earlier review fixes |
| 2026-12-13 | Accepted interim gaps: bare `[[` shows nothing until T3.1; `](` note rows lack titles until T2.1 | Closed within this branch before merge |
| 2026-12-13 | Phase 1 completed | T1.1, T1.2 approved; T1.3 validation done; manual app checks deferred to T4.3 |
| 2026-12-13 | T2.1 APPROVED (review round 2): cursor after following `)`, encoded file matching, escaped `\](` ignored | 117 tests |
| 2026-12-13 | T2/T3 pick inserts a closing `)` when none follows | Phase 2 drift check: editor has no closeBrackets, so links stayed unclosed; consistent with `[[` producing a complete link (Class A; implemented with T3.2) |
| 2026-12-13 | Accepted limits: nested balanced brackets in link text fall back to T3; cursor inside an existing target replaces only the part before the cursor | Same limits as INLINE_LINK and the previous `](` completion |
| 2026-12-13 | Phase 2 drift check: PASS (2 WARN, 4 INFO spec text, fixed) | Phase 2 completed |
| 2026-12-13 | T3.1 APPROVED: related notes (tags case-insensitive; score tags 3+n / backlink 2 / folder 1; outgoing links cached per record) | 127 tests; empty-query median ~2 ms |
| 2026-12-13 | T4 heading lookup scans forward from the top (fence state), frontmatter skipped; auto-open only on a fully empty item | T3.2 implementation; backward scan cannot know fence state (Class A, SDD updated) |
| 2026-12-13 | Enter on an auto-opened, un-navigated T4 popup ends the list instead of picking; Tab / arrows + Enter pick | T3.2 review: otherwise the Markdown list-exit gesture (Enter on empty bullet) would insert a link (Class A UX decision) |
| 2026-12-13 | Tab accepts an open link popup (acceptCompletion; falls through to table/indent otherwise) | Tab was unbound for completion; needed for the Enter-ends-list rule (Class A) |
| 2026-12-13 | T3.2 APPROVED (3 review rounds): T4 trigger, dismissal mapped per line, Enter/Tab rules, `)` on T2/T3 pick | 154 tests; key-binding order stays a manual check (no DOM env) |
| 2026-12-13 | Phase 3 drift check: PASS; spec text aligned (forward scan, Enter/Tab, related scoring); bug fixed: T4 must not fire when the item already contains `[`/`(` after the cursor (pick would overwrite an existing link) | Drift WARN-1 was a data-loss bug |
| 2026-12-13 | Section-item state fields/predicates exported as `@internal` test seams | Node tests without a DOM |
| 2026-12-13 | Phase 3 completed | T3.1, T3.2 approved; drift fixed |
| 2026-12-13 | T4.1/T4.2 APPROVED (2 review rounds): Sources picker via Base UI Autocomplete; picks via `item-press`; clearing shows Related; URL = `scheme://` or mailto:/doi:/urn: | 177 tests |
| 2026-12-13 | Sources list may show the previous ranking for ~50 ms while typing; not closed per keystroke | Closing on every keystroke flickered (Class A UX) |
| 2026-12-13 | Tab on an untouched auto-opened T4 popup indents (same rule as Enter) | Quality-loop A11y H1; Tab picks only after navigating (Class A) |
| 2026-12-13 | The T4 popup auto-opens on any document change of the cursor line that leaves an empty T4 item (create, clear, indent/outdent, undo), not on caret arrival alone; a popup opened with Ctrl-Space counts as chosen, so Enter/Tab pick from it | Quality-loop A11y H2; arrow keys must keep moving the caret; Ctrl-Space still opens it (Class A) |
| 2026-12-13 | Phase 4 complete; the drift check was folded into the quality loop's SpecCompliance reviewer (no Critical/High/Medium spec findings) | Same inputs as drift mode, run over the full diff |
| 2026-12-13 | First suggest call in a process may take up to 500 ms; the 300 ms target applies to rebuilds | Cold JIT and module warm-up; measured 233-289 ms locally |
| 2026-12-13 | Quality loop: 2 High fixed (Tab indents and the caret moves on reference bullets), simplify pass applied; manual in-app pass left to the user | 188 tests; spec status implemented |
| 2026-12-13 | The untouched-popup rule (Enter/Tab continue the list or indent) now applies to typed T4 items too, not only empty ones; arrow navigation or Ctrl-Space still lets Enter/Tab pick, and the Ctrl-Space mark survives typing on that item until the cursor leaves it or completion closes | A typed reference must not be silently replaced (Class A, quality-loop open item) |
| 2026-12-13 | Link text inserted by completion is escaped (`escapeLinkText` in `okf.ts`: `\`, `[`, `]` backslash-escaped, line breaks collapsed to a space) | A title like `x](https://e) [` produced a disguised external link; a newline split the link |
| 2026-12-13 | Sources rows are keyed per note (`${path}#${i}`) | Switching notes with the keyboard kept the previous note's picker list, and a pick wrote it into the new note |

## Context

Origin: brainstorm session 2026-12-13. Today `[[` completes note titles only and `](` completes paths only (`src/components/editor/editing.ts`); the OKF Sources `resource` field is a plain input (`src/components/properties/PropertiesPanel.tsx`). Users who don't remember a note's name can't find it while linking. The feature reuses one keyword ranking for editor completion and the Sources picker.

Parking lot: semantic (embedding) search, Rust-side index, ranking in CLI/MCP, cross-vault suggestions.

---
*This file is managed by the specify-meta skill.*
