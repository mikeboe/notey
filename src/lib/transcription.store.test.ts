/**
 * Transcript preparation and the start/stop actions, through the store and the in-memory
 * browser backend (lib/backend.ts mock). Only the transcription commands are stubbed: they
 * need the native shell.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { fs, gitApi, transcription } from "./backend";
import { outsideBundle, useApp, type Vault } from "./store";
import * as okf from "./okf";
import * as T from "./tabs";
import { EMPTY_TRANSCRIPTION, barFor, recoveryOffer, type PendingSession, type StartRequest, type TranscriptionEvent, type TranscriptionStatus } from "./transcription";

const ROOT = "/demo-vault";
const vault = (over: Partial<Vault> = {}): Vault => ({
  name: "",
  root: ROOT,
  prefix: "",
  excluded: [],
  ignored: [],
  isRepo: false,
  status: null,
  merging: false,
  ...over,
});

const NOTE = "meetings/weekly.md";
const files = new Set<string>();

async function put(path: string, text: string) {
  files.add(path);
  await fs.write(ROOT, path, text);
}

beforeEach(async () => {
  for (const p of [...files, "transcripts", ".gitignore", ".notey.json"]) await fs.remove(ROOT, p).catch(() => undefined);
  files.clear();
  await put(NOTE, "---\ntype: Meeting\ntitle: Weekly\n---\n\n# Weekly\n\n- Agenda\n");
  useApp.setState({ root: ROOT, vaults: [vault()], layout: T.emptyLayout(), docs: {} });
  await useApp.getState().refreshTree();
  await useApp.getState().openFile(NOTE, "edit", { pin: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  useApp.setState({ transcription: { ...EMPTY_TRANSCRIPTION, available: useApp.getState().transcription.available } });
});

const NOW = new Date(2026, 11, 12, 14, 30);

describe("transcript preparation", () => {
  it("names the transcript after the note and links back to it", async () => {
    const plan = await useApp.getState().prepareTranscript(NOTE, NOW);
    expect(plan).toEqual({
      path: "transcripts/2026-12-12 1430 Weekly.md",
      absolutePath: `${ROOT}/transcripts/2026-12-12 1430 Weekly.md`,
      source: "../meetings/weekly.md",
    });
    expect(await fs.exists(ROOT, "transcripts")).toBe(true);
  });

  it("is idempotent: .gitignore and .notey.json gain one entry once", async () => {
    await useApp.getState().prepareTranscript(NOTE, NOW);
    await useApp.getState().prepareTranscript(NOTE, NOW);
    const gitignore = (await fs.read(ROOT, ".gitignore")).split("\n").filter((l) => l.trim() === "/transcripts/");
    expect(gitignore).toHaveLength(1);
    expect(JSON.parse(await fs.read(ROOT, ".notey.json")).excluded).toEqual(["transcripts"]);
    expect(useApp.getState().vaults[0].excluded).toEqual(["transcripts"]);
  });

  it("keeps existing .gitignore lines and .notey.json keys", async () => {
    await put(".gitignore", "node_modules/");
    await put(".notey.json", JSON.stringify({ excluded: ["drafts"], other: 1 }));
    useApp.setState({ vaults: [vault({ excluded: ["drafts"] })] });
    await useApp.getState().prepareTranscript(NOTE, NOW);
    expect(await fs.read(ROOT, ".gitignore")).toBe("node_modules/\n/transcripts/\n");
    expect(JSON.parse(await fs.read(ROOT, ".notey.json"))).toEqual({ excluded: ["drafts", "transcripts"], other: 1 });
  });

  it("does not overwrite an existing transcript", async () => {
    await put("transcripts/2026-12-12 1430 Weekly.md", "---\nstatus: done\n---\n");
    const plan = await useApp.getState().prepareTranscript(NOTE, NOW);
    expect(plan.path).toBe("transcripts/2026-12-12 1430 Weekly 2.md");
  });

  it("works in a workspace, in the note's own vault", async () => {
    const ws = "notey-workspace:" + JSON.stringify([{ name: "notes", root: ROOT }, { name: "wiki", root: "/other" }]);
    useApp.setState({ root: ws, vaults: [vault({ name: "notes", prefix: "notes/" }), vault({ name: "wiki", root: "/other", prefix: "wiki/" })] });
    const plan = await useApp.getState().prepareTranscript(`notes/${NOTE}`, NOW);
    expect(plan).toEqual({
      path: "notes/transcripts/2026-12-12 1430 Weekly.md",
      absolutePath: `${ROOT}/transcripts/2026-12-12 1430 Weekly.md`,
      source: "../meetings/weekly.md",
    });
  });

  it("leaves the source note untouched", async () => {
    const before = await fs.read(ROOT, NOTE);
    await useApp.getState().prepareTranscript(NOTE, NOW);
    expect(await fs.read(ROOT, NOTE)).toBe(before);
  });
});

describe("OKF validation skips transcripts/", () => {
  const tree: okf.TreeNode[] = [
    { name: "index.md", path: "index.md", is_dir: false, children: [] },
    { name: "log.md", path: "log.md", is_dir: false, children: [] },
    {
      name: "transcripts",
      path: "transcripts",
      is_dir: true,
      children: [{ name: "t.md", path: "transcripts/t.md", is_dir: false, children: [] }],
    },
  ];
  const text = new Map([
    ["index.md", '---\nokf_version: "0.2"\n---\n'],
    ["log.md", "# Log\n"],
    ["transcripts/t.md", "---\nsource: ../missing.md\nstatus: transcribing\n---\n\n[x](../missing.md)\n"],
  ]);
  const issues = (v: Vault) => okf.validateBundle(tree, text, new Date(), (p) => outsideBundle({ root: ROOT, vaults: [v] }, p));

  it("finds the transcript when nothing keeps it out (control)", () => {
    expect(issues(vault()).some((i) => i.path.startsWith("transcripts/"))).toBe(true);
  });

  it("without git, through the bundle exclusion", () => {
    expect(issues(vault({ excluded: ["transcripts"] }))).toEqual([]);
  });

  it("with git, through .gitignore", () => {
    expect(issues(vault({ isRepo: true, ignored: ["transcripts/"] }))).toEqual([]);
  });
});

describe("start and stop", () => {
  /** The sidecar creates the transcript before `started`; the fake does the same and reports the session. */
  function fakeStart() {
    return vi.spyOn(transcription, "start").mockImplementation(async (req: StartRequest) => {
      const rel = req.transcriptPath.slice(ROOT.length + 1);
      await put(rel, `---\nsource: ${req.source}\nstatus: transcribing\n---\n\n`);
      useApp.getState().transcriptionEvent({
        kind: "state",
        status: {
          sessionId: "s1",
          transcriptPath: req.transcriptPath,
          startedAt: NOW.toISOString(),
          phase: "starting",
          backlogSeconds: 0,
          streams: { me: true, them: false },
          model: "cohere-transcribe-2.0",
        },
      });
      return { sessionId: "s1" };
    });
  }

  it("starts with defaults, opens the transcript read-only to the side, bars in both notes", async () => {
    const start = fakeStart();
    await useApp.getState().startTranscription(NOTE, NOW);
    expect(start).toHaveBeenCalledWith({
      transcriptPath: `${ROOT}/transcripts/2026-12-12 1430 Weekly.md`,
      source: "../meetings/weekly.md",
      model: "cohere-transcribe-2.0",
      echoCancellation: true,
    });
    const s = useApp.getState();
    expect(s.layout.groups.map((g) => g.tabs.map((t) => t.path))).toEqual([[NOTE], ["transcripts/2026-12-12 1430 Weekly.md"]]);
    expect(s.openPath).toBe(NOTE);
    expect(s.transcription.transcriptPath).toBe("transcripts/2026-12-12 1430 Weekly.md");
    expect(s.transcription.source).toEqual({ transcript: "transcripts/2026-12-12 1430 Weekly.md", note: NOTE });
  });

  it("does not let the UI write the running transcript", async () => {
    fakeStart();
    await useApp.getState().startTranscription(NOTE, NOW);
    const path = useApp.getState().transcription.transcriptPath!;
    const before = useApp.getState().docs[path];
    useApp.getState().setDocContent(path, "typed over");
    expect(useApp.getState().docs[path]).toBe(before);
    // The source note stays editable.
    useApp.getState().setDocContent(NOTE, "edited");
    expect(useApp.getState().docs[NOTE].content).toBe("edited");
  });

  it("a second start focuses the running transcript", async () => {
    const start = fakeStart();
    await useApp.getState().startTranscription(NOTE, NOW);
    await useApp.getState().closeTab(useApp.getState().layout.groups[1].id, useApp.getState().layout.groups[1].tabs[0].id);
    await useApp.getState().startTranscription(NOTE, NOW);
    expect(start).toHaveBeenCalledTimes(1);
    expect(T.openNotePaths(useApp.getState().layout).has("transcripts/2026-12-12 1430 Weekly.md")).toBe(true);
  });

  it("a second start while the first is still pending neither rejects nor starts again", async () => {
    let release: (v: { sessionId: string }) => void = () => undefined;
    const start = vi.spyOn(transcription, "start").mockImplementation(() => new Promise((r) => (release = r)));
    const first = useApp.getState().startTranscription(NOTE, NOW);
    await expect(useApp.getState().startTranscription(NOTE, NOW)).resolves.toBeUndefined();
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    await expect(useApp.getState().startTranscription(NOTE, NOW)).resolves.toBeUndefined();
    release({ sessionId: "s1" });
    await first;
    expect(start).toHaveBeenCalledOnce();
  });

  it("a start while running does not reject when the transcript cannot be opened", async () => {
    const start = vi.spyOn(transcription, "start");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    useApp.getState().transcriptionEvent({
      kind: "state",
      status: {
        sessionId: "s9",
        transcriptPath: `${ROOT}/transcripts/missing.md`,
        startedAt: NOW.toISOString(),
        phase: "transcribing",
        backlogSeconds: 0,
        streams: { me: true, them: true },
        model: "cohere-transcribe-2.0",
      },
    });
    await expect(useApp.getState().startTranscription(NOTE, NOW)).resolves.toBeUndefined();
    expect(start).not.toHaveBeenCalled();
  });

  it("a failed start shows why in the source note and binds nothing", async () => {
    vi.spyOn(transcription, "start").mockRejectedValue({ code: "MIC_DENIED" });
    await useApp.getState().startTranscription(NOTE, NOW);
    const t = useApp.getState().transcription;
    expect(t.source).toBeNull();
    expect(t.ended).toMatchObject({ path: NOTE, outcome: "not-started", code: "MIC_DENIED" });
    // The vault preparation stays.
    expect(await fs.read(ROOT, ".gitignore")).toContain("/transcripts/");
  });

  it("stop asks the backend; the end makes the transcript editable again", async () => {
    fakeStart();
    const stop = vi.spyOn(transcription, "stop").mockResolvedValue();
    await useApp.getState().startTranscription(NOTE, NOW);
    await useApp.getState().stopTranscription();
    expect(stop).toHaveBeenCalledOnce();
    const path = useApp.getState().transcription.transcriptPath!;
    useApp.getState().transcriptionEvent({ kind: "finished", sessionId: "s1", transcriptPath: `${ROOT}/${path}`, status: "done" });
    useApp.getState().transcriptionEvent({ kind: "state", status: null });
    useApp.getState().setDocContent(path, "my edit");
    expect(useApp.getState().docs[path].content).toBe("my edit");
    expect(useApp.getState().transcription.ended).toMatchObject({ path, outcome: "done" });
    useApp.getState().dismissTranscriptionEnded();
    expect(useApp.getState().transcription.ended).toBeNull();
  });

  describe("the ended state follows its note", () => {
    const T_PATH = "transcripts/done.md";
    async function ended() {
      await put(T_PATH, "---\nstatus: done\n---\n");
      await useApp.getState().openToSide(T_PATH);
      useApp.getState().transcriptionEvent({ kind: "finished", sessionId: "s1", transcriptPath: `${ROOT}/${T_PATH}`, status: "done" });
      expect(useApp.getState().transcription.ended?.path).toBe(T_PATH);
    }

    it("is dropped when the note is deleted", async () => {
      await ended();
      await useApp.getState().deletePath(T_PATH);
      expect(useApp.getState().transcription.ended).toBeNull();
    });

    it("moves with a rename", async () => {
      await ended();
      await useApp.getState().renamePath(T_PATH, "transcripts/renamed.md");
      files.add("transcripts/renamed.md");
      expect(useApp.getState().transcription.ended?.path).toBe("transcripts/renamed.md");
    });

    it("is dropped when the file disappears on disk", async () => {
      await ended();
      await fs.remove(ROOT, T_PATH);
      await useApp.getState().reloadOpenFile([T_PATH]);
      expect(useApp.getState().transcription.ended).toBeNull();
    });

    it.each(["openAttachment", "showDiff"] as const)("is dropped when %s replaces its preview tab", async (action) => {
      await put(T_PATH, "---\nstatus: done\n---\n");
      await useApp.getState().openFile(T_PATH); // single click: a preview tab
      useApp.getState().transcriptionEvent({ kind: "finished", sessionId: "s1", transcriptPath: `${ROOT}/${T_PATH}`, status: "done" });
      expect(useApp.getState().transcription.ended?.path).toBe(T_PATH);
      if (action === "openAttachment") useApp.getState().openAttachment("img.png");
      else useApp.getState().showDiff({ path: NOTE, left: { label: "HEAD", text: "a" }, right: { label: "Working tree", text: "b" } });
      expect(T.openNotePaths(useApp.getState().layout).has(T_PATH)).toBe(false);
      expect(useApp.getState().transcription.ended).toBeNull();
    });

    it("is dropped when the vault closes", async () => {
      await ended();
      useApp.getState().closeVault();
      expect(useApp.getState().transcription.ended).toBeNull();
    });
  });
});

