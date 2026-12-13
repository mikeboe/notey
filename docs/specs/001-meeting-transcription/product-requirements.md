---
title: "Meeting transcription (macOS)"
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

- [x] Problem is validated by evidence (not assumptions)
- [x] Context → Problem → Solution flow makes sense
- [x] Every persona has at least one user journey
- [x] All MoSCoW categories addressed (Must/Should/Could/Won't)
- [x] Every metric has corresponding tracking events
- [x] No technical implementation details included
- [x] A new team member could understand this PRD
- [x] **MECE: Personas** — each persona is distinct, all user types represented
- [x] **MECE: Journeys** — each journey is a unique path, all paths covered
- [x] **MECE: Features** — no overlapping user stories, no capability gaps
- [x] **MECE: Acceptance Criteria** — each criterion tests a unique condition, all paths covered

---

## Product Overview

### Vision
*Terms:* **OKF** is the Open Knowledge Format, Notey's convention for typed Markdown notes with frontmatter; the **OKF bundle** is the set of vault files Notey indexes and validates (see the repository README). Decision IDs like D12 refer to the spec README decisions log and are restated inline where they matter.

With one click in Notey, every meeting (planned or spontaneous) produces an offline, timestamped transcript of what I said and what the others said, stored in my vault next to the meeting note and ready for an agent to turn into OKF knowledge.

### Problem Statement
Meeting content currently reaches the vault only through notes typed during the call. Typing while talking loses most of what was said, especially decisions and numbers from the other participants. Separate dictation tools (e.g. Handy) only capture my own microphone, push text into the focused app and do not record what the other side says through the speakers. Cloud meeting recorders send audio of mostly German customer and internal conversations to third parties, which is not acceptable for this use.

Measurable today: 0 % of the spoken content of a meeting reaches the vault verbatim; producing a usable summary after a meeting relies on memory.

### Value Proposition
- **Both sides of the conversation**, labelled *Me* and *Them*, without any bot joining the call and independent of the meeting app (Teams, Zoom, Meet, phone via Mac).
- **Fully offline**: audio never leaves the Mac, and is deleted once transcribed.
- **German first, English too**: the chosen model is the most accurate of the locally runnable ones for both languages and copes with switching between them.
- **Lives in the vault**: a Markdown file linked to the meeting note, so the existing agent workflow (CLI/MCP) can refine it into OKF notes.

## User Personas

### Primary Persona: The note-taking consultant
- **Demographics:** Developer/consultant at a small German IT company, 25–45, very technical, uses Notey daily on an Apple Silicon MacBook with a git-backed vault, runs AI agents on the vault. Meetings: mostly German, some English, customer and internal, planned and ad hoc, via Teams/Zoom/Meet, with headphones or laptop speakers.
- **Goals:** Capture a complete record of meetings without paying attention to note-taking; afterwards let an agent produce structured OKF notes (decisions, action items, concepts).
- **Pain Points:** Typing notes while talking; missing what others said; existing tools capture only the own voice or require cloud services; transcripts scattered outside the vault.

### Secondary Personas
None. Notey is a personal tool in this phase; the downstream agent is a consumer of the transcript file, not a user of the feature.

### MECE Check: Personas
- [x] Each persona has distinct goals and pain points (no overlap)
- [x] All user types who interact with this feature are represented (no gaps)

## User Journey Maps

### Primary User Journey: Transcribe a planned meeting
1. **Awareness:** A meeting is about to start; the user has a meeting note open (agenda).
2. **Consideration:** Alternatives are typing notes or a cloud recorder; criteria are completeness, privacy, German quality, zero setup during the meeting.
3. **Adoption:** One button in the title row (the window's top row, next to the edit/split/preview switch); first use grants macOS permissions and downloads the model once.
4. **Usage:** Click *Transcribe* → transcript opens to the right and fills with *Me*/*Them* lines while the user keeps typing in the meeting note → click stop (or the transcription stops itself after 15 minutes of silence) → hand the transcript to an agent.
5. **Retention:** Transcripts are reliable enough that the agent's summaries replace manual minutes.

### Secondary User Journeys
- **Spontaneous call:** No note open, or a note unrelated to the call. The user starts transcription from the command palette; the transcript is created without a source note in the window's current vault.
- **Recovery after a crash:** Notey or the transcription process crashed mid-meeting. On the next launch Notey offers to finish the transcription from the audio captured so far; the transcript is completed and marked as recovered.
- **First use / missing permission:** The model is not yet downloaded or the system-audio permission is not granted. Transcription still starts (mic-only or delayed text) and tells the user what is missing and how to fix it.

### MECE Check: Journeys
- [x] Each journey describes a distinct path (no two journeys cover the same actions for the same persona)
- [x] All primary, secondary, and error/recovery paths are mapped (no gaps)
- [x] Every persona has at least one journey

## Feature Requirements

### Must Have Features

#### Feature 1: Start and stop transcription
- **User Story:** As the consultant, I want to start transcription with one action from the title row or the command palette, and stop it from the note or the command palette, so that capturing a meeting needs no preparation.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given a note is open, When the user clicks *Transcribe* in the title row (next to the edit/split/preview switch), Then transcription starts with that note as the source and a *transcription bar* with elapsed time appears inside the note's editor within 2 seconds
  - [ ] Given no note is open, When the user runs *Start transcription* from the command palette, Then transcription starts without a source note in the window's current vault (`currentVault()`: the vault of the open note, otherwise the first vault)
  - [ ] Given transcription is running, When the user clicks stop in the transcription bar or runs *Stop transcription*, Then audio capture ends, the remaining audio is transcribed and the transcript is marked done
  - [ ] Given transcription is running in one window, When the user tries to start another one in any window (the *Transcribe* button or the command palette), Then no second transcription starts and Notey opens or focuses the running transcript; when the running transcript belongs to another window's vaults, the clicked note's transcription bar says "A transcription is running in another window" (no cross-window focus), ⌘K *Start transcription* with no note open does nothing visible (no toast while a session runs), and the title-row button is disabled without an open note and not enabled during a session (unchanged look)
  - [ ] Given any UI text of this feature, When it is shown to the user, Then it says "transcription"/"transcribe", never "recording"
  - [ ] Given transcription is running, When the user shares their screen, Then the window chrome (title row, status bar, toolbar button) looks the same as when no transcription runs; transcription state is shown only in the transcription bar inside the source note and the transcript
  - [ ] Given transcription is running and a notice arises (e.g. no system audio, download failed, auto-stop), When it is shown, Then it appears inside the transcription bar, not as a pop-up toast

#### Feature 2: Two labelled streams (Me / Them)
- **User Story:** As the consultant, I want my microphone and the computer's audio output captured separately and labelled, so that the transcript shows who said what without speaker detection.
- **Acceptance Criteria:**
  - [ ] Given transcription is running and the user speaks, When a pause follows, Then a line labelled *Me* with the start time appears in the transcript
  - [ ] Given transcription is running and a meeting participant speaks through the Mac's audio output, When a pause follows, Then a line labelled *Them* with the start time appears
  - [ ] Given both sides speak in turn, When lines are written, Then they appear in the order in which the speech started
  - [ ] Given the user listens through laptop speakers, When echo cancellation is on (default), Then the participants' speech does not appear as *Me* lines in the normal case
  - [ ] Given the user turns echo cancellation off in Settings, When the next transcription starts, Then the microphone is captured without echo cancellation

#### Feature 3: Live, offline transcription in German and English
- **User Story:** As the consultant, I want the text to appear a few seconds after each pause, entirely on my Mac, in German or English, so that I can follow along and nothing leaves my machine.
- **Acceptance Criteria:**
  - [ ] Given a speaker pauses, When the pause is detected, Then the corresponding line appears in the transcript within 10 seconds after the pause (90th percentile) on an Apple Silicon Mac
  - [ ] Given a meeting switches between German and English, When lines are transcribed, Then each line is transcribed in the language spoken
  - [ ] Given the Mac has no network connection and the model is downloaded, When the user transcribes, Then transcription works fully
  - [ ] Given a speaker talks for more than 20 seconds without pausing, When the 20 seconds pass, Then the text so far is written as its own line
  - [ ] Given only silence or noise, When chunks are processed, Then no empty or filler lines are written

#### Feature 4: Transcript file in the vault
- **User Story:** As the consultant, I want each transcription saved as a Markdown file in a `transcripts/` folder of the vault, linked to its source note and kept out of git, so that agents can process it and it does not end up in the shared repository.
- **Acceptance Criteria:**
  - [ ] Given transcription starts from note `meetings/weekly.md` titled "Weekly" at 14:30 on 2026-12-12, When the file is created, Then it is `transcripts/2026-12-12 1430 Weekly.md` in that note's vault, with frontmatter `source` pointing to the note, start time, model and status *transcribing*
  - [ ] Given transcription starts without a source note, When the file is created, Then it is named `YYYY-MM-DD HHmm Transcription.md` and has no `source`
  - [ ] Given a file with that name already exists, When the file is created, Then the name is made unique and no file is overwritten
  - [ ] Given the vault has no `transcripts/` folder, When the first transcription starts, Then the folder is created, `transcripts/` is added to the vault's `.gitignore` and excluded from the OKF bundle
  - [ ] Given transcription starts from a note, When it runs and ends, Then the source note's content is unchanged
  - [ ] Given transcription stops, When the transcript is finalised, Then the frontmatter has status *done* and the end time
  - [ ] Given the OKF bundle is validated, When transcripts exist (with or without git), Then they produce no validation findings

#### Feature 5: Live transcript view
- **User Story:** As the consultant, I want the transcript visible next to my meeting note while it grows, so that I can follow along and keep typing my own notes.
- **Acceptance Criteria:**
  - [ ] Given transcription starts from a note, When the transcript file is created, Then it opens in a split to the right of the note
  - [ ] Given the transcript is open while transcription runs, When new lines are written, Then they appear without user action and the view cannot be edited
  - [ ] Given transcription has stopped, When the user opens the transcript, Then it is editable like any note

#### Feature 6: Model download and selection
- **User Story:** As the consultant, I want the transcription model downloaded once with visible progress and the choice of a lighter model, so that the first use works without manual setup.
- **Acceptance Criteria:**
  - [ ] Given the model is not downloaded, When the user starts transcription, Then capture starts immediately, the download shows progress, and the backlog is transcribed once the download finishes
  - [ ] Given Settings → Transcription, When the user opens it, Then the model choice (Cohere Transcribe 2 default, Cohere Transcribe 2 Nano) and the download state of each are shown
  - [ ] Given the download fails (network), When it fails, Then the user sees the error with a retry action and the captured audio is kept until transcription succeeds or the user cancels
  - [ ] Given Settings → Transcription, When a model is not downloaded, Then it can be downloaded there with progress (MB received of total and %) and cancelled; a later download resumes the cancelled one; the download goes on when Settings is closed, and every window shows the same state
  - [ ] Given a downloaded model, When no transcription uses it, Then Settings can delete it to free disk space (Delete is disabled for the running session's model)
  - [ ] Given a Settings download fails, When it fails, Then its row shows the error in plain words with Retry
  - [ ] Given a model is being downloaded (from Settings or by a session), When a transcription or another download needs the same model, Then it waits for that download instead of downloading it a second time

#### Feature 7: Permissions
- **User Story:** As the consultant, I want clear guidance when macOS permissions are missing, so that I am never left with a silently empty transcript.
- **Acceptance Criteria:**
  - [ ] Given microphone permission is denied, When the user starts transcription, Then transcription does not start and the user is told how to grant it
  - [ ] Given system-audio permission is denied, When the user starts transcription, Then transcription continues with *Me* only and a notice explains how to grant the permission

#### Feature 8: Auto-stop, quit and sleep handling
- **User Story:** As the consultant, I want forgotten or interrupted transcriptions handled safely, so that nothing runs all day and nothing is lost.
- **Acceptance Criteria:**
  - [ ] Given transcription runs, When both streams have been silent for 15 minutes, Then transcription stops as if the user stopped it and the transcription bar of the transcript says so until dismissed
  - [ ] Given transcription runs, When the user quits Notey, Then a dialog offers *Stop & finish* or *Cancel*; *Stop & finish* finalises the transcript before quitting, *Cancel* keeps Notey and the transcription running
  - [ ] Given transcription runs, When the Mac goes to sleep, Then the transcription ends with the audio captured up to sleep and the transcript is finalised (at the latest right after wake), with a notice in the transcript's transcription bar
  - [ ] Given transcription runs, When the window's UI reloads, Then transcription continues and the transcription bar reappears

#### Feature 9: Crash recovery and audio deletion
- **User Story:** As the consultant, I want audio kept only as long as needed and recoverable after a crash, so that no meeting is lost and no audio lingers on disk.
- **Acceptance Criteria:**
  - [ ] Given a transcription finished normally, When the last line is written, Then all captured audio of that transcription is deleted
  - [ ] Given Notey or the transcription process crashed during a transcription, When Notey starts next time, Then it offers *Finish transcription*; accepting completes the transcript with status *recovered* and deletes the audio
  - [ ] Given the user declines recovery, When they confirm discarding, Then the leftover audio is deleted and the transcript stays as it is
  - [ ] Given captured audio, When stored, Then it is never stored inside a vault

### Should Have Features
- **Audio level indicator:** the transcription bar shows a live level per stream, so the user notices immediately when one side is silent (e.g. wrong output device). Acceptance: Given transcription runs, When a stream receives sound, Then its level indicator moves within 1 second.
- **Transcript file renamed or deleted during transcription:** Given the transcript is deleted or renamed while transcription runs, When the next line is written, Then the file is recreated at its original path and transcription continues.

### Could Have Features
- None in this phase (see parking lot under Won't Have).

### Won't Have (This Phase)
- Removing duplicate lines between *Me* and *Them* beyond echo cancellation.
- Telling apart several speakers within *Them* (diarization).
- Turning the transcript into OKF notes inside Notey (done by an external agent) or a *Process with agent* button.
- Windows, Linux and Intel Macs (the feature is hidden there; those builds keep working).
- Capturing a single app only (e.g. only Teams).
- Automatic start from the calendar.
- Consent prompt before starting (participants' consent is the user's responsibility).
- Keeping audio after transcription, or importing audio files.
- Notey deleting transcripts (the user deletes them via the agent).
- A link from the source note or the refined OKF note to the transcript.
- Signed and notarised distribution.

### MECE Check: Features
- [x] No two user stories describe the same capability (no overlap across MoSCoW categories)
- [x] All capabilities needed to solve the problem for every persona are present (no gaps)
- [x] Every feature has testable acceptance criteria
- [x] "Won't Have" explicitly accounts for capabilities that could be confused with in-scope features

## Detailed Feature Specifications

### Feature: Two labelled streams with live transcription (Features 2 + 3)
**Description:** While transcription runs, Notey listens to two independent sources: the microphone (*Me*) and everything the Mac plays (*Them*). Each source is cut into pieces at natural pauses; every piece is turned into text on the Mac and written to the transcript as one line with its start time and label. Lines from both sources are interleaved by start time.

**User Flow:**
1. User clicks *Transcribe*.
2. System creates the transcript, opens it to the right and starts listening to both sources.
3. User speaks; participants speak through the Mac.
4. System writes a line a few seconds after each pause, in start-time order, in the spoken language.
5. User clicks stop.
6. System transcribes what is left, marks the transcript done and deletes the audio.

**Business Rules:**
- Rule 1: A line is written after a pause, or after at most 20 seconds of continuous speech.
- Rule 2: Lines are ordered by the time their speech started, across both sources.
- Rule 3: A line has the form `**[hh:mm:ss] Me:** text` or `**[hh:mm:ss] Them:** text` (Markdown bold label), times in local time, one blank line between lines.
- Rule 4: Pieces without recognisable speech produce no line.
- Rule 5: Only one transcription runs at a time across all Notey windows.
- Rule 6: Audio is kept only until its text is written, never in a vault.

**Edge Cases:**
- Both sides talk at once → Expected: two lines, ordered by start time.
- System audio permission missing → Expected: *Me* only, notice shown.
- Output device switched mid-call (e.g. AirPods connect) → Expected: *Them* continues with the new device.
- Microphone switched mid-call → Expected: *Me* continues with the new default microphone; the gap produces no line.
- Notey plays sounds itself → Expected: not transcribed as *Them*.
- Model not downloaded yet → Expected: capture runs, lines appear after the download, in order.
- Speaker mixes German and English in one sentence → Expected: the line is transcribed in the dominant language; no failure.

## Success Metrics

### Key Performance Indicators
- **Adoption:** Used in at least 3 meetings in the first two weeks after release.
- **Engagement:** Used for the majority of the user's planned meetings after one month.
- **Quality:** Transcripts are good enough for an agent summary without manual correction in ≥ 80 % of meetings (user judgement); line latency ≤ 10 s after a pause; 0 lost transcripts after crashes.
- **Business Impact:** No manual meeting minutes needed for transcribed meetings.

### Tracking Requirements
Notey has no telemetry and none is added. Metrics are read from local data:

| Event | Properties | Purpose |
|-------|------------|---------|
| Transcript file created | file name date, source present, model | Adoption, engagement (count files in `transcripts/`) |
| Transcript finalised | status done / recovered, duration (start/end in frontmatter) | Quality: recovered vs. lost |
| Line written | start time vs. write time (`transcription.log` in Notey's log folder) | Latency check |

---

## Constraints and Assumptions

### Constraints
- macOS 14.4 or later on Apple Silicon only.
- Fully offline transcription; no cloud services.
- Personal use: local builds are signed with a self-signed "Notey Local" certificate (ADR-6), so macOS keeps permissions across rebuilds; no notarisation.
- Model download of roughly 0.5–2.5 GB on first use.
- macOS always shows its own orange microphone indicator in the menu bar while the mic is in use; Notey cannot hide it.
- German law: recording non-public conversations without consent is punishable (§201 StGB); informing participants is the user's responsibility.

### Assumptions
- The user has an Apple Silicon Mac with enough memory to run a 2B-parameter model alongside Notey.
- Meetings run through apps that play audio via the Mac's normal audio output.
- An external agent processes transcripts; the transcript format only needs to be readable Markdown with frontmatter.
- The model accuracy measured by Handy's benchmark (FLEURS, German/English ≈ 3.3 % word error rate) carries over reasonably to meeting speech.

## Risks and Mitigations

| Risk | Impact | Likelihood | Mitigation |
|------|--------|------------|------------|
| System-audio capture is harder than expected | High | Medium | Mic-only works independently; capture can be swapped for a small native helper without changing the rest |
| Model too slow for live text on smaller Macs | Medium | Low | Nano model selectable; backlog is processed in order, nothing is lost |
| Echo makes participants appear as *Me* on speakers | Medium | Medium | Echo cancellation on by default; deduplication parked |
| Permissions reset after rebuilds (self-signed certificate missing or changed) | Low | High | Stable "Notey Local" certificate (ADR-6); clear permission notices |
| Crash loses meeting content | High | Low | Audio kept until transcribed; recovery on next launch |
| Accidental transcription of unconsenting participants | Medium | Low | Transcription bar inside the notes; macOS's own microphone indicator in the menu bar stays visible; consent is the user's responsibility |
| Transcription state visible to others while screen sharing | Medium | Medium | No state in window chrome; bar only inside the notes (D18) |

## Open Questions

- [x] None. All product decisions are settled (see spec README decisions log and docs/ideas/2026-12-12-meeting-transcription.md).

---

## Supporting Research

### Competitive Analysis
- **Handy** (open source, MIT): offline dictation of the own microphone into the focused app; no system audio, no meeting transcripts. Its transcription engine and models are reused.
- **Cloud meeting recorders** (bots or desktop apps): capture both sides and summarise, but send audio to third parties.
- **Built-in meeting app transcription** (Teams, Zoom): tied to one app and the organiser's settings, stored outside the vault.

### User Research
Single-user tool; requirements come from the brainstorm with the user on 2026-12-12 (docs/ideas/2026-12-12-meeting-transcription.md). The user tried Cohere Transcribe in Handy and chose it.

### Market Data
Handy's catalog benchmark (FLEURS test, Q8 quantisation) word error rates: Cohere Transcribe 2 de 3.3 % / en 3.3 %; Nano 4.4 / 4.1; Whisper Large v3 Turbo 4.5 / 4.4; Parakeet TDT v3 5.2 / 4.8.
