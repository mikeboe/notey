---
title: "Link suggestions: find and link existing notes by keyword"
status: final
version: "1.0"
---

# Solution Design Document

## Validation Checklist

### CRITICAL GATES (Must Pass)

- [x] All required sections are complete
- [x] No [NEEDS CLARIFICATION] markers remain
- [x] Architecture pattern is clearly stated with rationale
- [x] **All architecture decisions confirmed by user** — ADR-1..3 in brainstorm, ADR-4..7 on 2026-12-13
- [x] Every interface has specification
- [x] **Seams confirmed by user** — confirmed with the decomposition choice, 2026-12-13

### QUALITY CHECKS (Should Pass)

- [x] All context sources are listed with relevance ratings
- [x] Project commands are discovered from actual project files
- [x] Constraints → Strategy → Design → Implementation path is logical
- [x] Every component in diagram has directory mapping
- [x] Error handling covers all error types
- [x] Quality requirements are specific and measurable
- [x] Component names consistent across diagrams
- [x] A developer could implement from this design
- [x] Implementation examples use actual schema column names (not pseudocode), verified against migration files — n/a, no database
- [x] Complex queries include traced walkthroughs with example data showing how the logic evaluates
- [x] **MECE: Components** — each component has a single distinct responsibility, every PRD requirement maps to exactly one component
- [x] **MECE: Interfaces** — no duplicate interfaces serving the same path, all communication paths documented
- [x] **MECE: Data Models** — each entity owns a distinct slice of the domain, all required data is modeled
- [x] **MECE: Acceptance Criteria** — each EARS criterion is unique, every PRD criterion has a corresponding system-level criterion
- [x] **Testing decisions** — every test seam has a row, mocked vs faked is decided, out-of-scope is stated

---

## Constraints

- **CON-1** Client-only TypeScript (React 19, CodeMirror 6, Base UI via shadcn wrappers). No Rust change, no network, no telemetry.
- **CON-2** No new runtime dependency. Everything needed is already installed: `@codemirror/autocomplete`, and the Base UI `Autocomplete` component inside the existing `@base-ui/react` package.
- **CON-3** Tests run in vitest with `environment: "node"`. There is no DOM test setup (no jsdom, no testing-library), so behaviour must be testable through pure functions and CodeMirror `EditorState`, which runs without a DOM.
- **CON-4** Links stay standard Markdown and follow the existing conventions:
  - Body links are relative and encoded with `encodeLink`.
  - Absolute paths start at the root of the note's own vault, never at the workspace root.
- **CON-5** Must behave the same in Tauri and in browser dev mode, because both read the vault through the same `vaultFiles` cache.

## Implementation Context

### Required Context Sources

#### Documentation Context
```yaml
- doc: docs/specs/002-link-suggestions/product-requirements.md
  relevance: HIGH
  why: "Features F1–F5, business rules, acceptance criteria"
- doc: README.md
  relevance: MEDIUM
  why: "Workspace (multi-vault) rules: absolute links start at the note's vault; OKF frontmatter form"
- url: https://codemirror.net/docs/ref/#autocomplete
  relevance: HIGH
  why: "CompletionSource, CompletionResult.filter / validFor, Completion.boost, startCompletion"
- url: https://base-ui.com/react/components/autocomplete
  relevance: HIGH
  why: "Free-text input with a suggestion list (keeps typed URLs), keyboard navigation"
```

