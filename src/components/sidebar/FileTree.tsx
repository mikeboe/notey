import { useMemo, useState } from "react";
import { create } from "zustand";
import { SquareTerminal, ChevronRight, FileText, FileImage, Folder, FolderOpen, File, BookOpen, ScrollText, FolderGit2, GitBranch } from "lucide-react";
import { toast } from "sonner";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { cn } from "@/lib/utils";
import { isExcludedFolder, isIgnoredPath, isWorkspace, outsideBundle, useApp, vaultAt } from "@/lib/store";
import { basename, dirname, isMarkdown, joinPath, OKF_TYPES, RESERVED, type TreeNode } from "@/lib/okf";
import { openWindow } from "@/lib/backend";
import { pickAndOpenFolder } from "@/lib/openFolder";
import { statusLabel } from "@/lib/gitparse";
import { askText, confirmAction } from "@/components/PromptDialog";
import { openVaultFile, openWithDefaultApp, revealInFinder } from "@/lib/openTarget";
import { isImagePath } from "@/lib/attachments";
import { openTerminal } from "@/components/editor/TerminalPanel";

const STATUS_COLOR: Record<string, string> = {
  M: "text-amber-600 dark:text-amber-400",
  A: "text-emerald-600 dark:text-emerald-400",
  U: "text-emerald-600 dark:text-emerald-400",
  D: "text-red-600 dark:text-red-400",
  R: "text-sky-600 dark:text-sky-400",
  C: "text-red-600 dark:text-red-400 font-bold",
};

/** Where a new note or folder goes, for dialogs ("" is the vault root, or the current vault's in a workspace). */
function whereText(dir: string) {
  const s = useApp.getState();
  if (dir) return vaultAt(s, dir)?.rel === "" ? `in the root of ${dir}` : `in /${dir}`;
  return isWorkspace(s) ? "in the current note's vault" : "in vault root";
}

export async function newNoteFlow(dir: string, type?: string) {
  const where = whereText(dir);
  const name = await askText({
    title: type ? `New ${type}` : "New note",
    description: type ? `${where}, from the ${type} template` : where,
    initial: "Untitled",
  });
  if (!name) return;
  try {
    await useApp.getState().createNote(dir, name, type);
  } catch (e) {
    toast.error(String(e));
  }
}

export async function newFolderFlow(dir: string) {
  const name = await askText({ title: "New folder", description: whereText(dir) });
  if (!name) return;
  try {
    await useApp.getState().createFolder(dir, name);
  } catch (e) {
    toast.error(String(e));
  }
}

export async function renameFlow(path: string) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const next = await askText({ title: "Rename", initial: name, okLabel: "Rename" });
  if (!next || next === name) return;
  try {
    await useApp.getState().renamePath(path, joinPath(dirname(path), next));
  } catch (e) {
    toast.error(String(e));
  }
}

export async function deleteFlow(path: string) {
  const ok = await confirmAction({
    title: `Delete ${path}?`,
    description: "The file is removed from disk. If it was committed, you can restore it from git history.",
    destructive: true,
    okLabel: "Delete",
  });
  if (!ok) return;
  try {
    await useApp.getState().deletePath(path);
  } catch (e) {
    toast.error(String(e));
  }
}

// ---------------------------------------------------------------- drag to move
// Pointer events rather than HTML5 drag and drop, which Tauri's file-drop handler swallows (see tabDrag.ts).

interface TreeDrag {
  src: string | null;
  /** Folder under the pointer ("" = vault root), null when the drop is not allowed there. */
  target: string | null;
  x: number;
  y: number;
}

const useTreeDrag = create<TreeDrag>(() => ({ src: null, target: null, x: 0, y: 0 }));
let suppressClick = false;

const canDrop = (src: string, dir: string) => {
  if (dir === dirname(src) || dir === src || dir.startsWith(`${src}/`)) return false;
  // Moves stay inside one vault (each vault is its own repository and bundle).
  const s = useApp.getState();
  const v = vaultAt(s, dir)?.vault;
  return !!v && v === vaultAt(s, src)?.vault;
};

