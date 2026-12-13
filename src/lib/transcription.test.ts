import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_TRANSCRIPTION,
  barFor,
  formatElapsed,
  isReadOnly,
  parseTranscriptionError,
  parseTranscriptionEvent,
  reduceTranscription,
  relativeSource,
  sourceFromTranscript,
  transcriptName,
  windowPathOf,
  withoutNotice,
  barViewKey,
  throttleLatest,
  LEVEL_INTERVAL_MS,
  recoveryOffer,
  recoveryText,
  discardDescription,
  formatDuration,
  actionErrorText,
  noticeMessage,
  endedMessage,
  parsePendingSessions,
  endedElsewhere,
  barAnnouncement,
  NOTICE_CODES,
  sizeSuffix,
  levelMeter,
  startCommandLabel,
  type PendingSession,
  type TranscriptionEnded,
  type TranscriptionState,
  type TranscriptionStatus,
} from "./transcription";
import { MACOS_SYSTEM_AUDIO_SETTING, TRANSCRIPTION_TEXT } from "./transcriptionStrings";

const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi, 7);

describe("transcriptName", () => {
  const none = () => false;

  it("is `YYYY-MM-DD HHmm <title>.md` in local time", async () => {
    expect(await transcriptName(at(2026, 12, 12, 14, 30), "Weekly", none)).toBe("2026-12-12 1430 Weekly.md");
    expect(await transcriptName(at(2027, 1, 3, 9, 5), "Standup", none)).toBe("2027-01-03 0905 Standup.md");
  });

  it("falls back to `Transcription` without a usable title", async () => {
    expect(await transcriptName(at(2026, 12, 12, 14, 30), "", none)).toBe("2026-12-12 1430 Transcription.md");
    expect(await transcriptName(at(2026, 12, 12, 14, 30), " / : ", none)).toBe("2026-12-12 1430 Transcription.md");
  });

  it("keeps titles file-system safe", async () => {
    expect(await transcriptName(at(2026, 12, 12, 14, 30), "Q4: plan/review?", none)).toBe("2026-12-12 1430 Q4 plan review.md");
    expect(await transcriptName(at(2026, 12, 12, 14, 30), "..hidden\tname", none)).toBe("2026-12-12 1430 hidden name.md");
    const long = await transcriptName(at(2026, 12, 12, 14, 30), "x".repeat(300), none);
    expect(long.length).toBeLessThanOrEqual("2026-12-12 1430 ".length + 80 + ".md".length);
  });

  it("is made unique with ` 2`, ` 3` …", async () => {
    const taken = new Set(["2026-12-12 1430 Weekly.md", "2026-12-12 1430 Weekly 2.md"]);
    expect(await transcriptName(at(2026, 12, 12, 14, 30), "Weekly", (n) => taken.has(n))).toBe("2026-12-12 1430 Weekly 3.md");
    // The check may be asynchronous (fs.exists).
    expect(await transcriptName(at(2026, 12, 12, 14, 30), "Weekly", async (n) => n === "2026-12-12 1430 Weekly.md")).toBe(
      "2026-12-12 1430 Weekly 2.md",
    );
  });
});

describe("relativeSource", () => {
  it("links from the transcript to the note across folders", () => {
    expect(relativeSource("transcripts/t.md", "meetings/weekly.md")).toBe("../meetings/weekly.md");
    expect(relativeSource("transcripts/t.md", "a/b/c.md")).toBe("../a/b/c.md");
    expect(relativeSource("transcripts/t.md", "weekly.md")).toBe("../weekly.md");
    expect(relativeSource("transcripts/t.md", "transcripts/old.md")).toBe("old.md");
  });

  it("works on workspace paths of the note's vault (the mount prefix cancels out)", () => {
    expect(relativeSource("notes/transcripts/t.md", "notes/meetings/weekly.md")).toBe("../meetings/weekly.md");
    expect(relativeSource("wiki/transcripts/t.md", "wiki/weekly.md")).toBe("../weekly.md");
  });

  it.each(["meetings/Q4 #1.md", "meetings/100% done.md", "meetings/a%20b.md", "meetings/50%.md", "#tag/x.md", "weekly.md"])(
    "round-trips the literal name %s through the frontmatter",
    (note) => {
      const t = "notes/transcripts/2026-12-12 1430 X.md";
      const link = relativeSource(t, `notes/${note}`);
      const yaml = `---\nsource: ${JSON.stringify(link)}\n---\n`;
      expect(sourceFromTranscript(t, yaml)).toBe(`notes/${note}`);
    },
  );

  it("round-trips through the transcript's frontmatter", () => {
    const text = '---\nsource: "../meetings/weekly notes.md"\nstatus: transcribing\n---\n\n';
    expect(sourceFromTranscript("notes/transcripts/t.md", text)).toBe("notes/meetings/weekly notes.md");
    expect(sourceFromTranscript("transcripts/t.md", "---\nstatus: done\n---\n")).toBeNull();
    expect(sourceFromTranscript("transcripts/t.md", "---\nsource: ../../outside.md\n---\n")).toBeNull();
    expect(sourceFromTranscript("transcripts/t.md", "no frontmatter")).toBeNull();
  });
});

describe("windowPathOf", () => {
  const single = [{ root: "/Users/me/notes", prefix: "" }];
  const ws = [
    { root: "/Users/me/notes", prefix: "notes/" },
    { root: "/Users/me/notes-archive", prefix: "archive/" },
  ];

  it("maps an absolute path to the window path of its vault", () => {
    expect(windowPathOf(single, "/Users/me/notes/transcripts/a.md")).toBe("transcripts/a.md");
    expect(windowPathOf(ws, "/Users/me/notes/transcripts/a.md")).toBe("notes/transcripts/a.md");
    expect(windowPathOf(ws, "/Users/me/notes-archive/transcripts/a.md")).toBe("archive/transcripts/a.md");
  });

  it("is null outside every vault of the window", () => {
    expect(windowPathOf(single, "/Users/other/transcripts/a.md")).toBeNull();
    expect(windowPathOf(single, "/Users/me/notesX/a.md")).toBeNull();
  });
});

