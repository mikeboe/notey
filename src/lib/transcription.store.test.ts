/**
 * Transcript preparation and the start/stop actions, through the store and the in-memory
 * browser backend (lib/backend.ts mock). Only the transcription commands are stubbed: they
 * need the native shell.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fs, transcription } from "./backend";
import { outsideBundle, useApp, type Vault } from "./store";
import * as okf from "./okf";
import * as T from "./tabs";
import type { StartRequest } from "./transcription";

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
  useApp.setState({ transcription: { ...useApp.getState().transcription, session: null, transcriptPath: null, source: null, ended: null } });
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
