---
title: "Link suggestions: find and link existing notes by keyword"
status: final
version: "1.0"
---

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
- [x] Prefactor tasks precede the tasks they make easy; wide refactors are sequenced expand–contract (none needed: the only contract change, `LinkTargets`, has one caller)
- [x] Activity hints provided for specialist selection `[activity: type]`
- [x] Every phase references relevant solution-design.md sections
- [x] Every test references product-requirements.md acceptance criteria
- [x] Integration & E2E tests defined in final phase (manual app checks + benchmark; no DOM/E2E harness per SDD CON-3)
- [x] Project commands match actual project setup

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
- `[ref: document/section; lines: 1, 2-3]` - Links to specifications and line(s)
- `[activity: type]` - Activity hint for specialist agent selection

---

## Context Priming

*GATE: Read all files in this section before starting any implementation.*

**Specification**:
- `docs/specs/002-link-suggestions/product-requirements.md` - Product Requirements (F1–F5, business rules, edge cases)
- `docs/specs/002-link-suggestions/solution-design.md` - Solution Design (Seams S1–S7, Complex Logic T1–T4, ADR-1..7, Testing Decisions)
- `docs/specs/002-link-suggestions/README.md` - Decisions log

**Key Design Decisions**:
- **ADR-2/3**: In-memory ranking over the cached vault text, one ranking for editor and Sources, scoped to the current note's vault (narrows today's all-vault `[[`).
- **ADR-6**: Weights title 8 / file name 6 / description 4 / tag 3 / body 1, best field per word, AND within a term, sum across terms, +100 once for a title prefix.
- **ADR-4**: Sources `resource` = `/vault-relative/path.md`, unencoded; title filled only when empty.
- **ADR-5**: Sources input = Base UI `Autocomplete` (already installed), styled as a `ui/autocomplete` wrapper; keeps saving on every keystroke.
- **ADR-7**: Reference-section bullets open completion explicitly (`startCompletion`), Escape dismissal per line via a `StateField`.

**Implementation Context**:
```bash
npm test          # vitest run (node env; src/**/*.test.ts)
npm run build     # tsc && vite build — the type check
npm run dev       # browser dev mode with in-memory demo vault (manual checks)
NOTEY_VAULT=~/notes npm run dev   # real folder in browser dev mode
npm run tauri dev # desktop app
```

---

## Implementation Phases

Each phase is defined in a separate file. Every task is a vertical tracer bullet — one thin behaviour through every layer, demonstrable on its own — with `[blocked_by: ...]` edges; each phase renders suggested waves derived from those edges. Tasks follow red-green-refactor: **Prime** (understand context), **Test** (red), **Implement** (green), **Validate** (refactor + verify).

> **Tracking Principle**: Track logical units that produce verifiable outcomes. The TDD cycle is the method, not separate tracked items.

- [ ] [Phase 1: Ranked `[[` completion](phase-1.md)
- [ ] [Phase 2: Link-text targets `[text](`](phase-2.md)
- [ ] [Phase 3: Related notes and reference sections](phase-3.md)
- [ ] [Phase 4: Sources picker and final validation](phase-4.md)

---

## Plan Verification

| Criterion | Status |
|-----------|--------|
| A developer can follow this plan without additional clarification | ✅ |
| Every task produces a verifiable deliverable | ✅ |
| All product-requirements.md acceptance criteria map to specific tasks | ✅ (see coverage table) |
| All solution-design.md components have implementation tasks | ✅ S1 T1.1/T3.1 · S4 T1.2 · S2 T1.2/T2.1/T3.2 · S3 T4.1 · Sources picker T4.1/T4.2 |
| Dependencies are explicit with no circular references | ✅ |
| Every task is a tracer bullet with `[blocked_by: ...]` and an Interfaces block | ✅ |
| Suggested waves match the `blocked_by` graph; `[parallel: true]` marks shared waves | ✅ |
| Each task has specification references `[ref: ...]` | ✅ |
| Project commands in Context Priming are accurate | ✅ (from package.json) |
| All phase files exist and are linked from this manifest as `[Phase N: Title](phase-N.md)` | ✅ |

### Acceptance criteria coverage

| PRD criterion | Task |
|---|---|
| F1 AC1–AC6, AC8 (ranking, context, exclusion, cap) | T1.1 |
| F1 AC7 (current vault only) | T1.2 |
| F2 AC1–AC4 (related notes) | T3.1 (AC4 editor half: T3.2; Sources half: T4.2) |
| F3 AC1 (`[[` insert) | T1.2 |
| F3 AC2–AC6 (`[text](p`, attachments, no match) | T2.1 |
| F3 AC7 (no trigger, no popup) | T2.1 |
| F4 AC1, AC3–AC7 | T4.1 |
| F4 AC2 (related on empty) | T4.2 |
| F5 AC1–AC5 | T3.2 |
| Quality (latency, top-3 test set) | T1.1 (test set), T4.3 (benchmark, manual checks) |
