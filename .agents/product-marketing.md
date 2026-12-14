# Product Marketing Context

**Document version:** v3
**Last updated:** 2026-12-14

## Product Overview
**One-liner:** Open-source Markdown notes app built on the Open Knowledge Format (OKF): every note says what it is, where it came from, who checked it and when it goes stale, so people and their coding agents can trust the same notes.
**What it does:** Notey edits a folder of Markdown files with Obsidian-style live preview, link suggestions and typed frontmatter (OKF). Git is built in: diffs, per-file history, branches and a conflict view. A CLI and MCP server give agents (Claude Code, Codex, Cursor) the same vault operations, so indexes, logs and links stay consistent no matter who edits.
**Product category:** Markdown notes app / personal and team knowledge base ("Obsidian alternative").
**Product type:** Desktop app (Tauri; macOS build documented) + Node CLI/MCP server.
**Business model:** Editor free and open source (MIT). Planned: optional paid sync for a few euros a month (not built yet).

## Target Audience
**Target companies:** Developers and small technical teams who already use coding agents.
**Decision-makers:** The individual user (bottom-up), later a team lead for shared vaults.
**Primary use case:** A knowledge base (decisions, guides, meeting notes, concepts) that both humans and agents read and write.
**Jobs to be done:**
- Keep team knowledge in files that agents can reach, instead of a wiki or Google Docs
- Edit and review notes comfortably without living in a terminal
- Trust what a note says: is it a draft, verified, stale?
**Use cases:**
- Engineering handbook and decision records in a git repo
- Personal notes that Claude Code reads via MCP
- Agent-generated notes that a human reviews and marks verified

## Problems & Pain Points
**Core problem:** Knowledge is spread across wiki, docs and chat, where agents can't reach it; plain Markdown folders are reachable but nobody keeps links, indexes and metadata in order.
**Why alternatives fall short:**
- Obsidian: great editor, but agent access and git need plugins; wikilinks are non-standard
- Notion/Confluence: data lives in a vendor database, agents need API integrations
- Plain editor + git: no link suggestions, no rename-safe links, no structure
**What it costs them:** Agents work from stale or missing context; links break on rename; nobody knows which notes are current.
**Emotional tension:** "I don't trust our docs" / "I don't want my notes locked into another tool."

## Competitive Landscape
**Direct:** Obsidian — closed source, git and agent access via community plugins, wikilinks by default.
**Direct:** Noura — open workspace "for humans and AI", MIT, plugins and MCP; broader scope (tasks, calendar).
**Secondary:** Notion, Confluence — hosted databases, not files.
**Indirect:** VS Code / vim + git — files, but no notes UX.

## Differentiation
**Key differentiators:**
- Same rules for app, CLI and MCP: writes from agents update `log.md`, folder `index.md` and links the same way the app does
- Git is the native model: history, diffs, branches, conflict resolution in the UI, using the user's own git credentials
- OKF is the core: type, sources, generated/verified (trust tier: unverified, machine-confirmed, human-reviewed), stale_after, status; self-maintaining index.md/log.md; Validate bundle in app and `notey validate` for agents
- Standard Markdown links (no wikilinks), rewritten automatically on rename or move
- Integrated terminal: run your agent next to the note
- Local meeting transcription (macOS, Apple Silicon): mic as Me, call audio as Them, offline with Cohere Transcribe 2, transcript written live as a Meeting Note next to the note; nothing in window chrome (safe to screen-share); audio deleted after finishing
**Why customers choose us:** Their agents and their notes finally share one folder, with nothing proprietary in between.

## Objections
| Objection | Response |
|-----------|----------|
| I already use Obsidian | Notey opens any Markdown folder; try it on a copy of your vault. |
| I don't know git | The editor works on any folder; git features appear when the folder is a repository. Planned sync removes the need for git. |
| Is it mature? | Version 0.1. MIT licensed; files stay plain Markdown, so leaving costs nothing. |

**Anti-persona:** People who want real-time Google-Docs co-editing, rich databases or a mobile-first app today.

## Switching Dynamics
**Push:** Agents can't read the wiki; Obsidian plugins for git feel bolted on.
**Pull:** One folder for people and agents; links that survive renames; verified/stale status.
**Habit:** Existing Obsidian vault and plugins.
**Anxiety:** Data loss, lock-in, young project.

## Customer Language
**Words to use:** folder, Markdown, files, agents, git, history, verified, stale, links
**Words to avoid:** "second brain", "AI-powered", "seamless", "platform", "revolutionary"
**Glossary:**
| Term | Meaning |
|------|---------|
| Vault | The folder of notes |
| OKF | Open Knowledge Format: frontmatter conventions for typed notes |
| Bundle | A vault following OKF, with index.md and log.md |

## Brand Values
**1. Your files, readable without us.** Notes are plain Markdown with standard links.
*Costs us:* No wikilinks, no proprietary database, no lock-in features.

**2. Agents follow the same rules as people.**
*Costs us:* Every automation must exist twice (app and CLI) and stay in sync.

**3. Nothing leaves your machine unless you ask.**
*Costs us:* No analytics; we learn less about usage.

**Where each one is enforced:**
1. `lib/links.ts` writes standard Markdown links; `[[` only triggers completion
2. `cli/vault.ts` reuses `lib/okf.ts` and `lib/links.ts`
3. No telemetry code in `src/`; network only via the user's own git remotes

## Brand Voice
| Attribute | Means | Doesn't mean | Example line |
|-----------|-------|--------------|--------------|
| Plain | Short sentences, concrete nouns | Dull | "Your notes are files. Agents can read them." |
| Technical, friendly | Shows commands and file names | Jargon walls | "`notey mcp --vault ~/notes`" |
| Honest | States limits (v0.1, sync not built) | Self-deprecating | "Sync is planned. The editor stays free." |

## Proof Points
**Metrics:** none yet
**Customers:** none yet
**Value themes:**
| Theme | Proof |
|-------|-------|
| Open | MIT license, public repo |
| Agent-ready | CLI + MCP server with 10 tools |
| Safe edits | Git history, restore, conflict view |

## Goals
**Business goal:** Build an audience for the open-source editor; validate demand for paid sync.
**Conversion action:** Download / star the repo; later: join the sync waitlist.
**Current metrics:** none

## Learnings
| Date | Learning | Evidence | Applies to | Status |
|------|----------|----------|------------|--------|
| | | | | |

## Changelog
- v3 (2026-12-14) — Repositioned around OKF as the heart (user decision); landing page hero and lead section changed accordingly. Screen-sharing point dropped from transcription messaging (user decision).
- v2 (2026-12-14) — Added local meeting transcription as a differentiator (shipped in spec 001); featured on the landing page.
- v1 (2026-12-14) — Initial context, auto-drafted from README and code for the landing page.
