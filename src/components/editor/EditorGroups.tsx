import { useState, type ReactNode } from "react";
import { BookOpen, Columns2, FileImage, FilePlus, FileText, GitCompare, History, ScrollText, Search, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Kbd } from "@/components/Kbd";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { cn } from "@/lib/utils";
import { useApp } from "@/lib/store";
import { basename } from "@/lib/okf";
import { noteSuggester } from "@/lib/vault";
import { copyFiles, imageDataUrl, saveFiles } from "@/lib/attachments";
import { followLink, revealInFinder } from "@/lib/openTarget";
import { MAX_GROUPS, type Group, type Tab } from "@/lib/tabs";
import { isReadOnly } from "@/lib/transcription";
import { TranscriptionBar } from "./TranscriptionBar";
import { MarkdownEditor } from "./MarkdownEditor";
import { Preview } from "./Preview";
import { HistoryView } from "./HistoryView";
import { DiffViewer } from "./DiffViewer";
import { ConflictResolver } from "./ConflictResolver";
import { AttachmentView } from "./AttachmentView";
import { Breadcrumbs } from "./Breadcrumbs";
import { startTabDrag, useTabDrag } from "./tabDrag";

function tabTitle(t: Tab) {
  if (t.kind === "repo-history") return t.path ? `History: ${t.path}` : "Repository history";
  const name = basename(t.path ?? "").replace(/\.mdx?$/i, "");
  return t.kind === "diff" ? `${name} (${t.diff?.left.label} ↔ ${t.diff?.right.label})` : name;
}

function TabIcon({ t }: { t: Tab }) {
  const cls = "size-3.5 shrink-0 opacity-70";
  if (t.kind === "diff") return <GitCompare className={cls} />;
  if (t.kind === "repo-history" || t.mode === "history") return <History className={cls} />;
  if (t.kind === "attachment") return <FileImage className={cls} />;
  const name = basename(t.path ?? "");
  if (name === "index.md") return <BookOpen className={cls} />;
  if (name === "log.md") return <ScrollText className={cls} />;
  return <FileText className={cls} />;
}