// ---------------------------------------------------------------- T3.3 / T3.5

const sessionStatus = (over: Partial<TranscriptionStatus> = {}): TranscriptionStatus => ({
  sessionId: "s1",
  transcriptPath: `${ROOT}/transcripts/2026-12-12 1430 Weekly.md`,
  startedAt: NOW.toISOString(),
  phase: "transcribing",
  backlogSeconds: 0,
  streams: { me: true, them: true },
  model: "cohere-transcribe-2.0",
  ...over,
});
const emit = (e: TranscriptionEvent) => useApp.getState().transcriptionEvent(e);

async function closeAllTabs() {
  for (const g of useApp.getState().layout.groups) for (const t of g.tabs) await useApp.getState().closeTab(g.id, t.id);
}

describe("no-source start (⌘K without an open note)", () => {
  it("creates `YYYY-MM-DD HHmm Transcription.md` in the current vault without `source` and opens it", async () => {
    await closeAllTabs();
    expect(useApp.getState().openPath).toBeNull();
    const start = vi.spyOn(transcription, "start").mockImplementation(async (req: StartRequest) => {
      await put(req.transcriptPath.slice(ROOT.length + 1), "---\nstatus: transcribing\n---\n\n");
      emit({ kind: "state", status: sessionStatus({ transcriptPath: req.transcriptPath, phase: "starting" }) });
      return { sessionId: "s1" };
    });
    await useApp.getState().startTranscription(null, NOW);
    const req = start.mock.calls[0]?.[0];
    expect(req).toEqual({
      transcriptPath: `${ROOT}/transcripts/2026-12-12 1430 Transcription.md`,
      model: "cohere-transcribe-2.0",
      echoCancellation: true,
    });
    expect(req && "source" in req).toBe(false);
    const s = useApp.getState();
    expect(s.openPath).toBe("transcripts/2026-12-12 1430 Transcription.md");
    expect(s.layout.groups).toHaveLength(1);
    expect(s.transcription.source).toBeNull();
    expect(s.transcription.starting).toBeNull();
    expect(barFor(s.transcription, "transcripts/2026-12-12 1430 Transcription.md")).toMatchObject({ kind: "running", role: "transcript" });
  });

  it("uses the vault of the last opened note in a workspace", async () => {
    const ws = "notey-workspace:" + JSON.stringify([{ name: "wiki", root: "/other" }, { name: "notes", root: ROOT }]);
    useApp.setState({ root: ws, vaults: [vault({ name: "wiki", root: "/other", prefix: "wiki/" }), vault({ name: "notes", prefix: "notes/" })] });
    useApp.setState({ openPath: `notes/${NOTE}` });
    const plan = await useApp.getState().prepareTranscript(null, NOW);
    expect(plan).toEqual({
      path: "notes/transcripts/2026-12-12 1430 Transcription.md",
      absolutePath: `${ROOT}/transcripts/2026-12-12 1430 Transcription.md`,
    });
  });
});

