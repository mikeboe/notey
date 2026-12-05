import { useState } from "react";
import { create } from "zustand";
import { toast } from "sonner";
import { AppWindow, FolderOpen, FolderGit2, SquareStack } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useApp } from "@/lib/store";
import { openWindow, pickFolder } from "@/lib/backend";

type Target = "this" | "new";

const useSwitcher = create<{ open: boolean; target: Target }>(() => ({ open: false, target: "this" }));

/** Asks for a vault (recent or any folder) and whether to open it in this window or a new one. */
export function openVaultSwitcher(target?: Target) {
  useSwitcher.setState((s) => ({ open: true, target: target ?? s.target }));
}

/** Opens `path` in this window or a new one (a window that already shows it is focused instead). */
async function openIn(target: Target, path: string) {
  if (target === "new") await openWindow([path]);
  else await useApp.getState().openVault(path);
}

export function VaultSwitcher() {
  const { open, target } = useSwitcher();
  const root = useApp((s) => s.root);
  const recent = useApp((s) => s.recent);
  const [busy, setBusy] = useState(false);
  const close = () => useSwitcher.setState({ open: false });

  const choose = async (path: string | null) => {
    if (!path) return;
    if (target === "this" && path === root) return close();
    setBusy(true);
    try {
      close();
      await openIn(target, path);
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const option = (t: Target, Icon: typeof AppWindow, label: string) => (
    <button
      role="radio"
      aria-checked={target === t}
      className={cn(
        "flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&_svg]:size-3.5",
        target === t && "bg-background text-foreground shadow-xs",
      )}
      onClick={() => useSwitcher.setState({ target: t })}
    >
      <Icon />
      {label}
    </button>
  );

  return (
    <Dialog open={open} onOpenChange={(o) => useSwitcher.setState({ open: o })}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Switch vault</DialogTitle>
          <DialogDescription>Pick a vault and where to open it.</DialogDescription>
        </DialogHeader>
        <div role="radiogroup" aria-label="Open in" className="flex gap-1 rounded-lg bg-muted p-1">
          {option("this", AppWindow, "This window")}
          {option("new", SquareStack, "New window")}
        </div>
        {recent.length > 0 && (
          <div className="-mx-1 max-h-72 space-y-0.5 overflow-y-auto">
            <div className="px-1 pb-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">Recent</div>
            {recent.map((r) => {
              const current = r === root;
              return (
                <button
                  key={r}
                  disabled={busy}
                  className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-50"
                  onClick={() => void choose(r)}
                >
                  <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{r.split("/").pop()}</span>
                    <span className="block truncate font-mono text-[11px] text-muted-foreground">{r}</span>
                  </span>
                  {current && <span className="shrink-0 text-[11px] text-muted-foreground">this window</span>}
                </button>
              );
            })}
          </div>
        )}
        <Button variant="outline" disabled={busy} onClick={() => void pickFolder().then(choose)}>
          <FolderOpen /> Open folder…
        </Button>
      </DialogContent>
    </Dialog>
  );
}
