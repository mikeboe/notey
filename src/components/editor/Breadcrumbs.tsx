import { useState } from "react";
import { ChevronRight, File, FileImage, FileText, Folder } from "lucide-react";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { isWorkspace, useApp } from "@/lib/store";
import { basename, findDir, isMarkdown, type TreeNode } from "@/lib/okf";
import { openFolder, openVaultFile } from "@/lib/openTarget";

const IMAGE = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i;

function open(path: string) {
  const s = useApp.getState();
  const p = /\.(txt|ya?ml|json)$/i.test(path) ? s.openFile(path, undefined, { pin: true }) : openVaultFile(path, { pin: true });
  void p.catch((e) => toast.error(String(e)));
}

function EntryIcon({ node }: { node: TreeNode }) {
  if (node.is_dir) return <Folder />;
  if (isMarkdown(node.name)) return <FileText />;
  if (IMAGE.test(node.name)) return <FileImage />;
  return <File />;
}

/** A folder's entries; subfolders open as submenus, so the whole vault is reachable from any crumb. */
function Entries({ nodes, current }: { nodes: TreeNode[]; current: string }) {
  const visible = nodes.filter((n) => !n.name.startsWith("."));
  if (!visible.length) return <DropdownMenuItem disabled>Empty folder</DropdownMenuItem>;
  return visible.map((n) =>
    n.is_dir ? (
      <DropdownMenuSub key={n.path}>
        <DropdownMenuSubTrigger className={cn(current.startsWith(`${n.path}/`) && "font-medium")}>
          <EntryIcon node={n} />
          <span className="truncate">{n.name}</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-96 max-w-72 overflow-y-auto">
          <Entries nodes={n.children} current={current} />
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    ) : (
      <DropdownMenuItem key={n.path} className={cn(n.path === current && "bg-accent/60 font-medium")} onClick={() => open(n.path)}>
        <EntryIcon node={n} />
        <span className="truncate">{isMarkdown(n.name) ? n.name.replace(/\.mdx?$/i, "") : n.name}</span>
      </DropdownMenuItem>
    ),
  );
}

interface FolderCrumb {
  label: string;
  /** Folder path ("" = vault root). */
  dir: string;
  entries: TreeNode[];
  root?: boolean;
}

function foldersOf(path: string, tree: TreeNode[], rootLabel: string | null): FolderCrumb[] {
  const crumbs: FolderCrumb[] = rootLabel ? [{ label: rootLabel, dir: "", entries: tree, root: true }] : [];
  const parts = path.split("/").slice(0, -1);
  let level = tree;
  parts.forEach((part, i) => {
    level = level.find((n) => n.is_dir && n.name === part)?.children ?? [];
    crumbs.push({ label: part, dir: parts.slice(0, i + 1).join("/"), entries: level });
  });
  return crumbs;
}

const crumbClass =
  "flex h-5 min-w-0 shrink-0 items-center gap-1 rounded px-1 whitespace-nowrap hover:bg-muted hover:text-foreground data-popup-open:bg-muted data-popup-open:text-foreground";

/**
 * A folder: its name opens the folder's index.md; the chevron after it lists the folder's
 * contents (VS Code style). Without an index.md the name opens that list as well.
 */
function FolderCrumbView({ crumb, current }: { crumb: FolderCrumb; current: string }) {
  const [open, setOpen] = useState(false);
  const index = useApp((s) => findDir(s.tree, crumb.dir)?.some((n) => !n.is_dir && n.name === "index.md") ?? false);
  return (
    <>
      <button
        className={cn(crumbClass, open && "bg-muted text-foreground")}
        title={index ? `Open ${crumb.dir ? `${crumb.dir}/` : ""}index.md` : "No index.md in this folder"}
        onClick={() => (index ? void openFolder(crumb.dir, { pin: true }).catch((e) => toast.error(String(e))) : setOpen(true))}
      >
        {!crumb.root && <Folder className="size-3 opacity-70" />}
        <span className="max-w-48 truncate">{crumb.label}</span>
      </button>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger
          aria-label={`Contents of ${crumb.label}`}
          render={<button className={cn(crumbClass, "px-0.5")} />}
        >
          <ChevronRight className="size-3 opacity-60" />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="max-h-96 w-auto max-w-72 min-w-44">
          <Entries nodes={crumb.entries} current={current} />
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

/** Vault › folder › … › note above the editor. */
export function Breadcrumbs({ path }: { path: string }) {
  const tree = useApp((s) => s.tree);
  // In a workspace the first path segment already names the vault.
  const rootLabel = useApp((s) => (isWorkspace(s) || !s.root ? null : s.root.split(/[\\/]/).filter(Boolean).pop() || s.root));
  const folders = foldersOf(path, tree, rootLabel);
  const name = basename(path);

  return (
    <nav
      aria-label="Breadcrumb"
      className="flex h-7 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border/60 px-3 text-xs text-muted-foreground [scrollbar-width:none]"
    >
      {folders.map((c) => (
        <FolderCrumbView key={c.dir} crumb={c} current={path} />
      ))}
      <span aria-current="page" className="flex min-w-0 shrink-0 items-center gap-1 px-1 whitespace-nowrap text-foreground">
        <FileText className="size-3 opacity-70" />
        <span className="max-w-64 truncate">{isMarkdown(name) ? name.replace(/\.mdx?$/i, "") : name}</span>
      </span>
    </nav>
  );
}