describe("start while running", () => {
  it("focuses the running transcript's tab instead of opening it again", async () => {
    await put("transcripts/2026-12-12 1430 Weekly.md", "---\nstatus: transcribing\n---\n");
    emit({ kind: "state", status: sessionStatus() });
    await useApp.getState().openToSide("transcripts/2026-12-12 1430 Weekly.md");
    expect(useApp.getState().openPath).toBe(NOTE); // focus stayed on the source
    const start = vi.spyOn(transcription, "start");
    await useApp.getState().startTranscription(NOTE, NOW);
    expect(start).not.toHaveBeenCalled();
    const s = useApp.getState();
    expect(s.openPath).toBe("transcripts/2026-12-12 1430 Weekly.md");
    expect(s.layout.groups.flatMap((g) => g.tabs).filter((t) => t.path === "transcripts/2026-12-12 1430 Weekly.md")).toHaveLength(1);
  });

  it("says so in the clicked note's bar when the transcript is not in this window", async () => {
    emit({ kind: "state", status: sessionStatus({ transcriptPath: "/elsewhere/transcripts/t.md" }) });
    const start = vi.spyOn(transcription, "start");
    await useApp.getState().startTranscription(NOTE, NOW);
    expect(start).not.toHaveBeenCalled();
    expect(barFor(useApp.getState().transcription, NOTE)).toMatchObject({
      kind: "ended",
      outcome: "running-elsewhere",
      message: "A transcription is running in another window",
    });
    emit({ kind: "state", status: null });
    expect(barFor(useApp.getState().transcription, NOTE)).toBeNull();
  });

  it("says so too when the backend answers ALREADY_RUNNING for a transcript outside this window", async () => {
    vi.spyOn(transcription, "start").mockRejectedValue({ code: "ALREADY_RUNNING", transcriptPath: "/elsewhere/transcripts/t.md" });
    await useApp.getState().startTranscription(NOTE, NOW);
    const t = useApp.getState().transcription;
    expect(t.ended).toMatchObject({ path: NOTE, outcome: "running-elsewhere" });
    expect(t.starting).toBeNull();
  });
});

describe("a start whose sidecar dies before `started`", () => {
  it("keeps the source note's not-started message when the INTERRUPTED notice arrives after the rejection", async () => {
    vi.spyOn(transcription, "start").mockImplementation(async (req: StartRequest) => {
      emit({ kind: "state", status: sessionStatus({ transcriptPath: req.transcriptPath, phase: "starting" }) });
      throw { code: "INTERRUPTED", detail: "exit status: 1" };
    });
    await useApp.getState().startTranscription(NOTE, NOW);
    emit({ kind: "notice", code: "INTERRUPTED", detail: "exit status: 1" });
    emit({ kind: "state", status: null });
    const t = useApp.getState().transcription;
    expect(t.ended).toMatchObject({ path: NOTE, outcome: "not-started", code: "INTERRUPTED" });
    expect(t.starting).toBeNull();
    expect(barFor(t, NOTE)).toMatchObject({
      message: "Transcription could not start (The transcription process ended unexpectedly: exit status: 1)",
    });
  });

  it("and when the notice arrives first", async () => {
    vi.spyOn(transcription, "start").mockImplementation(async (req: StartRequest) => {
      emit({ kind: "state", status: sessionStatus({ transcriptPath: req.transcriptPath, phase: "starting" }) });
      emit({ kind: "notice", code: "INTERRUPTED" });
      emit({ kind: "state", status: null });
      throw { code: "INTERRUPTED" };
    });
    await useApp.getState().startTranscription(NOTE, NOW);
    expect(useApp.getState().transcription.ended).toMatchObject({ path: NOTE, outcome: "not-started", code: "INTERRUPTED" });
  });
});

describe("a failed start whose session kept audio (decision 2)", () => {
  const T_ABS = `${ROOT}/transcripts/2026-12-12 1430 Weekly.md`;
  const kept = (over: Partial<PendingSession> = {}): PendingSession => ({
    sessionId: "s1",
    transcriptPath: T_ABS,
    startedAt: null,
    untranscribedSeconds: 4,
    discardOnly: false,
    ...over,
  });

  it("offers Finish transcription / Discard in the source note when the pending list has its transcript", async () => {
    vi.spyOn(transcription, "start").mockRejectedValue({ code: "INTERRUPTED", detail: "exit 1" });
    const list = vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept({ sessionId: "other", transcriptPath: "/x/t.md" }), kept()]);
    await useApp.getState().startTranscription(NOTE, NOW);
    expect(list).toHaveBeenCalledOnce();
    const t = useApp.getState().transcription;
    expect(barFor(t, NOTE)).toMatchObject({ kind: "ended", outcome: "not-started", sessionId: "s1" });
    expect(t.pending).toEqual([]); // not a launch offer: no toast
    vi.spyOn(transcription, "discard").mockResolvedValue();
    expect(await useApp.getState().discardTranscription("s1")).toBeNull();
    expect(useApp.getState().transcription.ended).toBeNull();
  });

  it("offers nothing when no pending session matches or the listing fails", async () => {
    vi.spyOn(transcription, "start").mockRejectedValue({ code: "START_FAILED" });
    vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept({ transcriptPath: "/x/t.md" })]);
    await useApp.getState().startTranscription(NOTE, NOW);
    expect(barFor(useApp.getState().transcription, NOTE)).toMatchObject({ outcome: "not-started", sessionId: null });

    vi.spyOn(transcription, "pendingSessions").mockRejectedValue({ code: "UNAVAILABLE" });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await useApp.getState().startTranscription(NOTE, NOW);
    expect(barFor(useApp.getState().transcription, NOTE)).toMatchObject({ outcome: "not-started", sessionId: null });
  });

  it("does not look for kept audio after MIC_DENIED (nothing is kept)", async () => {
    vi.spyOn(transcription, "start").mockRejectedValue({ code: "MIC_DENIED" });
    const list = vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept()]);
    await useApp.getState().startTranscription(NOTE, NOW);
    expect(list).not.toHaveBeenCalled();
  });
});

describe("a failed start without a note (decision 3)", () => {
  it("shows the reason as a toast: no session runs", async () => {
    await closeAllTabs();
    const error = vi.spyOn(toast, "error").mockImplementation(() => "t");
    vi.spyOn(transcription, "start").mockRejectedValue({ code: "MIC_DENIED" });
    await useApp.getState().startTranscription(null, NOW);
    expect(error).toHaveBeenCalledWith("Transcription could not start: allow Notey under System Settings → Privacy & Security → Microphone");
  });

  it("no toast when it is running in another window", async () => {
    await closeAllTabs();
    const error = vi.spyOn(toast, "error").mockImplementation(() => "t");
    vi.spyOn(transcription, "start").mockRejectedValue({ code: "ALREADY_RUNNING", transcriptPath: "/elsewhere/transcripts/t.md" });
    await useApp.getState().startTranscription(null, NOW);
    expect(error).not.toHaveBeenCalled();
  });
});