describe("formatElapsed", () => {
  it("shows hours, minutes and seconds", () => {
    expect(formatElapsed(0)).toBe("00:00:00");
    expect(formatElapsed((12 * 60 + 31) * 1000 + 999)).toBe("00:12:31");
    expect(formatElapsed((3 * 3600 + 5) * 1000)).toBe("03:00:05");
    expect(formatElapsed(-5000)).toBe("00:00:00");
  });
});

const status = (over: Partial<TranscriptionStatus> = {}): TranscriptionStatus => ({
  sessionId: "s1",
  transcriptPath: "/v/transcripts/t.md",
  startedAt: "2026-12-12T14:30:00+01:00",
  phase: "starting",
  backlogSeconds: 0,
  streams: { me: true, them: false },
  model: "cohere-transcribe-2.0",
  ...over,
});
const locate = (abs: string) => windowPathOf([{ root: "/v", prefix: "" }], abs);
const run = (s: TranscriptionState, ...events: { event: string; payload: unknown }[]) =>
  events.reduce<TranscriptionState>((acc, raw) => {
    const e = parseTranscriptionEvent(raw);
    if (!e) throw new Error(`unparsable ${JSON.stringify(raw)}`);
    return reduceTranscription(acc, e, locate);
  }, s);

describe("transcription slice", () => {
  const started = (s = EMPTY_TRANSCRIPTION) => run(s, { event: "transcription://state", payload: status() });

  it("derives read-only from the running transcript only", () => {
    expect(isReadOnly(EMPTY_TRANSCRIPTION, "transcripts/t.md")).toBe(false);
    const s = started();
    expect(s.transcriptPath).toBe("transcripts/t.md");
    expect(isReadOnly(s, "transcripts/t.md")).toBe(true);
    expect(isReadOnly(s, "meetings/weekly.md")).toBe(false);
    const done = run(
      s,
      { event: "transcription://finished", payload: { sessionId: "s1", transcriptPath: "/v/transcripts/t.md", status: "done" } },
      { event: "transcription://state", payload: null },
    );
    expect(isReadOnly(done, "transcripts/t.md")).toBe(false);
  });

  it("shows the bar in the transcript and the source note while running", () => {
    let s: TranscriptionState = { ...EMPTY_TRANSCRIPTION, source: { transcript: "transcripts/t.md", note: "meetings/weekly.md" } };
    s = run(s, { event: "transcription://state", payload: status({ phase: "transcribing" }) });
    expect(barFor(s, "transcripts/t.md")).toMatchObject({ kind: "running", role: "transcript", phase: "transcribing" });
    expect(barFor(s, "meetings/weekly.md")).toMatchObject({ kind: "running", role: "source" });
    expect(barFor(s, "other.md")).toBeNull();
  });

  it("keeps a source binding only for its own transcript", () => {
    const s = run(
      { ...EMPTY_TRANSCRIPTION, source: { transcript: "transcripts/other.md", note: "a.md" } },
      { event: "transcription://state", payload: status() },
    );
    expect(s.source).toBeNull();
  });

  it("after the end the transcript keeps a finished bar, the source note none", () => {
    let s: TranscriptionState = { ...EMPTY_TRANSCRIPTION, source: { transcript: "transcripts/t.md", note: "meetings/weekly.md" } };
    s = run(
      s,
      { event: "transcription://state", payload: status() },
      { event: "transcription://finished", payload: { sessionId: "s1", transcriptPath: "/v/transcripts/t.md", status: "done" } },
      { event: "transcription://state", payload: null },
    );
    expect(barFor(s, "meetings/weekly.md")).toBeNull();
    expect(barFor(s, "transcripts/t.md")).toMatchObject({ kind: "ended", outcome: "done", message: "Transcription finished" });
    expect(s.session).toBeNull();
    expect(s.source).toBeNull();
  });

  it("records an unfinished end (fatal error) and an interruption", () => {
    const failed = run(started(), {
      event: "transcription://error",
      payload: { code: "SESSION_FAILED", sessionId: "s1", transcriptPath: "/v/transcripts/t.md" },
    });
    expect(failed.ended).toMatchObject({ path: "transcripts/t.md", outcome: "failed", code: "SESSION_FAILED" });
    const interrupted = run(started(), { event: "transcription://notice", payload: { code: "INTERRUPTED", detail: "exit 9" } });
    expect(interrupted.ended).toMatchObject({ path: "transcripts/t.md", outcome: "interrupted", sessionId: "s1", detail: "exit 9" });
    // Other notices go to the running bar, not to the ended state.
    const s = run(started(), { event: "transcription://notice", payload: { code: "SYSTEM_AUDIO_SILENT" } });
    expect(s.ended).toBeNull();
  });

  it("tracks the model download while the phase is downloading", () => {
    let s = run(started(), { event: "transcription://state", payload: status({ phase: "downloading" }) });
    s = run(s, { event: "transcription://download", payload: { modelId: "m", received: 43, total: 100 } });
    // The live region announces phase changes only; the percentage sits next to it.
    expect(barFor(s, "transcripts/t.md")).toMatchObject({ phaseLabel: "Downloading model", progress: "43 %" });
    s = run(s, { event: "transcription://state", payload: status({ phase: "transcribing" }) });
    expect(s.download).toBeNull();
    expect(barFor(s, "transcripts/t.md")).toMatchObject({ phaseLabel: "Transcribing", progress: null });
  });

  it("ignores a session whose transcript is outside this window's vaults", () => {
    const s = run(EMPTY_TRANSCRIPTION, { event: "transcription://state", payload: status({ transcriptPath: "/elsewhere/transcripts/t.md" }) });
    expect(s.session).not.toBeNull();
    expect(s.transcriptPath).toBeNull();
    expect(barFor(s, "transcripts/t.md")).toBeNull();
  });
});

