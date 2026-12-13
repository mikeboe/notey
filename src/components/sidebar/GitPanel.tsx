import { useEffect, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  GitBranch,
  GitMerge,
  Minus,
  Plus,
  RefreshCw,
  Undo2,
  AlertTriangle,
  Check,
  History,
  ChevronRight,
  FolderGit2,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { fs, gitApi } from "@/lib/backend";
import { statusLabel, type FileStatus } from "@/lib/gitparse";
import { useApp, type Vault } from "@/lib/store";
import { askText, confirmAction } from "@/components/PromptDialog";

function IconBtn({
  label,
  onClick,
  children,
  disabled,
}: {
  label: string;
  onClick(): void;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button variant="ghost" size="icon-xs" aria-label={label} onClick={onClick} disabled={disabled} />}>
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

async function run<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    toast.error(`${label} failed`, {
      description: String(e instanceof Error ? e.message : e),
    });
  } finally {
    await useApp
      .getState()
      .refreshGit()
      .catch(() => undefined);
  }
}

/**
 * Source control. One vault: its repository fills the panel. A workspace of several vaults:
 * one collapsible section per repository (VS Code multi-repo style), each with its own branch,
 * sync buttons, commit box and changes.
 */
export function GitPanel() {
  const vaults = useApp((s) => s.vaults);
  const refreshGit = useApp((s) => s.refreshGit);
  if (vaults.length === 1) return <RepoPanel vault={vaults[0]} />;
  return (
    <div className="flex h-full flex-col text-sm">
      <div className="min-h-0 flex-1 overflow-auto">
        {vaults.map((v) => (
          <RepoGroup key={v.root} vault={v} />
        ))}
      </div>
      <button className="border-t px-3 py-1 text-left text-[11px] text-muted-foreground hover:bg-muted" onClick={() => void refreshGit()}>
        Refresh status
      </button>
    </div>
  );
}

/** A repository section of a workspace: header with name, branch and change count, then its panel. */
function RepoGroup({ vault }: { vault: Vault }) {
  const changes = vault.status?.files.length ?? 0;
  // Repositories with changes start open.
  const [open, setOpen] = useState<boolean | null>(null);
  const expanded = open ?? (changes > 0 || !vault.isRepo || vault.merging);
  return (
    <div className="border-b last:border-b-0">
      <button
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left hover:bg-muted"
        onClick={() => setOpen(!expanded)}
        aria-expanded={expanded}
        title={vault.root}
      >
        <ChevronRight className={cn("size-3.5 shrink-0 opacity-60 transition-transform", expanded && "rotate-90")} />
        <FolderGit2 className="size-3.5 shrink-0 opacity-70" />
        <span className="truncate text-[11px] font-semibold tracking-wide uppercase">{vault.name}</span>
        {vault.isRepo ? (
          <span className="flex min-w-0 items-center gap-0.5 truncate text-[11px] text-muted-foreground">
            <GitBranch className="size-3 shrink-0" />
            {vault.status?.branch.branch ?? "detached"}
          </span>
        ) : (
          <span className="text-[11px] text-muted-foreground">no git</span>
        )}
        {vault.merging && <span className="text-[10px] font-medium text-amber-600">MERGING</span>}
        {changes > 0 && (
          <span className="ml-auto rounded-full bg-muted px-1.5 text-[10px] font-medium text-muted-foreground tabular-nums">{changes}</span>
        )}
      </button>
      {expanded && <RepoPanel vault={vault} embedded />}
    </div>
  );
}