describe("notices and levels in the store", () => {
  it("Retry sends the retry and removes the download notice", async () => {
    emit({ kind: "state", status: sessionStatus({ phase: "downloading" }) });
    emit({ kind: "notice", code: "DOWNLOAD_FAILED" });
    const retry = vi.spyOn(transcription, "retryDownload").mockResolvedValue();
    await useApp.getState().retryTranscriptionDownload();
    expect(retry).toHaveBeenCalledOnce();
    expect(useApp.getState().transcription.notices).toEqual([]);
  });

  it("a failed retry keeps the notice", async () => {
    emit({ kind: "state", status: sessionStatus({ phase: "downloading" }) });
    emit({ kind: "notice", code: "DOWNLOAD_FAILED" });
    vi.spyOn(transcription, "retryDownload").mockRejectedValue({ code: "NO_SESSION" });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await useApp.getState().retryTranscriptionDownload();
    expect(useApp.getState().transcription.notices.map((n) => n.code)).toEqual(["DOWNLOAD_FAILED"]);
  });

  it("dismisses a notice", () => {
    emit({ kind: "state", status: sessionStatus() });
    emit({ kind: "notice", code: "SYSTEM_AUDIO_SILENT" });
    useApp.getState().dismissTranscriptionNotice("SYSTEM_AUDIO_SILENT");
    expect(useApp.getState().transcription.notices).toEqual([]);
  });

  it("throttles level updates and keeps the latest", () => {
    vi.useFakeTimers();
    emit({ kind: "state", status: sessionStatus() });
    emit({ kind: "level", me: 0.1, them: 0.1 });
    expect(useApp.getState().transcription.levels).toEqual({ me: 0.1, them: 0.1 });
    emit({ kind: "level", me: 0.2, them: 0.2 });
    emit({ kind: "level", me: 0.3, them: 0.3 });
    expect(useApp.getState().transcription.levels).toEqual({ me: 0.1, them: 0.1 });
    vi.advanceTimersByTime(200);
    expect(useApp.getState().transcription.levels).toEqual({ me: 0.3, them: 0.3 });
  });

  it("drops a pending level when the session ends", () => {
    vi.useFakeTimers();
    emit({ kind: "state", status: sessionStatus() });
    vi.advanceTimersByTime(1000);
    emit({ kind: "level", me: 0.1, them: 0.1 });
    emit({ kind: "level", me: 0.9, them: 0.9 });
    emit({ kind: "state", status: null });
    emit({ kind: "state", status: sessionStatus({ sessionId: "s2" }) });
    vi.advanceTimersByTime(1000);
    expect(useApp.getState().transcription.levels).toBeNull();
  });
});

describe("finish or discard a session whose audio is kept (T3.5)", () => {
  const T_PATH = "transcripts/2026-12-12 1430 Weekly.md";
  const ABS = `${ROOT}/${T_PATH}`;
  const TEXT = "---\nstatus: transcribing\n---\n\n**[14:30:12] Me:** hello\n";
  async function interrupted() {
    await put(T_PATH, TEXT);
    await useApp.getState().openToSide(T_PATH);
    emit({ kind: "state", status: sessionStatus() });
    emit({ kind: "notice", code: "INTERRUPTED", detail: "signal 9" });
    emit({ kind: "state", status: null });
    expect(barFor(useApp.getState().transcription, T_PATH)).toMatchObject({ kind: "ended", outcome: "interrupted", sessionId: "s1" });
  }

  it("Finish transcription recovers the session through the sidecar", async () => {
    await interrupted();
    const recover = vi.spyOn(transcription, "recover").mockImplementation(async () => {
      emit({ kind: "state", status: sessionStatus({ phase: "starting" }) });
    });
    expect(await useApp.getState().finishTranscription("s1")).toBeNull();
    expect(recover).toHaveBeenCalledWith("s1");
    const t = useApp.getState().transcription;
    expect(t.ended).toBeNull();
    expect(barFor(t, T_PATH)).toMatchObject({ kind: "running" });
    emit({ kind: "finished", sessionId: "s1", transcriptPath: ABS, status: "recovered" });
    emit({ kind: "state", status: null });
    expect(barFor(useApp.getState().transcription, T_PATH)).toMatchObject({ kind: "ended", message: "Transcription finished (recovered)" });
  });

  it("a failed finish says why and keeps the actions", async () => {
    await interrupted();
    let release: () => void = () => undefined;
    vi.spyOn(transcription, "recover").mockImplementation(
      () => new Promise((_, reject) => (release = () => reject({ code: "SESSION_BUSY", detail: "locked" }))),
    );
    const pending = useApp.getState().finishTranscription("s1");
    expect(barFor(useApp.getState().transcription, T_PATH)).toMatchObject({ busy: true });
    release();
    expect(await pending).toEqual({ code: "SESSION_BUSY", detail: "locked" });
    expect(barFor(useApp.getState().transcription, T_PATH)).toMatchObject({
      kind: "ended",
      sessionId: "s1",
      busy: false,
      error: "Could not finish the transcription (SESSION_BUSY: locked)",
    });
  });

  it("Discard deletes the audio through the backend and leaves the transcript", async () => {
    await interrupted();
    const discard = vi.spyOn(transcription, "discard").mockResolvedValue();
    expect(await useApp.getState().discardTranscription("s1")).toBeNull();
    expect(discard).toHaveBeenCalledWith("s1");
    expect(useApp.getState().transcription.ended).toBeNull();
    expect(await fs.read(ROOT, T_PATH)).toBe(TEXT);
  });

  it("a failed discard says why", async () => {
    await interrupted();
    vi.spyOn(transcription, "discard").mockRejectedValue({ code: "DISCARD_FAILED", detail: "io" });
    await useApp.getState().discardTranscription("s1");
    expect(useApp.getState().transcription.ended).toMatchObject({ sessionId: "s1", error: "Could not discard the audio (DISCARD_FAILED: io)" });
  });

  it("SESSION_FAILED offers the same actions", async () => {
    await put(T_PATH, TEXT);
    await useApp.getState().openToSide(T_PATH);
    emit({ kind: "state", status: sessionStatus() });
    emit({ kind: "error", code: "SESSION_FAILED", sessionId: "s1", transcriptPath: ABS });
    emit({ kind: "state", status: null });
    expect(barFor(useApp.getState().transcription, T_PATH)).toMatchObject({
      kind: "ended",
      outcome: "failed",
      message: "Transcription ended before it could finish — audio kept",
      sessionId: "s1",
    });
  });
});

describe("pending sessions at launch (T3.5)", () => {
  const pending = (over: Partial<PendingSession> = {}): PendingSession => ({
    sessionId: "p1",
    transcriptPath: `${ROOT}/transcripts/old.md`,
    startedAt: null,
    untranscribedSeconds: 12,
    discardOnly: false,
    ...over,
  });

  it("loads them only where the feature is available", async () => {
    const list = vi.spyOn(transcription, "pendingSessions").mockResolvedValue([pending(), pending({ sessionId: "p2", discardOnly: true })]);
    useApp.setState({ transcription: { ...useApp.getState().transcription, available: false } });
    await useApp.getState().loadPendingTranscriptions();
    expect(list).not.toHaveBeenCalled();
    useApp.setState({ transcription: { ...useApp.getState().transcription, available: true } });
    await useApp.getState().loadPendingTranscriptions();
    expect(useApp.getState().transcription.pending.map((p) => p.sessionId)).toEqual(["p1", "p2"]);
  });

  it("an answered or dismissed offer leaves the list", async () => {
    useApp.setState({ transcription: { ...useApp.getState().transcription, available: true, pending: [pending(), pending({ sessionId: "p2" })] } });
    useApp.getState().dismissPendingTranscription("p1");
    expect(useApp.getState().transcription.pending.map((p) => p.sessionId)).toEqual(["p2"]);
    vi.spyOn(transcription, "discard").mockRejectedValue({ code: "DISCARD_FAILED" });
    expect(await useApp.getState().discardTranscription("p2")).toEqual({ code: "DISCARD_FAILED" });
    expect(useApp.getState().transcription.pending).toEqual([]);
  });

  it("finishing from the offer opens the transcript", async () => {
    await put("transcripts/old.md", "---\nstatus: transcribing\n---\n");
    useApp.setState({ transcription: { ...useApp.getState().transcription, available: true, pending: [pending()] } });
    vi.spyOn(transcription, "recover").mockResolvedValue();
    expect(await useApp.getState().finishTranscription("p1", { reveal: `${ROOT}/transcripts/old.md` })).toBeNull();
    expect(T.openNotePaths(useApp.getState().layout).has("transcripts/old.md")).toBe(true);
    expect(useApp.getState().transcription.pending).toEqual([]);
  });
});

