import { Settings2, BookOpen, CheckCircle2, FolderTree, ListChecks, PackagePlus, ScrollText, AlertCircle, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Kbd } from "@/components/Kbd";
import { useApp } from "@/lib/store";
import { dirname, joinPath, type LogKind } from "@/lib/okf";
import { askText } from "@/components/PromptDialog";

export async function addLogFlow() {
  const text = await askText({ title: "Add log entry", description: "Appended to /log.md under today's date." });
  if (!text) return;
  const m = /^(Creation|Update|Deletion|Rename|Deprecation|Note):\s*(.+)$/i.exec(text);
  await useApp.getState().addLog((m ? m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() : "Note") as LogKind, null, m ? m[2] : text);
  toast.success("Logged");
}

export function OkfPanel() {
  const openPath = useApp((s) => s.openPath);
  const issues = useApp((s) => s.issues);
  const st = useApp.getState;
  const dir = openPath ? dirname(openPath) : "";

  const act = (fn: () => Promise<unknown>, msg?: string) => async () => {
    try {
      await fn();
      if (msg) toast.success(msg);
      await st().refreshGit();
    } catch (e) {
      toast.error(String(e));
    }
  };

  return (
    <div className="space-y-4 p-4 text-sm">
      <div className="space-y-1.5">
        <div className="text-xs font-semibold text-muted-foreground uppercase">Bundle commands</div>
        <Cmd icon={<PackagePlus />} label="Initialize bundle" hint="root index.md + log.md" onClick={act(() => st().initBundle())} />
        <Cmd
          icon={<BookOpen />}
          label={`Rebuild /${joinPath(dir, "index.md")}`}
          keys={["⌘", "⇧", "I"]}
          onClick={act(() => st().rebuildIndex(dir), "Index updated")}
        />
        <Cmd icon={<FolderTree />} label="Rebuild all indexes" onClick={act(() => st().rebuildAllIndexes())} />
        <Cmd icon={<ScrollText />} label="Add log entry…" keys={["⌘", "⇧", "L"]} onClick={act(addLogFlow)} />
        <Cmd icon={<ListChecks />} label="Validate bundle" keys={["⌘", "⇧", "V"]} onClick={act(() => st().validate())} />
      </div>
      <Button variant="link" size="sm" className="h-auto px-0 text-xs" onClick={() => st().set({ settingsOpen: true, settingsTab: "bundle" })}>
        <Settings2 className="size-3.5" /> Automation settings…
      </Button>
      {issues && (
        <>
          <Separator />
          <div className="space-y-1.5">
            <div className="text-xs font-semibold text-muted-foreground uppercase">
              Validation · {issues.filter((i) => i.severity === "error").length} errors, {issues.filter((i) => i.severity === "warning").length} warnings
            </div>
            {issues.length === 0 && (
              <div className="flex items-center gap-1.5 text-emerald-600">
                <CheckCircle2 className="size-4" /> Bundle is valid
              </div>
            )}
            {issues.map((i, k) => (
              <button
                key={k}
                className="flex w-full items-start gap-1.5 rounded-md p-1 text-left text-xs hover:bg-muted"
                onClick={() => void st().openFile(i.path).catch(() => toast.info(`${i.path} does not exist yet`))}
              >
                {i.severity === "error" ? (
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-red-600" />
                ) : (
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-600" />
                )}
                <span className="min-w-0">
                  <span className="block truncate font-medium">{i.path}</span>
                  <span className="text-muted-foreground">{i.message}</span>
                </span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function Cmd({ icon, label, hint, keys, onClick }: { icon: React.ReactNode; label: string; hint?: string; keys?: string[]; onClick(): void }) {
  return (
    <Button variant="ghost" size="sm" className="w-full justify-start font-normal" onClick={onClick}>
      {icon}
      <span className="truncate">{label}</span>
      {hint && <span className="truncate text-xs text-muted-foreground">{hint}</span>}
      {keys && <Kbd keys={keys} className="ml-auto" />}
    </Button>
  );
}