function RepoPanel({ vault, embedded }: { vault: Vault; embedded?: boolean }) {
  const { root, isRepo, status, merging, prefix } = vault;
  const refreshGit = useApp((s) => s.refreshGit);
  const showDiff = useApp((s) => s.showDiff);
  const openFile = useApp((s) => s.openFile);
  /** Window path of a repository path (git paths are relative to the vault folder). */
  const wp = (p: string) => prefix + p;
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [branches, setBranches] = useState<{ name: string; current: boolean; remote: boolean }[]>([]);

  useEffect(() => {
    if (isRepo) void gitApi.branches(root).then(setBranches);
  }, [root, isRepo, status?.branch.branch]);

  if (!isRepo)
    return (
      <div className="space-y-3 p-4 text-sm text-muted-foreground">
        <p>{embedded ? `${vault.name} is` : "This vault is"} not a git repository yet.</p>
        <Button size="sm" onClick={() => void run("git init", () => gitApi.init(root))}>
          Initialize repository
        </Button>
      </div>
    );

  const files = status?.files ?? [];
  const conflicts = files.filter((f) => f.conflicted);
  const staged = files.filter((f) => !f.conflicted && !f.untracked && f.index !== " " && f.index !== "?");
  const unstaged = files.filter((f) => !f.conflicted && (f.untracked || f.worktree !== " "));
  const b = status?.branch;

  const withBusy = async (k: string, fn: () => Promise<unknown>) => {
    setBusy(k);
    await run(k, fn);
    setBusy(null);
    await useApp.getState().refreshTree();
    await useApp.getState().reloadOpenFile();
  };

  const openDiff = async (f: FileStatus, side: "staged" | "unstaged") => {
    const head = f.untracked ? "" : await gitApi.show(root, "HEAD", f.from ?? f.path);
    const index = await gitApi.show(root, "", f.path); // ":path" = index version
    const work = (await fs.readOrNull(root, f.path)) ?? "";
    if (side === "staged")
      showDiff({
        path: wp(f.path),
        left: { label: "HEAD", text: head },
        right: { label: "Staged", text: index },
      });
    else
      showDiff({
        path: wp(f.path),
        left: {
          label: f.index !== " " && !f.untracked ? "Staged" : "HEAD",
          text: f.index !== " " && !f.untracked ? index : head,
        },
        right: { label: "Working copy", text: work },
      });
  };

  const commit = async () => {
    if (!message.trim()) return toast.error("Write a commit message first");
    await useApp.getState().saveAll();
    if (!staged.length) {
      if (!unstaged.length) return toast.info("Nothing to commit");
      await gitApi.stage(root, ["."]); // commit everything when nothing was staged explicitly
    }
    const ok = await run("Commit", () => gitApi.commit(root, message.trim()));
    if (ok !== undefined) {
      setMessage("");
      toast.success("Committed");
    }
  };

  const pull = () =>
    withBusy("Pull", async () => {
      const out = await gitApi.pull(root);
      if (out.code !== 0) {
        if (/CONFLICT/.test(out.stdout + out.stderr)) toast.warning("Pull produced merge conflicts — resolve them below.");
        else throw new Error(out.stderr || out.stdout);
      } else
        toast.success("Pulled", {
          description: out.stdout.trim().split("\n").pop(),
        });
    });

  const merge = async (branch: string) =>
    withBusy("Merge", async () => {
      const out = await gitApi.merge(root, branch);
      if (out.code !== 0) {
        if (/CONFLICT/.test(out.stdout)) toast.warning(`Merging ${branch} produced conflicts — resolve them below.`);
        else throw new Error(out.stderr || out.stdout);
      } else toast.success(`Merged ${branch}`);
    });

  return (
    <div className={cn("flex flex-col text-sm", !embedded && "h-full")}>
      <div className={cn("flex items-center gap-1 px-2 py-1.5", !embedded && "border-b")}>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="sm" className="min-w-0 justify-start gap-1.5" />}>
            <GitBranch className="size-3.5" />
            <span className="truncate">{b?.branch ?? "detached"}</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-60">
            {/* Base UI requires group labels inside a Menu.Group. */}
            <DropdownMenuGroup>
              <DropdownMenuLabel>Switch branch</DropdownMenuLabel>
              {branches
                .filter((x) => !x.remote)
                .map((x) => (
                  <DropdownMenuItem
                    key={x.name}
                    disabled={x.current}
                    onClick={() => void withBusy("Checkout", () => gitApi.checkout(root, x.name))}
                  >
                    {x.current && <Check className="size-3.5" />} {x.name}
                  </DropdownMenuItem>
                ))}
              <DropdownMenuItem
                onClick={async () => {
                  const name = await askText({
                    title: "New branch",
                    description: "Created from the current HEAD and checked out.",
                  });
                  if (name) await withBusy("Create branch", () => gitApi.createBranch(root, name));
                }}
              >
                <Plus className="size-3.5" /> New branch…
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Merge into {b?.branch}</DropdownMenuLabel>
              {branches
                .filter((x) => !x.current)
                .map((x) => (
                  <DropdownMenuItem key={`m-${x.name}`} onClick={() => void merge(x.name)}>
                    <GitMerge className="size-3.5" /> {x.name}
                  </DropdownMenuItem>
                ))}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="ml-auto flex items-center">
          {b?.upstream && (
            <span className="mr-1 text-[11px] text-muted-foreground tabular-nums">
              {b.behind > 0 && `↓${b.behind} `}
              {b.ahead > 0 && `↑${b.ahead}`}
            </span>
          )}
          <IconBtn label="Fetch" disabled={!!busy} onClick={() => void withBusy("Fetch", () => gitApi.fetch(root))}>
            <RefreshCw className={cn(busy === "Fetch" && "animate-spin")} />
          </IconBtn>
          <IconBtn label="Pull" disabled={!!busy} onClick={() => void pull()}>
            <ArrowDown />
          </IconBtn>
          <IconBtn
            label="Push"
            disabled={!!busy}
            onClick={() =>
              void withBusy("Push", async () => {
                await gitApi.push(root);
                toast.success("Pushed");
              })
            }
          >
            <ArrowUp />
          </IconBtn>
          <IconBtn
            label="Repository history"
            onClick={() => useApp.getState().openRepoHistory(vault.name || undefined)}
          >
            <History />
          </IconBtn>
        </div>
      </div>

      {merging && (
        <div className="m-2 space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-2 text-xs">
          <div className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="size-3.5" /> Merge in progress
          </div>
          <p className="text-muted-foreground">
            {conflicts.length
              ? `${conflicts.length} file(s) with conflicts. Resolve each, then commit.`
              : "All conflicts resolved. Commit to finish the merge."}
          </p>
          <Button
            size="xs"
            variant="outline"
            onClick={async () => {
              if (
                await confirmAction({
                  title: "Abort merge?",
                  description: "Restores the state before the merge.",
                  destructive: true,
                  okLabel: "Abort merge",
                })
              )
                await withBusy("Abort merge", () => gitApi.abortMerge(root));
            }}
          >
            Abort merge
          </Button>
        </div>
      )}

      <div className={cn("space-y-2 p-2", !embedded && "border-b")}>
        <Textarea
          rows={2}
          placeholder={`${merging && !conflicts.length ? "Merge commit message" : "Commit message"}${embedded ? ` (${vault.name})` : ""}`}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void commit();
          }}
        />
        <Button size="sm" className="w-full" disabled={conflicts.length > 0} onClick={() => void commit()}>
          <Check /> Commit{!staged.length && unstaged.length ? " all" : ""}
        </Button>
      </div>

      <div className={cn("p-1", !embedded && "min-h-0 flex-1 overflow-auto")}>
        {conflicts.length > 0 && (
          <Section title="Merge conflicts" count={conflicts.length}>
            {conflicts.map((f) => (
              <Row key={f.path} f={f} onClick={() => void openFile(wp(f.path), "conflict")} />
            ))}
          </Section>
        )}
        {staged.length > 0 && (
          <Section
            title="Staged"
            count={staged.length}
            action={
              <IconBtn
                label="Unstage all"
                onClick={() =>
                  void run("Unstage", () =>
                    gitApi.unstage(
                      root,
                      staged.map((f) => f.path),
                    ),
                  )
                }
              >
                <Minus />
              </IconBtn>
            }
          >
            {staged.map((f) => (
              <Row key={f.path} f={f} onClick={() => void openDiff(f, "staged")}>
                <IconBtn label="Unstage" onClick={() => void run("Unstage", () => gitApi.unstage(root, [f.path]))}>
                  <Minus />
                </IconBtn>
              </Row>
            ))}
          </Section>
        )}
        <Section
          title="Changes"
          count={unstaged.length}
          action={
            unstaged.length > 0 && (
              <IconBtn
                label="Stage all"
                onClick={() =>
                  void run("Stage", () =>
                    gitApi.stage(
                      root,
                      unstaged.map((f) => f.path),
                    ),
                  )
                }
              >
                <Plus />
              </IconBtn>
            )
          }
        >
          {unstaged.map((f) => (
            <Row key={f.path} f={f} onClick={() => void openDiff(f, "unstaged")}>
              <IconBtn
                label="Discard changes"
                onClick={async () => {
                  if (
                    await confirmAction({
                      title: `Discard changes to ${f.path}?`,
                      description: "This cannot be undone.",
                      destructive: true,
                      okLabel: "Discard",
                    })
                  )
                    await withBusy("Discard", () => gitApi.discard(root, f.path, f.untracked));
                }}
              >
                <Undo2 />
              </IconBtn>
              <IconBtn label="Stage" onClick={() => void run("Stage", () => gitApi.stage(root, [f.path]))}>
                <Plus />
              </IconBtn>
            </Row>
          ))}
          {!unstaged.length && <div className="px-2 py-1 text-xs text-muted-foreground">No changes</div>}
        </Section>
      </div>
      {!embedded && (
        <button className="border-t px-3 py-1 text-left text-[11px] text-muted-foreground hover:bg-muted" onClick={() => void refreshGit()}>
          Refresh status
        </button>
      )}
    </div>
  );
}