// ---------------------------------------------------------------- drift: ended state while its tab is closed

describe("an ended state whose note is not open in this window", () => {
  const T_PATH = "transcripts/2026-12-12 1430 Weekly.md";
  const T_ABS = `${ROOT}/${T_PATH}`;
  const kept = (over: Partial<PendingSession> = {}): PendingSession => ({
    sessionId: "s1",
    transcriptPath: T_ABS,
    startedAt: null,
    untranscribedSeconds: 8,
    discardOnly: false,
    ...over,
  });

  /** The window that loaded the pending list at launch (an empty one). */
  async function launchWindow() {
    useApp.setState({ transcription: { ...useApp.getState().transcription, available: true } });
    const launch = vi.spyOn(transcription, "pendingSessions").mockResolvedValueOnce([]);
    await useApp.getState().loadPendingTranscriptions();
    launch.mockRestore();
    expect(useApp.getState().transcription.offersRecovery).toBe(true);
  }

  function running() {
    emit({ kind: "state", status: sessionStatus() });
    const t = useApp.getState().transcription;
    // The source note, as the window that started it knows it.
    useApp.setState({ transcription: { ...t, source: { transcript: T_PATH, note: NOTE } } });
  }

  const pendingIds = () => useApp.getState().transcription.pending.map((p) => p.sessionId);

  it("interrupted: the launch window offers the kept audio in the recovery toast right away", async () => {
    await launchWindow();
    const list = vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept()]);
    running();
    emit({ kind: "notice", code: "INTERRUPTED", sessionId: "s1", detail: "signal 9" });
    emit({ kind: "state", status: null });
    await vi.waitFor(() => expect(pendingIds()).toEqual(["s1"]));
    expect(list).toHaveBeenCalledOnce();
    const t = useApp.getState().transcription;
    expect(t.ended).toBeNull();
    expect(barFor(t, NOTE)).toBeNull();
    expect(recoveryOffer(t)).toMatchObject({ sessionId: "s1", ended: "interrupted", untranscribedSeconds: 8 });
  });

  it("SESSION_FAILED: offered the same way", async () => {
    await launchWindow();
    vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept()]);
    running();
    emit({ kind: "error", code: "SESSION_FAILED", sessionId: "s1", transcriptPath: T_ABS });
    emit({ kind: "state", status: null });
    await vi.waitFor(() => expect(pendingIds()).toEqual(["s1"]));
    expect(recoveryOffer(useApp.getState().transcription)).toMatchObject({ sessionId: "s1", ended: "failed" });
  });

  it("only the launch window offers it: another window neither lists nor toasts", async () => {
    useApp.setState({ transcription: { ...useApp.getState().transcription, available: true } });
    const list = vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept()]);
    running();
    emit({ kind: "notice", code: "INTERRUPTED", sessionId: "s1" });
    emit({ kind: "state", status: null });
    await new Promise((r) => setTimeout(r, 0));
    expect(list).not.toHaveBeenCalled();
    expect(useApp.getState().transcription).toMatchObject({ ended: null, pending: [] });
  });

  it("offers nothing when the backend does not list the session (no kept audio)", async () => {
    await launchWindow();
    const list = vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept({ sessionId: "other" })]);
    running();
    emit({ kind: "notice", code: "INTERRUPTED", sessionId: "s1" });
    emit({ kind: "state", status: null });
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    await new Promise((r) => setTimeout(r, 0));
    expect(pendingIds()).toEqual([]);
  });

  it("with the transcript open the bar shows it and nothing is offered", async () => {
    await launchWindow();
    const list = vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept()]);
    await put(T_PATH, "---\nstatus: transcribing\n---\n");
    await useApp.getState().openToSide(T_PATH);
    running();
    emit({ kind: "notice", code: "INTERRUPTED", sessionId: "s1" });
    emit({ kind: "state", status: null });
    expect(barFor(useApp.getState().transcription, T_PATH)).toMatchObject({ kind: "ended", outcome: "interrupted", sessionId: "s1" });
    await new Promise((r) => setTimeout(r, 0));
    expect(list).not.toHaveBeenCalled();
    expect(pendingIds()).toEqual([]);
  });

  it("closing the transcript's tab later moves interrupted/failed to the offer instead of dropping it", async () => {
    await launchWindow();
    vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept()]);
    await put(T_PATH, "---\nstatus: transcribing\n---\n");
    await useApp.getState().openToSide(T_PATH);
    running();
    emit({ kind: "error", code: "SESSION_FAILED", sessionId: "s1", transcriptPath: T_ABS });
    emit({ kind: "state", status: null });
    expect(useApp.getState().transcription.ended).toMatchObject({ path: T_PATH, outcome: "failed" });
    const g = useApp.getState().layout.groups.find((x) => x.tabs.some((t) => t.path === T_PATH))!;
    await useApp.getState().closeTab(g.id, g.tabs.find((t) => t.path === T_PATH)!.id);
    expect(useApp.getState().transcription.ended).toBeNull();
    await vi.waitFor(() => expect(pendingIds()).toEqual(["s1"]));
    expect(recoveryOffer(useApp.getState().transcription)).toMatchObject({ sessionId: "s1", ended: "failed" });
  });

  it("dismissing the ended bar does not offer it (an explicit answer)", async () => {
    await launchWindow();
    const list = vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept()]);
    await put(T_PATH, "---\nstatus: transcribing\n---\n");
    await useApp.getState().openToSide(T_PATH);
    running();
    emit({ kind: "notice", code: "INTERRUPTED", sessionId: "s1" });
    emit({ kind: "state", status: null });
    useApp.getState().dismissTranscriptionEnded();
    await closeAllTabs();
    await new Promise((r) => setTimeout(r, 0));
    expect(list).not.toHaveBeenCalled();
  });

  it("a session outside this window's vaults is offered by the launch window too", async () => {
    await launchWindow();
    const other = kept({ sessionId: "x1", transcriptPath: "/elsewhere/transcripts/t.md" });
    vi.spyOn(transcription, "pendingSessions").mockResolvedValue([other]);
    emit({ kind: "state", status: sessionStatus({ sessionId: "x1", transcriptPath: "/elsewhere/transcripts/t.md" }) });
    emit({ kind: "error", code: "SESSION_FAILED", sessionId: "x1", transcriptPath: "/elsewhere/transcripts/t.md" });
    emit({ kind: "state", status: null });
    await vi.waitFor(() => expect(pendingIds()).toEqual(["x1"]));
    expect(useApp.getState().transcription.pending[0]).toMatchObject({ ended: "failed" });

    vi.spyOn(transcription, "pendingSessions").mockResolvedValue([{ ...other, sessionId: "x2" }]);
    emit({ kind: "state", status: sessionStatus({ sessionId: "x2", transcriptPath: "/elsewhere/transcripts/t.md" }) });
    emit({ kind: "notice", code: "INTERRUPTED", sessionId: "x2" });
    emit({ kind: "state", status: null });
    await vi.waitFor(() => expect(pendingIds()).toEqual(["x1", "x2"]));
    expect(useApp.getState().transcription.pending[1]).toMatchObject({ ended: "interrupted" });
  });

  it("a discard in another window drops this window's bar and offer", async () => {
    await put(T_PATH, "---\nstatus: transcribing\n---\n");
    await useApp.getState().openToSide(T_PATH);
    running();
    emit({ kind: "notice", code: "INTERRUPTED", sessionId: "s1" });
    emit({ kind: "state", status: null });
    useApp.setState({ transcription: { ...useApp.getState().transcription, pending: [kept()] } });
    emit({ kind: "discarded", sessionId: "s1" });
    expect(useApp.getState().transcription).toMatchObject({ ended: null, pending: [] });
    expect(barFor(useApp.getState().transcription, T_PATH)).toBeNull();
  });

  it("a finish that fails after its tab was closed meanwhile is offered (the bar is gone)", async () => {
    await launchWindow();
    vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept()]);
    await put(T_PATH, "---\nstatus: transcribing\n---\n");
    await useApp.getState().openToSide(T_PATH);
    running();
    emit({ kind: "notice", code: "INTERRUPTED", sessionId: "s1" });
    emit({ kind: "state", status: null });
    let fail: (e: unknown) => void = () => undefined;
    vi.spyOn(transcription, "recover").mockImplementation(() => new Promise<void>((_, r) => (fail = r)));
    const finishing = useApp.getState().finishTranscription("s1");
    await closeAllTabs(); // busy: no offer yet
    expect(pendingIds()).toEqual([]);
    fail({ code: "SESSION_BUSY" });
    expect(await finishing).toEqual({ code: "SESSION_BUSY" });
    await vi.waitFor(() => expect(pendingIds()).toEqual(["s1"]));
    expect(useApp.getState().transcription.pending[0]).toMatchObject({ ended: "interrupted" });
  });

  it("a failed finish from the toast is not offered again (once per launch)", async () => {
    await launchWindow();
    const list = vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept()]);
    useApp.setState({ transcription: { ...useApp.getState().transcription, pending: [kept()] } });
    vi.spyOn(transcription, "recover").mockRejectedValue({ code: "SESSION_BUSY" });
    await useApp.getState().finishTranscription("s1");
    await new Promise((r) => setTimeout(r, 0));
    expect(list).not.toHaveBeenCalled();
    expect(pendingIds()).toEqual([]);
  });

  it("loading the launch list keeps how offers of this run ended", async () => {
    useApp.setState({
      transcription: { ...useApp.getState().transcription, available: true, pending: [{ ...kept(), ended: "failed" }] },
    });
    vi.spyOn(transcription, "pendingSessions").mockResolvedValue([kept({ untranscribedSeconds: 20 }), kept({ sessionId: "old" })]);
    await useApp.getState().loadPendingTranscriptions();
    expect(useApp.getState().transcription.pending).toEqual([
      { ...kept({ untranscribedSeconds: 20 }), ended: "failed" },
      kept({ sessionId: "old" }),
    ]);
  });

  it.each([
    ["AUTO_STOPPED", "Transcription finished — stopped after 15 minutes of silence"],
    ["SLEEP_STOPPED", "Transcription finished — stopped when the Mac went to sleep"],
  ] as const)("finished with %s shows in the open source note's bar", (reason, message) => {
    running();
    emit({ kind: "notice", code: reason });
    emit({ kind: "finished", sessionId: "s1", transcriptPath: T_ABS, status: "done" });
    emit({ kind: "state", status: null });
    const t = useApp.getState().transcription;
    expect(t.ended).toMatchObject({ path: NOTE, outcome: "done", reason, transcript: T_PATH });
    expect(barFor(t, NOTE)).toMatchObject({ kind: "ended", message, sessionId: null });
    expect(t.pending).toEqual([]);
  });

  it("finished with a reason and neither note open: nothing", async () => {
    running();
    await closeAllTabs();
    emit({ kind: "notice", code: "AUTO_STOPPED" });
    emit({ kind: "finished", sessionId: "s1", transcriptPath: T_ABS, status: "done" });
    emit({ kind: "state", status: null });
    expect(useApp.getState().transcription.ended).toBeNull();
  });

  it("a plain stop with the transcript closed shows nothing in the source note", () => {
    running();
    emit({ kind: "finished", sessionId: "s1", transcriptPath: T_ABS, status: "done" });
    emit({ kind: "state", status: null });
    expect(useApp.getState().transcription.ended).toBeNull();
    expect(barFor(useApp.getState().transcription, NOTE)).toBeNull();
  });
});

