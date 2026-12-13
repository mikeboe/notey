import { create } from "zustand";
import { toast } from "sonner";
import { fs, gitApi, transcription } from "./backend";
import {
  EMPTY_TRANSCRIPTION,
  LEVEL_INTERVAL_MS,
  TRANSCRIPTS_DIR,
  TRANSCRIPTS_TRACKED,
  actionErrorText,
  endedElsewhere,
  endedMessage,
  isReadOnly,
  throttleLatest,
  withoutNotice,
  type KeptOutcome,
  type PendingSession,
  type NoticeCode,
  type TranscriptionEnded,
  type TranscriptionError,
  parseTranscriptionError,
  reduceTranscription,
  relativeSource,
  sourceFromTranscript,
  transcriptName,
  transcriptionOptions,
  windowPathOf,
  withModelState,
  TRANSCRIPTION_DEFAULTS,
  type ModelInfo,
  type ModelState,
  type TranscriptionSettings,
  type TranscriptionEvent,
  type TranscriptionState,
} from "./transcription";
import type { StatusResult } from "./gitparse";
import { hasConflictMarkers } from "./conflict";
import { freeName } from "./attachments";
import * as T from "./tabs";
import type { DiffTarget, Layout, NoteMode, OpenOptions } from "./tabs";
import * as okf from "./okf";
import { bundleLink, conceptMeta, dirname, type TreeNode } from "./okf";
import { linkUpdatesForRename, movedPath } from "./links";
import { invalidateVault, putNote, syncNotes, vaultFiles } from "./vault";
import { isWorkspaceRoot, join, mountsOf, remapPath, rootsOf, splitPath, vaultTree, workspaceRoot } from "./workspace";

export type { DiffTarget, NoteMode } from "./tabs";
/** What the active tab shows (mirror of the active tab, see `mirror`). */
export type View = NoteMode | "diff" | "attachment";
export type LeftTab = "files" | "search" | "git";
export type SettingsTab = "general" | "appearance" | "editor" | "files" | "bundle" | "git" | "transcription" | "shortcuts";
export type RightTab = "properties" | "outline" | "okf";

/** Transcription keys: read through `transcriptionOptions`, which drops invalid stored values. */
export interface Settings extends TranscriptionSettings {
  autoLog: boolean;
  autoIndex: boolean;
  autoSave: boolean;
  /** Hide Markdown syntax outside the cursor line (Obsidian-style live preview). */
  livePreview: boolean;
  /** Show index.md / log.md in the file tree (dimmed); hidden when false. */
  showBundleFiles: boolean;
  /** Rewrite links in other notes when a note or folder is renamed or moved. */
  updateLinks: boolean;
}

const DEFAULT_SETTINGS: Settings = {
  autoLog: true,
  autoIndex: true,
  autoSave: true,
  livePreview: true,
  updateLinks: true,
  showBundleFiles: true,
  ...TRANSCRIPTION_DEFAULTS,
};

function loadJSON<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? { ...fallback, ...JSON.parse(v) } : fallback;
  } catch {
    return fallback;
  }
}

function saveJSON(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
}

/** One vault of the window (a window shows one vault, or several as a workspace). */
export interface Vault {
  /** Mount name: first path segment of its files in a workspace, "" in a single-vault window. */
  name: string;
  /** Absolute folder. */
  root: string;
  /** "" or "name/": workspace path = prefix + vault path. */
  prefix: string;
  /** Top-level folders outside the OKF bundle (from `.notey.json`). */
  excluded: string[];
  /** Paths git ignores (see `gitApi.ignored`), vault-relative; they are outside the bundle too. */
  ignored: string[];
  isRepo: boolean;
  /** Git status with vault-relative paths. */
  status: StatusResult | null;
  merging: boolean;
}

/** In-memory buffer of an open note (shared by all tabs showing it, like VS Code). */
export interface Doc {
  content: string;
  saved: string;
}

interface AppState {
  /** Vault folder, or the virtual root of a workspace of several vaults (see lib/workspace.ts). */
  root: string | null;
  vaults: Vault[];
  recent: string[];
  tree: TreeNode[];
  /** Editor groups (side by side) and their tabs. */
  layout: Layout;
  docs: Record<string, Doc>;
  // ---- mirror of the active tab, for panels that work on "the current note"
  openPath: string | null;
  content: string;
  saved: string;
  view: View;
  diff: DiffTarget | null;
  attachment: string | null;
  // ----
  lastEditView: "edit" | "preview" | "split";
  leftTab: LeftTab;
  /** Left panel visible (the activity bar always is). */
  leftOpen: boolean;
  rightTab: RightTab;
  rightOpen: boolean;
  /** Terminal panel below the editor (see TerminalPanel). */
  terminalOpen: boolean;
  /** Some vault is a git repository. */
  isRepo: boolean;
  /** Git status of all vaults, with window paths. */
  status: StatusResult | null;
  /** Some vault has a merge in progress. */
  merging: boolean;
  paletteOpen: boolean;
  settingsOpen: boolean;
  /** Section shown when the settings dialog opens. */
  settingsTab: SettingsTab;
  settings: Settings;
  issues: okf.Issue[] | null;
  /** Vault search box text; `searchSeq` changes to focus it. */
  searchQuery: string;
  searchSeq: number;
  /** Request to put the cursor on a line of the note in tab `tabId`. */
  reveal: { tabId: string; line: number; seq: number } | null;

  /** Opens one vault in this window (replacing what it shows). */
  openVault(root: string): Promise<void>;
  /** Opens vault folders as this window's workspace. */
  openWorkspace(roots: string[]): Promise<void>;
  /** Adds a vault folder to this window's workspace (tabs stay open). */
  addVault(root: string): Promise<void>;
  /** Removes a vault folder from this window's workspace. */
  removeVault(root: string): Promise<void>;
  closeVault(): void;
  refreshTree(): Promise<void>;
  refreshGit(): Promise<void>;
  /** Opens a note: a preview tab on single click, a normal tab with `{ pin: true }` (double click). */
  openFile(path: string, mode?: NoteMode, opts?: OpenOptions): Promise<void>;
  openAttachment(path: string, opts?: OpenOptions): void;
  /** Opens the history of the repository `repo` (a vault's mount name; default: the current note's vault). */
  openRepoHistory(repo?: string): void;
  showDiff(d: DiffTarget): void;
  /** Creates "Untitled.md" next to the current note and opens it in a new tab. */
  newBlankNote(): Promise<void>;
  setDocContent(path: string, text: string): void;
  /** Sets the content of the active note. */
  setContent(text: string): void;
  saveDoc(path: string): Promise<void>;
  /** Saves the active note. */
  save(): Promise<void>;
  saveAll(): Promise<void>;
  /** Re-reads unmodified buffers from disk (after pull, checkout, external edits); only `paths` if given. */
  reloadOpenFile(paths?: string[]): Promise<void>;
  /** Applies external file changes (file watcher). */
  filesChanged(paths: string[], git: boolean): Promise<void>;
  /** Opens a note and puts the cursor on `line` (1-based). */
  revealLine(path: string, line: number): Promise<void>;
  /** Shows the search panel with `query`. */
  searchFor(query: string): void;
  createNote(dir: string, name: string, type?: string): Promise<void>;
  createFolder(dir: string, name: string): Promise<void>;
  /** Writes a whole note (creating it if needed) with the usual OKF automation. */
  writeNote(path: string, content: string): Promise<void>;
  renamePath(from: string, to: string): Promise<void>;
  deletePath(path: string): Promise<void>;
  /** Mode of the active note tab. */
  setView(v: NoteMode): void;
  // tabs & groups
  activateTab(groupId: string, tabId?: string): void;
  closeTab(groupId: string, tabId: string): Promise<void>;
  closeOtherTabs(groupId: string, tabId: string): Promise<void>;
  closeActiveTab(): Promise<void>;
  pinTab(groupId: string, tabId: string): void;
  moveTab(fromGroup: string, tabId: string, toGroup: string | "new", index?: number): void;
  splitRight(groupId?: string, tabId?: string): void;
  /** Moves a tab into a new group on `side` of `targetGroup` (drag onto an editor edge). */
  splitTab(fromGroup: string, tabId: string, targetGroup: string, side: T.Side): void;
  cycleTab(delta: 1 | -1): void;
  focusGroup(index: number): void;
  set(partial: Partial<AppState>): void;
  updateSettings(s: Partial<Settings>): void;