function TabItem({ group, tab, index, active, focused }: { group: Group; tab: Tab; index: number; active: boolean; focused: boolean }) {
  const st = useApp.getState;
  const dirty = useApp((s) => (tab.kind === "note" && tab.path ? s.docs[tab.path]?.content !== s.docs[tab.path]?.saved : false));
  const over = useTabDrag((s) => (s.target?.kind === "tab" && s.target.tabId === tab.id ? s.target.half : null));
  const dragged = useTabDrag((s) => s.drag?.tabId === tab.id);
  const groupCount = useApp((s) => s.layout.groups.length);

  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <div
            role="tab"
            aria-selected={active}
            title={tab.path ?? undefined}
            data-tab-id={tab.id}
            data-group-id={group.id}
            data-index={index}
            onPointerDown={(e) => startTabDrag(e, { groupId: group.id, tabId: tab.id, title: tabTitle(tab) })}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                void st().closeTab(group.id, tab.id);
              }
            }}
            onClick={() => st().activateTab(group.id, tab.id)}
            onDoubleClick={() => st().pinTab(group.id, tab.id)}
            className={cn(
              "group/tab relative flex h-9 max-w-52 min-w-0 shrink-0 cursor-pointer items-center gap-1.5 border-r border-border/60 pr-1 pl-3 text-[13px] select-none transition-colors",
              active
                ? "bg-background text-foreground after:absolute after:inset-x-0 after:-bottom-px after:h-px after:bg-background before:absolute before:inset-x-2 before:top-0 before:h-0.5 before:rounded-b-full"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              // The focused group's active tab carries the accent.
              active && (focused ? "before:bg-primary" : "before:bg-muted-foreground/30"),
              over === "before" && "shadow-[inset_2px_0_0_var(--color-primary)]",
              over === "after" && "shadow-[inset_-2px_0_0_var(--color-primary)]",
              dragged && "opacity-50",
            )}
          />
        }
      >
        <TabIcon t={tab} />
        <span className={cn("truncate", tab.preview && "italic")}>{tabTitle(tab)}</span>
        <button
          aria-label={`Close ${tabTitle(tab)}`}
          className={cn(
            "ml-0.5 flex size-5 shrink-0 items-center justify-center rounded hover:bg-muted",
            !active && !dirty && "opacity-0 group-hover/tab:opacity-100",
          )}
          onClick={(e) => {
            e.stopPropagation();
            void st().closeTab(group.id, tab.id);
          }}
        >
          {dirty ? (
            <>
              <span className="size-2 rounded-full bg-foreground/70 group-hover/tab:hidden" />
              <X className="hidden size-3.5 group-hover/tab:block" />
            </>
          ) : (
            <X className="size-3.5" />
          )}
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onClick={() => void st().closeTab(group.id, tab.id)}>Close</ContextMenuItem>
        <ContextMenuItem onClick={() => void st().closeOtherTabs(group.id, tab.id)}>Close others</ContextMenuItem>
        {tab.preview && <ContextMenuItem onClick={() => st().pinTab(group.id, tab.id)}>Keep open</ContextMenuItem>}
        <ContextMenuSeparator />
        <ContextMenuItem disabled={groupCount >= MAX_GROUPS} onClick={() => st().splitRight(group.id, tab.id)}>
          Split right
        </ContextMenuItem>
        <ContextMenuItem disabled={groupCount >= MAX_GROUPS} onClick={() => st().moveTab(group.id, tab.id, "new")}>
          Move to new group
        </ContextMenuItem>
        {tab.path && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={() => void navigator.clipboard.writeText(tab.path!)}>Copy path</ContextMenuItem>
            <ContextMenuItem onClick={() => void revealInFinder(tab.path!)}>Reveal in Finder</ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

function TabBar({ group, focused }: { group: Group; focused: boolean }) {
  const st = useApp.getState;
  const groupCount = useApp((s) => s.layout.groups.length);
  const overEnd = useTabDrag((s) => s.target?.kind === "bar" && s.target.groupId === group.id);
  return (
    <div
      role="tablist"
      className="flex h-9 shrink-0 items-stretch border-b bg-muted/30"
      data-drop-bar={group.id}
      onDoubleClick={(e) => {
        // Double-click on the empty bar opens a new note, as in VS Code.
        if (e.target === e.currentTarget) void st().newBlankNote().catch((err) => toast.error(String(err)));
      }}
    >
      <div className="flex min-w-0 flex-1 overflow-x-auto [scrollbar-width:none]">
        {group.tabs.map((t, i) => (
          <TabItem key={t.id} group={group} tab={t} index={i} active={t.id === group.active} focused={focused || groupCount === 1} />
        ))}
        <div className={cn("min-w-4 flex-1", overEnd && "shadow-[inset_2px_0_0_var(--color-primary)]")} />
      </div>
      <div className="flex shrink-0 items-center gap-0.5 px-1">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="New note in new tab"
          title="New note in new tab (⌘T)"
          onClick={() => {
            st().activateTab(group.id);
            void st().newBlankNote().catch((e) => toast.error(String(e)));
          }}
        >
          <FilePlus />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Split editor right"
          title="Split editor right (⌘\)"
          disabled={!group.active || groupCount >= MAX_GROUPS}
          onClick={() => st().splitRight(group.id)}
        >
          <Columns2 />
        </Button>
      </div>
    </div>
  );
}

function NoteView({ tab, path }: { tab: Tab; path: string }) {
  const root = useApp((s) => s.root)!;
  const content = useApp((s) => s.docs[path]?.content);
  const livePreview = useApp((s) => s.settings.livePreview);
  const reveal = useApp((s) => (s.reveal?.tabId === tab.id ? s.reveal : null));
  // The running transcript is written by the sidecar (derived from the store, not the tab).
  const readOnly = useApp((s) => isReadOnly(s.transcription, path));
  if (content === undefined) return null;
  const st = useApp.getState;

  const afterAttach = async (md: string[]) => {
    await st().refreshTree();
    void st().refreshGit();
    if (md.length) toast.success(md.length === 1 ? "Attachment saved next to the note" : `${md.length} attachments saved next to the note`);
    return md;
  };
  const editor = (
    <MarkdownEditor
      docKey={`${tab.id}:${path}`}
      value={content}
      onChange={(text) => st().setDocContent(path, text)}
      onSave={() => void st().saveDoc(path)}
      readOnly={readOnly}
      hideSyntax={livePreview}
      resolveImage={(src) => imageDataUrl(root, path, src)}
      openLink={(href) => void followLink(path, href)}
      reveal={reveal}
      linkTargets={() => {
        // Built per completion request, so unsaved text of every open note counts at once.
        const { tree, docs } = st();
        return noteSuggester(root, tree, docs, path);
      }}
      attachFiles={(files) =>
        saveFiles(root, path, files)
          .then(afterAttach)
          .catch((e) => (toast.error(String(e)), []))
      }
      attachPaths={(paths) =>
        copyFiles(root, path, paths)
          .then(afterAttach)
          .catch((e) => (toast.error(String(e)), []))
      }
    />
  );
  let body: ReactNode;
  switch (tab.mode) {
    case "history":
      body = <HistoryView path={path} />;
      break;
    case "conflict":
      body = <ConflictResolver path={path} />;
      break;
    case "preview":
      body = <Preview path={path} text={content} />;
      break;
    case "split":
      body = (
        <ResizablePanelGroup orientation="horizontal">
          <ResizablePanel minSize="25%">{editor}</ResizablePanel>
          <ResizableHandle />
          <ResizablePanel minSize="25%">
            <Preview path={path} text={content} />
          </ResizablePanel>
        </ResizablePanelGroup>
      );
      break;
    default:
      body = editor;
  }
  // Always the same wrapper, so the editor is not remounted when the transcription bar appears.
  return (
    <div className="flex h-full flex-col">
      <TranscriptionBar path={path} />
      <div className="min-h-0 flex-1">{body}</div>
    </div>
  );
}

function DiffTab({ tab }: { tab: Tab }) {
  const [mode, setMode] = useState<"unified" | "split">("split");
  const diff = tab.diff;
  if (!diff) return null;
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-1.5 text-xs">
        <GitCompare className="size-3.5" />
        <span className="font-medium">{diff.path}</span>
        <span className="text-muted-foreground">
          {diff.left.label} → {diff.right.label}
        </span>
        <Tabs value={mode} onValueChange={(v) => setMode(v as typeof mode)} className="ml-auto">
          <TabsList className="h-7">
            <TabsTrigger value="unified" className="text-xs">
              Unified
            </TabsTrigger>
            <TabsTrigger value="split" className="text-xs">
              Side by side
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <Button size="xs" variant="outline" onClick={() => void useApp.getState().openFile(diff.path, "edit", { pin: true }).catch((e) => toast.error(String(e)))}>
          Open file
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        <DiffViewer left={diff.left.text} right={diff.right.text} mode={mode} />
      </div>
    </div>
  );
}