// ---------------------------------------------------------------- the running transcript is never saved over

describe("saving never writes over the transcript the sidecar appends to", () => {
  const T_PATH = "transcripts/2026-12-12 1430 Weekly.md";
  const T_ABS = `${ROOT}/${T_PATH}`;
  const ON_DISK = "---\nstatus: transcribing\n---\n\n**[14:30:12] Me:** hello\n";

  beforeEach(async () => {
    await put(T_PATH, ON_DISK);
    await useApp.getState().openToSide(T_PATH);
  });

  afterEach(() => {
    useApp.setState({ settings: { ...useApp.getState().settings, autoSave: false } });
  });

  it("saveDoc and saveAll skip a dirty buffer of the running transcript", async () => {
    emit({ kind: "state", status: sessionStatus() });
    const docs = useApp.getState().docs;
    useApp.setState({ docs: { ...docs, [T_PATH]: { content: "stale edit", saved: ON_DISK } } });
    await useApp.getState().saveDoc(T_PATH);
    await useApp.getState().saveAll();
    expect(await fs.read(ROOT, T_PATH)).toBe(ON_DISK);
  });

  it("a pending autosave does not write once the session runs", async () => {
    vi.useFakeTimers();
    useApp.setState({ settings: { ...useApp.getState().settings, autoSave: true } });
    useApp.getState().setDocContent(T_PATH, "edited before the session");
    emit({ kind: "state", status: sessionStatus() });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await fs.read(ROOT, T_PATH)).toBe(ON_DISK);
  });

  it("a session bound to a transcript with unsaved edits drops them, so the buffer follows the file", () => {
    useApp.getState().setDocContent(T_PATH, "edited in this window");
    emit({ kind: "state", status: sessionStatus() });
    const d = useApp.getState().docs[T_PATH];
    expect(d.content).toBe(d.saved);
  });

  it("Finish transcription saves the transcript's unsaved edits before the session runs", async () => {
    emit({ kind: "state", status: sessionStatus() });
    emit({ kind: "notice", code: "INTERRUPTED", sessionId: "s1" });
    emit({ kind: "state", status: null });
    useApp.getState().setDocContent(T_PATH, ON_DISK + "my note\n");
    let atRecover: string | null = null;
    vi.spyOn(transcription, "recover").mockImplementation(async () => {
      atRecover = await fs.read(ROOT, T_PATH);
      emit({ kind: "state", status: sessionStatus({ phase: "starting" }) });
    });
    expect(await useApp.getState().finishTranscription("s1")).toBeNull();
    expect(atRecover).toBe(ON_DISK + "my note\n");
    const d = useApp.getState().docs[T_PATH];
    expect(d.content).toBe(d.saved); // clean: reloads follow the sidecar's appends
  });

  it("finishing from the toast saves the transcript too", async () => {
    useApp.getState().setDocContent(T_PATH, ON_DISK + "from the toast\n");
    let atRecover: string | null = null;
    vi.spyOn(transcription, "recover").mockImplementation(async () => {
      atRecover = await fs.read(ROOT, T_PATH);
    });
    await useApp.getState().finishTranscription("s1", { reveal: T_ABS });
    expect(atRecover).toBe(ON_DISK + "from the toast\n");
  });
});

// ---------------------------------------------------------------- review regressions