describe("notices, levels and the finished state (T3.3)", () => {
  const T = "transcripts/t.md";
  const ABS = "/v/transcripts/t.md";
  const running = (over: Partial<TranscriptionStatus> = {}) =>
    run(
      { ...EMPTY_TRANSCRIPTION, source: { transcript: T, note: "meetings/weekly.md" } },
      { event: "transcription://state", payload: status({ phase: "transcribing", streams: { me: true, them: true }, ...over }) },
    );
  const notice = (code: string, detail?: string) => ({ event: "transcription://notice", payload: { code, ...(detail ? { detail } : {}) } });
  const running0 = () => {
    const v = barFor(running(), T);
    if (v?.kind !== "running") throw new Error("not running");
    return v;
  };

  it("queues notices in both bars, one per code, latest detail wins", () => {
    const s = run(running(), notice("SYSTEM_AUDIO_SILENT"), notice("ENGINE_FAILED", "load"), notice("SYSTEM_AUDIO_SILENT", "again"));
    expect(s.notices).toEqual([{ code: "ENGINE_FAILED", detail: "load" }, { code: "SYSTEM_AUDIO_SILENT", detail: "again" }]);
    for (const path of [T, "meetings/weekly.md"]) {
      const v = barFor(s, path);
      expect(v).toMatchObject({ kind: "running" });
      if (v?.kind === "running") expect(v.notices.map((n) => n.code)).toEqual(["ENGINE_FAILED", "SYSTEM_AUDIO_SILENT"]);
    }
  });

  it("offers Retry for a failed download and drops it when the phase moves on", () => {
    let s = run(running({ phase: "downloading" }), notice("DOWNLOAD_FAILED"));
    const v = barFor(s, T);
    expect(v?.kind === "running" && v.notices).toEqual([
      { code: "DOWNLOAD_FAILED", message: "The model download failed — audio is kept", retry: true, dismissible: false },
    ]);
    s = run(s, { event: "transcription://state", payload: status({ phase: "downloading", streams: { me: true, them: true } }) });
    expect(s.notices).toHaveLength(1); // still downloading: still failed
    s = run(s, { event: "transcription://state", payload: status({ phase: "transcribing", streams: { me: true, them: true } }) });
    expect(s.notices).toEqual([]);
  });

  it("dismisses one notice", () => {
    const s = run(running(), notice("SYSTEM_AUDIO_SILENT"), notice("ENGINE_FAILED"));
    expect(withoutNotice(s, "SYSTEM_AUDIO_SILENT").notices.map((n) => n.code)).toEqual(["ENGINE_FAILED"]);
    expect(withoutNotice(s, "MIC_DENIED")).toBe(s);
  });

  it("ignores notices without a session", () => {
    expect(run(EMPTY_TRANSCRIPTION, notice("SYSTEM_AUDIO_SILENT"))).toEqual(EMPTY_TRANSCRIPTION);
  });

  it("clears notices, levels and the stop reason with the session and for a new one", () => {
    const s = run(running(), notice("ENGINE_FAILED"), { event: "transcription://level", payload: { me: 0.5, them: 0.1 } });
    const cleared = run(s, { event: "transcription://state", payload: null });
    expect(cleared).toMatchObject({ notices: [], levels: null, stopReason: null });
    const next = run(s, { event: "transcription://state", payload: status({ sessionId: "s2" }) });
    expect(next).toMatchObject({ notices: [], levels: null });
  });

  it("names the stop reason while finishing and in the finished bar", () => {
    let s = run(running(), notice("AUTO_STOPPED"));
    expect(s.stopReason).toBe("AUTO_STOPPED");
    const v = barFor(s, T);
    expect(v?.kind === "running" && v.notices[0]).toMatchObject({ code: "AUTO_STOPPED", dismissible: false, retry: false });
    s = run(
      s,
      { event: "transcription://finished", payload: { sessionId: "s1", transcriptPath: ABS, status: "done" } },
      { event: "transcription://state", payload: null },
    );
    expect(barFor(s, T)).toMatchObject({ kind: "ended", message: "Transcription finished — stopped after 15 minutes of silence", sessionId: null });
    expect(barFor(s, "meetings/weekly.md")).toBeNull();
    const slept = run(
      running(),
      notice("SLEEP_STOPPED"),
      { event: "transcription://finished", payload: { sessionId: "s1", transcriptPath: ABS, status: "done" } },
      { event: "transcription://state", payload: null },
    );
    expect(barFor(slept, T)).toMatchObject({ message: "Transcription finished — stopped when the Mac went to sleep" });
  });

  it("shows levels only for captured streams, 0 before the first event", () => {
    expect(running0().levels).toEqual({ me: 0, them: 0 });
    const s = run(running({ streams: { me: true, them: false } }), { event: "transcription://level", payload: { me: 0.4, them: 2 } });
    expect(s.levels).toEqual({ me: 0.4, them: 1 });
    const v = barFor(s, T);
    expect(v?.kind === "running" && v.levels).toEqual({ me: 0.4, them: null });
    expect(run(EMPTY_TRANSCRIPTION, { event: "transcription://level", payload: { me: 1, them: 1 } }).levels).toBeNull();
  });

  it("offers Finish transcription / Discard after a fatal error or an interruption", () => {
    const failed = run(
      running(),
      { event: "transcription://error", payload: { code: "SESSION_FAILED", sessionId: "s1", transcriptPath: ABS } },
      { event: "transcription://state", payload: null },
    );
    expect(barFor(failed, T)).toEqual({
      kind: "ended",
      outcome: "failed",
      message: "Transcription ended before it could finish — audio kept",
      sessionId: "s1",
      busy: false,
      error: null,
    });
    const interrupted = run(running(), notice("INTERRUPTED"), { event: "transcription://state", payload: null });
    expect(barFor(interrupted, T)).toMatchObject({ kind: "ended", outcome: "interrupted", sessionId: "s1" });
    const done = run(
      running(),
      { event: "transcription://finished", payload: { sessionId: "s1", transcriptPath: ABS, status: "done" } },
      { event: "transcription://state", payload: null },
    );
    expect(barFor(done, T)).toMatchObject({ sessionId: null });
  });

  it("a message about a session in another window goes away with that session", () => {
    let s: TranscriptionState = { ...running(), ended: { path: "a.md", outcome: "running-elsewhere" } };
    expect(barFor(s, "a.md")).toMatchObject({ kind: "ended", message: "A transcription is running in another window" });
    s = run(s, { event: "transcription://state", payload: null });
    expect(s.ended).toBeNull();
  });
});