function EmptyGroup() {
  const st = useApp.getState;
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
      <div className="flex gap-2">
        <Button variant="outline" size="sm" onClick={() => void st().newBlankNote().catch((e) => toast.error(String(e)))}>
          <FilePlus /> New note <Kbd keys={["⌘", "T"]} />
        </Button>
        <Button variant="outline" size="sm" onClick={() => st().set({ paletteOpen: true })}>
          <Search /> Find note <Kbd keys={["⌘", "K"]} />
        </Button>
      </div>
    </div>
  );
}

/** Shows where a dragged tab would land on this editor: one half (split) or all of it (move here). */
function DropHighlight({ group }: { group: Group }) {
  const zone = useTabDrag((s) => (s.target?.kind === "pane" && s.target.groupId === group.id ? s.target.zone : null));
  if (!zone) return null;
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-y-0 z-20 bg-primary/10 ring-2 ring-primary/40 ring-inset",
        zone === "left" && "right-1/2 left-0",
        zone === "right" && "right-0 left-1/2",
        zone === "center" && "right-0 left-0",
      )}
    />
  );
}

/** Follows the pointer with the dragged tab's title. */
function DragGhost() {
  const { drag, x, y } = useTabDrag();
  if (!drag) return null;
  return (
    <div
      className="pointer-events-none fixed z-50 rounded-md border bg-background px-2.5 py-1 text-[13px] shadow-md"
      style={{ left: x + 12, top: y + 8 }}
    >
      {drag.title}
    </div>
  );
}

function GroupView({ group }: { group: Group }) {
  const focused = useApp((s) => s.layout.activeGroup === group.id);
  const st = useApp.getState;
  const tab = group.tabs.find((t) => t.id === group.active) ?? null;

  return (
    <div
      className="relative flex h-full min-w-0 flex-col"
      onMouseDownCapture={() => !focused && st().activateTab(group.id)}
      onFocusCapture={() => !focused && st().activateTab(group.id)}
    >
      <TabBar group={group} focused={focused} />
      {tab?.path && (tab.kind === "note" || tab.kind === "attachment") && <Breadcrumbs path={tab.path} />}
      <div className="relative min-h-0 flex-1" data-drop-pane={group.id}>
        <ErrorBoundary key={tab?.id} label="the editor">
          {!tab ? (
            <EmptyGroup />
          ) : tab.kind === "note" ? (
            <NoteView tab={tab} path={tab.path!} />
          ) : tab.kind === "attachment" ? (
            <AttachmentView path={tab.path!} />
          ) : tab.kind === "diff" ? (
            <DiffTab tab={tab} />
          ) : (
            <HistoryView path={null} repo={tab.path ?? ""} />
          )}
        </ErrorBoundary>
        <DropHighlight group={group} />
      </div>
    </div>
  );
}

/** Editor groups side by side, each with its own tabs (VS Code style). */
export function EditorGroups() {
  const groups = useApp((s) => s.layout.groups);
  return (
    <>
      {groups.length === 1 ? (
        <GroupView group={groups[0]} />
      ) : (
        <ResizablePanelGroup orientation="horizontal" key={groups.map((g) => g.id).join("|")}>
          {groups.map((g, i) => (
            <GroupFragment key={g.id} group={g} first={i === 0} />
          ))}
        </ResizablePanelGroup>
      )}
      <DragGhost />
    </>
  );
}

function GroupFragment({ group, first }: { group: Group; first: boolean }) {
  return (
    <>
      {!first && <ResizableHandle />}
      <ResizablePanel minSize="15%">
        <GroupView group={group} />
      </ResizablePanel>
    </>
  );
}