#### Code Context
```yaml
- file: src/lib/links.ts
  relevance: HIGH
  why: "Home of the vault note helpers (searchVault, backlinks, noteTags, relativePath); the ranking lives here"
- file: src/lib/okf.ts
  relevance: HIGH
  why: "conceptMeta (title, description, type), localLinks, resolveLink, encodeLink, titleFromPath"
- file: src/lib/vault.ts
  relevance: HIGH
  why: "vaultFiles cache with open-buffer overlay, useVault.version invalidation, noteRefs memo pattern"
- file: src/lib/workspace.ts
  relevance: HIGH
  why: "splitPath / join: which vault a workspace path belongs to and its vault-relative path"
- file: src/components/editor/editing.ts
  relevance: HIGH
  why: "linkCompletion: current `[[` and `](` completion, LinkTargets contract"
- file: src/components/editor/EditorGroups.tsx
  relevance: HIGH
  why: "Supplies linkTargets to MarkdownEditor per open note"
- file: src/components/properties/PropertiesPanel.tsx
  relevance: HIGH
  why: "Sources editor; patch() writes frontmatter into the live buffer"
- file: src/components/properties/okfFields.ts
  relevance: MEDIUM
  why: "Pure helpers for the properties form (asList etc.); the source-pick rule goes here"
- file: src/components/ui/command.tsx, src/components/ui/input.tsx
  relevance: LOW
  why: "Styling reference for list rows and inputs"
- file: src/lib/links.test.ts
  relevance: MEDIUM
  why: "Test style for vault helpers (Map<path,text> fixtures)"
- file: package.json, vite.config.ts
  relevance: MEDIUM
  why: "Scripts, vitest config (node env, *.test.ts only)"
```

#### External APIs (if applicable)
None.

### Implementation Boundaries

- **Must Preserve:**
  - The insert format of `[[`, which is `[Title](relative.md)`.
  - Encoding of link targets.
  - The order of frontmatter keys and comments, which `updateFrontmatter` already preserves.
  - The Search panel behaviour.
  - The existing `MarkdownEditor` props contract, apart from the shape of the `linkTargets` payload.
- **Can Modify:** `LinkTargets` and `linkCompletion`, the `linkTargets` callback in EditorGroups, the Sources row in PropertiesPanel, and the helpers in `links.ts`, `vault.ts` and `okfFields.ts`.
- **Must Not Touch:** the Rust backend, CLI/MCP, the OKF validation rules, `searchVault`, and the rename link rewriting.

### External Interfaces

#### System Context Diagram

```mermaid
graph LR
    Writer[Note writer / curator] -->|types in editor| Editor[Markdown editor: link completion]
    Writer -->|types in Sources resource| Props[Properties panel: Sources picker]
    Editor -->|query + current note| Suggester[Vault note suggester]
    Props -->|query + current note| Suggester
    Suggester -->|vault texts incl. open buffers| VaultCache[Vault text cache]
    Suggester -->|rank| Ranking[Note ranking]
```

#### Interface Specifications

```yaml
# Inbound: user input only (keyboard / mouse in editor and Properties panel)
# Outbound: none (no network, no backend calls beyond the existing vault file reads)
# Data: reads the in-memory vault texts; writes only the open note's buffer
#   (editor insert, or frontmatter `sources` via the existing patch path)
```

### Cross-Component Boundaries (if applicable)

This is a single-application, single-process change. The editor and the Properties panel both call the vault note suggester and never call each other.

### Project Commands

```bash
# Core Commands (from package.json)
Install: npm install
Dev (browser, demo vault): npm run dev
Dev (desktop): npm run tauri dev
Test: npm test                     # vitest run, src/**/*.test.ts and cli/**/*.test.ts
Typecheck + build: npm run build   # tsc && vite build
```

## Solution Strategy

- **Architecture Pattern:** one pure ranking function and one thin vault-scoped adapter, both used by two UI entry points.
  - The ranking is a pure function over `Map<path, text>`, in the same module as `searchVault`, `backlinks` and `noteTags`.
  - The adapter is the **vault note suggester**. It scopes the cached vault texts to the current note's vault, overlays unsaved buffers and calls the ranking; it is built per completion request. The ranking itself caches parsed note records per vault (scope) by path and text.
- **Integration Approach:**
  - The editor's existing `linkCompletion` stops filtering titles itself and asks the suggester instead. It also gains two new triggers: `[text](` and empty bullets in reference sections.
  - The Sources resource input becomes a Base UI `Autocomplete` fed by the same suggester.
- **Justification:**
  - Vault texts are already in memory (`vaultFiles`), so a full scan of a few thousand notes per query is cheap.
  - A pure function can be unit-tested in the node test environment.
  - One ranking for both places keeps the results identical.
  - This was the brainstorm recommendation and the user accepted it.
- **Key Decisions:** ADR-1 to ADR-7 below.

## Building Block View

### Components

```mermaid
graph LR
    LC[Link completion<br/>editor] -->|suggest terms| NS[Vault note suggester]
    SP[Sources picker<br/>Properties panel] -->|suggest query| NS
    SP -->|pick| SPR[Source pick rule]
    NS -->|scoped texts| VC[Vault text cache]
    NS -->|scoped workspace path| WS[Workspace path split]
    NS -->|rank| NR[Note ranking]
    NR -->|title, description, type| CM[Concept metadata]
    NR -->|tags, backlinks, links| LH[Link helpers]
```

### Seams

| Seam | Module | Interface (what a caller must know) | Existing / New | In / Out of change | Test seam |
|------|--------|-------------------------------------|----------------|--------------------|-----------|
| S1 | **Note ranking** (vault note helpers) | `suggestNotes(files, { from, terms, limit?, scope? }) → NoteSuggestion[]`. A pure function. `files` holds vault-relative paths mapped to text, all from one vault. Empty `terms` returns related notes. Never returns `from`. Returns at most `limit` results (default 20). Never throws; a note whose frontmatter it cannot parse is ranked on its path and body. Keeps a module-level cache of parsed note records per `scope` (the vault's workspace prefix), keyed by path and reused only while the text is identical (bounded per vault) | New | In | Yes |
| S2 | **Link completion** (editor editing) | `linkCompletion(targets)`, a CodeMirror extension. `targets()` resolves to `{ from, prefix, suggest(terms) → NoteSuggestion[], files }` (the S4 result) or `null` (vault not ready, so no popup). It recognises four triggers (see Complex Logic). Picking a note dispatches exactly one change built by `linkInsertion(trigger, suggestion, from, state)` (`state` only to look ahead for a closing `]]` (T1) or `)` (T2/T3)) | Existing (contract changes) | In | Yes: the completion source through `EditorState` and `linkInsertion` as a pure function |
| S3 | **Source pick rule** (properties form helpers) | `pickSource(source, note) → Source`. Sets `resource` to `/<vault-relative path>`, unencoded. Sets `title` only when the source has none. Keeps `id` and any other keys | New | In | Yes |
| S4 | **Vault note suggester** (vault cache) | `noteSuggester(root, tree, docs, fromPath) → Promise<{ from, suggest(terms), files } \| null>`. Scopes to `splitPath(root, fromPath).prefix`: `files` are all files (notes and attachments) of that vault only, from `tree`. Paths in and out are workspace paths, so callers never see the mount prefix logic. It holds no index of its own (S1 caches parsed records by path and text); it is built per completion request from a snapshot of open buffers (`docs`, including the current note), deliberately unmemoised (O(N) copy is negligible next to ranking), and adds a `prefix` field (the vault's workspace prefix) for display; its `suggest` passes the prefix as `scope` to S1 so cached records of different vaults never evict each other. Open buffers replace their saved entries, so unsaved tags and links count immediately | New | In | No: thin glue over S1 and the existing cache, exercised manually |
| S5 | **Vault text cache** | `vaultFiles(root, tree, docs)`, `useVault.version` | Existing | Out, held stable | — |
| S6 | **Workspace path split** | `splitPath`, `join` | Existing | Out, held stable | — |
| S7 | **Concept metadata and link helpers** | `conceptMeta`, `noteTags`, `backlinks`, `localLinks`, `resolveLink`, `relativePath`, `encodeLink` | Existing | Out, held stable | — |

The Sources picker UI in the Properties panel is a consumer of S3 and S4, not a seam of its own: the panel contains only wiring.

### Directory Map

**Component**: notey web UI (`src/`)
```
src/
├── lib/
│   ├── links.ts               # MODIFY: add suggestNotes + NoteSuggestion (S1)
│   ├── links.test.ts          # MODIFY: ranking, related notes, benchmark tests
│   └── vault.ts               # MODIFY: add noteSuggester (S4); noteRefs removed (no callers left)
│   ├── okf.ts                 # MODIFY (additions only): conceptMetaOf (meta from parsed frontmatter), allFiles (moved from EditorGroups)
│   └── links.cache.test.ts    # NEW: per-vault record cache
├── components/
│   ├── editor/
│   │   ├── editing.ts         # MODIFY: linkCompletion triggers + linkInsertion (S2), LinkTargets shape
│   │   ├── editing.test.ts    # NEW: completion source via EditorState, linkInsertion
│   │   └── EditorGroups.tsx   # MODIFY: linkTargets → noteSuggester for the open note
│   └── properties/
│       ├── okfFields.ts       # MODIFY: add pickSource (S3)
│       ├── okfFields.test.ts  # NEW: pickSource
│       ├── PropertiesPanel.tsx# MODIFY: Sources resource input → SourceResourceInput
│       └── SourceResourceInput.tsx # NEW: Base UI Autocomplete wrapper (no logic beyond wiring)
└── components/ui/
    └── autocomplete.tsx       # NEW (only if needed): shadcn-style styled wrapper of @base-ui/react/autocomplete
```

### MECE Check: Components
- [x] Each component has a single responsibility.
  - Note ranking decides which notes appear and in what order.
  - The suggester decides which vault and which texts.
  - Link completion decides when the list opens and what gets inserted.
  - The source pick rule decides what a pick writes into a source.
  - The Sources picker is UI wiring only.
- [x] Every PRD requirement maps to exactly one component.
  - F1 and F2 go to Note ranking; vault scoping (F1 AC7) goes to the suggester.
  - F3 and F5 go to Link completion.
  - F4 goes to the Source pick rule (data) and the Sources picker (interaction).
- [x] No component duplicates another. `searchVault` stays Search's own: it reports line hits rather than ranked suggestions, and the boundaries say not to touch it.

### Interface Specifications

#### Interface Documentation References

```yaml
- doc: docs/specs/002-link-suggestions/solution-design.md (this file)
  relevance: HIGH
  why: "Only spec of the new internal interfaces; no external API"
```

#### Data Storage Changes
None. No database. The only persisted effect is note text: an inserted Markdown link, or a frontmatter `sources[].resource` / `title` entry, written through the existing editor buffer and auto-save.

#### Internal API Changes
None. There are no endpoints. The internal TypeScript interfaces are listed under Application Data Models.

#### Application Data Models

```pseudocode
ENTITY: NoteSuggestion (NEW, returned by S1 and S4)
  FIELDS:
    path: string       # S1: vault-relative; S4: workspace path
    title: string      # conceptMeta title (frontmatter title → H1 → file name)
    context: string    # one context line (PRD Rule 6); shown as the row's second line, not CodeMirror's `detail` slot
    score: number      # for ordering and tests only; not shown

ENTITY: SuggestQuery (NEW, input of S1)
  FIELDS:
    from: string       # current note, vault-relative
    terms: string[]    # alternatives; each term is split into words (AND inside a term)
    limit?: number     # default 20
    scope?: string     # cache partition: the vault's workspace prefix ("" for a single vault)

ENTITY: LinkTargets (MODIFIED, S2 contract)
  FIELDS:
    from: string                                   # workspace path of the open note (unchanged)
    prefix: string                                 # the vault's workspace prefix ("" single vault); to show vault-relative paths
    suggest(terms: string[]): NoteSuggestion[]     # NEW, replaces `notes`
    files: string[]                                # all files of the note's vault only (attachments for `](`), workspace paths; produced by S4
  REMOVED: notes: { path, title }[]

ENTITY: Source (EXISTING frontmatter shape, unchanged)
  FIELDS: id?: string, resource?: string, title?: string, other keys kept
```

#### Integration Points

```yaml
# Inter-component (same process)
- from: Link completion
  to: Vault note suggester
  protocol: async function call per completion request (targets()), then sync suggest()
  data_flow: "query terms in, NoteSuggestion[] out"
- from: Sources picker
  to: Vault note suggester + Source pick rule
  protocol: async load on focus, sync suggest per input change, pickSource on select
  data_flow: "query in; Source patch out via existing patch()"
# External: none
```

### MECE Check: Interfaces & Data Models
- [x] No duplicate interfaces: both UI paths go through S4. S1 is called only by S4 and the tests.
- [x] All communication paths are documented: editor → S4, panel → S4 and S3, S4 → cache, workspace and ranking.
- [x] Every entity owns a distinct part of the domain: a NoteSuggestion is a result, a SuggestQuery is ranking input, LinkTargets is the editor contract, a Source is frontmatter.
- [x] Every required piece of data is modelled.

### Implementation Examples

#### Example: Ranking walkthrough (S1)

Fixture vault (vault-relative paths):

| path | title | description | tags | body excerpt |
|---|---|---|---|---|
| `meetings/2026-11-04-kickoff.md` | 2026-11-04 Kickoff | Kickoff with ACME | acme, meeting | "pricing tiers agreed with ACME" |
| `customers/acme.md` | ACME | Customer profile | acme, customer | "main contact …" |
| `concepts/pricing.md` | Pricing Model | — | pricing | "tiers for ACME and others" |
| `daily/2026-12-01.md` | 2026-12-01 | — | — | "call acme about invoice" |

Query: `terms = ["acme pricing"]`, so one term with the words `acme` and `pricing`.

Weights per word, taking the best field only: title 8, file name 6, description 4, tag 3, body 1. A title that starts with a term adds +100 once. Among equal scores, shorter paths come first, then alphabetical order.

| note | acme | pricing | qualifies (all words) | score |
|---|---|---|---|---|
| kickoff | description 4 | body 1 | yes | 5 |
| customers/acme | title 8 | — | **no** (pricing missing) | — |
| concepts/pricing | body 1 | title 8 | yes | 9 |
| daily | body 1 | — | no | — |

Result: `concepts/pricing.md` (9), then `meetings/2026-11-04-kickoff.md` (5). The kickoff's context line is `pricing tiers agreed with ACME`, the first body line containing a word.

Same vault with `terms = ["the kickoff with ACME", "pric"]` (`[text](part`):
- Term A's words are `the kickoff with acme`. Stop words are not removed, so `the` and `with` must also match. The kickoff body contains them, so A qualifies for the kickoff only.
- Term B (`pric`) qualifies for pricing (title 8) and for the kickoff (body 1).
- Scores add up over the terms that qualify: kickoff = A + B (2 terms), pricing = B + 100 title prefix (1 term). The kickoff ranks first because notes are sorted by the number of qualifying terms before score, as PRD F3 AC3 requires.

Empty `terms`, `from = meetings/2026-11-04-kickoff.md` (tags acme, meeting; it links to `customers/acme.md`):
- Related-notes scoring: shared tags 3 + count (tags compared case-insensitively), backlink 2, same folder 1; ties by shorter path, then alphabetical.
- shared tags: `customers/acme.md` (1 tag), but the kickoff already links to it, so it is excluded
- backlinks to the kickoff: e.g. `daily/2026-12-01.md` if it links there
- same folder: other `meetings/*`
- The output follows that order, with no duplicates and at most `limit` notes.

#### Test Examples as Interface Documentation

```typescript
// links.test.ts: S1
const v = new Map([
  ["meetings/2026-11-04-kickoff.md", "---\ntitle: 2026-11-04 Kickoff\ndescription: Kickoff with ACME\ntags: [acme, meeting]\n---\npricing tiers agreed with ACME\n"],
  ["concepts/pricing.md", "# Pricing Model\n\ntiers for ACME and others\n"],
]);
expect(suggestNotes(v, { from: "x.md", terms: ["acme pricing"] }).map((s) => s.path))
  .toEqual(["concepts/pricing.md", "meetings/2026-11-04-kickoff.md"]);

// okfFields.test.ts: S3
expect(pickSource({ id: "s1", resource: "" }, { path: "meetings/k.md", title: "Kickoff" }))
  .toEqual({ id: "s1", resource: "/meetings/k.md", title: "Kickoff" });
```

## Runtime View

### Primary Flow

#### Primary Flow: Writer completes `[the kickoff with ACME](`
1. The writer types `(` after `]`. CodeMirror calls the completion source after its typing delay, set to 50 ms (`activateOnTypingDelay: 50`; default is 100).
2. The source detects the `inline-target` trigger: link text `the kickoff with ACME`, typed target `""`.
3. `targets()` builds the suggester for the open note from a snapshot of the vault texts and open buffers (per request; parsed records are cached in the ranking).
4. `suggest(["the kickoff with ACME"])` returns up to 20 notes. Matching vault files that are not notes are appended after them.
5. CodeMirror shows rows with the title, the path and the context line, in exactly the given order.
6. The writer presses Enter. `linkInsertion` replaces only the target part with the encoded relative path, inserts a closing `)` if none follows (the editor does not auto-close brackets), and puts the cursor after the `)`.

```mermaid
sequenceDiagram
    actor W as Writer
    participant LC as Link completion
    participant NS as Vault note suggester
    participant NR as Note ranking
    W->>LC: types "[the kickoff with ACME]("
    LC->>NS: targets() (built per request)
    LC->>NS: suggest(["the kickoff with ACME"])
    NS->>NR: suggestNotes(scoped files, query)
    NR-->>NS: NoteSuggestion[]
    NS-->>LC: suggestions (workspace paths)
    LC-->>W: popup (ordered)
    W->>LC: Enter
    LC->>LC: linkInsertion → one change
```

### Error Handling

- **Vault not loaded yet / note outside any vault** (`splitPath` returns null): the suggester returns `null`, the source returns `null`, and no popup appears. The Sources picker shows an empty list. Nothing throws.
- **`vaultFiles` read failure:** caught in the suggester; same behaviour as above. Logged with `console.warn` once per vault version, with no toast, because typing must never raise toasts.
- **Malformed frontmatter in a note:** `splitFrontmatter` / `conceptMeta` already fall back. The note is ranked on what parses, at minimum its file name.
- **Stale completion request** (`ctx.aborted` after the await): return `null`, as the code does today.
- **Pick in Sources fails to patch** (YAML error): the existing `patch()` catch shows a toast. Unchanged.
- **Query with regex or special characters:** matching is plain `indexOf` on lowercased text, never `RegExp`, so no injection or exception is possible.

### Complex Logic (if applicable)

**Trigger detection in link completion (S2).** Text before the cursor on the current line decides the trigger, checked in this order:

| # | Trigger | Pattern before cursor | `terms` | Replaced range on pick | Inserted text |
|---|---|---|---|---|---|
| T1 | `wiki` | `[[q` (no `]` in q) | `[q]` | `[[q` plus a following `]]` if present | `[Title](rel.md)` |
| T2 | `inline-target` | `[text](p`, with `text` balanced and no `)` or whitespace in `p` | `[text, p]` (empty ones dropped) | only `p` | `rel.md` (encoded) |
| T3 | `bare-target` | `](p` not preceded by `\`, without a recoverable `[text` on the line | `[p]` | only `p` | `rel.md` (encoded) |
| T4 | `section-item` | the line is a list item `^\s*[-*+]\s+q` whose nearest heading above matches `^(links\|related( terms)?\|references\|sources)$` (case-insensitive, trimmed, any level), and the whole item content (not only `q` before the cursor) contains no `[` or `(` | `[q]` | from after the bullet marker to the end of the line | `[Title](rel.md)` |

- **Activation.** T1 to T3 open while typing, as today. T4 accepts `-`, `*` and `+` bullets; new bullets come from the Markdown keymap's list continuation on Enter, already active in the editor. T4 opens explicitly: a small update listener calls `startCompletion` when a document change on the cursor line leaves an empty T4 item (new bullet after Enter, a fresh `- `, or an item just cleared). Moving the caret onto an existing empty item does not open it, so the arrow keys keep moving the caret; Ctrl-Space opens it there. It also stays open while typing because the source matches T4 on every keystroke.
- **Dismissal (F5 AC5).** A `StateField` stores the line start of the last T4 item dismissed with Escape (or closed by Enter on an untouched popup), mapped with its line. The source returns `null` for T4 on that line until the document changes on a different line or the cursor leaves the line. Dismissal does not affect T1 to T3.
- **Ordering.** The result uses `filter: false`, which makes CodeMirror keep the array order (boost is ignored in that mode), so the ranking order is the array order. No `validFor` is set, so every keystroke asks the source again, which re-ranks.
- **Attachments (T2, T3).** Vault files that are not notes are appended to the array after the note suggestions. They are matched only against the typed target `p` (never the link text), as a case-insensitive substring of the file's path relative to the current note (the string that would be inserted, encoded, or unencoded as typed). With an empty `p`, all of them qualify, as today. At most 20.
- **Heading lookup.** Scan forward from the top of the document (after the YAML frontmatter) to the cursor line, tracking ``` and ~~~ fence state, and keep the last ATX heading (`^#{1,6}\s`, closing `#`s stripped) outside fences. A backward scan cannot tell whether a line is inside a fence. Cost is O(lines above the cursor) and runs only after the cheap list-item checks pass. The popup opens on its own only when the whole item is empty and was just created or cleared. On any T4 item, empty or typed, Enter or Tab on a popup whose first row is still selected and that was neither navigated nor opened with Ctrl-Space closes it; Enter then ends or continues the list and Tab indents the bullet, as usual. A typed reference (`- Interview notes`) is therefore never silently replaced by the top match. Arrow keys + Enter or Tab pick; so do Enter or Tab on a popup opened with Ctrl-Space, which marks the item (empty or typed) as explicitly opened. Unlike the navigation mark, which any document change resets, that mark survives typing on the same item (mapped like the dismissal) and is cleared when the cursor leaves the line, the document changes on another line, or completion closes.

## Deployment View

No change. The feature ships with the next desktop build and in browser dev mode. It needs no configuration or feature flag, and no data migration.

## Cross-Cutting Concepts

### Pattern Documentation

```yaml
# Existing patterns used
- pattern: Pure vault helpers over Map<path,text> (links.ts: searchVault, backlinks)
  relevance: HIGH
  why: "Note ranking follows the same shape and test style"
- pattern: Text-keyed record cache (links.ts: parsed note records reused while the text is identical)
  relevance: HIGH
  why: "Only changed notes are re-parsed; no explicit version invalidation needed"
- pattern: CodeMirror extension factories with callbacks via ref (MarkdownEditor: cb.current)
  relevance: MEDIUM
  why: "linkTargets stays a callback so the editor need not be recreated"
- pattern: Frontmatter edits through patch()/updateFrontmatter (PropertiesPanel)
  relevance: HIGH
  why: "Sources pick writes through the same path, preserving YAML comments and key order"

# New patterns
- pattern: Base UI Autocomplete styled as a shadcn ui/ component
  relevance: MEDIUM
  why: "First free-text-with-suggestions input in the app; reusable later (e.g. top-level resource)"
```

### User Interface & UX (if applicable)

**Information Architecture:**
- There are no new screens. Suggestions appear inline in the editor's existing completion popup and under the Sources resource input.

**Design System:**
- Editor: the existing `.cm-tooltip-autocomplete` theme in MarkdownEditor (label 13px, detail 11px at 0.6 opacity). Allow two-line rows: title plus path on the first line, the context line below.
- Sources: a new `ui/autocomplete` wrapper that reuses the Popover and Command visual tokens (border, `bg-popover`, `accent` for the highlighted row, 13px text). The input keeps `h-7`.

**Interaction Design:**
- Editor rows: CodeMirror `label` is the title, CodeMirror `detail` is the vault-relative path (shortened from the left), and `NoteSuggestion.context` is rendered as a second line through the `addToOptions` render hook (no `info` panel). Enter or Tab (bound by `linkCompletion`) inserts, except on an untouched T4 popup (any T4 item, empty or typed, first row selected, not navigated, not opened with Ctrl-Space), where they continue the list or indent (see Complex Logic); Escape closes. The inserted link text is the note title escaped with `escapeLinkText` (`\`, `[`, `]` backslash-escaped, line breaks collapsed to a space).
- Sources: open on focus. With an empty input the list shows related notes under a "Related" caption; with text it shows "Matches". If nothing matches, the list shows "No matching notes"; with an empty input and no related notes it shows "No related notes". The typed text (e.g. a URL) is saved as typed, as today. ↑/↓/Enter/Escape work, and Enter with no highlighted row just closes the list.
- Accessibility: Base UI Autocomplete provides combobox ARIA (`aria-expanded`, `aria-activedescendant`, listbox). The CodeMirror completion popup already exposes listbox ARIA.

#### UI Visualization Guide

**Entry Points**
```
Editor                                          Properties › Sources
We agreed on pricing in [the kickoff](▌         ┌──────────────────────────────────┐
  ┌────────────────────────────────────────┐    │ s1 │ title                  │ 🗑  │
  │ 2026-11-04 Kickoff   meetings/2026-11… │    │ /mee▌                             │
  │   pricing tiers agreed with ACME       │    │ ┌──────────────────────────────┐ │
  │ Pricing Model        concepts/pricing  │    │ │ Matches                      │ │
  │   Concept · #pricing                   │    │ │ 2026-11-04 Kickoff           │ │
  └────────────────────────────────────────┘    │ │   /meetings/2026-11-04-kick… │ │
                                                │ └──────────────────────────────┘ │
## Related terms                                └──────────────────────────────────┘
- ▌  ← related notes open here
```

**Component States** (Sources picker)
```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Related: focus, empty input
    Closed --> NoRelated: focus, empty input, no related notes
    NoRelated --> Matches: type
    NoRelated --> Closed: Escape / blur
    Closed --> Matches: focus, text
    Related --> Matches: type
    Matches --> Related: clear input
    Matches --> Empty: no match
    Empty --> Matches: type
    Related --> Closed: pick / Escape / blur
    Matches --> Closed: pick / Escape / blur
    Empty --> Closed: Escape / blur (text kept)
```

### System-Wide Patterns

- Security: there is no new attack surface. The feature makes no network calls, reads only notes already in memory, writes only the open buffer, and never interprets queries as regex or HTML. Excerpts are rendered as text nodes, never as HTML.
- Error Handling: local and silent while typing (see Runtime View).
- Performance:
  - Parsed records (lowercased title, file name, description, tags, body) are built lazily and cached per vault by path and text.
  - Each query is a linear scan with early exit when a word is missing.
  - The editor uses CodeMirror's typing delay, lowered to 50 ms; the Sources input debounces by 50 ms.
- i18n: matching is Unicode-aware through `toLocaleLowerCase()`, with no stemming. UI strings ("Related", "Matches", "No matching notes", "No related notes") are in English, like the rest of the app.
- Logging: only `console.warn` on cache read failure.

## Architecture Decisions

- [x] ADR-1 **Keyword ranking only**: plain word matching over title, file name, description, tags and body, with no embeddings.
  - Rationale: the user's choice; no new dependency; predictable results.
  - Trade-offs: synonyms and paraphrases are not found.
  - User confirmed: yes (brainstorm, 2026-12-13)
- [x] ADR-2 **In-memory ranking over the cached vault text**, with no search index on the Rust side.
  - Rationale: the text is already loaded; a pure function is testable; a few thousand notes scan in well under the target time.
  - Trade-offs: very large vaults (more than about 20,000 notes) may need an index later (parking lot).
  - User confirmed: yes (brainstorm recommendation accepted)
- [x] ADR-3 **One ranking for editor and Sources**, scoped to the current note's vault.
  - Rationale: the same results everywhere; absolute paths are per vault.
  - Trade-offs: `[[` no longer offers notes from the other vaults of a workspace. That is a behaviour change: today it lists every vault.
  - User confirmed: yes (brainstorm design: "only the current note's vault is searched")
- [x] ADR-4 **Sources resource stored as the vault-absolute path, unencoded** (`/meetings/2026-11-04 Kickoff.md`).
  - Rationale: `resource` is a YAML value, not Markdown link syntax. It must stay readable and match the placeholder `/path.md`. `resolveLink` decodes and therefore also accepts the plain form.
  - Trade-offs: a path containing `%` followed by two hex digits would be mis-decoded by `resolveLink`. That is an existing quirk; accepted.
  - User confirmed: yes (2026-12-13, at tier choice)
- [x] ADR-5 **Free-text input via Base UI `Autocomplete`**, styled as `ui/autocomplete`, rather than a Popover with Command (cmdk).
  - Rationale: the field must accept arbitrary URLs. Autocomplete is designed for free text with suggestions, and cmdk is a closed picker. It is already a dependency (`@base-ui/react`), so CON-2 holds.
  - Trade-offs: a new wrapper component to style.
  - User confirmed: yes (2026-12-13, at tier choice)
- [x] ADR-6 **Scoring model**: per-field weights (title 8, file name without extension 6, description 4, tag 3, body 1, best field per word), AND across the words of a term, sum across alternative terms; +100 once per note when its title starts with any term. Sort order: number of qualifying terms desc, then score desc, then shorter path, then alphabetical. So a note matching both alternatives always ranks first (F3 AC3), and among equals the title prefix dominates (Rule 3). Query words are split on whitespace with leading/trailing Unicode punctuation stripped; empty words dropped; matching is `indexOf` on lowercased text. Context excerpt: ≤ 30 characters before the match with leading `…`, ≤ 120 characters total.
  - Rationale: meets PRD rules 1 to 3 with the simplest model that the walkthrough shows works.
  - Trade-offs: no TF-IDF, no fuzzy matching; can be tuned through the test set.
  - User confirmed: yes (2026-12-13, at tier choice)
- [x] ADR-7 **Section-item trigger opens explicitly** (`startCompletion` on an empty item), with an Escape-dismissal state per line.
  - Rationale: PRD F5 needs suggestions with an empty query, which typing-based activation never shows.
  - Trade-offs: a small `StateField` and update listener in the editor extension.
  - User confirmed: yes (2026-12-13, at tier choice)

## Quality Requirements

- **Performance:**
  - `suggest()` takes ≤ 20 ms median and ≤ 50 ms p95 for a 2,000-note fixture (500 words each), measured by a vitest benchmark on the dev machine.
  - The suggestions appear within 100 ms of the last keystroke (PRD): 50 ms CodeMirror typing delay + ≤ 20 ms median `suggest()` + rendering.
  - Building the index on the first call (all notes parsed once) takes ≤ 300 ms for the same fixture; afterwards only notes whose text changed are re-parsed, so a vault change costs about one note's parse time.
- **Usability:**
  - The ranking test set (at least 10 queries over a fixture vault) has the expected note in the top 3 for 100% of queries.
  - Everything works keyboard-only.
- **Security:** no network access; queries are never compiled to `RegExp`; excerpts are rendered as text only.
- **Reliability:** no exception escapes from a completion source or from the picker. In the worst case the list is empty.

## Acceptance Criteria

**Ranking: PRD F1**
- [ ] THE SYSTEM SHALL list a note only if every word of at least one term occurs, case-insensitive, in its title, file name, description, tags or body (F1 AC1, AC2)
- [ ] THE SYSTEM SHALL order suggestions by score using the ADR-6 weights, so a title match ranks above a body-only match, and a title that starts with the term ranks above other title matches (F1 AC3, AC4)
- [ ] THE SYSTEM SHALL give each suggestion one context line: the first body line containing a query word, otherwise the type and tags, otherwise the description (F1 AC5)
- [ ] THE SYSTEM SHALL never suggest the current note, and SHALL consider only notes of the current note's vault (F1 AC6, AC7)
- [ ] THE SYSTEM SHALL return at most 20 suggestions (F1 AC8)

**Related notes: PRD F2**
- [ ] WHEN the terms are empty, THE SYSTEM SHALL return notes with shared tags (more shared tags first), then notes linking to the current note, then notes in the same folder, each once (F2 AC1, AC2)
- [ ] IF the current note already links to a note, THEN THE SYSTEM SHALL exclude it from related notes (F2 AC3)
- [ ] IF no related note exists, THEN THE SYSTEM SHALL return an empty list. The editor shows no popup and the Sources picker shows "No related notes" (F2 AC4)

**Editor: PRD F3**
- [ ] WHEN the writer picks a suggestion from a `[[q` trigger, THE SYSTEM SHALL replace `[[q` and any following `]]` with `[Title](encoded relative path)` (F3 AC1)
- [ ] WHEN the cursor follows `[text](p`, THE SYSTEM SHALL rank with the terms `[text, p]` and, on pick, replace only `p` with the encoded relative path (F3 AC2, AC3, AC4)
- [ ] WHILE inside a `](` target, THE SYSTEM SHALL list matching non-note vault files after the note suggestions (F3 AC5)
- [ ] IF no note or file matches, THEN THE SYSTEM SHALL show no popup and insert nothing (F3 AC6)
- [ ] WHILE the cursor is in no trigger context, THE SYSTEM SHALL offer no link suggestions (F3 AC7)

**Sources: PRD F4**
- [ ] WHEN the resource input has focus, THE SYSTEM SHALL list ranked suggestions for its text, or related notes when it is empty (F4 AC1, AC2)
- [ ] WHEN a note is picked, THE SYSTEM SHALL set `resource` to `/` followed by the vault-relative path, and SHALL set `title` only if it was empty (F4 AC3, AC4)
- [ ] THE SYSTEM SHALL keep writing the typed text to `resource` on every change, as today, so text that was not picked (e.g. a URL) stays stored exactly as typed; a pick overwrites it (F4 AC5)
- [ ] WHEN Escape is pressed, THE SYSTEM SHALL close the list and keep the text; WHEN ↑/↓ and Enter are used, THE SYSTEM SHALL apply the highlighted note (F4 AC6, AC7)

**Section items: PRD F5**
- [ ] WHEN the cursor is on an empty list item under a Links, Related, Related terms, References or Sources heading, THE SYSTEM SHALL open related-note suggestions (F5 AC1)
- [ ] WHILE typing on such an item, THE SYSTEM SHALL rank by the typed words, and on pick SHALL replace the item content with `[Title](encoded relative path)`, keeping the bullet marker (F5 AC2, AC3)
- [ ] WHILE the item is under any other heading, THE SYSTEM SHALL not open suggestions automatically (F5 AC4)
- [ ] IF the writer dismissed the popup with Escape on an item, THEN THE SYSTEM SHALL not reopen it on that item while the cursor stays there (F5 AC5)

**Quality**
- [ ] THE SYSTEM SHALL meet the latency and ranking targets in Quality Requirements

### MECE Check: Acceptance Criteria
- [x] Each EARS criterion specifies a unique behaviour.
- [x] Every PRD acceptance criterion maps to one: F1 AC1–8, F2 AC1–4, F3 AC1–7, F4 AC1–7, F5 AC1–5. The numbers are noted in brackets.
- [x] The criteria cover the happy path, empty and no-match cases, the dismissal edge case, and quality.

## Testing Decisions

**What makes a good test here**: it exercises external behaviour through a seam listed in Building Block View › Seams, never implementation details. A test that has to reach past the interface signals the module is the wrong shape.

### Seams Under Test

| Seam | Test type | Mocked (stubbed out) | Faked (in-memory adapter) | Prior art |
|------|-----------|----------------------|---------------------------|-----------|
| S1 Note ranking | unit, ranking test set, benchmark | — | Vault as `Map<path, text>` fixtures; a generated 2,000-note fixture for the benchmark | `src/lib/links.test.ts` (searchVault, backlinks) |
| S2 Link completion | unit (node). Build an `EditorState` with the doc and cursor, call the completion source with a `CompletionContext`, assert `from`, the option order and the T1–T4 trigger choice. Assert the result of `linkInsertion` as a change spec applied to the state | — | `targets()` stub returning a fixed suggester over a Map fixture | none yet; first editor test, in node because `EditorState` needs no DOM |
| S3 Source pick rule | unit | — | — | `src/lib/lib.test.ts` style |

**Mock vs fake rule**: fake what you own and can run in-process (repositories, clocks, queues); mock only what you cannot run (third-party gateways, the network).

### Out of Scope for Testing

- **S4 Vault note suggester:** thin glue (filter by prefix, strip and re-add it, overlay open buffers). It is covered by S1 tests plus a manual check in a two-vault workspace in `npm run dev`.
- **Rendering of the popup and the Sources Autocomplete:** there is no DOM test setup (CON-3), and adding jsdom is out of scope. Verified manually against the AC list: keyboard navigation, Escape, URL kept on blur.
- **The T4 Escape-dismissal listener's interaction with real key events:** the `StateField` logic is unit-tested through state transactions, and the key binding is checked manually.

## Risks and Technical Debt

### Known Technical Issues
- `[[` currently lists notes from every vault, and the cross-vault links it inserts climb out of the vault (`../othervault/x.md`). The new design removes this (ADR-3).
- `resolveLink` decodes with `decodeURIComponent`, which throws on a stray `%`. This feature does not change it. Sources written by the picker never add encoding (ADR-4).

### Technical Debt
- `searchVault` and `suggestNotes` both scan the vault in different ways. Merging them is left out on purpose, because Search reports line hits while suggestions report ranked notes.

### Implementation Gotchas
- **CodeMirror reorders options** by match score unless `filter: false` is set; with it, the array order is kept (`boost` has no effect). Without it, the ranking is lost.
- **Async source and `validFor`:** setting `validFor` would make CodeMirror filter the old list locally instead of re-ranking. Leave it unset.
- **Workspace paths:** the files map uses workspace paths (`mount/...`). Strip the prefix before ranking, so that path weights and the same-folder rule use vault-relative paths, and add it back for the editor. Sources use the vault-relative path with a leading `/`.
- **Unsaved buffers:** use `vaultFiles(root, tree, docs)` so the open note's own tags and links, which drive related notes, reflect unsaved edits. Also exclude `from` by its workspace path.
- **`[text](` balance:** link text may contain escaped `\]` or nested `[`; reuse the bracket rule from `INLINE_LINK` in `links.ts` (`(?:[^\]\\]|\\.)*`).
- **T4 inside a fenced code block:** skip it. Lines inside a ``` fence are not list items.
- **Images:** `![alt](` also matches T2 (the `!` precedes the `[`). It behaves like any T2: notes first, then files, per PRD F3 AC5. Putting images first for `![` is parked.

## Glossary

### Domain Terms

| Term | Definition | Context |
|------|------------|---------|
| Note | A Markdown file (`.md`/`.mdx`) in a vault | Only notes are ranked |
| Vault | A folder opened in Notey; a workspace can hold several | Suggestions are scoped to one vault |
| OKF | Open Knowledge Format: frontmatter conventions (`type`, `description`, `sources`, …) | Description, tags and sources come from OKF frontmatter |
| Source | An entry in a concept's `sources` list (`id`, `resource`, `title`) | Filled by the Sources picker |
| Reference section | A body section headed Links, Related, Related terms, References or Sources | Trigger T4 |
| Related notes | Suggestions for an empty query: shared tags, then backlinks, then same folder | PRD F2 |
| Glossary Term | OKF note type whose template contains a `## Related terms` section | Typical T4 target |
| Mount | A vault in a multi-vault window; its name is the first segment of workspace paths (`splitPath(...).prefix`) | Vault scoping |
| Tags | Frontmatter `tags` only (as `noteTags` reads them), not inline `#words` | Ranking and related notes |
| Ledgered / Class A | A decision taken by the spec author without asking and recorded in the spec README decisions log; reversible | ADR status |

### Technical Terms

| Term | Definition | Context |
|------|------------|---------|
| Term | One query alternative; its words must all match | `[text](p` gives two terms |
| Trigger | The cursor context that decides whether and how completion runs (T1–T4) | Link completion |
| Workspace path | A path prefixed with the vault's mount name in multi-vault windows | Suggester strips and re-adds it |
| Boost | CodeMirror option priority; not used — with `filter: false` CodeMirror keeps the array order | Gotcha |

### API/Interface Terms

| Term | Definition | Context |
|------|------------|---------|
| `suggestNotes` | Pure ranking function (S1) | links module |
| `noteSuggester` | Vault-scoped adapter (S4) | vault module |
| `linkInsertion` | Pure builder of the change a pick makes: `(trigger, suggestion, from, state)` (S2) | editing module |
| Prefix / scope | The vault's workspace prefix (`splitPath(...).prefix`, `""` with one vault); `prefix` on S4/LinkTargets, `scope` on SuggestQuery | Vault scoping |
| `pickSource` | Pure rule for what a Sources pick writes (S3) | okfFields module |