describe("a start that dies before `started` (event vs. rejection order)", () => {
  const T = "transcripts/t.md";
  // This window sent the start; `starting` is set by the store before the request.
  const sent: TranscriptionState = { ...EMPTY_TRANSCRIPTION, starting: { transcript: T, failed: false } };
  const reserved = { event: "transcription://state", payload: status() };
  const died = { event: "transcription://notice", payload: { code: "INTERRUPTED", detail: "exit 1" } };
  const cleared = { event: "transcription://state", payload: null };
  // What the store does when the start rejects (here: INTERRUPTED) — see startTranscription.
  const rejected = (s: TranscriptionState): TranscriptionState => ({
    ...s,
    starting: { transcript: T, failed: true },
    ended: { path: "meetings/weekly.md", outcome: "not-started", code: "INTERRUPTED" },
  });
  const notStarted = { path: "meetings/weekly.md", outcome: "not-started", code: "INTERRUPTED" };

  it("events first, then the rejection", () => {
    const s = rejected(run(sent, reserved, died, cleared));
    expect(s.ended).toEqual(notStarted);
  });

  it("the rejection between the notice and the cleared state", () => {
    const s = run(rejected(run(sent, reserved, died)), cleared);
    expect(s.ended).toEqual(notStarted);
    expect(s.starting).toBeNull();
  });

  it("the rejection before any event", () => {
    const s = run(rejected(sent), reserved, died, cleared);
    expect(s.ended).toEqual(notStarted);
    expect(s.starting).toBeNull();
  });

  it("an interruption of a session that did start is still reported", () => {
    const s = run({ ...EMPTY_TRANSCRIPTION }, reserved, died);
    expect(s.ended).toMatchObject({ path: T, outcome: "interrupted" });
  });

  it("a lingering failed start does not hide another session's interruption", () => {
    const other = { event: "transcription://state", payload: status({ sessionId: "s2", transcriptPath: "/v/transcripts/u.md" }) };
    const s = run({ ...EMPTY_TRANSCRIPTION, starting: { transcript: T, failed: true } }, other, died);
    expect(s.starting).toBeNull();
    expect(s.ended).toMatchObject({ path: "transcripts/u.md", outcome: "interrupted", sessionId: "s2" });
  });
});

describe("INTERRUPTED names its session", () => {
  it("parses the optional sessionId", () => {
    expect(parseTranscriptionEvent({ event: "transcription://notice", payload: { code: "INTERRUPTED", sessionId: "x" } })).toEqual({
      kind: "notice",
      code: "INTERRUPTED",
      sessionId: "x",
    });
    expect(parseTranscriptionEvent({ event: "transcription://notice", payload: { code: "INTERRUPTED", sessionId: 3 } })).toBeNull();
  });

  it("prefers the notice's sessionId, falls back to the running session's", () => {
    const s = run(EMPTY_TRANSCRIPTION, { event: "transcription://state", payload: status() });
    const named = run(s, { event: "transcription://notice", payload: { code: "INTERRUPTED", sessionId: "s7" } });
    expect(named.ended).toMatchObject({ outcome: "interrupted", sessionId: "s7" });
    const unnamed = run(s, { event: "transcription://notice", payload: { code: "INTERRUPTED" } });
    expect(unnamed.ended).toMatchObject({ outcome: "interrupted", sessionId: "s1" });
  });

  it("a failed start whose audio is kept offers the same actions in the source note", () => {
    const s: TranscriptionState = {
      ...EMPTY_TRANSCRIPTION,
      ended: { path: "meetings/weekly.md", outcome: "not-started", code: "INTERRUPTED", sessionId: "s9" },
    };
    expect(barFor(s, "meetings/weekly.md")).toMatchObject({ kind: "ended", outcome: "not-started", sessionId: "s9" });
  });
});

