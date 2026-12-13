import { useEffect, useState } from "react";
import { RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { gitApi } from "@/lib/backend";
import type { Commit } from "@/lib/gitparse";
import { repoOf, useApp, vaultAt } from "@/lib/store";
import { DiffViewer } from "./DiffViewer";
import { confirmAction } from "@/components/PromptDialog";
import { isReadOnly } from "@/lib/transcription";
import { TRANSCRIPTION_TEXT } from "@/lib/transcriptionStrings";

function relTime(iso: string) {
  const s = (Date.now() - +new Date(iso)) / 1000;
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (s < 3600) return rtf.format(-Math.round(s / 60), "minute");
  if (s < 86400) return rtf.format(-Math.round(s / 3600), "hour");
  if (s < 86400 * 30) return rtf.format(-Math.round(s / 86400), "day");
  return new Date(iso).toLocaleDateString();
}

/**
 * File history (when a note is open) or repository history (no note open):
 * pick a commit on the left and see what it changed on the right.
 */
export function HistoryView({ path, repo = "" }: { path: string | null; repo?: string }) {
  // Git works per vault: its folder and the note's path inside it.
  const vault = useApp((s) => (vaultAt(s, path ?? repo) ?? (s.vaults[0] ? { vault: s.vaults[0] } : null))?.vault);
  const root = vault?.root ?? "";
  const isRepo = !!vault?.isRepo;
  const relPath = path === null ? null : repoOf(path).rel;
  const content = useApp((s) => (path ? (s.docs[path]?.content ?? "") : ""));
  // The running transcript cannot be restored: the sidecar writes it.
  const readOnly = useApp((s) => isReadOnly(s.transcription, path));
  const [commits, setCommits] = useState<Commit[]>([]);
  const [sel, setSel] = useState<Commit | null>(null);
  const [compare, setCompare] = useState<"parent" | "current">("parent");
  const [diffMode, setDiffMode] = useState<"split" | "unified">("unified");
  const [pair, setPair] = useState<{ left: string; right: string; leftLabel: string; rightLabel: string } | null>(null);
  const [files, setFiles] = useState<{ status: string; path: string }[]>([]);
  const [selFile, setSelFile] = useState<string | null>(null);
  const filePath = path ?? selFile;

  useEffect(() => {
    setSel(null);
    setPair(null);
    setSelFile(null);
    if (!isRepo) return;
    void gitApi.log(root, relPath ?? undefined).then((c) => {
      setCommits(c);
      setSel(c[0] ?? null);
    });
  }, [root, relPath, isRepo]);

  useEffect(() => {
    if (!sel || path) return;
    void gitApi.changedFiles(root, sel.hash).then((f) => {
      setFiles(f);
      setSelFile(f.find((x) => /\.mdx?$/i.test(x.path))?.path ?? f[0]?.path ?? null);
    });
  }, [root, sel, path]);

  useEffect(() => {
    if (!sel || !filePath) return setPair(null);
    let cancelled = false;
    void (async () => {
      const at = relPath ? await gitApi.pathAt(root, sel.hash, relPath) : filePath!;
      const right = await gitApi.show(root, sel.hash, at);
      let left: string;
      let leftLabel: string;
      if (compare === "current" && path) {
        // Show what changed since that version: old version left, working copy right.
        if (!cancelled) setPair({ left: right, right: content, leftLabel: sel.short, rightLabel: "Current" });
        return;
      } else {
        left = await gitApi.show(root, `${sel.hash}^`, at);
        leftLabel = `${sel.short}^`;
      }
      if (!cancelled) setPair({ left, right, leftLabel, rightLabel: sel.short });
    })();
    return () => {
      cancelled = true;
    };
  }, [root, sel, filePath, compare, path, content]);

  if (!isRepo) return <div className="p-6 text-sm text-muted-foreground">History needs a git repository. Initialize one in the Git panel.</div>;

  const restore = async () => {
    if (!sel || !path) return;
    const ok = await confirmAction({
      title: `Restore ${path} from ${sel.short}?`,
      description: "Replaces the current content in the editor. You can review the change in the Git panel before committing.",
      okLabel: "Restore",
    });
    if (!ok) return;
    const text = await gitApi.show(root, sel.hash, await gitApi.pathAt(root, sel.hash, relPath!));
    const st = useApp.getState();
    // A session may have started while the dialog was open: the sidecar writes the file (ADR-4).
    // Silent, as no toast may appear while a session runs (D18); the button is disabled by now.
    if (isReadOnly(st.transcription, path)) return;
    st.setDocContent(path, text);
    await st.saveDoc(path);
    await st.openFile(path, "edit");
    toast.success(`Restored version ${sel.short}`);
  };

  return (
    <div className="flex h-full min-h-0">
      <div className="w-72 shrink-0 overflow-auto border-r">
        <div className="sticky top-0 border-b bg-background px-3 py-2 text-xs font-semibold text-muted-foreground">
          {path ? `History of ${path}` : `Repository history${repo ? ` of ${repo}` : ""}`} · {commits.length}
        </div>
        {commits.map((c) => (
          <button
            key={c.hash}
            onClick={() => setSel(c)}
            className={cn("block w-full border-b px-3 py-2 text-left hover:bg-muted", sel?.hash === c.hash && "bg-muted")}
          >
            <div className="truncate text-[13px] font-medium">{c.subject}</div>
            <div className="mt-0.5 flex gap-2 text-[11px] text-muted-foreground">
              <span className="font-mono">{c.short}</span>
              <span className="truncate">{c.author}</span>
              <span className="ml-auto shrink-0">{relTime(c.date)}</span>
            </div>
            {c.refs && <div className="mt-0.5 truncate text-[10px] text-sky-600">{c.refs}</div>}
          </button>
        ))}
        {!commits.length && <div className="p-3 text-xs text-muted-foreground">No commits yet.</div>}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        {sel && (
          <div className="flex flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs">
            {path ? (
              <Tabs value={compare} onValueChange={(v) => setCompare(v as typeof compare)}>
                <TabsList className="h-7">
                  <TabsTrigger value="parent" className="text-xs">Changes in commit</TabsTrigger>
                  <TabsTrigger value="current" className="text-xs">Compare with current</TabsTrigger>
                </TabsList>
              </Tabs>
            ) : (
              <div className="flex flex-wrap gap-1">
                {files.map((f) => (
                  <button
                    key={f.path}
                    onClick={() => setSelFile(f.path)}
                    className={cn("rounded-md border px-1.5 py-0.5", selFile === f.path ? "bg-muted font-medium" : "text-muted-foreground")}
                  >
                    <span className="mr-1 font-mono">{f.status}</span>
                    {f.path}
                  </button>
                ))}
              </div>
            )}
            <Tabs value={diffMode} onValueChange={(v) => setDiffMode(v as typeof diffMode)} className="ml-auto">
              <TabsList className="h-7">
                <TabsTrigger value="unified" className="text-xs">Unified</TabsTrigger>
                <TabsTrigger value="split" className="text-xs">Side by side</TabsTrigger>
              </TabsList>
            </Tabs>
            {path && (
              <span title={readOnly ? TRANSCRIPTION_TEXT.readOnlyWhileRunning : undefined}>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={readOnly}
                  aria-description={readOnly ? TRANSCRIPTION_TEXT.readOnlyWhileRunning : undefined}
                  onClick={() => void restore()}
                >
                  <RotateCcw /> Restore this version
                </Button>
              </span>
            )}
          </div>
        )}
        {pair && (
          <div className="flex border-b text-[11px] text-muted-foreground">
            <div className="flex-1 px-3 py-0.5">− {pair.leftLabel}</div>
            <div className="flex-1 px-3 py-0.5">+ {pair.rightLabel}</div>
          </div>
        )}
        <div className="min-h-0 flex-1">{pair && <DiffViewer left={pair.left} right={pair.right} mode={diffMode} />}</div>
      </div>
    </div>
  );
}
