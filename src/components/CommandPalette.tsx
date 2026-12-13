import { useEffect, useMemo, useState } from "react";
import { FileText, Search } from "lucide-react";
import { toast } from "sonner";
import {
  Command as CommandRoot,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command";
import { currentVault, useApp } from "@/lib/store";
import { allMarkdown, dirname, OKF_TYPES } from "@/lib/okf";
import { lastEditor } from "@/components/editor/MarkdownEditor";
import { insertLink, insertTable, toggleWrap } from "@/components/editor/editing";
import { openTerminal, toggleTerminal } from "@/components/editor/TerminalPanel";
import { newFolderFlow, newNoteFlow, renameFlow, deleteFlow } from "@/components/sidebar/FileTree";
import { addLogFlow } from "@/components/properties/OkfPanel";
import { isTauri, openWindow } from "@/lib/backend";
import { openVaultSwitcher } from "@/components/VaultSwitcher";
import { pickAndOpenFolder } from "@/lib/openFolder";
import { searchVault } from "@/lib/links";
import { vaultFiles } from "@/lib/vault";
import { TRANSCRIPTION_TEXT } from "@/lib/transcriptionStrings";
import { startCommandLabel } from "@/lib/transcription";

interface Command {
  id: string;
  label: string;
  /** e.g. "mod+shift+i" */
  keys?: string;
  run(): unknown;
  when?(): boolean;
  /** Also works on the welcome screen (no vault open). */
  always?: boolean;
  /** The key goes to the native app menu on macOS, which runs the command itself. */
  menu?: boolean;
}

const isMac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);

function prettyKeys(k: string) {
  return k
    .split("+")
    .map((p) => (p === "ctrl" ? (isMac ? "⌃" : "Ctrl") : p === "mod" ? (isMac ? "⌘" : "Ctrl") : p === "shift" ? (isMac ? "⇧" : "Shift") : p === "alt" ? (isMac ? "⌥" : "Alt") : p.toUpperCase()))
    .join(isMac ? "" : "+");
}

function currentDir() {
  const p = useApp.getState().openPath;
  return p ? dirname(p) : "";
}

const guard = (fn: () => unknown) => async () => {
  try {
    await fn();
  } catch (e) {
    toast.error(String(e instanceof Error ? e.message : e));
  }
};