  /** Puts a top-level folder outside (true) or back inside the bundle. */
  setExcluded(folder: string, exclude: boolean): Promise<void>;
  /** Adds `path` to the root .gitignore, or removes its entry. */
  setIgnored(path: string, isDir: boolean, ignore: boolean): Promise<void>;

  // OKF bundle commands
  rebuildIndex(dir: string): Promise<void>;
  /** Rebuilds every index.md, only in the vault containing `at` if given. */
  rebuildAllIndexes(at?: string): Promise<void>;
  /** Appends to the log.md of the vault containing `at` (null: the current note's vault); `text` defaults to a link to `at`. */
  addLog(kind: okf.LogKind, at: string | null, text?: string): Promise<void>;
  validate(): Promise<void>;
  /** Initializes the bundle of the vault containing `at` (default: the current note's vault). */
  initBundle(at?: string): Promise<void>;

  // meeting transcription (see lib/transcription.ts)
  transcription: TranscriptionState;
  /** Opens a note pinned in the editor group to the right of `fromGroup` (default: the active group). */
  openToSide(path: string, fromGroup?: string): Promise<void>;
  /** Checks availability, subscribes to the backend's events and loads the running session; returns the unsubscribe. */
  initTranscription(): Promise<() => void>;
  /** Re-reads the running session (webview reload, other vaults in this window). */
  refreshTranscription(): Promise<void>;
  transcriptionEvent(e: TranscriptionEvent): void;
  /**
   * Prepares the vault of `notePath` (idempotent: `transcripts/`, its `.gitignore` entry and bundle
   * exclusion) and picks a free transcript name. The note itself is not touched. Without a note:
   * the current vault, `… Transcription.md`, no `source`.
   */
  prepareTranscript(notePath: string | null, now?: Date): Promise<{ path: string; absolutePath: string; source?: string }>;
  /**
   * Starts transcribing with `notePath` as the source (null: none, in the current vault). While a
   * session runs, focuses its transcript instead, or says in the note's bar that it runs in another window.
   */
  startTranscription(notePath: string | null, now?: Date): Promise<void>;
  stopTranscription(): Promise<void>;
  dismissTranscriptionEnded(): void;
  dismissTranscriptionNotice(code: NoticeCode): void;
  /** Retries the failed model download (shown only after DOWNLOAD_FAILED). */
  retryTranscriptionDownload(): Promise<void>;
  /**
   * Finishes a session whose audio is kept (`transcription_recover`): it runs as the session and
   * ends `recovered`. `reveal` (absolute transcript path) opens the transcript. Resolves with the error, if any.
   */
  finishTranscription(sessionId: string, opts?: { reveal?: string | null }): Promise<TranscriptionError | null>;
  /** Deletes a kept session's audio, never the transcript (ask first). Resolves with the error, if any. */
  discardTranscription(sessionId: string): Promise<TranscriptionError | null>;
  /** Loads the interrupted sessions to offer at launch; makes this window the one that offers kept audio (`offersRecovery`). */
  loadPendingTranscriptions(): Promise<void>;
  /** The launch offer for `sessionId` was closed: not offered again until the next launch. */
  dismissPendingTranscription(sessionId: string): void;
  /** Lists the models with their backend state into `transcription.models` (null when the listing fails). */
  loadTranscriptionModels(): Promise<void>;
  /** Settings → Transcription: starts (or joins) a model download in the backend. Resolves with the error, if any. */
  downloadTranscriptionModel(modelId: string): Promise<TranscriptionError | null>;
  /** Cancels a model download; its partial file is kept for a resume. Resolves with the error, if any. */
  cancelTranscriptionModelDownload(modelId: string): Promise<TranscriptionError | null>;
  /** Deletes a downloaded model. Resolves with the error, if any (e.g. MODEL_IN_USE). */
  deleteTranscriptionModel(modelId: string): Promise<TranscriptionError | null>;
}

const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** A start is being prepared or sent (double clicks start one session). */
let transcriptionStarting = false;
/**
 * `${sessionId}:${transcript window path}` whose source note was looked up in the transcript's
 * frontmatter; reset when no session runs, so a later session on the same path is looked up again.
 */
let sourceLookedUp: string | null = null;
/**
 * Counts the events that end or replace what a `transcription_status` / `transcription_pending_sessions`
 * reply describes (state, finished, error, discarded). A reply is a snapshot of when it was computed:
 * read the count before sending, and drop the reply if the count moved meanwhile.
 */
let sessionEvents = 0;
const SNAPSHOT_EVENTS: ReadonlySet<TranscriptionEvent["kind"]> = new Set(["state", "finished", "error", "discarded"]);
/**
 * `transcription://model` events received while `transcription_models` listings are in flight, one
 * buffer per listing: each event carries a model's full state and is newer than (or as new as) a
 * listing still in flight, so it is applied on top of that listing when it arrives.
 */
const modelEventsDuringListing = new Set<ModelState[]>();
/** Counts listings; only the latest one's reply is applied (an older one may resolve last). */
let modelListingSeq = 0;
/** Attempts to get a pending list no event made stale before it arrived (then: none this launch). */
const PENDING_ATTEMPTS = 3;

/** The "current note" fields derived from the active tab. */
function mirror(layout: Layout, docs: Record<string, Doc>) {
  const t = T.activeTab(layout);
  const none = { openPath: null, content: "", saved: "", diff: null, attachment: null };
  if (!t) return { ...none, view: "edit" as View };
  switch (t.kind) {
    case "note": {
      const d = docs[t.path!];
      return { ...none, openPath: t.path, content: d?.content ?? "", saved: d?.saved ?? "", view: t.mode as View };
    }
    case "attachment":
      return { ...none, attachment: t.path, view: "attachment" as View };
    case "diff":
      return { ...none, diff: t.diff ?? null, view: "diff" as View };
    case "repo-history":
      return { ...none, view: "history" as View };
  }
}

const layoutKey = (root: string) => `notey.layout:${root}`;

type VaultsState = Pick<AppState, "root" | "vaults" | "openPath">;

/** Vault containing the window path `path` and the path inside it (null for the workspace root). */
export function vaultAt(s: Pick<AppState, "root" | "vaults">, path: string): { vault: Vault; rel: string } | null {
  const l = s.root ? splitPath(s.root, path) : null;
  const vault = l && s.vaults.find((v) => v.root === l.mount.root);
  return vault ? { vault, rel: l.rel } : null;
}

/** The vault of the current note, else the first one. */
export function currentVault(s: VaultsState): Vault | null {
  return (s.openPath && vaultAt(s, s.openPath)?.vault) || s.vaults[0] || null;
}

/** Several vaults in this window. */
export const isWorkspace = (s: Pick<AppState, "root">) => !!s.root && isWorkspaceRoot(s.root);

/** Outside the OKF bundle: in an excluded top-level folder or ignored by git. */
export function outsideBundle(s: Pick<AppState, "root" | "vaults">, path: string): boolean {
  const a = path ? vaultAt(s, path) : null;
  return !!a?.rel && (okf.isExcluded(a.rel, a.vault.excluded) || okf.isIgnored(a.rel, a.vault.ignored));
}

/** A top-level folder of its vault that is kept outside the bundle. */
export function isExcludedFolder(s: Pick<AppState, "root" | "vaults">, path: string): boolean {
  const a = vaultAt(s, path);
  return !!a?.rel && !a.rel.includes("/") && a.vault.excluded.includes(a.rel);
}

/** Git ignores the path (dimmed in the tree). */
export function isIgnoredPath(s: Pick<AppState, "root" | "vaults">, path: string): boolean {
  const a = vaultAt(s, path);
  return !!a?.rel && okf.isIgnored(a.rel, a.vault.ignored);
}

/** Repository of the window path `path`: the vault folder and the path inside it, for git commands. */
export function repoOf(path: string): { root: string; rel: string; vault: Vault } {
  const s = useApp.getState();
  const a = vaultAt(s, path) ?? (s.vaults[0] ? { vault: s.vaults[0], rel: path } : null);
  if (!a) throw new Error("no vault open");
  return { root: a.vault.root, rel: a.rel, vault: a.vault };
}