describe("review regressions", () => {
  const T_PATH = "transcripts/2026-12-12 1430 Weekly.md";
  const T_ABS = `${ROOT}/${T_PATH}`;
  const keptP = (over: Partial<PendingSession> = {}): PendingSession => ({
    sessionId: "P",
    transcriptPath: T_ABS,
    startedAt: null,
    untranscribedSeconds: 4,
    discardOnly: false,
    ...over,
  });

  /** The sidecar dies before `started`; all events arrive before the rejection. */
  async function failedStartWithKeptAudio() {
    vi.spyOn(transcription, "start").mockImplementation(async (req: StartRequest) => {
      await put(T_PATH, "---\nstatus: transcribing\n---\n\n");
      emit({ kind: "state", status: sessionStatus({ sessionId: "P", transcriptPath: req.transcriptPath, phase: "starting" }) });
      emit({ kind: "notice", code: "INTERRUPTED", sessionId: "P" });
      emit({ kind: "state", status: null });
      throw { code: "INTERRUPTED" };
    });
    vi.spyOn(transcription, "pendingSessions").mockResolvedValue([keptP()]);
    await useApp.getState().startTranscription(NOTE, NOW);
    expect(useApp.getState().transcription.ended).toMatchObject({ path: NOTE, outcome: "not-started", sessionId: "P" });
  }

  it("1: a failed start leaves no `starting` behind when the session was already cleared; a recovered session's interruption shows", async () => {
    await failedStartWithKeptAudio();
    expect(useApp.getState().transcription.starting).toBeNull();
    vi.spyOn(transcription, "recover").mockImplementation(async () => {
      emit({ kind: "state", status: sessionStatus({ sessionId: "P", phase: "starting" }) });
    });
    expect(await useApp.getState().finishTranscription("P")).toBeNull();
    emit({ kind: "notice", code: "INTERRUPTED", sessionId: "P" });
    expect(useApp.getState().transcription.ended).toMatchObject({ path: T_PATH, outcome: "interrupted", sessionId: "P" });
  });

  it("1: finishing clears a leftover `starting`", async () => {
    useApp.setState({ transcription: { ...useApp.getState().transcription, starting: { transcript: T_PATH, failed: true } } });
    vi.spyOn(transcription, "recover").mockResolvedValue();
    await useApp.getState().finishTranscription("P");
    expect(useApp.getState().transcription.starting).toBeNull();
  });

  it("2: Finish from the source note's \"could not start\" bar opens the running transcript", async () => {
    await failedStartWithKeptAudio();
    vi.spyOn(transcription, "recover").mockImplementation(async () => {
      emit({ kind: "state", status: sessionStatus({ sessionId: "P", phase: "starting" }) });
    });
    await useApp.getState().finishTranscription("P");
    const s = useApp.getState();
    expect(T.openNotePaths(s.layout).has(T_PATH)).toBe(true);
    expect(barFor(s.transcription, T_PATH)).toMatchObject({ kind: "running", role: "transcript" });
  });

  it("3: a failed no-source start shows a toast even when the rejection beats `state: null`", async () => {
    await closeAllTabs();
    const error = vi.spyOn(toast, "error").mockImplementation(() => "t");
    vi.spyOn(transcription, "start").mockImplementation(async (req: StartRequest) => {
      emit({ kind: "state", status: sessionStatus({ transcriptPath: req.transcriptPath, phase: "starting" }) });
      throw { code: "SPAWN_FAILED", detail: "no binary" };
    });
    await useApp.getState().startTranscription(null, NOW);
    expect(error).toHaveBeenCalledWith("Transcription could not start (SPAWN_FAILED: no binary) — try again; details are in transcription.log");
  });

  it("4: the next recovery offer waits until the finish is answered", async () => {
    useApp.setState({
      transcription: { ...useApp.getState().transcription, available: true, pending: [keptP({ sessionId: "a" }), keptP({ sessionId: "b" })] },
    });
    let release: () => void = () => undefined;
    vi.spyOn(transcription, "recover").mockImplementation(() => new Promise<void>((r) => (release = r)));
    const finishing = useApp.getState().finishTranscription("a");
    expect(recoveryOffer(useApp.getState().transcription)).toBeNull();
    emit({ kind: "state", status: sessionStatus({ sessionId: "a" }) });
    release();
    await finishing;
    expect(useApp.getState().transcription.pending.map((p) => p.sessionId)).toEqual(["b"]);
  });

  it("5: Retry is sent once on a double click, and the notice comes back if it fails", async () => {
    emit({ kind: "state", status: sessionStatus({ phase: "downloading" }) });
    emit({ kind: "notice", code: "DOWNLOAD_FAILED", detail: "sha" });
    let fail: (e: unknown) => void = () => undefined;
    const retry = vi.spyOn(transcription, "retryDownload").mockImplementation(() => new Promise<void>((_, r) => (fail = r)));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const first = useApp.getState().retryTranscriptionDownload();
    expect(useApp.getState().transcription.notices).toEqual([]);
    await useApp.getState().retryTranscriptionDownload();
    expect(retry).toHaveBeenCalledOnce();
    fail({ code: "NO_SESSION" });
    await first;
    expect(useApp.getState().transcription.notices).toEqual([{ code: "DOWNLOAD_FAILED", detail: "sha" }]);
  });
});

// ---------------------------------------------------------------- review findings, round 2

describe("an existing transcripts/ folder that git tracks (no takeover)", () => {
  async function trackedFolder(over: Partial<Vault> = {}) {
    await put("transcripts/minutes.md", "# Minutes\n");
    useApp.setState({ vaults: [vault({ isRepo: true, ...over })] });
    const tracks = vi.spyOn(gitApi, "tracks").mockResolvedValue(true);
    const untrack = vi.spyOn(gitApi, "untrack").mockResolvedValue("");
    return { tracks, untrack };
  }

  it("changes nothing and fails the start with a rename-or-move message in the source note", async () => {
    const { tracks, untrack } = await trackedFolder();
    const start = vi.spyOn(transcription, "start");
    await useApp.getState().startTranscription(NOTE, NOW);
    expect(tracks).toHaveBeenCalledWith(ROOT, "transcripts");
    expect(start).not.toHaveBeenCalled();
    expect(untrack).not.toHaveBeenCalled();
    expect(await fs.exists(ROOT, ".gitignore")).toBe(false);
    expect(await fs.exists(ROOT, ".notey.json")).toBe(false);
    expect(useApp.getState().vaults[0].excluded).toEqual([]);
    const t = useApp.getState().transcription;
    expect(t.ended).toMatchObject({ path: NOTE, outcome: "not-started", code: "TRANSCRIPTS_TRACKED" });
    expect(t.source).toBeNull();
    const bar = barFor(t, NOTE);
    expect(bar).toMatchObject({ kind: "ended", sessionId: null });
    expect(bar?.kind === "ended" && bar.message).toMatch(/transcripts.*rename or move/i);
    expect(bar?.kind === "ended" && bar.message).not.toMatch(/record/i);
  });

  it("prepareTranscript rejects with the code (a no-source start toasts the same message)", async () => {
    await trackedFolder();
    await expect(useApp.getState().prepareTranscript(NOTE, NOW)).rejects.toEqual({ code: "TRANSCRIPTS_TRACKED" });
    await closeAllTabs();
    const error = vi.spyOn(toast, "error").mockImplementation(() => "t");
    await useApp.getState().startTranscription(null, NOW);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/rename or move/));
  });

  it("goes ahead when git tracks nothing in the folder", async () => {
    const { tracks, untrack } = await trackedFolder();
    tracks.mockResolvedValue(false);
    const plan = await useApp.getState().prepareTranscript(NOTE, NOW);
    expect(plan.path).toBe("transcripts/2026-12-12 1430 Weekly.md");
    expect(await fs.read(ROOT, ".gitignore")).toContain("/transcripts/");
    expect(untrack).not.toHaveBeenCalled();
  });

  it("goes ahead when the folder does not exist (nothing to ask git)", async () => {
    useApp.setState({ vaults: [vault({ isRepo: true })] });
    const tracks = vi.spyOn(gitApi, "tracks").mockResolvedValue(false);
    await useApp.getState().prepareTranscript(NOTE, NOW);
    expect(await fs.exists(ROOT, "transcripts")).toBe(true);
    expect(tracks).toHaveBeenCalledTimes(1); // setIgnored's own check after the entry is added
  });

  it("goes ahead when the folder is already excluded and ignored (set up before)", async () => {
    await put(".gitignore", "/transcripts/\n");
    await put(".notey.json", JSON.stringify({ excluded: ["transcripts"] }));
    const { untrack } = await trackedFolder({ excluded: ["transcripts"] });
    const plan = await useApp.getState().prepareTranscript(NOTE, NOW);
    expect(plan.path).toBe("transcripts/2026-12-12 1430 Weekly.md");
    expect(untrack).not.toHaveBeenCalled();
    expect(await fs.read(ROOT, ".gitignore")).toBe("/transcripts/\n");
  });
});