describe("non-fatal sidecar errors as notices (every failure has a notice)", () => {
  const T = "transcripts/t.md";
  const running = () =>
    run(
      { ...EMPTY_TRANSCRIPTION, source: { transcript: T, note: "meetings/weekly.md" } },
      { event: "transcription://state", payload: status({ phase: "transcribing" }) },
    );

  it("parses WRITE_FAILED and CAPTURE_FAILED with their session", () => {
    expect(parseTranscriptionEvent({ event: "transcription://notice", payload: { code: "WRITE_FAILED", detail: "disk full", sessionId: "s1" } })).toEqual({
      kind: "notice",
      code: "WRITE_FAILED",
      detail: "disk full",
      sessionId: "s1",
    });
    expect(parseTranscriptionEvent({ event: "transcription://notice", payload: { code: "CAPTURE_FAILED", sessionId: "s1" } })).toEqual({
      kind: "notice",
      code: "CAPTURE_FAILED",
      sessionId: "s1",
    });
    // Log-only codes are not notices.
    expect(parseTranscriptionEvent({ event: "transcription://notice", payload: { code: "SPOOL_FAILED", sessionId: "s1" } })).toBeNull();
  });

  it("words CAPTURE_FAILED by the number of captured sources", () => {
    const one = run(
      { ...EMPTY_TRANSCRIPTION, source: { transcript: T, note: "meetings/weekly.md" } },
      { event: "transcription://state", payload: status({ phase: "transcribing", streams: { me: true, them: false } }) },
      { event: "transcription://notice", payload: { code: "CAPTURE_FAILED", sessionId: "s1" } },
    );
    const two = run(
      { ...EMPTY_TRANSCRIPTION },
      { event: "transcription://state", payload: status({ phase: "transcribing", streams: { me: true, them: true } }) },
      { event: "transcription://notice", payload: { code: "CAPTURE_FAILED", sessionId: "s1" } },
    );
    const message = (s: TranscriptionState) => {
      const v = barFor(s, T);
      return v?.kind === "running" ? v.notices[0]?.message : undefined;
    };
    expect(message(two)).toBe("Audio capture of one source stopped — transcription goes on with the other; the audio is kept to finish later");
    expect(message(one)).toBe("Audio capture stopped — the audio so far is kept to finish later");
  });

  it("shows a failed system-audio source as a dismissible notice that says Me goes on", () => {
    const s = run(running(), { event: "transcription://notice", payload: { code: "SYSTEM_AUDIO_UNAVAILABLE", detail: "tap gone" } });
    const v = barFor(s, T);
    expect(v?.kind === "running" && v.notices).toEqual([
      {
        code: "SYSTEM_AUDIO_UNAVAILABLE",
        message: `System audio can't be transcribed — only your microphone is used. If others are speaking, allow Notey under ${MACOS_SYSTEM_AUDIO_SETTING}`,
        retry: false,
        dismissible: true,
      },
    ]);
    const text = noticeMessage("SYSTEM_AUDIO_UNAVAILABLE", { me: true, them: true });
    expect(text).toMatch(/transcribe/);
    // Nothing is kept for later: the session simply goes on with the microphone.
    expect(text).not.toMatch(/kept|later/i);
  });

  it("shows them as dismissible notices in both bars", () => {
    const s = run(
      running(),
      { event: "transcription://notice", payload: { code: "WRITE_FAILED", detail: "disk full", sessionId: "s1" } },
      { event: "transcription://notice", payload: { code: "CAPTURE_FAILED", sessionId: "s1" } },
    );
    for (const path of [T, "meetings/weekly.md"]) {
      const v = barFor(s, path);
      expect(v?.kind === "running" && v.notices).toEqual([
        { code: "WRITE_FAILED", message: TRANSCRIPTION_TEXT.notice.WRITE_FAILED, retry: false, dismissible: true },
        { code: "CAPTURE_FAILED", message: TRANSCRIPTION_TEXT.captureFailedOneSource, retry: false, dismissible: true },
      ]);
    }
    expect(withoutNotice(s, "WRITE_FAILED").notices.map((n) => n.code)).toEqual(["CAPTURE_FAILED"]);
  });

  it("ignores a notice that names another session", () => {
    const s = running();
    expect(run(s, { event: "transcription://notice", payload: { code: "WRITE_FAILED", sessionId: "old" } })).toEqual(s);
  });
});

describe("an ended state whose note is not open in this window (endedElsewhere)", () => {
  const T = "transcripts/t.md";
  const SRC = "meetings/weekly.md";
  const open = (...paths: string[]) => (p: string) => paths.includes(p);
  const ended = (over: Partial<TranscriptionEnded>): TranscriptionEnded => ({ path: T, outcome: "done", ...over });

  it("stays where its note is open", () => {
    const e = ended({ outcome: "interrupted", sessionId: "s1" });
    expect(endedElsewhere(e, SRC, open(T))).toEqual({ ended: e, offer: null });
  });

  it.each(["interrupted", "failed"] as const)("%s with kept audio becomes a recovery offer", (outcome) => {
    expect(endedElsewhere(ended({ outcome, sessionId: "s1" }), SRC, open(SRC))).toEqual({ ended: null, offer: { sessionId: "s1", ended: outcome } });
  });

  it("a failed start's kept audio is offered too when its note closes, with the plain recovery title", () => {
    const e = ended({ path: SRC, outcome: "not-started", code: "INTERRUPTED", sessionId: "s1", transcript: T });
    expect(endedElsewhere(e, null, open())).toEqual({ ended: null, offer: { sessionId: "s1", ended: null } });
  });

  it("no offer while a finish or discard of it is in flight", () => {
    expect(endedElsewhere(ended({ outcome: "failed", sessionId: "s1", busy: true }), null, open())).toEqual({ ended: null, offer: null });
  });

  it.each(["AUTO_STOPPED", "SLEEP_STOPPED"] as const)("finished with %s moves to the open source note", (reason) => {
    expect(endedElsewhere(ended({ sessionId: "s1", reason }), SRC, open(SRC))).toEqual({
      ended: { path: SRC, outcome: "done", sessionId: "s1", reason, transcript: T },
      offer: null,
    });
  });

  it("anything else is dropped: the transcript file carries the status", () => {
    expect(endedElsewhere(ended({ sessionId: "s1", reason: "AUTO_STOPPED" }), SRC, open())).toEqual({ ended: null, offer: null });
    expect(endedElsewhere(ended({ sessionId: "s1", reason: "AUTO_STOPPED" }), null, open(SRC))).toEqual({ ended: null, offer: null });
    expect(endedElsewhere(ended({ sessionId: "s1" }), SRC, open(SRC))).toEqual({ ended: null, offer: null });
    expect(endedElsewhere(ended({ outcome: "recovered", sessionId: "s1" }), SRC, open(SRC))).toEqual({ ended: null, offer: null });
    expect(endedElsewhere(ended({ outcome: "interrupted" }), SRC, open(SRC))).toEqual({ ended: null, offer: null });
  });

  it("the finished bar on the source note says why it stopped", () => {
    const s: TranscriptionState = { ...EMPTY_TRANSCRIPTION, ended: { path: SRC, outcome: "done", sessionId: "s1", reason: "AUTO_STOPPED", transcript: T } };
    expect(barFor(s, SRC)).toMatchObject({ kind: "ended", message: TRANSCRIPTION_TEXT.ended.doneAutoStopped, sessionId: null });
  });
});

