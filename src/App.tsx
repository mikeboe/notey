import { useEffect, useRef } from "react";
import type { PanelImperativeHandle } from "react-resizable-panels";
import { TerminalPanel, toggleTerminal } from "@/components/editor/TerminalPanel";
import {
  AudioLines,
  Columns2,
  Eye,
  EyeOff,
  FilePlus,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  FolderInput,
  History,
  PanelRight,
  Pencil,
  Settings,
  SlidersHorizontal,
  BookMarked,
  Files,
  GitBranch,
  ListTree,
  Search,
  SquareTerminal,
  ArrowLeftRight,
} from "lucide-react";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { currentVault, useApp, lastVault, windowRoots, type LeftTab, type NoteMode } from "@/lib/store";
import { Kbd } from "@/components/Kbd";
import { EditorGroups } from "@/components/editor/EditorGroups";
import { devVault, fs, isTauri, onVaultChange, pickFolder, setWindowTitle, startupRoots, transcription } from "@/lib/backend";
import { quitRequestHandler } from "@/lib/transcription";
import { confirmQuit } from "@/components/confirmQuit";
import { openFolder, pickAndOpenFolder } from "@/lib/openFolder";
import { isWorkspaceRoot, mountsOf } from "@/lib/workspace";
import { FileTree, newFolderFlow, newNoteFlow, toggleBundleFiles } from "@/components/sidebar/FileTree";
import { GitPanel } from "@/components/sidebar/GitPanel";
import { SearchPanel } from "@/components/sidebar/SearchPanel";
import { OutlinePanel } from "@/components/properties/OutlinePanel";
import { PropertiesPanel } from "@/components/properties/PropertiesPanel";
import { OkfPanel } from "@/components/properties/OkfPanel";
import { CommandPalette, useGlobalShortcuts } from "@/components/CommandPalette";
import { PromptDialog } from "@/components/PromptDialog";
import { SettingsDialog } from "@/components/SettingsDialog";
import { initTheme } from "@/lib/themes";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { TranscriptionRecovery } from "@/components/TranscriptionRecovery";
import { TRANSCRIPTION_TEXT } from "@/lib/transcriptionStrings";
import { VaultSwitcher, openVaultSwitcher } from "@/components/VaultSwitcher";

function Welcome() {
  const recent = useApp((s) => s.recent);
  const open = async (p: string | null) => {
    if (p) await openFolder(p);
  };
  return (
    <div className="flex h-full items-center justify-center">
      <div className="w-[420px] space-y-6">
        <div>
          <div className="flex items-center gap-2 text-2xl font-semibold">
            <FolderGit2 className="size-7" /> Notey
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Markdown notes on plain folders, with git history, diffs and conflict resolution built in, and OKF knowledge bundles as a
            first-class format.
          </p>
        </div>
        <Button className="w-full" onClick={() => void pickFolder().then(open)}>
          <FolderOpen /> Open folder as vault
        </Button>
        {isTauri && (
          <p className="-mt-3 text-xs text-muted-foreground">
            Add more folders later (⌘K → <i>Add folder to workspace</i>) to work on several vaults and repositories in one window.
          </p>
        )}
        {recent.length > 0 && (
          <div className="space-y-1">
            <div className="text-xs font-semibold text-muted-foreground uppercase">Recent</div>
            {recent.map((r) => (
              <button key={r} className="block w-full truncate rounded-md px-2 py-1 text-left font-mono text-xs hover:bg-muted" onClick={() => void open(r)}>
                {r}
              </button>
            ))}
          </div>
        )}
        {!isTauri && !devVault && <p className="text-xs text-muted-foreground">Browser demo mode: an in-memory sample vault is used and git is unavailable.</p>}
      </div>
    </div>
  );
}

function ViewSwitch() {
  const view = useApp((s) => s.view);
  const setView = useApp((s) => s.setView);
  const openPath = useApp((s) => s.openPath);
  const btn = (v: NoteMode, Icon: typeof Eye, label: string) => (
    <Button
      key={v}
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      className={cn(view === v && "bg-muted text-foreground")}
      disabled={!openPath && v !== "history"}
      onClick={() => (openPath ? setView(v) : useApp.getState().openRepoHistory())}
    >
      <Icon />
    </Button>
  );
  return (
    <div className="flex items-center">
      {btn("edit", Pencil, "Edit")}
      {btn("split", Columns2, "Split")}
      {btn("preview", Eye, "Preview")}
      {btn("history", History, "History")}
    </div>
  );
}