/** A promise resolved from outside: the reply of a command that is still in flight. */
function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("a status or pending snapshot older than a later event is dropped", () => {
  const T_ABS = `${ROOT}/transcripts/2026-12-12 1430 Weekly.md`;
  const available = () => useApp.setState({ transcription: { ...useApp.getState().transcription, available: true } });

  it("refreshTranscription: a running status computed before `finished` + `state: null` does not resurrect the session", async () => {
    available();
    emit({ kind: "state", status: sessionStatus() });
    const reply = deferred<TranscriptionStatus | null>();
    vi.spyOn(transcription, "status").mockReturnValue(reply.promise);
    const refreshing = useApp.getState().refreshTranscription();
    emit({ kind: "finished", sessionId: "s1", transcriptPath: T_ABS, status: "done" });
    emit({ kind: "state", status: null });
    reply.resolve(sessionStatus());
    await refreshing;
    expect(useApp.getState().transcription.session).toBeNull();
  });

  it("refreshTranscription: a status older than a `discarded` event is dropped too", async () => {
    available();
    const reply = deferred<TranscriptionStatus | null>();
    vi.spyOn(transcription, "status").mockReturnValue(reply.promise);
    const refreshing = useApp.getState().refreshTranscription();
    emit({ kind: "discarded", sessionId: "s1" });
    reply.resolve(sessionStatus());
    await refreshing;
    expect(useApp.getState().transcription.session).toBeNull();
  });

  it("refreshTranscription: level and notice events do not make the snapshot stale", async () => {
    available();
    const reply = deferred<TranscriptionStatus | null>();
    vi.spyOn(transcription, "status").mockReturnValue(reply.promise);
    const refreshing = useApp.getState().refreshTranscription();
    emit({ kind: "notice", code: "SYSTEM_AUDIO_SILENT" });
    reply.resolve(sessionStatus());
    await refreshing;
    expect(useApp.getState().transcription.session?.sessionId).toBe("s1");
  });

  it("loadPendingTranscriptions: a session discarded while the list was in flight is not offered", async () => {
    available();
    const old = { sessionId: "p1", transcriptPath: `${ROOT}/transcripts/old.md`, startedAt: null, untranscribedSeconds: 3, discardOnly: false };
    const first = deferred<PendingSession[]>();
    const list = vi.spyOn(transcription, "pendingSessions").mockReturnValueOnce(first.promise).mockResolvedValue([]);
    const loading = useApp.getState().loadPendingTranscriptions();
    emit({ kind: "discarded", sessionId: "p1" });
    first.resolve([old]);
    await loading;
    expect(useApp.getState().transcription.pending).toEqual([]);
    // The stale list was asked for again: other sessions are still offered at launch.
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("loadPendingTranscriptions: a session recovered (running) meanwhile is not offered", async () => {
    available();
    const p = { sessionId: "s1", transcriptPath: T_ABS, startedAt: null, untranscribedSeconds: 3, discardOnly: false };
    const other = { ...p, sessionId: "p2", transcriptPath: `${ROOT}/transcripts/other.md` };
    const first = deferred<PendingSession[]>();
    vi.spyOn(transcription, "pendingSessions").mockReturnValueOnce(first.promise).mockResolvedValue([other]);
    const loading = useApp.getState().loadPendingTranscriptions();
    emit({ kind: "state", status: sessionStatus() });
    first.resolve([p, other]);
    await loading;
    expect(useApp.getState().transcription.pending.map((x) => x.sessionId)).toEqual(["p2"]);
  });
});

describe("store wiring without dedicated coverage", () => {
  const T_PATH = "transcripts/2026-12-12 1430 Weekly.md";
  const T_ABS = `${ROOT}/${T_PATH}`;

  beforeEach(() => {
    // A session end resets the source lookup memo between tests.
    emit({ kind: "state", status: null });
  });

  it("binds the source note from the transcript's `source:` when the session started in another window", async () => {
    await put(T_PATH, "---\nsource: ../meetings/weekly.md\nstatus: transcribing\n---\n\n");
    emit({ kind: "state", status: sessionStatus() });
    await vi.waitFor(() => expect(useApp.getState().transcription.source).toEqual({ transcript: T_PATH, note: NOTE }));
    expect(barFor(useApp.getState().transcription, NOTE)).toMatchObject({ kind: "running", role: "source" });
  });

  it("looks the source up again for the next session on the same transcript path", async () => {
    await put(T_PATH, "---\nsource: ../meetings/weekly.md\nstatus: transcribing\n---\n\n");
    emit({ kind: "state", status: sessionStatus() });
    await vi.waitFor(() => expect(useApp.getState().transcription.source?.note).toBe(NOTE));
    emit({ kind: "state", status: null });
    await put("meetings/other.md", "# Other\n");
    await put(T_PATH, "---\nsource: ../meetings/other.md\nstatus: transcribing\n---\n\n");
    emit({ kind: "state", status: sessionStatus() }); // same id "s1": e.g. finished from the recovery offer
    await vi.waitFor(() => expect(useApp.getState().transcription.source?.note).toBe("meetings/other.md"));
  });

  it("`finished` reloads the open transcript's buffer from disk", async () => {
    await put(T_PATH, "---\nstatus: transcribing\n---\n\nline 1\n");
    await useApp.getState().openToSide(T_PATH);
    emit({ kind: "state", status: sessionStatus() });
    const final = "---\nstatus: done\n---\n\nline 1\nline 2\n";
    await fs.write(ROOT, T_PATH, final);
    emit({ kind: "finished", sessionId: "s1", transcriptPath: T_ABS, status: "done" });
    await vi.waitFor(() => expect(useApp.getState().docs[T_PATH]).toEqual({ content: final, saved: final }));
  });

  it("offerKept puts this run's offer before the discard-only ones", async () => {
    useApp.setState({ transcription: { ...useApp.getState().transcription, available: true } });
    const pend = (sessionId: string, discardOnly: boolean): PendingSession => ({
      sessionId,
      transcriptPath: `${ROOT}/transcripts/${sessionId}.md`,
      startedAt: null,
      untranscribedSeconds: 1,
      discardOnly,
    });
    vi.spyOn(transcription, "pendingSessions").mockResolvedValueOnce([pend("r0", false), pend("d1", true)]);
    await useApp.getState().loadPendingTranscriptions();
    vi.spyOn(transcription, "pendingSessions").mockResolvedValue([pend("r0", false), pend("d1", true), { ...pend("s1", false), transcriptPath: T_ABS }]);
    emit({ kind: "state", status: sessionStatus() }); // transcript not open in this window
    emit({ kind: "notice", code: "INTERRUPTED", sessionId: "s1" });
    emit({ kind: "state", status: null });
    await vi.waitFor(() => expect(useApp.getState().transcription.pending.map((p) => p.sessionId)).toEqual(["r0", "s1", "d1"]));
    expect(useApp.getState().transcription.pending[1]).toMatchObject({ ended: "interrupted" });
  });

  it("refreshTranscription re-locates the running transcript after the window's vaults change", async () => {
    useApp.setState({ transcription: { ...useApp.getState().transcription, available: true }, vaults: [vault({ root: "/other" })] });
    emit({ kind: "state", status: sessionStatus() });
    expect(useApp.getState().transcription).toMatchObject({ session: { sessionId: "s1" }, transcriptPath: null });
    useApp.setState({ vaults: [vault()] });
    vi.spyOn(transcription, "status").mockResolvedValue(sessionStatus());
    await useApp.getState().refreshTranscription();
    expect(useApp.getState().transcription.transcriptPath).toBe(T_PATH);
  });
});