export const COMMANDS: Command[] = [
  { id: "palette", label: "Quick open / command palette", keys: "mod+k", run: () => useApp.getState().set({ paletteOpen: true }) },
  { id: "new-tab", label: "New note in new tab (same folder)", keys: "mod+t", run: () => useApp.getState().newBlankNote() },
  { id: "new-note", label: "New note in current folder…", keys: "mod+n", run: () => newNoteFlow(currentDir()) },
  { id: "close-tab", label: "Close tab", keys: "mod+w", run: () => useApp.getState().closeActiveTab() },
  {
    id: "keep-open",
    label: "Keep tab open",
    run: () => {
      const { layout, pinTab } = useApp.getState();
      const g = layout.groups.find((x) => x.id === layout.activeGroup);
      if (g?.active) pinTab(g.id, g.active);
    },
  },
  { id: "split-right", label: "Split editor right", keys: "mod+\\", run: () => useApp.getState().splitRight() },
  { id: "next-tab", label: "Next tab", keys: "mod+alt+arrowright", run: () => useApp.getState().cycleTab(1) },
  { id: "prev-tab", label: "Previous tab", keys: "mod+alt+arrowleft", run: () => useApp.getState().cycleTab(-1) },
  ...[1, 2, 3, 4].map((n) => ({
    id: `group-${n}`,
    label: `Focus editor group ${n}`,
    keys: `mod+${n}`,
    run: () => useApp.getState().focusGroup(n - 1),
    when: () => useApp.getState().layout.groups.length >= n,
  })),
  ...OKF_TYPES.map((type) => ({
    id: `new-${type}`,
    label: `New note from template: ${type}…`,
    run: () => newNoteFlow(currentDir(), type),
  })),
  {
    id: "search",
    label: "Search all notes",
    keys: "mod+shift+f",
    run: () => {
      const s = useApp.getState();
      const sel = lastEditor?.hasFocus ? lastEditor.state.sliceDoc(lastEditor.state.selection.main.from, lastEditor.state.selection.main.to) : "";
      s.searchFor(sel && !sel.includes("\n") ? sel : s.searchQuery);
    },
  },
  { id: "outline", label: "Show outline and backlinks", keys: "mod+shift+o", run: () => useApp.getState().set({ rightOpen: true, rightTab: "outline" }) },
  ...editorCommands(),
  { id: "new-folder", label: "New folder in current folder", run: () => newFolderFlow(currentDir()) },
  { id: "save", label: "Save", keys: "mod+s", run: () => useApp.getState().save() },
  {
    id: "toggle-preview",
    label: "Toggle edit / preview",
    keys: "mod+e",
    run: () => {
      const s = useApp.getState();
      s.setView(s.view === "preview" ? "edit" : "preview");
    },
  },
  {
    id: "live-preview",
    label: "Toggle live preview (hide Markdown syntax while editing)",
    keys: "mod+shift+m",
    run: () => {
      const s = useApp.getState();
      s.updateSettings({ livePreview: !s.settings.livePreview });
      toast.info(s.settings.livePreview ? "Showing Markdown syntax" : "Live preview on");
    },
  },
  { id: "split", label: "Show editor and preview side by side", run: () => useApp.getState().setView("split") },
  { id: "theme", label: "Color theme…", always: true, run: () => useApp.getState().set({ settingsOpen: true, settingsTab: "appearance" }) },
  { id: "history", label: "File history", keys: "mod+shift+h", run: () => useApp.getState().setView("history"), when: () => !!useApp.getState().openPath },
  { id: "repo-history", label: "Repository history", run: () => useApp.getState().openRepoHistory() },
  { id: "git", label: "Show git panel", keys: "mod+shift+g", run: () => useApp.getState().set({ leftTab: "git", leftOpen: true }) },
  { id: "files", label: "Show files", keys: "mod+shift+e", run: () => useApp.getState().set({ leftTab: "files", leftOpen: true }) },
  {
    id: "toggle-bundle-files",
    label: "Toggle index.md / log.md in the file tree",
    run: () => {
      const s = useApp.getState();
      s.updateSettings({ showBundleFiles: !s.settings.showBundleFiles });
    },
  },
  // Meeting transcription (desktop with the sidecar). ⌘K is the spontaneous-call path: it always starts
  // without a source note, in the current vault (the note's *Transcribe* button links the note);
  // while a session runs it shows the running transcript.
  {
    id: "transcription.start",
    // Read when the palette renders: "Transcribe" while a session runs (it then shows the transcript).
    get label() {
      return startCommandLabel(!!useApp.getState().transcription.session);
    },
    run: () => useApp.getState().startTranscription(null),
    when: () => useApp.getState().transcription.available,
  },
  {
    id: "transcription.stop",
    label: TRANSCRIPTION_TEXT.stop,
    run: () => useApp.getState().stopTranscription(),
    when: () => !!useApp.getState().transcription.session,
  },
  { id: "terminal", label: "Toggle terminal", keys: "ctrl+`", run: toggleTerminal },
  { id: "new-terminal", label: "New terminal in the current note's folder", keys: "ctrl+shift+`", run: () => openTerminal() },
  { id: "toggle-sidebar", label: "Toggle sidebar", keys: "mod+alt+s", run: () => useApp.getState().set({ leftOpen: !useApp.getState().leftOpen }) },
  { id: "props", label: "Show properties", keys: "mod+shift+p", run: () => useApp.getState().set({ rightOpen: true, rightTab: "properties" }) },
  { id: "okf-index", label: "OKF: Rebuild index.md for current folder", keys: "mod+shift+i", run: () => useApp.getState().rebuildIndex(currentDir()).then(() => toast.success("Index updated")) },
  { id: "okf-index-all", label: "OKF: Rebuild all index.md files", run: () => useApp.getState().rebuildAllIndexes() },
  { id: "okf-log", label: "OKF: Add log entry", keys: "mod+shift+l", run: addLogFlow },
  { id: "okf-validate", label: "OKF: Validate bundle", keys: "mod+shift+v", run: () => useApp.getState().validate() },
  { id: "okf-init", label: "OKF: Initialize bundle (index.md + log.md)", run: () => useApp.getState().initBundle() },
  { id: "rename", label: "Rename current note", keys: "f2", run: () => renameFlow(useApp.getState().openPath!), when: () => !!useApp.getState().openPath },
  { id: "delete", label: "Delete current note", run: () => deleteFlow(useApp.getState().openPath!), when: () => !!useApp.getState().openPath },
  { id: "settings", label: "Settings", keys: "mod+,", run: () => useApp.getState().set({ settingsOpen: true }) },
  // With a vault open, asks whether to add the folder to this workspace or open a new window.
  { id: "open-folder", label: "Open another vault…", run: () => pickAndOpenFolder() },
  { id: "add-vault", label: "Add folder to workspace…", run: () => pickAndOpenFolder("add"), when: () => !!useApp.getState().root },
  { id: "open-in-new-window", label: "Open folder in new window…", run: () => pickAndOpenFolder("window") },
  {
    id: "remove-vault",
    label: "Remove current note's vault from the workspace",
    run: () => {
      const v = currentVault(useApp.getState());
      if (v) return useApp.getState().removeVault(v.root);
    },
    when: () => useApp.getState().vaults.length > 1,
  },
  { id: "open-vault", label: "Switch vault (this or a new window)…", keys: "mod+o", run: () => openVaultSwitcher() },
  { id: "new-window", label: "New window", keys: "mod+shift+n", run: () => openWindow(), always: true, menu: true },
];