/** Git state of all vaults, as the single-repository fields the UI also uses. */
function combinedGit(vaults: Vault[]): Pick<AppState, "isRepo" | "status" | "merging"> {
  const repos = vaults.filter((v) => v.isRepo && v.status);
  const status: StatusResult | null =
    vaults.length === 1
      ? vaults[0].status
      : repos.length
        ? {
            branch: repos[0].status!.branch,
            files: repos.flatMap((v) =>
              v.status!.files.map((f) => ({ ...f, path: v.prefix + f.path, from: f.from && v.prefix + f.from })),
            ),
          }
        : null;
  return { isRepo: vaults.some((v) => v.isRepo), status, merging: vaults.some((v) => v.merging) };
}

/** Per-vault settings committed with the notes. */
const VAULT_CONFIG = ".notey.json";

async function readVaultConfig(root: string): Promise<{ excluded: string[]; raw: Record<string, unknown> }> {
  try {
    const raw = JSON.parse((await fs.readOrNull(root, VAULT_CONFIG)) ?? "{}");
    const excluded = Array.isArray(raw.excluded)
      ? raw.excluded.filter((x: unknown): x is string => typeof x === "string" && !x.includes("/"))
      : [];
    return { excluded, raw };
  } catch {
    return { excluded: [], raw: {} };
  }
}

/**
 * A `transcripts/` folder of the user's own, with files in git and not set up by Notey (excluded and
 * gitignored), is not taken over: that would gitignore and untrack those files. Fails the start
 * with TRANSCRIPTS_TRACKED and changes nothing.
 */
async function refuseTrackedTranscripts(vault: Vault): Promise<void> {
  if (!vault.isRepo) return;
  const entry = `/${TRANSCRIPTS_DIR}/`;
  const gitignore = (await fs.readOrNull(vault.root, ".gitignore")) ?? "";
  const setUp = vault.excluded.includes(TRANSCRIPTS_DIR) && gitignore.split("\n").some((l) => l.trim() === entry);
  if (!setUp && (await gitApi.tracks(vault.root, TRANSCRIPTS_DIR))) throw { code: TRANSCRIPTS_TRACKED } satisfies TranscriptionError;
}