function startTreeDrag(e: React.PointerEvent, src: string) {
  if (e.button !== 0) return;
  const x0 = e.clientX;
  const y0 = e.clientY;
  let active = false;
  const move = (ev: PointerEvent) => {
    if (!active && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return;
    active = true;
    const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>("[data-drop-dir]");
    const dir = el?.dataset.dropDir;
    useTreeDrag.setState({ src, target: dir !== undefined && canDrop(src, dir) ? dir : null, x: ev.clientX, y: ev.clientY });
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    const { target } = useTreeDrag.getState();
    useTreeDrag.setState({ src: null, target: null });
    if (!active) return;
    suppressClick = true;
    setTimeout(() => (suppressClick = false), 0);
    if (target === null) return;
    void useApp
      .getState()
      .renamePath(src, joinPath(target, basename(src)))
      .then(() => toast.success(`Moved to /${target}`))
      .catch((err) => toast.error(String(err instanceof Error ? err.message : err)));
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function DragGhost() {
  const { src, x, y, target } = useTreeDrag();
  if (!src) return null;
  return (
    <div
      className="pointer-events-none fixed z-50 rounded-md border bg-popover px-2 py-1 text-xs shadow-md"
      style={{ left: x + 12, top: y + 8 }}
    >
      {basename(src)}
      <span className="text-muted-foreground">{target === null ? "" : ` → /${target}`}</span>
    </div>
  );
}

/** index.md / log.md: maintained by the bundle automation, so they are shown dimmed or hidden. */
const isBundleFile = (n: TreeNode) => !n.is_dir && RESERVED.has(n.name);

function useVisible() {
  const show = useApp((s) => s.settings.showBundleFiles);
  return (nodes: TreeNode[]) => (show ? nodes : nodes.filter((n) => !isBundleFile(n)));
}

function Node({ node, depth, statusMap }: { node: TreeNode; depth: number; statusMap: Map<string, string> }) {
  const visible = useVisible();
  const openPath = useApp((s) => s.openPath);
  const attachment = useApp((s) => s.attachment);
  const view = useApp((s) => s.view);
  const openFile = useApp((s) => s.openFile);
  const rebuildIndex = useApp((s) => s.rebuildIndex);
  // null = automatic: expanded while it contains the open file.
  const [open, setOpen] = useState<boolean | null>(null);
  // Vault folders of a workspace start expanded, like VS Code's workspace roots.
  const expanded = open ?? ((depth === 0 && isWorkspace(useApp.getState())) || (!!openPath && openPath.startsWith(`${node.path}/`)));
  const st = statusMap.get(node.path);
  const dirChanged = node.is_dir && [...statusMap.keys()].some((k) => k.startsWith(`${node.path}/`));
  const Icon = node.is_dir
    ? expanded
      ? FolderOpen
      : Folder
    : node.name === "index.md"
      ? BookOpen
      : node.name === "log.md"
        ? ScrollText
        : isMarkdown(node.name)
          ? FileText
          : isImagePath(node.name)
            ? FileImage
            : File;
  const dir = node.is_dir ? node.path : dirname(node.path);
  const inExcluded = useApp((s) => outsideBundle(s, dir));
  const ignored = useApp((s) => isIgnoredPath(s, node.path));
  const isRepo = useApp((s) => !!vaultAt(s, node.path)?.vault.isRepo);
  const outside = useApp((s) => node.is_dir && isExcludedFolder(s, node.path));
  const topLevel = useApp((s) => node.is_dir && !!vaultAt(s, node.path)?.rel && !vaultAt(s, node.path)!.rel.includes("/"));
  /** A vault folder of a workspace (top level of the tree). */
  const vault = useApp((s) => (isWorkspace(s) && depth === 0 ? vaultAt(s, node.path)?.vault : undefined));
  const branch = vault?.status?.branch.branch;
  const dropHere = useTreeDrag((s) => s.src !== null && node.is_dir && s.target === node.path);

  return (
    <div>
      <ContextMenu>
        <ContextMenuTrigger
          render={
            <button
              className={cn(
                "group/row flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-[13px] hover:bg-muted",
                vault && "mt-1 text-[11px] font-semibold tracking-wide uppercase",
                (view === "attachment" ? attachment === node.path : openPath === node.path) && "bg-muted font-medium",
                !node.is_dir && !isMarkdown(node.name) && "text-muted-foreground",
                isBundleFile(node) && "text-muted-foreground/80 [&_svg]:opacity-50",
                ignored && "text-muted-foreground/70 italic",
                dropHere && "bg-primary/15 ring-1 ring-primary/40",
              )}
              style={{ paddingLeft: depth * 12 + 6 }}
              title={vault ? vault.root : ignored ? "Ignored by git (and outside the bundle)" : undefined}
              data-drop-dir={dir}
              onPointerDown={(e) => !vault && startTreeDrag(e, node.path)}
              onClick={() => {
                if (suppressClick) return;
                if (node.is_dir) setOpen(!expanded);
                else if (/\.(txt|ya?ml|json)$/i.test(node.name)) void openFile(node.path).catch((e) => toast.error(String(e)));
                else void openVaultFile(node.path).catch((e) => toast.error(String(e)));
              }}
              // VS Code: single click = preview tab, double click = keep the tab open.
              onDoubleClick={() => {
                if (node.is_dir) return;
                if (/\.(txt|ya?ml|json)$/i.test(node.name)) void openFile(node.path, undefined, { pin: true });
                else void openVaultFile(node.path, { pin: true });
              }}
            />
          }
        >
          {node.is_dir ? (
            <ChevronRight className={cn("size-3.5 shrink-0 opacity-60 transition-transform", expanded && "rotate-90")} />
          ) : (
            <span className="w-3.5 shrink-0" />
          )}
          {vault ? <FolderGit2 className="size-4 shrink-0 opacity-70" /> : <Icon className={cn("size-4 shrink-0 opacity-70", outside && "opacity-40")} />}
          <span className={cn("truncate", st && STATUS_COLOR[st], outside && "text-muted-foreground")}>{node.name.replace(/\.md$/i, "")}</span>
          {vault && branch && (
            <span className="flex min-w-0 items-center gap-0.5 truncate text-[10px] font-normal tracking-normal text-muted-foreground normal-case">
              <GitBranch className="size-3 shrink-0" />
              {branch}
            </span>
          )}
          {outside && (
            <span className="shrink-0 rounded border border-dashed px-1 text-[9px] text-muted-foreground uppercase" title="Outside the OKF bundle: no index.md, log or validation">
              not in bundle
            </span>
          )}
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {node.is_dir && (
              // Not a <button>: the row itself is one.
              <span
                role="button"
                tabIndex={-1}
                aria-label={`Open terminal in /${node.path}`}
                title="Open terminal here"
                className="hidden size-5 items-center justify-center rounded text-muted-foreground group-hover/row:flex hover:bg-background hover:text-foreground"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  openTerminal(node.path);
                }}
              >
                <SquareTerminal className="size-3.5" />
              </span>
            )}
            {st && <span className={cn("text-[10px] font-semibold", STATUS_COLOR[st])}>{st}</span>}
            {!st && dirChanged && <span className="size-1.5 rounded-full bg-amber-500" />}
          </span>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onClick={() => void newNoteFlow(dir)}>New note</ContextMenuItem>
          <TemplateMenu dir={dir} />
          <ContextMenuItem onClick={() => void newFolderFlow(dir)}>New folder</ContextMenuItem>
          {topLevel && (
            <ContextMenuItem
              onClick={() =>
                void useApp
                  .getState()
                  .setExcluded(node.path, !outside)
                  .then(() => toast.success(outside ? `/${node.name} is part of the bundle again` : `/${node.name} is now outside the bundle`))
                  .catch((e) => toast.error(String(e)))
              }
            >
              {outside ? "Include in the bundle" : "Keep outside the bundle"}
            </ContextMenuItem>
          )}
          {node.is_dir && node.children.some((c) => c.name === "index.md") && (
            <ContextMenuItem onClick={() => void openFile(joinPath(node.path, "index.md"))}>Open index.md</ContextMenuItem>
          )}
          {!inExcluded && (
            <ContextMenuItem onClick={() => void rebuildIndex(dir).then(() => toast.success(`Updated /${joinPath(dir, "index.md")}`))}>
              Rebuild index.md
            </ContextMenuItem>
          )}
          <ContextMenuSeparator />
          {!node.is_dir && <ContextMenuItem onClick={() => void openFile(node.path, "history", { pin: true, newTab: true })}>File history</ContextMenuItem>}
          {!node.is_dir && !isMarkdown(node.name) && (
            <ContextMenuItem onClick={() => void openWithDefaultApp(node.path)}>Open with default app</ContextMenuItem>
          )}
          {isRepo && !vault && (
            <ContextMenuItem
              onClick={() =>
                void useApp
                  .getState()
                  .setIgnored(node.path, node.is_dir, !ignored)
                  .then(() => toast.success(ignored ? `Removed /${node.path} from .gitignore` : `Added /${node.path} to .gitignore`))
                  .catch((e) => toast.error(String(e instanceof Error ? e.message : e)))
              }
            >
              {ignored ? "Remove from .gitignore" : "Add to .gitignore"}
            </ContextMenuItem>
          )}
          <ContextMenuItem onClick={() => openTerminal(dir)}>Open in terminal</ContextMenuItem>
          <ContextMenuItem onClick={() => void revealInFinder(node.path)}>Reveal in Finder</ContextMenuItem>
          {vault ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem onClick={() => void openWindow([vault.root])}>Open in new window</ContextMenuItem>
              <ContextMenuItem
                onClick={async () => {
                  if (
                    await confirmAction({
                      title: `Remove ${vault.name} from the workspace?`,
                      description: "Only closes it in this window. The folder and its files stay on disk.",
                      okLabel: "Remove",
                    })
                  )
                    await useApp.getState().removeVault(vault.root).catch((e) => toast.error(String(e)));
                }}
              >
                Remove from workspace
              </ContextMenuItem>
            </>
          ) : (
            <>
              <ContextMenuItem onClick={() => void renameFlow(node.path)}>Rename…</ContextMenuItem>
              <ContextMenuItem variant="destructive" onClick={() => void deleteFlow(node.path)}>
                Delete…
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
      {node.is_dir && expanded && (
        <div>
          {visible(node.children).map((c) => (
            <Node key={c.path} node={c} depth={depth + 1} statusMap={statusMap} />
          ))}
        </div>
      )}
    </div>
  );
}

function TemplateMenu({ dir }: { dir: string }) {
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger>New note from template</ContextMenuSubTrigger>
      <ContextMenuSubContent>
        {OKF_TYPES.map((t) => (
          <ContextMenuItem key={t} onClick={() => void newNoteFlow(dir, t)}>
            {t}
          </ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

export function toggleBundleFiles() {
  const s = useApp.getState();
  s.updateSettings({ showBundleFiles: !s.settings.showBundleFiles });
}

export function FileTree() {
  const tree = useApp((s) => s.tree);
  const multi = useApp(isWorkspace);
  const rootDrop = useTreeDrag((s) => s.src !== null && s.target === "");
  const visible = useVisible();
  const showBundle = useApp((s) => s.settings.showBundleFiles);
  const status = useApp((s) => s.status);
  const statusMap = useMemo(
    () => new Map((status?.files ?? []).map((f) => [f.path, statusLabel(f)] as const)),
    [status],
  );
  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={<div className={cn("min-h-full p-1.5", rootDrop && "bg-primary/5 ring-1 ring-primary/30 ring-inset")} data-drop-dir={multi ? undefined : ""} />}
      >
        {visible(tree).map((n) => (
          <Node key={n.path} node={n} depth={0} statusMap={statusMap} />
        ))}
        {tree.length === 0 && <div className="p-3 text-xs text-muted-foreground">Empty vault. Right-click to add a note.</div>}
        <DragGhost />
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onClick={() => void newNoteFlow("")}>New note</ContextMenuItem>
        <TemplateMenu dir="" />
        <ContextMenuItem onClick={() => void newFolderFlow("")}>New folder</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onClick={toggleBundleFiles}>{showBundle ? "Hide" : "Show"} index.md and log.md</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onClick={() => void pickAndOpenFolder("add")}>Add folder to workspace…</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