function Section({
  title,
  count,
  action,
  children,
}: {
  title: string;
  count: number;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="mb-2">
      <div className="flex items-center px-2 py-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
        {title} <span className="ml-1 font-normal">{count}</span>
        <span className="ml-auto">{action}</span>
      </div>
      {children}
    </div>
  );
}

function Row({ f, onClick, children }: { f: FileStatus; onClick(): void; children?: React.ReactNode }) {
  const label = statusLabel(f);
  const name = f.path.slice(f.path.lastIndexOf("/") + 1);
  const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
  return (
    <div className="group flex items-center gap-1 rounded-md px-2 py-0.5 hover:bg-muted">
      <button
        className="flex min-w-0 flex-1 items-baseline gap-1.5 text-left text-[13px]"
        onClick={onClick}
        title={f.from ? `${f.from} → ${f.path}` : f.path}
      >
        <span className="truncate">{name}</span>
        <span className="truncate text-[11px] text-muted-foreground">{dir}</span>
      </button>
      <span className="flex opacity-0 group-hover:opacity-100">{children}</span>
      <span
        className={cn(
          "w-3 text-center text-[11px] font-semibold",
          label === "M" && "text-git-modified",
          (label === "A" || label === "U") && "text-git-added",
          (label === "D" || label === "C") && "text-git-deleted",
          label === "R" && "text-git-renamed",
        )}
      >
        {label}
      </span>
    </div>
  );
}