/** Formatting commands for the palette; the same keys work directly in the editor. */
function editorCommands(): Command[] {
  const inEditor = (fn: (v: NonNullable<typeof lastEditor>) => unknown) => () => {
    if (!lastEditor) return toast.info("Click into a note first");
    fn(lastEditor);
    lastEditor.focus();
  };
  const when = () => !!lastEditor;
  return [
    { id: "fmt-bold", label: "Format: Bold (⌘B)", run: inEditor((v) => toggleWrap(v, "**")), when },
    { id: "fmt-italic", label: "Format: Italic (⌘I)", run: inEditor((v) => toggleWrap(v, "*")), when },
    { id: "fmt-strike", label: "Format: Strikethrough (⌘⇧X)", run: inEditor((v) => toggleWrap(v, "~~")), when },
    { id: "fmt-code", label: "Format: Inline code (⌘⇧C)", run: inEditor((v) => toggleWrap(v, "`")), when },
    { id: "fmt-link", label: "Format: Link (⌘⇧K)", run: inEditor(insertLink), when },
    { id: "fmt-table", label: "Insert table (Tab moves between cells)", run: inEditor(insertTable), when },
  ];
}

function matches(e: KeyboardEvent, keys: string) {
  const parts = keys.split("+");
  const key = parts[parts.length - 1];
  const mod = parts.includes("mod");
  if (mod !== (isMac ? e.metaKey : e.ctrlKey)) return false;
  // "ctrl" is the Control key itself (on macOS distinct from "mod" = ⌘).
  if (isMac && parts.includes("ctrl") !== e.ctrlKey) return false;
  if (!isMac && parts.includes("ctrl") && !e.ctrlKey) return false;
  // Backquote by physical key, so it also works where ` is a dead key (e.g. German layouts).
  if (key === "`") return e.code === "Backquote" || e.key === "`";
  if (parts.includes("shift") !== e.shiftKey) return false;
  if (parts.includes("alt") !== e.altKey) return false;
  return e.key.toLowerCase() === key || e.code.toLowerCase() === `key${key}`;
}

export function useGlobalShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const root = useApp.getState().root;
      for (const c of COMMANDS) {
        if (!root && !c.always) continue;
        if (c.menu && isTauri && isMac) continue;
        if (c.keys && c.id !== "save" && matches(e, c.keys) && (!c.when || c.when())) {
          e.preventDefault();
          void guard(c.run)();
          return;
        }
      }
      if (!root) return;
      if (matches(e, "mod+s") || matches(e, "mod+p")) {
        e.preventDefault();
        if (e.key.toLowerCase() === "p") useApp.getState().set({ paletteOpen: true });
        else void guard(() => useApp.getState().save())();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}