export const useApp = create<AppState>((set, get) => {
  const root = () => {
    const r = get().root;
    if (!r) throw new Error("no vault open");
    return r;
  };

  /** Vault of a window path; "" in a workspace means the current note's vault. */
  const bundle = (path: string) => {
    const a = vaultAt(get(), path) ?? (path === "" && currentVault(get()) ? { vault: currentVault(get())!, rel: "" } : null);
    if (!a) throw new Error(`/${path} is not inside a vault`);
    return { ...a, at: (rel: string) => join(a.vault.prefix, rel) };
  };

  /** Folder for "new note / folder" at the top: the workspace root means the current note's vault. */
  const targetDir = (dir: string) => (dir === "" && isWorkspace(get()) ? (currentVault(get())?.name ?? "") : dir);

  /** Switches the window to other vault folders, keeping the open tabs of the vaults that stay. */
  async function moveWorkspace(from: string, roots: string[]) {
    await get()
      .saveAll()
      .catch(() => undefined);
    const to = workspaceRoot(roots);
    saveJSON(layoutKey(to), T.serialize(T.mapPaths(get().layout, remapPath(from, to))));
    await get().openWorkspace(roots);
  }

  /** Applies a new layout and/or buffers, keeps the mirror in sync and persists the tabs. */
  function commit(layout: Layout, docs: Record<string, Doc> = get().docs, extra: Partial<AppState> = {}) {
    set({ layout, docs, ...mirror(layout, docs), ...extra });
    // After `extra` (renamePath maps the ended note there), so a moved note keeps its bar.
    dropEndedOfClosedTab();
    const r = get().root;
    if (r) saveJSON(layoutKey(r), T.serialize(layout));
  }

  /** Saves and drops buffers no tab shows any more. */
  async function gcDocs() {
    const used = T.openNotePaths(get().layout);
    const unused = Object.keys(get().docs).filter((p) => !used.has(p));
    if (!unused.length) return;
    for (const p of unused)
      await get()
        .saveDoc(p)
        .catch((e) => toast.error(`Could not save ${p}: ${String(e)}`));
    const docs = { ...get().docs };
    for (const p of unused) if (!T.openNotePaths(get().layout).has(p)) delete docs[p];
    commit(get().layout, docs);
  }

  /**
   * The end of a transcription shows in its note's bar until dismissed or the tab is closed; then
   * kept audio moves to the recovery offer (see `endedElsewhere`).
   */
  function dropEndedOfClosedTab() {
    settleEnded(null);
  }

  /**
   * An ended state whose note is not open here: moved to the open `source` note (finished on its
   * own), offered in the recovery toast (kept audio), or dropped (see `endedElsewhere`).
   */
  function settleEnded(source: string | null) {
    const t = get().transcription;
    if (!t.ended) return;
    const open = T.openNotePaths(get().layout);
    const { ended, offer } = endedElsewhere(t.ended, source, (p) => open.has(p));
    if (ended !== t.ended) setT({ ended });
    if (offer) void offerKept(offer.sessionId, offer.ended);
  }

  /**
   * Adds a session whose audio is kept to the recovery toast's list: only in the window that offers
   * recovery (the launch window, so two windows never both toast), and only when the backend lists
   * it as pending (its untranscribed time and size come from there).
   */
  async function offerKept(sessionId: string, ended: KeptOutcome | null) {
    const before = get().transcription;
    if (!before.offersRecovery || before.pending.some((p) => p.sessionId === sessionId)) return;
    let found: PendingSession | undefined;
    try {
      found = (await transcription.pendingSessions()).find((p) => p.sessionId === sessionId);
    } catch (e) {
      console.warn("notey: cannot list interrupted transcriptions:", parseTranscriptionError(e));
      return;
    }
    const t = get().transcription;
    // Answered meanwhile (finish, discard, running again) or already offered.
    if (!found || t.answering === sessionId || t.session?.sessionId === sessionId || t.ended?.sessionId === sessionId) return;
    if (t.pending.some((p) => p.sessionId === sessionId)) return;
    // Recoverable before discard-only, as the backend orders them.
    const at = found.discardOnly ? t.pending.length : t.pending.findIndex((p) => p.discardOnly);
    const pending = [...t.pending];
    pending.splice(at < 0 ? pending.length : at, 0, ended ? { ...found, ended } : found);
    setT({ pending });
  }

  const setT = (p: Partial<TranscriptionState>) => set({ transcription: { ...get().transcription, ...p } });

  /** Level events of the running session, applied at most every LEVEL_INTERVAL_MS. */
  const levelUpdates = throttleLatest<TranscriptionEvent>((e) => {
    set({ transcription: reduceTranscription(get().transcription, e, (a) => windowPathOf(get().vaults, a)) });
  }, LEVEL_INTERVAL_MS);

  /** Updates the ended bar of a session whose audio is kept (finish / discard in flight or failed). */
  function updateKept(sessionId: string, p: Pick<TranscriptionEnded, "busy"> & { error?: string }) {
    const e = get().transcription.ended;
    if (e?.sessionId !== sessionId) return;
    const { error: _old, ...rest } = e;
    setT({ ended: { ...rest, ...p } });
  }

  /**
   * After a failed start from `notePath`: when the pending list holds a session for the planned
   * transcript, the note's "could not start" bar offers Finish transcription / Discard for it.
   */
  async function offerKeptAudio(notePath: string, transcript: string, transcriptAbsolute: string) {
    let kept: string | undefined;
    try {
      kept = (await transcription.pendingSessions()).find((p) => p.transcriptPath === transcriptAbsolute)?.sessionId;
    } catch (e) {
      console.warn("notey: cannot list interrupted transcriptions:", parseTranscriptionError(e));
    }
    const e = get().transcription.ended;
    if (kept && e?.path === notePath && e.outcome === "not-started" && !e.sessionId) setT({ ended: { ...e, sessionId: kept, transcript } });
  }

  /**
   * A failed finish or discard started from a bar whose note closed meanwhile (no offer while it
   * was busy): the kept audio goes to the recovery toast. One started from the toast is not
   * offered again until the next launch.
   */
  function keepOffered(before: TranscriptionEnded | null, sessionId: string) {
    if (before?.sessionId !== sessionId || get().transcription.ended?.sessionId === sessionId) return;
    void offerKept(sessionId, before.outcome === "failed" ? "failed" : before.outcome === "interrupted" ? "interrupted" : null);
  }

  /**
   * A session now writes `path`: unsaved edits of its buffer are dropped (they could never be saved
   * without overwriting the sidecar's lines; Finish transcription saves them first) and the buffer
   * is reloaded, so it follows the file.
   */
  function followRunningTranscript(path: string) {
    clearTimeout(saveTimers.get(path));
    saveTimers.delete(path);
    const d = get().docs[path];
    if (!d || d.content === d.saved) return;
    commit(get().layout, { ...get().docs, [path]: { content: d.saved, saved: d.saved } });
    void get()
      .reloadOpenFile([path])
      .catch(() => undefined);
  }

  /** Window path of the transcript `sessionId` writes to, as far as this window knows it. */
  function keptTranscript(sessionId: string, reveal: string | null | undefined): string | null {
    if (reveal) return windowPathOf(get().vaults, reveal);
    const t = get().transcription;
    if (t.ended?.sessionId === sessionId) return t.ended.transcript ?? (t.ended.outcome === "not-started" ? null : t.ended.path);
    const p = t.pending.find((x) => x.sessionId === sessionId);
    return p?.transcriptPath ? windowPathOf(get().vaults, p.transcriptPath) : null;
  }

  /** Finish or discard of `sessionId` returned: its launch offer is answered, the next may show. */
  function answered(sessionId: string) {
    dropPending(sessionId);
    if (get().transcription.answering === sessionId) setT({ answering: null });
  }

  /** The launch offer of `sessionId` is answered (or closed). */
  function dropPending(sessionId: string) {
    const t = get().transcription;
    if (t.pending.some((p) => p.sessionId === sessionId)) setT({ pending: t.pending.filter((p) => p.sessionId !== sessionId) });
  }

  /**
   * Shows a transcript: focuses its tab where it is open, else opens it next to the note of
   * `fromGroup` (the source stays focused), or in that group when it shows nothing.
   */
  async function revealTranscript(path: string, fromGroup?: string) {
    const l = get().layout;
    for (const g of l.groups) {
      const tab = g.tabs.find((t) => t.kind === "note" && t.path === path);
      if (tab) return get().activateTab(g.id, tab.id);
    }
    const from = l.groups.find((g) => g.id === (fromGroup ?? l.activeGroup));
    if (from?.tabs.length) await get().openToSide(path, from.id);
    else await get().openFile(path, "edit", { pin: true, ...(from ? { groupId: from.id } : {}) });
  }

  async function ensureDoc(path: string): Promise<string> {
    const existing = get().docs[path];
    if (existing) return existing.content;
    const text = await fs.read(root(), path);
    commit(get().layout, { ...get().docs, [path]: { content: text, saved: text } });
    return text;
  }

  /** A file changed on disk by us (index/log/note actions): refresh its buffer unless it has unsaved edits. */
  function refreshDocFromDisk(path: string, text: string) {
    const d = get().docs[path];
    if (d && d.content === d.saved) commit(get().layout, { ...get().docs, [path]: { content: text, saved: text } });
  }

  /** Runs automatic OKF maintenance after structural changes. */
  async function afterChange(kind: okf.LogKind, path: string, dirs: string[], extra?: string) {
    const { settings } = get();
    if (okf.RESERVED.has(okf.basename(path))) return;
    const out = (p: string) => outsideBundle(get(), p);
    dirs = dirs.filter((d) => !out(d));
    if (out(path) && !dirs.length) return void (await get().refreshTree());
    try {
      if (settings.autoLog && okf.isMarkdown(path) && !out(path)) {
        let title: string | undefined;
        if (kind !== "Deletion") {
          const text = await fs.readOrNull(root(), path);
          if (text) title = conceptMeta(path, text).title;
        }
        const rel = bundle(path).rel;
        const link = kind === "Deletion" ? `\`/${rel}\`` : bundleLink(rel, title);
        await get().addLog(kind, path, extra ? `${link} ${extra}` : link);
      }
      if (settings.autoIndex) {
        await get().refreshTree();
        for (const d of new Set(dirs)) {
          if (await fs.exists(root(), okf.joinPath(d, "index.md"))) await get().rebuildIndex(d);
        }
      }
    } catch (e) {
      toast.error(`OKF automation failed: ${String(e)}`);
    }
  }

  const initial = T.emptyLayout();

  return {
    root: null,
    vaults: [],
    recent: loadJSON<{ list: string[] }>("notey.recent", { list: [] }).list,
    tree: [],
    layout: initial,
    docs: {},
    ...mirror(initial, {}),
    lastEditView: "edit",
    leftTab: "files",
    leftOpen: true,
    rightTab: "properties",
    rightOpen: true,
    terminalOpen: false,
    isRepo: false,
    status: null,
    merging: false,
    paletteOpen: false,
    settingsOpen: false,
    settingsTab: "general",
    settings: loadJSON("notey.settings", DEFAULT_SETTINGS),
    issues: null,
    searchQuery: "",
    searchSeq: 0,
    reveal: null,
    transcription: EMPTY_TRANSCRIPTION,

    set: (p) => set(p),

    async openVault(r) {
      await get().openWorkspace([r]);
    },

    async openWorkspace(roots) {
      roots = [...new Set(roots)];
      if (!roots.length) return get().closeVault();
      if (get().root)
        await get()
          .saveAll()
          .catch(() => undefined);
      const r = workspaceRoot(roots);
      const recent = [...roots, ...get().recent.filter((x) => !roots.includes(x))].slice(0, Math.max(8, roots.length));
      saveJSON("notey.recent", { list: recent });
      saveJSON("notey.lastVault", { path: roots[0], roots });
      saveWindowRoots(roots);
      // Read the saved tabs before anything commits (commit persists the layout).
      let layout = loadJSON<Layout | null>(layoutKey(r), null);
      invalidateVault();
      const vaults: Vault[] = await Promise.all(
        mountsOf(r).map(async (m) => ({
          name: m.name,
          root: m.root,
          prefix: m.name ? `${m.name}/` : "",
          excluded: (await readVaultConfig(m.root)).excluded,
          ignored: [],
          isRepo: false,
          status: null,
          merging: false,
        })),
      );
      set({ root: r, vaults, recent, issues: null, isRepo: false, status: null, merging: false });
      commit(T.emptyLayout(), {});
      await get().refreshTree();
      await get().refreshGit();
      // Restore the tabs of the last session in this vault (files that still exist).
      const docs: Record<string, Doc> = {};
      if (layout?.groups?.length) {
        for (const g of layout.groups)
          for (const t of g.tabs) {
            if (t.kind === "repo-history") continue;
            const text = t.path ? await fs.readOrNull(r, t.path) : null;
            if (text === null) layout = T.close(layout, g.id, t.id);
            else if (t.kind === "note") docs[t.path!] = { content: text, saved: text };
          }
        commit(layout, docs);
      }
      if (!T.activeTab(get().layout) && !isWorkspaceRoot(r) && (await fs.exists(r, "index.md"))) await get().openFile("index.md");
    },

    async addVault(path) {
      const cur = get().root;
      if (!cur) return get().openVault(path);
      const roots = rootsOf(cur);
      if (roots.includes(path)) return void toast.info(`${path} is already open in this window`);
      await moveWorkspace(cur, [...roots, path]);
    },

    async removeVault(path) {
      const cur = get().root;
      if (!cur) return;
      const roots = rootsOf(cur).filter((x) => x !== path);
      if (!roots.length) return get().closeVault();
      await moveWorkspace(cur, roots);
    },

    closeVault() {
      void get().saveAll();
      saveJSON("notey.lastVault", { path: null });
      saveWindowRoots([]);
      const layout = T.emptyLayout();
      set({
        root: null,
        vaults: [],
        tree: [],
        status: null,
        isRepo: false,
        merging: false,
        layout,
        docs: {},
        ...mirror(layout, {}),
        transcription: { ...get().transcription, ended: null },
      });
    },

    async refreshTree() {
      set({ tree: await fs.tree(root()) });
    },

    async refreshGit() {
      const r = root();
      const vaults = await Promise.all(
        get().vaults.map(async (v): Promise<Vault> => {
          const isRepo = await gitApi.isRepo(v.root);
          if (!isRepo) return { ...v, isRepo, status: null, merging: false, ignored: [] };
          const [status, merging, ignored] = await Promise.all([
            gitApi.status(v.root),
            gitApi.mergeInProgress(v.root),
            gitApi.ignored(v.root),
          ]);
          // Same array when unchanged, so the tree does not re-render on every status refresh.
          return { ...v, isRepo, status, merging, ignored: ignored.join("\0") === v.ignored.join("\0") ? v.ignored : ignored };
        }),
      );
      if (get().root !== r) return; // another vault was opened meanwhile
      set({ vaults, ...combinedGit(vaults) });
    },

    async openFile(path, mode, opts = {}) {
      const text = await ensureDoc(path);
      const group = opts.groupId ? get().layout.groups.find((g) => g.id === opts.groupId) : T.activeGroup(get().layout);
      const already = group?.tabs.some((t) => t.kind === "note" && t.path === path);
      let m = mode;
      if (!m && !already) {
        const conflicted = get().status?.files.some((f) => f.path === path && f.conflicted) || hasConflictMarkers(text);
        m = conflicted ? "conflict" : get().lastEditView;
      }
      commit(T.open(get().layout, { kind: "note", path, mode: m }, opts));
      await gcDocs();
    },

    openAttachment(path, opts) {
      commit(T.open(get().layout, { kind: "attachment", path }, opts));
      void gcDocs();
    },

    openRepoHistory(repo) {
      const path = isWorkspace(get()) ? (repo ?? currentVault(get())?.name ?? null) : null;
      commit(T.open(get().layout, { kind: "repo-history", path }, { pin: true }));
      void gcDocs();
    },

    showDiff(d) {
      commit(T.open(get().layout, { kind: "diff", path: d.path, diff: d }));
      void gcDocs();
    },

    async newBlankNote() {
      const dir = targetDir(get().openPath ? dirname(get().openPath!) : "");
      const name = await freeName(root(), dir, "Untitled.md");
      const path = okf.joinPath(dir, name);
      await fs.write(root(), path, okf.newConceptTemplate(name.replace(/\.md$/, "")));
      invalidateVault();
      await get().refreshTree();
      await get().openFile(path, "edit", { pin: true, newTab: true });
      await afterChange("Creation", path, [dir]);
      void get().refreshGit();
    },

    setDocContent(path, text) {
      // The sidecar writes the running transcript; edits would race it (ADR-4).
      if (isReadOnly(get().transcription, path)) return;
      const d = get().docs[path] ?? { content: text, saved: text };
      commit(T.pinPath(get().layout, path), { ...get().docs, [path]: { ...d, content: text } });
      if (get().settings.autoSave) {
        clearTimeout(saveTimers.get(path));
        saveTimers.set(
          path,
          setTimeout(() => void get().saveDoc(path), 800),
        );
      }
    },

    setContent(text) {
      const p = get().openPath;
      if (p) get().setDocContent(p, text);
    },

    async saveDoc(path) {
      clearTimeout(saveTimers.get(path));
      saveTimers.delete(path);
      // The sidecar appends to the running transcript: a buffer must never be written over it (ADR-4).
      if (isReadOnly(get().transcription, path)) return;
      const d = get().docs[path];
      if (!d || d.content === d.saved) return;
      const { content, saved } = d;
      await fs.write(root(), path, content);
      putNote(path, content);
      const cur = get().docs[path];
      if (cur) commit(get().layout, { ...get().docs, [path]: { ...cur, saved: content } });
      void get().refreshGit();
      if (okf.isMarkdown(path) && !okf.RESERVED.has(okf.basename(path)) && !outsideBundle(get(), path)) {
        const a = conceptMeta(path, saved);
        const b = conceptMeta(path, content);
        const metaChanged = a.title !== b.title || a.description !== b.description || a.type !== b.type || a.status !== b.status;
        // Log one Update per file and day (appendLog dedupes); refresh the index only if listing data changed.
        if (get().settings.autoLog) await get().addLog("Update", path, bundleLink(bundle(path).rel, b.title));
        if (metaChanged && get().settings.autoIndex && (await fs.exists(root(), okf.joinPath(dirname(path), "index.md"))))
          await get().rebuildIndex(dirname(path));
      }
    },

    async save() {
      const p = get().openPath;
      if (p) await get().saveDoc(p);
    },

    async saveAll() {
      for (const p of Object.keys(get().docs)) await get().saveDoc(p);
    },

    async reloadOpenFile(paths) {
      if (!paths) invalidateVault();
      const wanted = paths && new Set(paths);
      const read = new Map<string, { before: Doc; text: string | null }>();
      for (const [path, d] of Object.entries(get().docs)) {
        if (d.content !== d.saved || (wanted && !wanted.has(path))) continue;
        read.set(path, { before: d, text: await fs.readOrNull(root(), path) });
      }
      const docs = { ...get().docs };
      let layout = get().layout;
      for (const [path, { before, text }] of read) {
        // Skip buffers edited while we were reading.
        if (docs[path] !== before) continue;
        if (text === null) {
          layout = T.removePaths(layout, path);
          delete docs[path];
        } else if (text !== before.content) docs[path] = { content: text, saved: text };
      }
      commit(layout, docs);
    },

    async filesChanged(paths, git) {
      if (!get().root) return;
      if (paths.length) {
        await get().refreshTree();
        await syncNotes(root(), paths);
        await get().reloadOpenFile(paths);
      }
      if (paths.length || git) await get().refreshGit();
    },

    async revealLine(path, line) {
      await get().openFile(path);
      const t = T.activeTab(get().layout);
      if (!t || t.kind !== "note") return;
      if (t.mode !== "edit" && t.mode !== "split") get().setView("edit");
      set({ reveal: { tabId: t.id, line, seq: (get().reveal?.seq ?? 0) + 1 } });
    },

    searchFor(query) {
      set({ leftTab: "search", leftOpen: true, searchQuery: query, searchSeq: get().searchSeq + 1 });
    },

    async createNote(dir, name, type) {
      dir = targetDir(dir);
      const file = /\.mdx?$/i.test(name) ? name : `${name}.md`;
      const path = okf.joinPath(dir, file);
      if (await fs.exists(root(), path)) throw new Error(`${path} already exists`);
      const title = file.replace(/\.mdx?$/i, "");
      await fs.write(root(), path, okf.newConceptTemplate(title, type));
      invalidateVault();
      await get().refreshTree();
      await afterChange("Creation", path, [dir]);
      await get().openFile(path, "edit", { pin: true, newTab: true });
      set({ rightTab: "properties", rightOpen: true });
    },

    async writeNote(path, content) {
      await get().saveDoc(path);
      const existed = await fs.exists(root(), path);
      await fs.write(root(), path, content);
      putNote(path, content);
      if (get().docs[path]) commit(get().layout, { ...get().docs, [path]: { content, saved: content } });
      await get().refreshTree();
      await afterChange(existed ? "Update" : "Creation", path, [dirname(path)]);
      void get().refreshGit();
    },

    async createFolder(dir, name) {
      dir = targetDir(dir);
      const path = okf.joinPath(dir, name);
      await fs.mkdir(root(), path);
      if (get().settings.autoIndex && !outsideBundle(get(), path)) {
        await fs.write(root(), okf.joinPath(path, "index.md"), okf.renderIndex(null, path, okf.buildIndexBlock([], [])));
        await get().refreshTree();
        if (await fs.exists(root(), okf.joinPath(dir, "index.md"))) await get().rebuildIndex(dir);
      }
      await get().refreshTree();
      void get().refreshGit();
    },

    async renamePath(from, to) {
      if (from === to) return;
      if (from.toLowerCase() !== to.toLowerCase() && (await fs.exists(root(), to))) throw new Error(`/${to} already exists`);
      const affected = (p: string) => p === from || p.startsWith(`${from}/`);
      for (const p of Object.keys(get().docs)) if (affected(p)) await get().saveDoc(p);
      // Links are computed on the old paths (unsaved buffers included) and written after the move.
      const src = bundle(from);
      if (src.vault !== bundle(to).vault) throw new Error("Moving between vaults is not supported; copy the file instead");
      let updates = new Map<string, string>();
      if (get().settings.updateLinks) {
        // Per vault, on vault paths: absolute links (`/a.md`) start at the vault root.
        const p = src.vault.prefix;
        const files = new Map<string, string>();
        for (const [k, v] of await vaultFiles(root(), get().tree, get().docs))
          if (k.startsWith(p)) files.set(k.slice(p.length), v);
        updates = new Map([...linkUpdatesForRename(files, src.rel, bundle(to).rel)].map(([k, v]) => [p + k, v] as const));
      }
      await fs.rename(root(), from, to);
      const move = movedPath(from, to);
      const docs: Record<string, Doc> = {};
      for (const [p, d] of Object.entries(get().docs)) docs[move(p)] = d;
      for (const [p, text] of updates) {
        await fs.write(root(), p, text);
        if (docs[p]) docs[p] = { content: text, saved: text };
      }
      invalidateVault();
      const ended = get().transcription.ended;
      commit(
        T.renamePaths(get().layout, from, to),
        docs,
        ended ? { transcription: { ...get().transcription, ended: { ...ended, path: move(ended.path) } } } : {},
      );
      const others = [...updates.keys()].filter((p) => !affected(p) && p !== to && !p.startsWith(`${to}/`)).length;
      if (others) toast.success(`Updated links in ${others} note${others === 1 ? "" : "s"}`);
      await get().refreshTree();
      await afterChange("Rename", to, [dirname(from), dirname(to)], `(was \`/${from}\`)`);
      void get().refreshGit();
    },

    async deletePath(path) {
      await fs.remove(root(), path);
      invalidateVault();
      const docs = { ...get().docs };
      for (const p of Object.keys(docs))
        if (p === path || p.startsWith(`${path}/`)) {
          clearTimeout(saveTimers.get(p));
          delete docs[p];
        }
      commit(T.removePaths(get().layout, path), docs);
      await get().refreshTree();
      await afterChange("Deletion", path, [dirname(path)]);
      void get().refreshGit();
    },

    setView(v) {
      const g = T.activeGroup(get().layout);
      const t = T.activeTab(get().layout);
      if (!t || t.kind !== "note") return;
      commit(
        T.setMode(get().layout, g.id, t.id, v),
        get().docs,
        v === "edit" || v === "preview" || v === "split" ? { lastEditView: v } : {},
      );
    },

    activateTab(groupId, tabId) {
      commit(T.activate(get().layout, groupId, tabId));
    },

    async closeTab(groupId, tabId) {
      commit(T.close(get().layout, groupId, tabId));
      await gcDocs();
    },

    async closeOtherTabs(groupId, tabId) {
      commit(T.closeOthers(get().layout, groupId, tabId));
      await gcDocs();
    },

    async closeActiveTab() {
      const g = T.activeGroup(get().layout);
      if (g.active) await get().closeTab(g.id, g.active);
    },

    pinTab(groupId, tabId) {
      commit(T.pin(get().layout, groupId, tabId));
    },

    moveTab(fromGroup, tabId, toGroup, index) {
      commit(T.move(get().layout, fromGroup, tabId, toGroup, index));
    },

    splitTab(fromGroup, tabId, targetGroup, side) {
      commit(T.split(get().layout, fromGroup, tabId, targetGroup, side));
    },

    splitRight(groupId, tabId) {
      const l = get().layout;
      const g = groupId ?? l.activeGroup;
      const t = tabId ?? l.groups.find((x) => x.id === g)?.active;
      if (!t) return;
      if (l.groups.length >= T.MAX_GROUPS) return void toast.info(`At most ${T.MAX_GROUPS} editor groups side by side`);
      commit(T.splitRight(l, g, t));
    },

    cycleTab(delta) {
      const t = T.adjacentTab(get().layout, delta);
      if (t) commit(T.activate(get().layout, get().layout.activeGroup, t.id));
    },

    focusGroup(index) {
      const g = get().layout.groups[index];
      if (g) commit(T.activate(get().layout, g.id));
    },

    updateSettings(s) {
      const settings = { ...get().settings, ...s };
      saveJSON("notey.settings", settings);
      set({ settings });
    },

    async rebuildIndex(dir) {
      const r = root();
      dir = targetDir(dir);
      if (dir && outsideBundle(get(), dir)) throw new Error(`/${dir} is outside the bundle`);
      const relDir = bundle(dir).rel;
      const tree = await fs.tree(r);
      const level = okf.findDir(tree, dir) ?? [];
      const subdirs = await Promise.all(
        level
          .filter((n) => n.is_dir && !outsideBundle(get(), n.path))
          .map(async (n) => {
            const idx = await fs.readOrNull(r, okf.joinPath(n.path, "index.md"));
            const intro = idx
              ?.split(okf.INDEX_START)[0]
              .split("\n")
              .find((l) => l.trim() && !l.startsWith("#") && !l.startsWith("---"));
            return { name: n.name, description: intro?.trim() };
          }),
      );
      const concepts = await Promise.all(
        level
          .filter((n) => !n.is_dir && okf.isMarkdown(n.name) && !okf.RESERVED.has(n.name) && !outsideBundle(get(), n.path))
          .map(async (n) => conceptMeta(n.path, (await fs.readOrNull(r, n.path)) ?? "")),
      );
      const indexPath = okf.joinPath(dir, "index.md");
      const existing = await fs.readOrNull(r, indexPath);
      const next = okf.renderIndex(existing, relDir, okf.buildIndexBlock(subdirs, concepts));
      if (next !== existing) {
        await fs.write(r, indexPath, next);
        putNote(indexPath, next);
        refreshDocFromDisk(indexPath, next);
      }
      set({ tree: await fs.tree(r) });
    },

    async rebuildAllIndexes(at) {
      const only = at === undefined ? null : bundle(at).vault;
      const dirs = okf
        .allDirs(await fs.tree(root()))
        .filter((d) => (d ? !outsideBundle(get(), d) : !isWorkspace(get())))
        .filter((d) => !only || vaultAt(get(), d)?.vault === only);
      // Deepest first so parent folder descriptions see fresh child indexes.
      for (const d of dirs.sort((a, b) => b.split("/").length - a.split("/").length)) await get().rebuildIndex(d);
      void get().refreshGit();
      toast.success(`Rebuilt ${dirs.length} index.md file${dirs.length === 1 ? "" : "s"}`);
    },

    async addLog(kind, at, text) {
      const r = root();
      const b = bundle(at ?? "");
      const logPath = b.at("log.md");
      const existing = await fs.readOrNull(r, logPath);
      const what = text ?? (at ? bundleLink(b.rel) : "");
      const next = okf.appendLog(existing, okf.today(), `**${kind}**: ${what}`);
      if (next !== existing) {
        await fs.write(r, logPath, next);
        putNote(logPath, next);
        refreshDocFromDisk(logPath, next);
        if (existing === null) await get().refreshTree();
      }
    },

    async validate() {
      const r = root();
      const tree = await fs.tree(r);
      const issues: okf.Issue[] = [];
      // Each vault is its own bundle: validate it on vault paths, report window paths.
      for (const v of get().vaults) {
        const sub = vaultTree(tree, v.prefix);
        const files = new Map<string, string>();
        await Promise.all(okf.allMarkdown(sub).map(async (p) => files.set(p, (await fs.readOrNull(r, v.prefix + p)) ?? "")));
        for (const i of okf.validateBundle(sub, files, new Date(), (p) => outsideBundle(get(), v.prefix + p)))
          issues.push({ ...i, path: v.prefix + i.path });
      }
      set({ issues, rightTab: "okf", rightOpen: true, tree });
    },

    async setExcluded(path, exclude) {
      const { vault, rel: folder } = bundle(path);
      if (!folder || folder.includes("/")) throw new Error("Only top-level folders can be kept outside the bundle");
      const config = await readVaultConfig(vault.root);
      const excluded = exclude ? [...new Set([...config.excluded, folder])].sort() : config.excluded.filter((f) => f !== folder);
      await fs.write(vault.root, VAULT_CONFIG, `${JSON.stringify({ ...config.raw, excluded }, null, 2)}\n`);
      set({ vaults: get().vaults.map((v) => (v === vault ? { ...v, excluded } : v)), issues: null });
      // The root index lists top-level folders.
      const rootDir = join(vault.prefix, "");
      if (get().settings.autoIndex && (await fs.exists(vault.root, "index.md"))) await get().rebuildIndex(rootDir);
      void get().refreshGit();
    },

    async setIgnored(path, isDir, ignore) {
      const { vault, rel } = bundle(path);
      const r = vault.root;
      if (!rel) throw new Error("A vault folder cannot ignore itself");
      const entry = `/${rel}${isDir ? "/" : ""}`;
      const text = (await fs.readOrNull(r, ".gitignore")) ?? "";
      const lines = text.split("\n");
      let next: string;
      if (ignore) {
        if (lines.some((l) => l.trim() === entry)) return;
        next = `${text}${text && !text.endsWith("\n") ? "\n" : ""}${entry}\n`;
      } else {
        const kept = lines.filter((l) => l.trim() !== entry && l.trim() !== entry.replace(/^\//, ""));
        if (kept.length === lines.length)
          throw new Error(`/${rel} is ignored by a pattern, not its own line; edit .gitignore in Settings → Git`);
        next = kept.join("\n");
      }
      await fs.write(r, ".gitignore", next);
      // .gitignore does not apply to tracked files: stop tracking (staged, the file stays on disk).
      if (ignore && vault.isRepo && (await gitApi.tracks(r, rel))) {
        await gitApi.untrack(r, rel);
        toast.info(`/${rel} is no longer tracked (staged removal; the file stays on disk)`);
      }
      // Un-ignoring undoes a still-staged untrack from above.
      if (!ignore && vault.status?.files.some((f) => (f.path === rel || f.path.startsWith(`${rel}/`)) && f.index === "D"))
        await gitApi.unstage(r, [rel]);
      await get().refreshGit();
      const dir = dirname(path);
      if (get().settings.autoIndex && !outsideBundle(get(), dir) && (await fs.exists(root(), okf.joinPath(dir, "index.md"))))
        await get().rebuildIndex(dir);
    },

    async initBundle(at = "") {
      const { vault } = bundle(at);
      if (!(await fs.exists(vault.root, "log.md"))) {
        await fs.write(vault.root, "log.md", okf.appendLog(null, okf.today(), "**Creation**: Initialized OKF bundle"));
      }
      await get().rebuildAllIndexes(join(vault.prefix, ""));
      await get().refreshTree();
    },

    async openToSide(path, fromGroup) {
      await ensureDoc(path);
      commit(T.openToSide(get().layout, path, fromGroup));
      await gcDocs();
    },

    async initTranscription() {
      const available = await transcription.available();
      set({ transcription: { ...get().transcription, available } });
      if (!available) return () => {};
      const off = await transcription.onEvent((e) => get().transcriptionEvent(e));
      await get()
        .refreshTranscription()
        .catch((e) => console.warn("notey: transcription status unavailable:", e));
      return off;
    },

    async refreshTranscription() {
      if (!get().transcription.available) return;
      const seen = sessionEvents;
      const status = await transcription.status();
      // An event since then is newer than this reply and already applied.
      if (sessionEvents !== seen) return;
      get().transcriptionEvent({ kind: "state", status });
    },

    async loadTranscriptionModels() {
      const seq = ++modelListingSeq;
      const buffered: ModelState[] = [];
      modelEventsDuringListing.add(buffered);
      let listed: ModelInfo[] | null;
      try {
        listed = await transcription.models();
      } catch (e) {
        console.warn("notey: cannot list transcription models:", parseTranscriptionError(e));
        listed = null;
      } finally {
        modelEventsDuringListing.delete(buffered);
      }
      // A newer listing was requested meanwhile: its reply (with its own events) wins.
      if (seq !== modelListingSeq) return;
      const models = listed && buffered.reduce<ModelInfo[]>(withModelState, listed);
      set({ transcription: { ...get().transcription, models } });
    },

    async downloadTranscriptionModel(modelId) {
      return transcription.downloadModel(modelId).then(
        () => null,
        (e: unknown) => parseTranscriptionError(e),
      );
    },

    async cancelTranscriptionModelDownload(modelId) {
      return transcription.cancelModelDownload(modelId).then(
        () => null,
        (e: unknown) => parseTranscriptionError(e),
      );
    },

    async deleteTranscriptionModel(modelId) {
      return transcription.deleteModel(modelId).then(
        () => null,
        (e: unknown) => parseTranscriptionError(e),
      );
    },

    transcriptionEvent(e) {
      // Levels arrive at up to 10 Hz: rendered throttled, and never into a later session.
      if (e.kind === "level") return levelUpdates.push(e);
      if (e.kind === "model") for (const buffered of modelEventsDuringListing) buffered.push(e.state);
      if (SNAPSHOT_EVENTS.has(e.kind)) sessionEvents++;
      if (e.kind === "state" && e.status?.sessionId !== get().transcription.session?.sessionId) levelUpdates.cancel();
      const locate = (absolute: string) => windowPathOf(get().vaults, absolute);
      const prev = get().transcription;
      const next = reduceTranscription(prev, e, locate);
      set({ transcription: next });
      if (next.transcriptPath && next.transcriptPath !== prev.transcriptPath) followRunningTranscript(next.transcriptPath);
      // An end for a note this window does not show (transcript tab closed): see `endedElsewhere`.
      if (next.ended && next.ended !== prev.ended) {
        const src = prev.source && prev.source.transcript === next.ended.path ? prev.source.note : null;
        settleEnded(src);
      }
      // An end of a session outside this window's vaults: no bar here, so the launch window offers it.
      if (e.kind === "error" && !locate(e.transcriptPath)) void offerKept(e.sessionId, "failed");
      if (e.kind === "notice" && e.code === "INTERRUPTED" && e.sessionId && prev.session && prev.transcriptPath === null && !prev.starting)
        void offerKept(e.sessionId, "interrupted");
      // The final frontmatter (status done, ended) is in the file now; the watcher may lag.
      if (e.kind === "finished") {
        const p = locate(e.transcriptPath);
        if (p && get().docs[p])
          void get()
            .reloadOpenFile([p])
            .catch(() => undefined);
      }
      // Another window started it, or this webview reloaded: the transcript names its source note.
      const { session, transcriptPath, source } = next;
      if (!session) sourceLookedUp = null;
      const lookup = session && transcriptPath ? `${session.sessionId}:${transcriptPath}` : null;
      if (session && transcriptPath && !source && sourceLookedUp !== lookup && get().root) {
        const id = session.sessionId;
        void fs
          .readOrNull(root(), transcriptPath)
          .then((text) => {
            if (text === null) return; // not created yet; tried again on the next state event
            sourceLookedUp = lookup;
            const note = sourceFromTranscript(transcriptPath, text);
            const t = get().transcription;
            if (note && t.session?.sessionId === id && t.transcriptPath === transcriptPath && !t.source)
              set({ transcription: { ...t, source: { transcript: transcriptPath, note } } });
          })
          .catch((e) => console.warn("notey: cannot read transcript source:", e));
      }
    },

    async prepareTranscript(notePath, now = new Date()) {
      const a = notePath === null ? null : vaultAt(get(), notePath);
      if (notePath !== null && !a?.rel) throw new Error(`/${notePath} is not inside a vault`);
      const vault = a?.vault ?? currentVault(get());
      if (!vault) throw new Error("no vault open");
      const { root: vaultRoot, prefix } = vault;
      const dir = join(prefix, TRANSCRIPTS_DIR);
      if (!(await fs.exists(vaultRoot, TRANSCRIPTS_DIR))) await fs.mkdir(vaultRoot, TRANSCRIPTS_DIR);
      else await refuseTrackedTranscripts(vault);
      if (!vault.excluded.includes(TRANSCRIPTS_DIR)) await get().setExcluded(dir, true);
      await get().setIgnored(dir, true, true); // no-op when the entry exists
      // Without a source note the name ends in `Transcription` (F4).
      const title = notePath === null ? "" : conceptMeta(notePath, get().docs[notePath]?.content ?? (await fs.read(root(), notePath))).title;
      const name = await transcriptName(now, title, (n) => fs.exists(vaultRoot, okf.joinPath(TRANSCRIPTS_DIR, n)));
      const rel = okf.joinPath(TRANSCRIPTS_DIR, name);
      await get().refreshTree();
      return {
        path: join(prefix, rel),
        absolutePath: `${vaultRoot.replace(/\/+$/, "")}/${rel}`,
        ...(a ? { source: relativeSource(rel, a.rel) } : {}),
      };
    },

    async startTranscription(notePath, now) {
      if (transcriptionStarting) return;
      const running = get().transcription;
      if (running.session) {
        // One session per app (F1): show the running one instead of starting another.
        if (running.transcriptPath)
          await revealTranscript(running.transcriptPath).catch((e) => console.warn("notey: cannot open the running transcript:", e));
        else if (notePath) setT({ ended: { path: notePath, outcome: "running-elsewhere" } });
        return;
      }
      transcriptionStarting = true;
      const fromGroup = get().layout.activeGroup;
      let path: string | null = null;
      let absolutePath: string | null = null;
      try {
        const plan = await get().prepareTranscript(notePath, now);
        path = plan.path;
        absolutePath = plan.absolutePath;
        setT({
          source: notePath === null ? null : { transcript: plan.path, note: notePath },
          ended: null,
          starting: { transcript: plan.path, failed: false },
        });
        await transcription.start({
          transcriptPath: plan.absolutePath,
          ...(plan.source !== undefined ? { source: plan.source } : {}),
          ...transcriptionOptions(get().settings),
        });
        setT({ starting: null });
      } catch (e) {
        const err = parseTranscriptionError(e);
        const t = get().transcription;
        setT({
          source: t.source && t.source.transcript === path ? null : t.source,
          // A late INTERRUPTED notice of this start must not replace the message below (see
          // `starting`): only while its session is still bound, else notice and `state: null` came already.
          starting: path !== null && err.code !== "ALREADY_RUNNING" && t.session && t.transcriptPath === path ? { transcript: path, failed: true } : null,
        });
        if (err.code === "ALREADY_RUNNING") {
          // Started meanwhile in another window: show that one.
          const other = err.transcriptPath ? windowPathOf(get().vaults, err.transcriptPath) : null;
          if (other) await revealTranscript(other, fromGroup).catch(() => undefined);
          else if (notePath) setT({ ended: { path: notePath, outcome: "running-elsewhere" } });
        } else if (notePath) {
          setT({
            ended: { path: notePath, outcome: "not-started", code: err.code, ...(err.detail ? { detail: err.detail } : {}) },
          });
          // The sidecar may have died after creating the session: its audio is kept, offer it here.
          if (path && absolutePath && err.code !== "MIC_DENIED") await offerKeptAudio(notePath, path, absolutePath);
        } else if (!get().transcription.session || get().transcription.transcriptPath === path) {
          // No note to show it in; no session runs (or only this failed one, its `state: null` still
          // on the way), so a toast does not reveal one (D18).
          toast.error(endedMessage({ path: "", outcome: "not-started", code: err.code, ...(err.detail ? { detail: err.detail } : {}) }));
        } else {
          console.warn("notey: transcription could not start:", err);
        }
        return;
      } finally {
        transcriptionStarting = false;
      }
      await revealTranscript(path, fromGroup).catch((e) => console.warn("notey: cannot open the transcript:", e));
    },

    async stopTranscription() {
      await transcription.stop().catch((e) => console.warn("notey: transcription_stop failed:", parseTranscriptionError(e)));
    },

    dismissTranscriptionEnded() {
      set({ transcription: { ...get().transcription, ended: null } });
    },

    dismissTranscriptionNotice(code) {
      set({ transcription: withoutNotice(get().transcription, code) });
    },

    async retryTranscriptionDownload() {
      // The notice goes first, so a double click sends one retry; it comes back if sending fails.
      const t = get().transcription;
      const failed = t.notices.find((n) => n.code === "DOWNLOAD_FAILED");
      if (!failed || !t.session) return;
      const sessionId = t.session.sessionId;
      set({ transcription: withoutNotice(t, "DOWNLOAD_FAILED") });
      try {
        await transcription.retryDownload();
      } catch (e) {
        console.warn("notey: transcription_retry_download failed:", parseTranscriptionError(e));
        const now = get().transcription;
        if (now.session?.sessionId === sessionId && !now.notices.some((n) => n.code === "DOWNLOAD_FAILED"))
          setT({ notices: [...now.notices, failed] });
      }
    },

    async finishTranscription(sessionId, opts = {}) {
      const before = get().transcription.ended;
      // A failed start of this window must not hide this session's interruption (see `starting`).
      setT({ starting: null, answering: sessionId });
      const transcript = keptTranscript(sessionId, opts.reveal);
      updateKept(sessionId, { busy: true });
      try {
        // Unsaved edits of the transcript go to disk first: once it runs, the buffer is read-only.
        const doc = transcript ? get().docs[transcript] : undefined;
        if (transcript && doc && doc.content !== doc.saved) await get().saveDoc(transcript);
        await transcription.recover(sessionId);
      } catch (e) {
        const err = parseTranscriptionError(e);
        updateKept(sessionId, { busy: false, error: actionErrorText("finish", err) });
        answered(sessionId);
        keepOffered(before, sessionId);
        return err;
      }
      answered(sessionId);
      // It runs as the session now; its state event replaces the ended bar (if not already).
      const ended = get().transcription.ended;
      if (ended?.sessionId === sessionId && ended.outcome !== "done" && ended.outcome !== "recovered") setT({ ended: null });
      // Finished from the toast, or from a note that is not the transcript ("could not start"): show it.
      const fromOtherNote = before?.sessionId === sessionId && before.transcript && before.transcript !== before.path ? before.transcript : null;
      const at = opts.reveal ? windowPathOf(get().vaults, opts.reveal) : fromOtherNote;
      if (at) await revealTranscript(at).catch((e) => console.warn("notey: cannot open the transcript:", e));
      return null;
    },

    async discardTranscription(sessionId) {
      const before = get().transcription.ended;
      setT({ answering: sessionId });
      updateKept(sessionId, { busy: true });
      try {
        await transcription.discard(sessionId);
      } catch (e) {
        const err = parseTranscriptionError(e);
        updateKept(sessionId, { busy: false, error: actionErrorText("discard", err) });
        answered(sessionId);
        keepOffered(before, sessionId);
        return err;
      }
      answered(sessionId);
      if (get().transcription.ended?.sessionId === sessionId) setT({ ended: null });
      return null;
    },

    async loadPendingTranscriptions() {
      if (!get().transcription.available) return;
      setT({ offersRecovery: true });
      let found: PendingSession[] = [];
      for (let attempt = 1; ; attempt++) {
        const seen = sessionEvents;
        const list = await transcription.pendingSessions();
        // A session finished, discarded or running again meanwhile may still be listed: ask again.
        if (sessionEvents === seen) {
          found = list;
          break;
        }
        if (attempt === PENDING_ATTEMPTS) {
          console.warn("notey: the interrupted transcriptions kept changing; not offered this launch");
          break;
        }
      }
      // Offers added meanwhile (ended in this run) stay, and keep how they ended.
      const now = get().transcription.pending;
      const merged = found.map((f) => {
        const ended = now.find((p) => p.sessionId === f.sessionId)?.ended;
        return ended ? { ...f, ended } : f;
      });
      const live = now.filter((p) => p.ended && !found.some((f) => f.sessionId === p.sessionId));
      setT({ pending: [...merged, ...live] });
    },

    dismissPendingTranscription(sessionId) {
      dropPending(sessionId);
    },
  };
});

/** Vault folders of the last window that was open. */
export function lastVault(): string[] | null {
  const v = loadJSON<{ path: string | null; roots?: string[] }>("notey.lastVault", { path: null });
  if (!v.path) return null;
  return Array.isArray(v.roots) && v.roots.length ? v.roots : [v.path];
}

const WINDOW_ROOTS = "notey.windowRoots";

/** Remembers the vault folders of this window (sessionStorage is per window and survives reloads). */
function saveWindowRoots(roots: string[]) {
  try {
    sessionStorage.setItem(WINDOW_ROOTS, JSON.stringify(roots));
  } catch {
    /* storage unavailable */
  }
}

/** The vault folders this window showed before a reload (`[]`: none), or `undefined` for a fresh window. */
export function windowRoots(): string[] | undefined {
  try {
    const own = sessionStorage.getItem(WINDOW_ROOTS);
    const v: unknown = own === null ? undefined : JSON.parse(own);
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;
  } catch {
    return undefined;
  }
}