describe("transcription://discarded", () => {
  const p = (sessionId: string): PendingSession => ({ sessionId, transcriptPath: "/v/transcripts/t.md", startedAt: null, untranscribedSeconds: 3, discardOnly: false });

  it("parses the session id", () => {
    expect(parseTranscriptionEvent({ event: "transcription://discarded", payload: { sessionId: "s1" } })).toEqual({ kind: "discarded", sessionId: "s1" });
    expect(parseTranscriptionEvent({ event: "transcription://discarded", payload: {} })).toBeNull();
  });

  it("drops the bar and the offer of that session only", () => {
    const s: TranscriptionState = {
      ...EMPTY_TRANSCRIPTION,
      available: true,
      ended: { path: "transcripts/t.md", outcome: "interrupted", sessionId: "s1" },
      pending: [p("s1"), p("s2")],
    };
    const after = run(s, { event: "transcription://discarded", payload: { sessionId: "s1" } });
    expect(after.ended).toBeNull();
    expect(after.pending.map((x) => x.sessionId)).toEqual(["s2"]);
    expect(run(s, { event: "transcription://discarded", payload: { sessionId: "other" } })).toEqual(s);
  });
});

describe("pending offers follow the running session", () => {
  const p = (sessionId: string): PendingSession => ({ sessionId, transcriptPath: "/v/transcripts/t.md", startedAt: null, untranscribedSeconds: 3, discardOnly: false });

  it("a pending session that runs (finished from another window) or finishes leaves the list", () => {
    const s: TranscriptionState = { ...EMPTY_TRANSCRIPTION, available: true, pending: [p("s1"), p("s2")] };
    expect(run(s, { event: "transcription://state", payload: status({ sessionId: "s1" }) }).pending.map((x) => x.sessionId)).toEqual(["s2"]);
    expect(
      run(s, { event: "transcription://finished", payload: { sessionId: "s2", transcriptPath: "/v/transcripts/t.md", status: "recovered" } }).pending.map((x) => x.sessionId),
    ).toEqual(["s1"]);
  });

  it("describes an offer that ended in this run by how it ended", () => {
    expect(recoveryText({ ...p("s1"), ended: "interrupted" })).toEqual({ title: TRANSCRIPTION_TEXT.ended.interrupted, description: "t · 3 s not transcribed yet" });
    expect(recoveryText({ ...p("s1"), ended: "failed" }).title).toBe(TRANSCRIPTION_TEXT.ended.failed);
  });
});

describe("barAnnouncement (the bar's polite status region)", () => {
  const T = "transcripts/t.md";
  const SRC = "meetings/weekly.md";
  const s = run(
    { ...EMPTY_TRANSCRIPTION, source: { transcript: T, note: SRC } },
    { event: "transcription://state", payload: status({ phase: "transcribing", streams: { me: true, them: true } }) },
    { event: "transcription://notice", payload: { code: "WRITE_FAILED", sessionId: "s1" } },
    { event: "transcription://notice", payload: { code: "MIC_DENIED" } },
  );

  it("announces the phase and every notice in the transcript's bar", () => {
    expect(barAnnouncement(barFor(s, T), true)).toEqual(["Transcribing", TRANSCRIPTION_TEXT.notice.WRITE_FAILED, TRANSCRIPTION_TEXT.notice.MIC_DENIED]);
    expect(barAnnouncement(barFor(s, T), false)).toEqual(["Transcribing", TRANSCRIPTION_TEXT.notice.WRITE_FAILED, TRANSCRIPTION_TEXT.notice.MIC_DENIED]);
  });

  it("the source note's bar announces only while the transcript is not shown (no double announcement)", () => {
    expect(barAnnouncement(barFor(s, SRC), true)).toEqual([]);
    expect(barAnnouncement(barFor(s, SRC), false)).toEqual(["Transcribing", TRANSCRIPTION_TEXT.notice.WRITE_FAILED, TRANSCRIPTION_TEXT.notice.MIC_DENIED]);
  });

  it("announces the ended message and why an action failed", () => {
    const ended: TranscriptionState = { ...EMPTY_TRANSCRIPTION, ended: { path: T, outcome: "interrupted", sessionId: "s1", error: "Could not discard the audio (X)" } };
    expect(barAnnouncement(barFor(ended, T), true)).toEqual([TRANSCRIPTION_TEXT.ended.interrupted, "Could not discard the audio (X)"]);
    expect(barAnnouncement(null, false)).toEqual([]);
  });
});

describe("barViewKey", () => {
  it("ignores level values (meters subscribe on their own) but not what the bar shows", () => {
    const base = run(EMPTY_TRANSCRIPTION, { event: "transcription://state", payload: status({ phase: "transcribing", streams: { me: true, them: true } }) });
    const loud = run(base, { event: "transcription://level", payload: { me: 0.9, them: 0.2 } });
    expect(barViewKey(barFor(loud, "transcripts/t.md"))).toBe(barViewKey(barFor(base, "transcripts/t.md")));
    const noticed = run(base, { event: "transcription://notice", payload: { code: "ENGINE_FAILED" } });
    expect(barViewKey(barFor(noticed, "transcripts/t.md"))).not.toBe(barViewKey(barFor(base, "transcripts/t.md")));
    const meOnly = run(EMPTY_TRANSCRIPTION, { event: "transcription://state", payload: status({ phase: "transcribing", streams: { me: true, them: false } }) });
    expect(barViewKey(barFor(meOnly, "transcripts/t.md"))).not.toBe(barViewKey(barFor(base, "transcripts/t.md")));
    expect(barViewKey(null)).toBe("null");
  });
});

