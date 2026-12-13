import { describe, expect, it } from "vitest";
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
  type TranscriptionState,
  type TranscriptionStatus,
} from "./transcription";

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
    expect(interrupted.ended).toMatchObject({ path: "transcripts/t.md", outcome: "interrupted" });
    // Other notices are not this task's (T3.3) and leave the state alone.
    const s = started();
    expect(run(s, { event: "transcription://notice", payload: { code: "SYSTEM_AUDIO_SILENT" } })).toEqual(s);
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
