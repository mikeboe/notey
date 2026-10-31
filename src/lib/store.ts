import { create } from "zustand";
import { toast } from "sonner";
import { fs, gitApi, gitRaw } from "./backend";
import type { StatusResult } from "./gitparse";
import { hasConflictMarkers } from "./conflict";
import { freeName } from "./attachments";
import * as T from "./tabs";
import type { DiffTarget, Layout, NoteMode, OpenOptions } from "./tabs";
import * as okf from "./okf";
import { bundleLink, conceptMeta, dirname, type TreeNode } from "./okf";
import { linkUpdatesForRename, movedPath } from "./links";
import { invalidateVault, putNote, syncNotes, vaultFiles } from "./vault";

export type { DiffTarget, NoteMode } from "./tabs";
/** What the active tab shows (mirror of the active tab, see `mirror`). */
export type View = NoteMode | "diff" | "attachment";
export type LeftTab = "files" | "search" | "git";
export type SettingsTab = "general" | "editor" | "files" | "bundle" | "git" | "shortcuts";
export type RightTab = "properties" | "outline" | "okf";

export interface Settings {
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

/** In-memory buffer of an open note (shared by all tabs showing it, like VS Code). */
export interface Doc {
  content: string;
  saved: string;
}

interface AppState {
  root: string | null;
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
  isRepo: boolean;
  status: StatusResult | null;
  merging: boolean;
  paletteOpen: boolean;
  settingsOpen: boolean;
  /** Section shown when the settings dialog opens. */
  settingsTab: SettingsTab;
  settings: Settings;
  issues: okf.Issue[] | null;
  /** Top-level folders outside the OKF bundle (from `.notey.json`). */
  excluded: string[];
  /** Paths git ignores (see `gitApi.ignored`); they are outside the bundle too. */
  ignored: string[];
  /** Vault search box text; `searchSeq` changes to focus it. */
  searchQuery: string;
  searchSeq: number;
  /** Request to put the cursor on a line of the note in tab `tabId`. */
  reveal: { tabId: string; line: number; seq: number } | null;

