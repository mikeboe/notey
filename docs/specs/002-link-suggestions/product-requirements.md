---
title: "Link suggestions: find and link existing notes by keyword"
status: final
version: "1.0"
---

# Product Requirements Document

## Validation Checklist

### CRITICAL GATES (Must Pass)

- [x] All required sections are complete
- [x] No [NEEDS CLARIFICATION] markers remain
- [x] Problem statement is specific and measurable
- [x] Every feature has testable acceptance criteria (Gherkin format)
- [x] No contradictions between sections

### QUALITY CHECKS (Should Pass)

- [ ] Problem is validated by evidence (not assumptions) — evidence is the current code behaviour and the owner's own use; no external user research
- [x] Context → Problem → Solution flow makes sense
- [x] Every persona has at least one user journey
- [x] All MoSCoW categories addressed (Must/Should/Could/Won't)
- [x] Every metric has corresponding tracking events — Notey has no telemetry; metrics are checked by tests and dogfooding (see Tracking Requirements)
- [x] No technical implementation details included
- [x] A new team member could understand this PRD
- [x] **MECE: Personas** — each persona is distinct, all user types represented
- [x] **MECE: Journeys** — each journey is a unique path, all paths covered
- [x] **MECE: Features** — no overlapping user stories, no capability gaps
- [x] **MECE: Acceptance Criteria** — each criterion tests a unique condition, all paths covered

---

## Product Overview

### Vision
While writing a note, the right existing note to link is always one keystroke away, even when the writer only remembers what it was about, not what it is called.

### Problem Statement
Notey's link completion today matches only what the writer already knows exactly:
- `[[` matches note **titles** only.
- Inside `](` it matches **relative file paths** only.
- The OKF `sources` → `resource` field in the Properties panel is a plain text box: the writer must type or paste `/path/to/note.md` by hand.

A writer who remembers "the kickoff where we agreed on ACME pricing" but not that the note is titled "2026-11-04 Kickoff" gets no suggestion. They leave the editor, open Search, find the note, copy its path, and come back. The consequence is fewer links between notes and fewer sources on OKF concepts, which weakens backlinks, the OKF index and bundle validation that all depend on links.

The vault already has keyword search (Search panel) over titles, paths, body text and tags. That knowledge is not available at the moment of linking.

### Value Proposition
- Linking uses the same "what is it about" memory that Search uses, without leaving the line being written.
- The same suggestions appear wherever a link to a note is made: in the note body and in the OKF Sources list.
- When the writer types nothing yet, Notey proposes notes that are probably related (shared tags, links, folder), which surfaces connections the writer did not think of.
- Everything stays local and plain Markdown: inserted links are ordinary relative Markdown links, sources are ordinary `/path.md` resources.

## User Personas

### Primary Persona: Note writer
- **Demographics:** Knowledge worker (consultant, engineer, researcher) who keeps a Notey vault of hundreds to a few thousand Markdown notes; comfortable with Markdown and keyboard shortcuts.
- **Goals:** Write a note quickly and connect it to the existing notes it relates to, without breaking the flow of writing.
- **Pain Points:** Has to remember exact titles or paths; switching to Search and copying paths interrupts writing; links that never get made.

### Secondary Personas

#### Knowledge curator
- **Demographics:** Same tool skills; maintains an OKF bundle (types, sources, verification) for a team or for agents that read the vault.
- **Goals:** Every concept note cites its sources and points to its related concepts, so the bundle validates and agents can follow references.
- **Pain Points:** Filling `sources` means typing vault paths by hand; typos lead to broken-link warnings in validation; related-terms sections stay empty because finding candidates is tedious.

### MECE Check: Personas
- [x] Each persona has distinct goals and pain points (no overlap) — the writer links while drafting; the curator maintains references and sources on concepts
- [x] All user types who interact with this feature are represented (no gaps) — agents using CLI/MCP do not use editor completion and are out of scope (Won't Have)

## User Journey Maps

### Primary User Journey: Link a remembered topic while writing
1. **Awareness:** While writing, the writer wants to point to an earlier note but does not remember its title.
2. **Consideration:** Today: leave the editor for Search, or skip the link. With the feature: start a link in place.
3. **Adoption:** Typing `[[` or a link text followed by `](` already shows suggestions; the matching snippet under each suggestion confirms it is the right note.
4. **Usage:** Writer types `[the kickoff with ACME](`, sees notes ranked by "kickoff" and "ACME" across title, description, tags and body, picks one with Enter; the link target is filled in, the link text stays as typed.
5. **Retention:** Linking is faster than not linking, so it becomes the habit; links feed backlinks and the OKF index.

### Secondary User Journeys

#### Curator: fill a related-terms or links section
1. Curator opens a Glossary Term note and moves to an empty bullet under `## Related terms`.
2. Suggestions appear without typing: notes sharing tags with this one, notes that link here, notes in the same folder.
3. Curator picks several in turn; each becomes a bullet with a Markdown link. Typing narrows the list by keyword.

#### Curator: add a source to an OKF concept
1. Curator clicks **+** in Properties → Sources and starts typing in the resource field.
2. A list of matching notes appears, ranked the same way as in the editor.
3. Picking a note writes its vault-absolute path (`/folder/note.md`) as the resource and, if the source has no title yet, the note's title. Pasting a URL instead keeps the URL.

#### Recovery: no good match
1. Writer types a query that matches nothing.
2. The list says nothing matched (or closes, in the editor); the typed text is kept as is and the writer can continue typing a path, a URL or plain text. Nothing is inserted without an explicit pick.

### MECE Check: Journeys
- [x] Each journey describes a distinct path (no two journeys cover the same actions for the same persona)
- [x] All primary, secondary, and error/recovery paths are mapped (no gaps)
- [x] Every persona has at least one journey

## Feature Requirements

### Must Have Features

#### Feature 1: Keyword-ranked note suggestions
- **User Story:** As a note writer, I want suggestions that match my words against a note's title, file name, description, tags and text so that I find a note by what it is about, not only by its exact name.
- **Acceptance Criteria:**
  - [ ] Given a note titled "2026-11-04 Kickoff" whose body contains "ACME pricing", When the query is "acme pricing", Then that note is in the suggestions
  - [ ] Given a query of several words, When suggestions are listed, Then every listed note contains every word somewhere in title, file name, description, tags or text (case-insensitive)
  - [ ] Given one note matches the query in its title and another only in its body text, When suggestions are listed, Then the title match is listed above the body match
  - [ ] Given a note's title starts with the query, When suggestions are listed, Then it is ranked above notes whose title only contains the query elsewhere
  - [ ] Given a suggestion matched in the body text, When it is shown, Then it displays the matching line excerpt; Given it matched only in title, file name, description or tags, Then it displays its OKF type and tags (or description) instead
  - [ ] Given the note currently being edited, When suggestions are listed, Then it is never among them
  - [ ] Given a workspace with several vaults, When suggestions are listed, Then only notes of the current note's vault appear
  - [ ] Given any query, When suggestions are listed, Then at most 20 notes are shown

#### Feature 2: Related notes when nothing is typed
- **User Story:** As a note writer, I want useful suggestions before I type anything so that I discover notes I should link but did not think of.
- **Acceptance Criteria:**
  - [ ] Given an empty query, When suggestions open, Then notes sharing at least one tag with the current note are listed first, ordered by number of shared tags
  - [ ] Given an empty query, When suggestions open, Then notes that link to the current note follow, then other notes in the same folder
  - [ ] Given an empty query, When the current note already links to a note, Then that note is not suggested
  - [ ] Given a note with no tags, no backlinks and no siblings, When suggestions open with an empty query, Then the list is empty (editor: no popup; Sources: "No related notes" hint)

#### Feature 3: Suggestions in editor links
- **User Story:** As a note writer, I want the ranked suggestions where I already create links (`[[` and `[text](`) so that linking works from the words I am writing.
- **Acceptance Criteria:**
  - [ ] Given the writer types `[[` followed by words, When they pick a suggestion, Then `[[words` (and a closing `]]` if present) is replaced by `[Title](relative/path.md)`, exactly as today
  - [ ] Given the writer typed `[some text](` and nothing after it, When suggestions open, Then they are ranked by "some text"
  - [ ] Given the writer typed `[some text](part`, When suggestions are listed, Then they are ranked by "some text" and "part" together (a match on either is enough to be listed, notes matching both rank first)
  - [ ] Given the writer picks a note inside `](`, When it is inserted, Then only the target is filled with the note's encoded relative path and the link text stays unchanged
  - [ ] Given the writer is inside `](` and the vault has non-note files (images, PDFs), When suggestions are listed, Then matching files still appear, after the notes
  - [ ] Given a query matches nothing, When the writer keeps typing, Then no popup is shown and nothing is inserted
  - [ ] Given the cursor is anywhere else in the text (no `[[`, no `](`), When the writer types, Then no link suggestions appear

#### Feature 4: Note picker for OKF Sources
- **User Story:** As a knowledge curator, I want the Sources resource field to suggest notes so that I add a source without typing paths.
- **Acceptance Criteria:**
  - [ ] Given the resource field has focus, When the curator types, Then ranked note suggestions are listed below it (same ranking as Feature 1)
  - [ ] Given the resource field is empty and focused, When the list opens, Then related notes (Feature 2) are shown
  - [ ] Given the curator picks a note, When it is applied, Then `resource` becomes the note's vault-absolute path (`/folder/note.md`)
  - [ ] Given the source has no title, When a note is picked, Then `title` is set to the note's title; Given it already has a title, Then the title is not changed
  - [ ] Given the curator types or pastes a URL (`https://…`), When they leave the field without picking, Then the URL stays stored exactly as typed (the field keeps saving as you type, as today) and no note is applied
  - [ ] Given the list is open, When the curator presses Escape, Then the list closes and the typed text is kept
  - [ ] Given the list is open, When the curator uses ↑/↓ and Enter, Then the highlighted note is applied (keyboard-only use)

### Should Have Features

#### Feature 5: Suggestions on empty list items in reference sections
- **User Story:** As a knowledge curator, I want suggestions to appear on an empty bullet under a Links / Related / References / Sources heading so that I fill those sections without typing link syntax.
- **Acceptance Criteria:**
  - [ ] Given the cursor is on an empty list item (`- `, `* ` or `+ `) under a heading named `Links`, `Related`, `Related terms`, `References` or `Sources` (any level, case-insensitive), When the item is empty, Then related-note suggestions open
  - [ ] Given the writer types words after the bullet in such a section, When suggestions are listed, Then they are ranked by those words
  - [ ] Given the writer picks a suggestion there, When it is inserted, Then the item becomes `- [Title](relative/path.md)` (keeping the original bullet character)
  - [ ] Given an empty list item under any other heading, When the writer types, Then no suggestions appear automatically
  - [ ] Given the writer dismisses the popup with Escape on such an item, When they keep typing plain text, Then the popup does not reopen on the same item

### Could Have Features
- Highlight the matched words inside suggestion titles and excerpts (beyond the editor's existing bold match marking).
- Show the note's OKF type as a small label in each row.

### Won't Have (This Phase)
- **Semantic / meaning-based search** (embeddings, "similar notes"): keyword only for now.
- **A search index** maintained outside the in-memory vault text.
- **Suggestions in the CLI or MCP server** for agents.
- **Suggestions across vaults** of a workspace.
- **Wikilinks** (`[[Title]]` kept in the text): OKF uses standard Markdown links; `[[` remains a trigger only.
- **Heading anchors** (`note.md#section`) in suggestions.
- **Changes to the Search panel** itself.
- **Picker for the top-level `resource` field** (the concept's own resource), only `sources[].resource`.

### MECE Check: Features
- [x] No two user stories describe the same capability (no overlap across MoSCoW categories) — ranking (F1), empty-query behaviour (F2), editor triggers (F3), Sources picker (F4), section bullets trigger (F5)
- [x] All capabilities needed to solve the problem for every persona are present (no gaps)
- [x] Every feature has testable acceptance criteria
- [x] "Won't Have" explicitly accounts for capabilities that could be confused with in-scope features

## Detailed Feature Specifications

### Feature: Keyword-ranked note suggestions (Feature 1 + 2)
**Description:** One shared ranking decides which notes are suggested and in which order, for every place in the app that offers note suggestions. It takes the current note and a query (possibly empty) and returns at most 20 notes, each with a title, a vault path and one line of context.

**User Flow:**
1. User starts a link (editor) or focuses the Sources resource field.
2. System shows related notes for the empty query, or ranked matches for the typed words.
3. User types more; system re-ranks on every change without noticeable delay.
4. User picks a note with mouse or Enter; system inserts the link or writes the source.

**Business Rules:**
- Rule 1: The query is split into words on whitespace; punctuation at the start or end of a word is dropped (`acme,` → `acme`), words that become empty are ignored; matching is case-insensitive; a note qualifies when every word is found in at least one of: title, file name, OKF `description`, frontmatter tags, body text. (Exception: in `[text](part` the two parts are alternatives, see Feature 3.)
- Rule 2: Where a word is found determines its weight, from highest to lowest: title, file name, description, tags, body. A note's score is the sum over the query words; ties are broken by shorter path, then alphabetically.
- Rule 3: A title that starts with the full query (or, with two alternatives, with either of them) ranks above all other matches among notes that match the same number of alternatives (a note matching both alternatives of `[text](part` always comes first, Feature 3). "File name" means the file name without folder and without the `.md` extension.
- Rule 4: The current note is never suggested; only notes of the current note's vault are considered; only Markdown notes are ranked (other files are appended only in `](` targets).
- Rule 5: Empty query → related notes: shared tags (more shared tags first), then notes linking to the current note, then same-folder notes; notes the current note already links to are excluded; each note appears once.
- Rule 6: Context line: first body line containing a query word; otherwise OKF type and tags; otherwise description.

**Edge Cases:**
- Query contains only punctuation or `[`/`]` characters → treated as empty after trimming → related notes.
- Note with frontmatter but no title → its file name is the title (as everywhere in Notey).
- Very long matching line → excerpt shows at most 30 characters before the match (with a leading `…`) and at most 120 characters in total.
- Vault not yet loaded (first seconds after opening) → no suggestions rather than an error; next keystroke retries.
- Note being edited has unsaved changes → its current editor text is used for its own tags and links (related notes), not the saved file.
- Two notes with the same title → both shown, distinguishable by path.

## Success Metrics

### Key Performance Indicators

- **Adoption:** In the owner's own vault, links created via suggestions replace manual path typing within the first week of use (dogfooding judgement, no telemetry).
- **Engagement:** Not measured (no telemetry, see Constraints).
- **Quality:**
  - Suggestions appear within 100 ms of a keystroke on a vault of 2,000 notes (measured by a benchmark test).
  - For a fixed test vault, the expected note is in the top 3 for every query in the ranking test set.
  - Bundle validation reports no new "Broken link" warnings caused by picked links or sources (links are written by the app, never typed).
- **Business Impact:** More links and sources per note in the owner's vault (spot-check with `notey` CLI validate / backlinks before and after).

### Tracking Requirements

Notey is a local, offline desktop app without telemetry and this feature adds none. Success is checked through tests and manual review:

| Event | Properties | Purpose |
|-------|------------|---------|
| Ranking test set (unit test) | query, expected note, actual rank | Guards ranking quality (top-3 metric) |
| Ranking benchmark (test) | vault size, query, duration | Guards the 100 ms latency target |
| Manual dogfooding review | links / sources added per week | Adoption judgement by the owner |

---

## Constraints and Assumptions

### Constraints
- Local only: no network calls, no telemetry, no new external service.
- Inserted links must stay standard Markdown links usable by OKF validation, backlinks and rename-rewriting that already exist.
- Must work in both the Tauri desktop app and the browser dev mode (in-memory demo vault).
- The current note's vault in a multi-vault workspace is the search scope; absolute `/…` paths start at that vault's root (existing Notey rule).
- No new heavy dependencies for search.

### Assumptions
- Vaults are up to a few thousand notes; the full text of the vault is already loaded in memory for Search and backlinks.
- Keyword search is good enough for the first version; meaning-based search may follow later.
- Writers recognise the right note from title, path and one excerpt line.
- The heading names `Links`, `Related`, `Related terms`, `References`, `Sources` cover the reference sections used in Notey templates and common OKF notes.

## Risks and Mitigations

| Risk | Impact | Likelihood | Mitigation |
|------|--------|------------|------------|
| Popup becomes intrusive (opens on empty bullets in reference sections while the writer wants plain text) | Medium | Medium | Only on empty items under listed headings; Escape suppresses it for that item (F5) |
| Ranking feels wrong (body-text noise outranks the obvious note) | Medium | Medium | Field weights with title first; ranking test set with expected top-3 results |
| Slow on large vaults, keystrokes lag | High | Low | Latency target with a benchmark; result cap of 20 |
| Picked source paths differ from paths written elsewhere (relative vs absolute) | Medium | Low | Sources always use vault-absolute `/path.md`; body links always relative, matching existing conventions |
| Confusion with the existing `[[` behaviour | Low | Low | `[[` keeps its insert format; only the ranking changes |

## Open Questions

- [x] Keyword or semantic search? → Keyword (user decision 2026-12-13)
- [x] Which places? → Editor body including reference sections, and OKF Sources (user decision 2026-12-13)
- [x] Index or in-memory? → In-memory over the already loaded vault text (brainstorm decision)

No open questions remain.

---

## Supporting Research

### Competitive Analysis
- **Obsidian:** `[[` completion over note names and aliases, with fuzzy matching on names; full-text matches are not used in link completion. Notey would go further by matching body text and OKF metadata.
- **Logseq / Roam:** page-reference search on `[[` / `((` over page titles and block text; shows the matching block — the same idea as the excerpt line here.
- **Notion:** `@` / `[[` page mentions search titles plus recent pages; empty query shows recent pages. Notey uses related notes instead of recent pages for the empty state.

### User Research
No formal research. Evidence: current behaviour in `src/components/editor/editing.ts` (title-only and path-only completion) and the plain resource input in `src/components/properties/PropertiesPanel.tsx`; owner's request in the brainstorm session of 2026-12-13.

### Market Data
Not applicable: internal open tool, no commercial targets.