const MAX_CONTENT_RESULTS = 8;

/** Note contents for the palette, loaded when it opens (same search as the Search panel). */
function usePaletteSearch(open: boolean, query: string) {
  const [texts, setTexts] = useState<Map<string, string> | null>(null);
  useEffect(() => {
    const { root, tree, docs } = useApp.getState();
    if (!open || !root) return;
    let cancelled = false;
    void vaultFiles(root, tree, docs).then((f) => !cancelled && setTexts(f));
    return () => {
      cancelled = true;
    };
  }, [open]);
  const [debounced, setDebounced] = useState(query);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 100);
    return () => clearTimeout(t);
  }, [query]);
  return useMemo(() => (texts && debounced.trim().length >= 2 ? searchVault(texts, debounced) : []), [texts, debounced]);
}

export function CommandPalette() {
  const open = useApp((s) => s.paletteOpen);
  const tree = useApp((s) => s.tree);
  const set = useApp((s) => s.set);
  const openFile = useApp((s) => s.openFile);
  const files = useMemo(() => allMarkdown(tree), [tree]);
  const [query, setQuery] = useState("");
  const results = usePaletteSearch(open, query);
  // Name matches are already in "Notes"; here only notes whose text matches.
  const content = results.filter((r) => r.hits.length || query.trim().startsWith("#") || query.trim().startsWith("tag:"));
  useEffect(() => {
    if (open) setQuery("");
  }, [open]);

  const run = (fn: () => unknown) => {
    set({ paletteOpen: false });
    void guard(fn)();
  };

  return (
    <CommandDialog open={open} onOpenChange={(o) => set({ paletteOpen: o })} title="Command palette">
      <CommandRoot>
      <CommandInput placeholder="Search notes, #tags and commands…" value={query} onValueChange={setQuery} />
      <CommandList>
        {content.length === 0 && <CommandEmpty>Nothing found.</CommandEmpty>}
        {content.length > 0 && (
          <CommandGroup heading="In notes" forceMount>
            {content.slice(0, MAX_CONTENT_RESULTS).map((r) => {
              const hit = r.hits[0];
              return (
                <CommandItem
                  key={r.path}
                  forceMount
                  value={`content ${r.path}`}
                  onSelect={() => run(() => (hit ? useApp.getState().revealLine(r.path, hit.line) : openFile(r.path)))}
                >
                  <FileText className="text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate">
                      {r.title}
                      <span className="ml-2 text-xs text-muted-foreground">{r.path}</span>
                    </div>
                    {hit && (
                      <div className="truncate text-xs text-muted-foreground">
                        {hit.text.slice(Math.max(0, hit.from - 30), hit.from).trimStart()}
                        <mark className="rounded-sm bg-highlight text-foreground">{hit.text.slice(hit.from, hit.to)}</mark>
                        {hit.text.slice(hit.to, hit.to + 80)}
                      </div>
                    )}
                  </div>
                  {r.hits.length > 1 && <span className="text-[10px] text-muted-foreground">{r.hits.length}</span>}
                </CommandItem>
              );
            })}
            <CommandItem forceMount value="content show-all" onSelect={() => run(() => useApp.getState().searchFor(query))}>
              <Search className="text-muted-foreground" />
              Show all results in the sidebar
              <CommandShortcut>{prettyKeys("mod+shift+f")}</CommandShortcut>
            </CommandItem>
          </CommandGroup>
        )}
        <CommandGroup heading="Notes">
          {files.map((f) => (
            <CommandItem key={f} value={`note ${f}`} onSelect={() => run(() => openFile(f))}>
              <span className="truncate">{f.replace(/\.mdx?$/, "")}</span>
            </CommandItem>
          ))}
        </CommandGroup>
        <CommandGroup heading="Commands">
          {COMMANDS.filter((c) => c.id !== "palette" && (!c.when || c.when())).map((c) => (
            <CommandItem key={c.id} value={`cmd ${c.label}`} onSelect={() => run(c.run)}>
              {c.label}
              {c.keys && <CommandShortcut>{prettyKeys(c.keys)}</CommandShortcut>}
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
      </CommandRoot>
    </CommandDialog>
  );
}