describe("level throttling", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("renders the first level at once, then the latest at most every interval", () => {
    const out: number[] = [];
    const t = throttleLatest((v: number) => out.push(v), 150, () => Date.now());
    t.push(1);
    expect(out).toEqual([1]);
    t.push(2);
    vi.advanceTimersByTime(100);
    t.push(3);
    expect(out).toEqual([1]);
    vi.advanceTimersByTime(50);
    expect(out).toEqual([1, 3]); // 2 superseded, the last value is kept
    vi.advanceTimersByTime(1000);
    expect(out).toEqual([1, 3]);
  });

  it("keeps at least 5 Hz for a 10 Hz input", () => {
    const out: number[] = [];
    const t = throttleLatest((v: number) => out.push(v), LEVEL_INTERVAL_MS, () => Date.now());
    for (let i = 0; i < 20; i++) {
      t.push(i);
      vi.advanceTimersByTime(100);
    }
    expect(out.length).toBeGreaterThanOrEqual(10); // 2 s of input
    expect(out.length).toBeLessThanOrEqual(15);
    expect(out.at(-1)).toBe(19);
  });

  it("cancel drops a pending value", () => {
    const out: number[] = [];
    const t = throttleLatest((v: number) => out.push(v), 150, () => Date.now());
    t.push(1);
    t.push(2);
    t.cancel();
    vi.advanceTimersByTime(500);
    expect(out).toEqual([1]);
  });
});

describe("recovery offer (T3.5)", () => {
  const pending = (over: Partial<PendingSession> = {}): PendingSession => ({
    sessionId: "p1",
    transcriptPath: "/v/transcripts/2026-12-12 1430 Weekly.md",
    startedAt: "2026-12-12T14:30:00+01:00",
    untranscribedSeconds: 190,
    discardOnly: false,
    ...over,
  });

  it("parses the backend's list and drops malformed entries", () => {
    expect(
      parsePendingSessions([
        pending(),
        { sessionId: "p2", transcriptPath: null, startedAt: null, untranscribedSeconds: 0, discardOnly: true, audioBytes: 5_000_000 },
        { sessionId: "bad" },
        "x",
      ]),
    ).toEqual([pending(), { sessionId: "p2", transcriptPath: null, startedAt: null, untranscribedSeconds: 0, discardOnly: true, audioBytes: 5_000_000 }]);
    expect(parsePendingSessions(null)).toEqual([]);
  });

  it("offers the first pending session only while nothing runs or starts", () => {
    const s: TranscriptionState = { ...EMPTY_TRANSCRIPTION, available: true, pending: [pending(), pending({ sessionId: "p2" })] };
    expect(recoveryOffer(s)?.sessionId).toBe("p1");
    expect(recoveryOffer({ ...s, available: false })).toBeNull();
    expect(recoveryOffer({ ...s, session: status() })).toBeNull();
    expect(recoveryOffer({ ...s, starting: { transcript: "x", failed: false } })).toBeNull();
    expect(recoveryOffer({ ...s, pending: [] })).toBeNull();
  });

  it("describes recoverable and discard-only sessions", () => {
    expect(recoveryText(pending())).toEqual({
      title: "An interrupted transcription was found",
      description: "2026-12-12 1430 Weekly · 3 min not transcribed yet",
    });
    expect(recoveryText(pending({ discardOnly: true, transcriptPath: null, audioBytes: 12_400_000 }))).toEqual({
      title: "Leftover transcription audio was found",
      description: "It cannot be finished; only discarding is possible (12 MB)",
    });
    expect(discardDescription(2_500_000_000)).toMatch(/\(2\.5 GB\)$/);
  });

  it("adds the audio size only when it is known (sizeSuffix)", () => {
    expect(sizeSuffix(12_400_000)).toBe(" (12 MB)");
    expect(sizeSuffix(0)).toBe(" (1 KB)");
    expect(sizeSuffix()).toBe("");
    expect(discardDescription()).toBe(TRANSCRIPTION_TEXT.confirmDiscard);
    expect(discardDescription(12_400_000)).toBe(`${TRANSCRIPTION_TEXT.confirmDiscard} (12 MB)`);
  });

  it("formats durations", () => {
    expect(formatDuration(45)).toBe("45 s");
    expect(formatDuration(190)).toBe("3 min");
    expect(formatDuration(3900)).toBe("1 h 5 min");
    expect(formatDuration(7200)).toBe("2 h");
  });

  it("says why finish or discard did not work", () => {
    expect(actionErrorText("finish", { code: "ALREADY_RUNNING" })).toBe("Another transcription is running — finish this one when it has ended");
    expect(actionErrorText("discard", { code: "SESSION_BUSY", detail: "locked" })).toBe("Could not discard the audio (SESSION_BUSY: locked)");
  });
});