  openVault(root: string): Promise<void>;
  closeVault(): void;
  refreshTree(): Promise<void>;
  refreshGit(): Promise<void>;
  /** Opens a note: a preview tab on single click, a normal tab with `{ pin: true }` (double click). */
  openFile(path: string, mode?: NoteMode, opts?: OpenOptions): Promise<void>;
  openAttachment(path: string, opts?: OpenOptions): void;
  openRepoHistory(): void;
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
  rebuildAllIndexes(): Promise<void>;
  addLog(kind: okf.LogKind, path: string | null, text?: string): Promise<void>;
  validate(): Promise<void>;
  initBundle(): Promise<void>;
}

const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();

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

/** Outside the OKF bundle: in an excluded top-level folder or ignored by git. */
export function outsideBundle(s: { excluded: string[]; ignored: string[] }, path: string): boolean {
  return !!path && (okf.isExcluded(path, s.excluded) || okf.isIgnored(path, s.ignored));
}

/** Per-vault settings committed with the notes. */
const VAULT_CONFIG = ".notey.json";

async function readVaultConfig(root: string): Promise<{ excluded: string[]; raw: Record<string, unknown> }> {
  try {
    const raw = JSON.parse((await fs.readOrNull(root, VAULT_CONFIG)) ?? "{}");
    const excluded = Array.isArray(raw.excluded) ? raw.excluded.filter((x: unknown): x is string => typeof x === "string" && !x.includes("/")) : [];
    return { excluded, raw };
  } catch {
    return { excluded: [], raw: {} };
  }
}

export const useApp = create<AppState>((set, get) => {
  const root = () => {
    const r = get().root;
    if (!r) throw new Error("no vault open");
    return r;
  };

  /** Applies a new layout and/or buffers, keeps the mirror in sync and persists the tabs. */
  function commit(layout: Layout, docs: Record<string, Doc> = get().docs, extra: Partial<AppState> = {}) {
    set({ layout, docs, ...mirror(layout, docs), ...extra });
    const r = get().root;
    if (r) saveJSON(layoutKey(r), T.serialize(layout));
  }

  /** Saves and drops buffers no tab shows any more. */
  async function gcDocs() {
    const used = T.openNotePaths(get().layout);
    const unused = Object.keys(get().docs).filter((p) => !used.has(p));
    if (!unused.length) return;
    for (const p of unused) await get().saveDoc(p).catch((e) => toast.error(`Could not save ${p}: ${String(e)}`));
    const docs = { ...get().docs };
    for (const p of unused) if (!T.openNotePaths(get().layout).has(p)) delete docs[p];
    commit(get().layout, docs);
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
        const link = kind === "Deletion" ? `\`/${path}\`` : bundleLink(path, title);
        await get().addLog(kind, null, extra ? `${link} ${extra}` : link);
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
    excluded: [],
    ignored: [],
    searchQuery: "",
    searchSeq: 0,
    reveal: null,

    set: (p) => set(p),

    async openVault(r) {
      if (get().root) await get().saveAll().catch(() => undefined);
      const recent = [r, ...get().recent.filter((x) => x !== r)].slice(0, 8);
      saveJSON("notey.recent", { list: recent });
      saveJSON("notey.lastVault", { path: r });
      saveWindowVault(r);
      // Read the saved tabs before anything commits (commit persists the layout).
      let layout = loadJSON<Layout | null>(layoutKey(r), null);
      invalidateVault();
      set({ root: r, recent, issues: null, excluded: await readVaultConfig(r).then((c) => c.excluded) });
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
      if (!T.activeTab(get().layout) && (await fs.exists(r, "index.md"))) await get().openFile("index.md");
    },

    closeVault() {
      void get().saveAll();
      saveJSON("notey.lastVault", { path: null });
      saveWindowVault(null);
      const layout = T.emptyLayout();
      set({ root: null, tree: [], status: null, isRepo: false, layout, docs: {}, ...mirror(layout, {}) });
    },

    async refreshTree() {
      set({ tree: await fs.tree(root()) });
    },

    async refreshGit() {
      const r = root();
      const isRepo = await gitApi.isRepo(r);
      if (!isRepo) return set({ isRepo, status: null, merging: false, ignored: [] });
      const [status, merging, ignored] = await Promise.all([gitApi.status(r), gitApi.mergeInProgress(r), gitApi.ignored(r)]);
      set({ isRepo, status, merging, ...(ignored.join("\0") !== get().ignored.join("\0") ? { ignored } : {}) });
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

    openRepoHistory() {
      commit(T.open(get().layout, { kind: "repo-history", path: null }, { pin: true }));
      void gcDocs();
    },

    showDiff(d) {
      commit(T.open(get().layout, { kind: "diff", path: d.path, diff: d }));
      void gcDocs();
    },

    async newBlankNote() {
      const dir = get().openPath ? dirname(get().openPath!) : "";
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
        if (get().settings.autoLog) await get().addLog("Update", null, bundleLink(path, b.title));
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
      const updates = get().settings.updateLinks
        ? linkUpdatesForRename(await vaultFiles(root(), get().tree, get().docs), from, to)
        : new Map<string, string>();
      await fs.rename(root(), from, to);
      const move = movedPath(from, to);
      const docs: Record<string, Doc> = {};
      for (const [p, d] of Object.entries(get().docs)) docs[move(p)] = d;
      for (const [p, text] of updates) {
        await fs.write(root(), p, text);
        if (docs[p]) docs[p] = { content: text, saved: text };
      }
      invalidateVault();
      commit(T.renamePaths(get().layout, from, to), docs);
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
      commit(T.setMode(get().layout, g.id, t.id, v), get().docs, v === "edit" || v === "preview" || v === "split" ? { lastEditView: v } : {});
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
      if (dir && outsideBundle(get(), dir)) throw new Error(`/${dir} is outside the bundle`);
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
      const next = okf.renderIndex(existing, dir, okf.buildIndexBlock(subdirs, concepts));
      if (next !== existing) {
        await fs.write(r, indexPath, next);
        putNote(indexPath, next);
        refreshDocFromDisk(indexPath, next);
      }
      set({ tree: await fs.tree(r) });
    },

    async rebuildAllIndexes() {
      const dirs = okf.allDirs(await fs.tree(root())).filter((d) => !d || !outsideBundle(get(), d));
      // Deepest first so parent folder descriptions see fresh child indexes.
      for (const d of dirs.sort((a, b) => b.split("/").length - a.split("/").length)) await get().rebuildIndex(d);
      void get().refreshGit();
      toast.success(`Rebuilt ${dirs.length} index.md file${dirs.length === 1 ? "" : "s"}`);
    },

    async addLog(kind, path, text) {
      const r = root();
      const existing = await fs.readOrNull(r, "log.md");
      const what = text ?? (path ? bundleLink(path) : "");
      const next = okf.appendLog(existing, okf.today(), `**${kind}**: ${what}`);
      if (next !== existing) {
        await fs.write(r, "log.md", next);
        putNote("log.md", next);
        refreshDocFromDisk("log.md", next);
        if (existing === null) await get().refreshTree();
      }
    },

    async validate() {
      const r = root();
      const tree = await fs.tree(r);
      const files = new Map<string, string>();
      await Promise.all(okf.allMarkdown(tree).map(async (p) => files.set(p, (await fs.readOrNull(r, p)) ?? "")));
      const issues = okf.validateBundle(tree, files, new Date(), (p) => outsideBundle(get(), p));
      set({ issues, rightTab: "okf", rightOpen: true, tree });
    },

    async setExcluded(folder, exclude) {
      if (folder.includes("/")) throw new Error("Only top-level folders can be kept outside the bundle");
      const r = root();
      const config = await readVaultConfig(r);
      const excluded = exclude ? [...new Set([...config.excluded, folder])].sort() : config.excluded.filter((f) => f !== folder);
      await fs.write(r, VAULT_CONFIG, `${JSON.stringify({ ...config.raw, excluded }, null, 2)}\n`);
      set({ excluded, issues: null });
      // The root index lists top-level folders.
      if (get().settings.autoIndex && (await fs.exists(r, "index.md"))) await get().rebuildIndex("");
      void get().refreshGit();
    },

    async setIgnored(path, isDir, ignore) {
      const r = root();
      const entry = `/${path}${isDir ? "/" : ""}`;
      const text = (await fs.readOrNull(r, ".gitignore")) ?? "";
      const lines = text.split("\n");
      let next: string;
      if (ignore) {
        if (lines.some((l) => l.trim() === entry)) return;
        next = `${text}${text && !text.endsWith("\n") ? "\n" : ""}${entry}\n`;
      } else {
        const kept = lines.filter((l) => l.trim() !== entry && l.trim() !== entry.replace(/^\//, ""));
        if (kept.length === lines.length) throw new Error(`/${path} is ignored by a pattern, not its own line; edit .gitignore in Settings → Git`);
        next = kept.join("\n");
      }
      await fs.write(r, ".gitignore", next);
      // .gitignore does not apply to tracked files: stop tracking (staged, the file stays on disk).
      if (ignore && get().isRepo && (await gitRaw(r, ["ls-files", "--error-unmatch", "--", path])).code === 0) {
        await gitApi.untrack(r, path);
        toast.info(`/${path} is no longer tracked (staged removal; the file stays on disk)`);
      }
      // Un-ignoring undoes a still-staged untrack from above.
      if (!ignore && get().status?.files.some((f) => (f.path === path || f.path.startsWith(`${path}/`)) && f.index === "D"))
        await gitApi.unstage(r, [path]);
      await get().refreshGit();
      const dir = dirname(path);
      if (get().settings.autoIndex && !outsideBundle(get(), dir || "") && (await fs.exists(r, okf.joinPath(dir, "index.md")))) await get().rebuildIndex(dir);
    },

    async initBundle() {
      const r = root();
      if (!(await fs.exists(r, "log.md"))) {
        await fs.write(r, "log.md", okf.appendLog(null, okf.today(), "**Creation**: Initialized OKF bundle"));
      }
      await get().rebuildAllIndexes();
      await get().refreshTree();
    },
  };
});

declare global {
  interface Window {
    /** Set by the desktop app for windows opened with "New Window" or "Open in new window". */
    __NOTEY_WINDOW__?: { vault: string | null };
  }
}

const WINDOW_VAULT = "notey.windowVault";

/** Remembers the vault of this window (sessionStorage is per window and survives reloads). */
function saveWindowVault(path: string | null) {
  try {
    sessionStorage.setItem(WINDOW_VAULT, JSON.stringify({ path }));
  } catch {
    /* storage unavailable */
  }
}

/**
 * The vault this window starts with: the one it showed before a reload, else the one it was
 * opened for, else (first window) the vault of the last session.
 */
export function startupVault(): string | null {
  try {
    const own = sessionStorage.getItem(WINDOW_VAULT);
    if (own !== null) return (JSON.parse(own) as { path: string | null }).path;
  } catch {
    /* storage unavailable */
  }
  const query = new URLSearchParams(location.search).get("vault");
  if (window.__NOTEY_WINDOW__) return window.__NOTEY_WINDOW__.vault;
  if (query !== null) return query || null;
  return loadJSON<{ path: string | null }>("notey.lastVault", { path: null }).path;
}