/**
 * Starts a transcription of the open note (desktop with the transcription sidecar only). Looks the
 * same whether or not a session runs (D18: the window chrome must not reveal it while screen
 * sharing); while one runs, clicking it shows the running transcript instead. Hence the neutral
 * name "Transcribe" (also its accessible name), right in both cases.
 */
function TranscribeButton() {
  const available = useApp((s) => s.transcription.available);
  const openPath = useApp((s) => s.openPath);
  if (!available) return null;
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={TRANSCRIPTION_TEXT.transcribe}
      title={TRANSCRIPTION_TEXT.transcribe}
      disabled={!openPath}
      onClick={() => {
        if (openPath) void useApp.getState().startTranscription(openPath);
      }}
    >
      <AudioLines />
    </Button>
  );
}

/** The editor card, with the terminal card below it when open (⌃`). */
function MainArea() {
  const terminalOpen = useApp((s) => s.terminalOpen);
  const panel = useRef<PanelImperativeHandle | null>(null);
  useEffect(() => {
    const p = panel.current;
    if (!p) return;
    if (terminalOpen && p.isCollapsed()) {
      p.expand();
      // The first time there is no previous size: give the terminal a third of the height.
      if (p.getSize().inPixels < 160) p.resize("35%");
    }
    if (!terminalOpen && !p.isCollapsed()) p.collapse();
  }, [terminalOpen]);
  const card = "h-full min-h-0 overflow-hidden rounded-xl border bg-background shadow-sm";
  return (
    <ResizablePanelGroup orientation="vertical">
      <ResizablePanel id="editor" minSize="20%">
        <div className={card}>
          <EditorGroups />
        </div>
      </ResizablePanel>
      <ResizableHandle className={cn(GAP_HANDLE_V, !terminalOpen && "hidden")} />
      {/* Always mounted (collapsed when hidden) so running shells keep their screen. */}
      <ResizablePanel
        id="terminal"
        panelRef={panel}
        collapsible
        collapsedSize="0px"
        defaultSize="0px"
        minSize="80px"
        onResize={() => {
          const collapsed = panel.current?.isCollapsed();
          if (collapsed !== undefined && collapsed === useApp.getState().terminalOpen) useApp.getState().set({ terminalOpen: !collapsed });
        }}
      >
        <div className={cn(card, !terminalOpen && "invisible border-0 shadow-none")}>
          <TerminalPanel />
        </div>
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}

const GAP_HANDLE_V =
  "bg-transparent aria-[orientation=horizontal]:h-2 aria-[orientation=horizontal]:after:h-0.5 after:rounded-full after:transition-colors hover:after:bg-border data-[separator=active]:after:bg-primary/50";

const LEFT_TITLES: Record<LeftTab, string> = { files: "Explorer", search: "Search", git: "Source control" };

/** Side panels sit on the app frame: "muted" hovers and selections use the frame's accent there. */
const FRAME = "[--color-muted:var(--color-sidebar-accent)]";

/** Invisible gap between the side panels and the editor card; shows a grip line on hover. */
const GAP_HANDLE =
  "w-2 bg-transparent after:w-0.5 after:rounded-full after:transition-colors hover:after:bg-border data-[separator=active]:after:bg-primary/50";

/** VS Code-style activity bar: picks the left panel; clicking the active one hides the panel. */
function ActivityBar() {
  const leftTab = useApp((s) => s.leftTab);
  const leftOpen = useApp((s) => s.leftOpen);
  const changes = useApp((s) => s.status?.files.length ?? 0);
  const set = useApp((s) => s.set);
  const item = (tab: LeftTab, Icon: typeof Files, label: string, badge?: number) => {
    const active = leftOpen && leftTab === tab;
    return (
      <button
        key={tab}
        aria-label={label}
        title={label}
        aria-pressed={active}
        className={cn(
          "relative flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground [&_svg]:size-[18px]",
          active && "bg-sidebar-accent text-foreground",
        )}
        onClick={() => set(active ? { leftOpen: false } : { leftTab: tab, leftOpen: true })}
      >
        {active && <span className="absolute top-2 bottom-2 -left-1.5 w-0.5 rounded-full bg-primary" />}
        <Icon />
        {!!badge && (
          <span className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-primary px-1 text-center text-[9px] leading-4 font-semibold text-primary-foreground">
            {badge > 99 ? "99+" : badge}
          </span>
        )}
      </button>
    );
  };
  return (
    <nav className="flex w-12 shrink-0 flex-col items-center gap-1 pb-2" aria-label="Main">
      {item("files", Files, "Explorer (⌘⇧E)")}
      {item("search", Search, "Search (⌘⇧F)")}
      {item("git", GitBranch, "Source control (⌘⇧G)", changes)}
      <button
        aria-label="Switch vault"
        title="Switch vault (⌘O)"
        className="mt-auto flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground [&_svg]:size-[18px]"
        onClick={() => openVaultSwitcher()}
      >
        <ArrowLeftRight />
      </button>
      <button
        aria-label="Settings"
        title="Settings (⌘,)"
        className="flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground [&_svg]:size-[18px]"
        onClick={() => set({ settingsOpen: true })}
      >
        <Settings />
      </button>
    </nav>
  );
}

function StatusBar() {
  // The branch of the current note's repository (VS Code shows the active repository).
  const vault = useApp(currentVault);
  const multi = useApp((s) => s.vaults.length > 1);
  const status = vault?.status ?? null;
  const isRepo = !!vault?.isRepo;
  const merging = !!vault?.merging;
  const content = useApp((s) => s.content);
  const saved = useApp((s) => s.saved);
  const openPath = useApp((s) => s.openPath);
  const words = openPath ? (content.replace(/^---[\s\S]*?---/, "").match(/\S+/g)?.length ?? 0) : 0;
  const minutes = Math.max(1, Math.round(words / 200));
  const changed = status?.files.length ?? 0;
  return (
    <div className="flex h-7 shrink-0 items-center gap-3 px-3 text-[11px] text-muted-foreground">
      <button className="flex items-center gap-1 hover:text-foreground" onClick={() => useApp.getState().set({ leftTab: "git", leftOpen: true })}>
        <GitBranch className="size-3" />
        {multi && vault && <span className="text-foreground/70">{vault.name}:</span>}
        {isRepo ? (status?.branch.branch ?? "detached") : "no git"}
        {isRepo && changed > 0 && <span>· {changed} changed</span>}
        {status && status.branch.ahead > 0 && <span>↑{status.branch.ahead}</span>}
        {status && status.branch.behind > 0 && <span>↓{status.branch.behind}</span>}
      </button>
      {merging && <span className="font-medium text-warning">MERGING</span>}
      <span className="ml-auto">{openPath && (content === saved ? "saved" : "unsaved")}</span>
      {openPath && (
        <span title={`${content.length} characters`}>
          {words} words · {minutes} min read
        </span>
      )}
    </div>
  );
}

export default function App() {
  const root = useApp((s) => s.root);
  const openPath = useApp((s) => s.openPath);
  const leftTab = useApp((s) => s.leftTab);
  const leftOpen = useApp((s) => s.leftOpen);
  const showBundle = useApp((s) => s.settings.showBundleFiles);
  const terminalOpen = useApp((s) => s.terminalOpen);
  const rightTab = useApp((s) => s.rightTab);
  const rightOpen = useApp((s) => s.rightOpen);
  const set = useApp((s) => s.set);
  useGlobalShortcuts();

  useEffect(() => {
    initTheme();
    // A reloaded window keeps its folders; a window opened by "New window" brings its folders
    // (none: welcome screen); the first window restores the last workspace.
    const own = windowRoots() ?? startupRoots();
    const roots = own ? (own.length ? own : null) : isTauri ? lastVault() : [devVault ?? "/demo-vault"];
    if (roots) void useApp.getState().openWorkspace(roots).catch(() => useApp.getState().closeVault());
  }, []);

  // Meeting transcription: availability, the backend's events, and a session that outlived a reload.
  useEffect(() => {
    let off: (() => void) | null = null;
    let disposed = false;
    void useApp
      .getState()
      .initTranscription()
      .then((f) => {
        if (disposed) return f();
        off = f;
        // Interrupted sessions are offered once per launch, in the launch window only (not in
        // windows opened later with "New window", which bring their folders). It also offers kept
        // audio of sessions that end in this run while their transcript is not open here.
        if (!startupRoots())
          void useApp
            .getState()
            .loadPendingTranscriptions()
            .catch((e) => console.warn("notey: cannot list interrupted transcriptions:", e));
      })
      .catch((e) => console.warn("notey: transcription unavailable:", e));
    return () => {
      disposed = true;
      off?.();
    };
  }, []);

  // Quitting during a transcription (⌘Q, closing the last window): the backend asks this window;
  // the question goes away (as Cancel) when the session ends meanwhile.
  useEffect(() => {
    const offs: (() => void)[] = [];
    let disposed = false;
    const quit = quitRequestHandler(confirmQuit, transcription.confirmQuit);
    const keep = (f: () => void) => (disposed ? f() : offs.push(f));
    void Promise.all([
      transcription.onQuitRequested(() => void quit.request()).then(keep),
      transcription.onEvent((e) => e.kind === "state" && e.status === null && quit.sessionEnded()).then(keep),
    ]).catch((e) => console.warn("notey: cannot listen for quit requests:", e));
    return () => {
      disposed = true;
      offs.forEach((f) => f());
    };
  }, []);

  // The running transcript's window path depends on this window's vaults.
  useEffect(() => {
    if (root) void useApp.getState().refreshTranscription().catch(() => undefined);
  }, [root]);

  // Pick up external edits (git pull in a terminal, other editors) when the window regains focus.
  // The desktop app also gets them instantly from the file watcher below.
  useEffect(() => {
    const onFocus = async () => {
      const s = useApp.getState();
      if (!s.root) return;
      await s.refreshTree().catch(() => undefined);
      await s.refreshGit().catch(() => undefined);
      await s.reloadOpenFile().catch(() => undefined);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // Name each window after its vault (Window menu, Mission Control, ⌘`).
  useEffect(() => {
    const name = root && (isWorkspaceRoot(root) ? mountsOf(root).map((m) => m.name).join(", ") : root.split("/").pop());
    setWindowTitle(name ? `${name} — Notey` : "Notey");
  }, [root]);

  useEffect(() => {
    if (!root) return;
    void fs.watch(root).catch((e) => console.warn("file watcher unavailable:", e));
    // Watcher paths are relative to their vault folder; the store wants window paths.
    const mounts = mountsOf(root);
    const un = onVaultChange((c) => {
      const m = mounts.find((x) => x.root === c.root);
      if (!m) return;
      const paths = m.name ? c.paths.map((p) => `${m.name}/${p}`) : c.paths;
      void useApp.getState().filesChanged(paths, c.git).catch(() => undefined);
    });
    return () => {
      void un.then((f) => f());
      void fs.unwatch();
    };
  }, [root]);

  return (
    <TooltipProvider>
      <div className="flex h-screen flex-col bg-sidebar text-foreground">
        {!root ? (
          <Welcome />
        ) : (
          <>
            <div className="flex h-10 shrink-0 items-center gap-2 px-2">
              <div className="flex w-56 items-center gap-1.5 truncate pl-1 text-sm font-medium">
                <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
                  <FolderGit2 className="size-3.5" />
                </span>
                <span className="truncate" title={mountsOf(root).map((m) => m.root).join("\n")}>
                  {isWorkspaceRoot(root) ? mountsOf(root).map((m) => m.name).join(", ") : root.split("/").pop()}
                </span>
              </div>
              <button
                className="mx-auto flex h-7 w-full max-w-md min-w-0 items-center gap-2 rounded-md border bg-background/60 px-2.5 text-xs text-muted-foreground shadow-xs transition-colors hover:bg-background hover:text-foreground"
                onClick={() => set({ paletteOpen: true })}
                title="Search notes and commands (⌘K)"
              >
                <Search className="size-3.5 shrink-0" />
                <span className="truncate">{openPath ?? "Search notes and commands"}</span>
                <Kbd keys={["⌘", "K"]} className="ml-auto" />
              </button>
              <ViewSwitch />
              <TranscribeButton />
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Toggle terminal"
                title="Terminal (⌃`)"
                className={cn(terminalOpen && "bg-muted")}
                onClick={toggleTerminal}
              >
                <SquareTerminal />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Toggle right panel"
                title="Toggle right panel"
                className={cn(rightOpen && "bg-muted")}
                onClick={() => set({ rightOpen: !rightOpen })}
              >
                <PanelRight />
              </Button>
            </div>
            <div className="flex min-h-0 flex-1">
              <ActivityBar />
              <ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1 pr-2">
                {leftOpen && (
                  <>
                    <ResizablePanel id="left" defaultSize="20%" minSize="180px" maxSize="40%">
                      <div className={cn("flex h-full flex-col", FRAME)}>
                        <div className="flex h-9 shrink-0 items-center gap-1 pr-1 pl-2">
                          <span className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">{LEFT_TITLES[leftTab]}</span>
                          {leftTab === "files" && (
                            <div className="ml-auto flex">
                              <Button variant="ghost" size="icon-xs" aria-label="New note" title="New note (⌘N)" onClick={() => void newNoteFlow("")}>
                                <FilePlus />
                              </Button>
                              <Button variant="ghost" size="icon-xs" aria-label="New folder" title="New folder" onClick={() => void newFolderFlow("")}>
                                <FolderPlus />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label="Add folder to workspace"
                                title="Add folder to workspace"
                                onClick={() => void pickAndOpenFolder("add")}
                              >
                                <FolderInput />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={showBundle ? "Hide index.md and log.md" : "Show index.md and log.md"}
                                title={showBundle ? "Hide index.md and log.md" : "Show index.md and log.md"}
                                onClick={toggleBundleFiles}
                              >
                                {showBundle ? <Eye /> : <EyeOff />}
                              </Button>
                            </div>
                          )}
                        </div>
                        <div className="min-h-0 flex-1 overflow-auto">
                          <ErrorBoundary key={leftTab} label={leftTab === "files" ? "the file tree" : leftTab === "search" ? "search" : "the git panel"}>
                            {leftTab === "files" ? <FileTree /> : leftTab === "search" ? <SearchPanel /> : <GitPanel />}
                          </ErrorBoundary>
                        </div>
                      </div>
                    </ResizablePanel>
                    <ResizableHandle className={GAP_HANDLE} />
                  </>
                )}
                <ResizablePanel id="main" minSize="30%">
                  <MainArea />
                </ResizablePanel>
                {rightOpen && (
                  <>
                    <ResizableHandle className={GAP_HANDLE} />
                    <ResizablePanel id="right" defaultSize="26%" minSize="240px" maxSize="50%">
                      <div className={cn("flex h-full flex-col", FRAME)}>
                        <div className="flex h-9 shrink-0 items-center">
                          <Tabs value={rightTab} onValueChange={(v) => set({ rightTab: v as typeof rightTab })}>
                            <TabsList className="h-7 max-w-full overflow-x-auto [scrollbar-width:none]">
                              <TabsTrigger value="properties" className="text-xs">
                                <SlidersHorizontal className="size-3.5" /> Properties
                              </TabsTrigger>
                              <TabsTrigger value="outline" className="text-xs" title="Outline and backlinks">
                                <ListTree className="size-3.5" /> Outline
                              </TabsTrigger>
                              <TabsTrigger value="okf" className="text-xs">
                                <BookMarked className="size-3.5" /> Bundle
                              </TabsTrigger>
                            </TabsList>
                          </Tabs>
                        </div>
                        <div className="min-h-0 flex-1 overflow-auto">
                          <ErrorBoundary key={rightTab} label="this panel">
                            {rightTab === "properties" ? (
                              <PropertiesPanel />
                            ) : rightTab === "outline" ? (
                              <OutlinePanel />
                            ) : rightTab === "okf" ? (
                              <OkfPanel />
                            ) : null}
                          </ErrorBoundary>
                        </div>
                      </div>
                    </ResizablePanel>
                  </>
                )}
              </ResizablePanelGroup>
            </div>
            <StatusBar />
          </>
        )}
      </div>
      <CommandPalette />
      <PromptDialog />
      <SettingsDialog />
      <VaultSwitcher />
      <Toaster position="bottom-right" />
      <TranscriptionRecovery />
    </TooltipProvider>
  );
}