describe("a failed start's message names the next step", () => {
  const notStarted = (code?: string, detail?: string) =>
    endedMessage({ path: "a", outcome: "not-started", ...(code ? { code } : {}), ...(detail ? { detail } : {}) });

  it.each(["SPAWN_FAILED", "START_FAILED", "PROTOCOL_MISMATCH", "INTERNAL", "UNKNOWN"])("%s: try again, then the log", (code) => {
    expect(notStarted(code, "x")).toBe(`Transcription could not start (${code}: x) — try again; details are in transcription.log`);
  });

  it("a rejection without a code counts as UNKNOWN", () => {
    expect(notStarted()).toBe("Transcription could not start (UNKNOWN) — try again; details are in transcription.log");
  });

  it("MIC_DENIED keeps its own guidance", () => {
    expect(notStarted("MIC_DENIED")).toBe(TRANSCRIPTION_TEXT.ended.micDenied);
    expect(notStarted("MIC_DENIED")).toMatch(/System Settings → Privacy & Security → Microphone/);
  });

  it("a tracked transcripts/ folder says to rename or move it", () => {
    expect(notStarted("TRANSCRIPTS_TRACKED")).toBe(TRANSCRIPTION_TEXT.ended.transcriptsTracked);
    expect(notStarted("TRANSCRIPTS_TRACKED")).toMatch(/rename or move that folder/);
  });

  it("codes with their own wording get no generic retry hint", () => {
    expect(notStarted("INTERRUPTED", "exit 1")).toBe("Transcription could not start (The transcription process ended unexpectedly: exit 1)");
    expect(notStarted("QUITTING")).toBe("Transcription could not start (Notey is quitting)");
  });
});

describe("wording (F1): user-visible strings say transcription, never record", () => {
  const strings = (v: unknown): string[] =>
    typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];

  it("holds for every string constant", () => {
    const all = strings(TRANSCRIPTION_TEXT);
    expect(all.length).toBeGreaterThan(30);
    // Settings → Transcription is covered too.
    expect(all).toContain(TRANSCRIPTION_TEXT.settings.echoCancellation);
    for (const text of all) expect(text.replaceAll(MACOS_SYSTEM_AUDIO_SETTING, "")).not.toMatch(/record/i);
  });

  it("holds for composed messages", () => {
    const composed = [
      ...NOTICE_CODES.map((code) => noticeMessage(code)),
      noticeMessage("CAPTURE_FAILED", { me: true, them: false }),
      ...(["done", "recovered", "failed", "interrupted", "not-started", "running-elsewhere"] as const).map((outcome) => endedMessage({ path: "a", outcome })),
      endedMessage({ path: "a", outcome: "not-started", code: "INTERRUPTED", detail: "x" }),
      ...["SPAWN_FAILED", "TRANSCRIPTS_TRACKED"].map((code) => endedMessage({ path: "a", outcome: "not-started", code })),
      recoveryText({ sessionId: "s", transcriptPath: "/v/t.md", startedAt: null, untranscribedSeconds: 60, discardOnly: false }).title,
      ...(["interrupted", "failed"] as const).map(
        (ended) => recoveryText({ sessionId: "s", transcriptPath: "/v/t.md", startedAt: null, untranscribedSeconds: 0, discardOnly: false, ended }).title,
      ),
    ];
    for (const text of composed) expect(text.replaceAll(MACOS_SYSTEM_AUDIO_SETTING, "")).not.toMatch(/record/i);
  });
});

describe("boundary parsing", () => {
  it("rejects malformed event payloads", () => {
    expect(parseTranscriptionEvent({ event: "transcription://state", payload: { sessionId: 1 } })).toBeNull();
    expect(parseTranscriptionEvent({ event: "transcription://state", payload: { ...status(), phase: "bogus" } })).toBeNull();
    expect(parseTranscriptionEvent({ event: "transcription://finished", payload: { sessionId: "s" } })).toBeNull();
    expect(parseTranscriptionEvent({ event: "transcription://unknown", payload: {} })).toBeNull();
    expect(parseTranscriptionEvent({ event: "transcription://state", payload: null })).toEqual({ kind: "state", status: null });
  });

  it("normalises command errors", () => {
    expect(parseTranscriptionError({ code: "ALREADY_RUNNING", transcriptPath: "/v/t.md" })).toEqual({
      code: "ALREADY_RUNNING",
      transcriptPath: "/v/t.md",
    });
    expect(parseTranscriptionError("boom")).toEqual({ code: "UNKNOWN", detail: "boom" });
    expect(parseTranscriptionError(new Error("x"))).toEqual({ code: "UNKNOWN", detail: "x" });
  });
});

describe("levelMeter (the bar's meters for screen readers)", () => {
  it("draws the peak on a square-root scale and exposes it in coarse steps", () => {
    expect(levelMeter(0)).toEqual({ fill: 0, now: 0, text: TRANSCRIPTION_TEXT.levelSilent });
    expect(levelMeter(0.25)).toEqual({ fill: 50, now: 50, text: TRANSCRIPTION_TEXT.levelSpeech });
    expect(levelMeter(1)).toEqual({ fill: 100, now: 100, text: TRANSCRIPTION_TEXT.levelSpeech });
    expect(levelMeter(0.2)).toMatchObject({ fill: 45, now: 50 });
    expect(levelMeter(0.1)).toMatchObject({ fill: 32, now: 30 });
  });

  it("says silent below room noise and speech above it", () => {
    expect(levelMeter(0.01).text).toBe(TRANSCRIPTION_TEXT.levelSilent); // fill 10
    expect(levelMeter(0.0225).text).toBe(TRANSCRIPTION_TEXT.levelSpeech); // fill 15
  });

  it("clamps values outside 0..1 and non-numbers", () => {
    expect(levelMeter(-1).fill).toBe(0);
    expect(levelMeter(4).fill).toBe(100);
    expect(levelMeter(Number.NaN)).toEqual({ fill: 0, now: 0, text: TRANSCRIPTION_TEXT.levelSilent });
  });
});

describe("startCommandLabel (the ⌘K start entry)", () => {
  it("is neutral while a session runs, because the entry then shows the transcript", () => {
    expect(startCommandLabel(false)).toBe(TRANSCRIPTION_TEXT.start);
    expect(startCommandLabel(true)).toBe(TRANSCRIPTION_TEXT.transcribe);
    expect(startCommandLabel(true)).not.toMatch(/start/i);
  });
});
