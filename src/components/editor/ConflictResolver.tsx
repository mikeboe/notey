import { useEffect, useMemo, useState } from "react";
import { Check, FileWarning } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { gitApi } from "@/lib/backend";
import { parseConflicts, resolveSegments, type Choice } from "@/lib/conflict";
import { useApp, vaultAt } from "@/lib/store";
import { DiffViewer } from "./DiffViewer";

const CHOICES: { key: Exclude<Choice, object>; label: string }[] = [
  { key: "ours", label: "Keep mine" },
  { key: "theirs", label: "Take theirs" },
  { key: "both", label: "Both (mine first)" },
  { key: "theirs-ours", label: "Both (theirs first)" },
];

/**
 * Hunk-by-hunk conflict resolution: each conflict shows "mine" and "theirs"
 * side by side with one-click choices or a manual edit; the result is previewed
 * and written + staged on "Mark resolved".
 */
export function ConflictResolver({ path }: { path: string }) {
  // Git runs in the note's vault, on the path inside it.
  const root = useApp((s) => vaultAt(s, path)?.vault.root ?? s.root!);
  const rel = useApp((s) => vaultAt(s, path)?.rel ?? path);
  const content = useApp((s) => s.docs[path]?.content ?? "");
  const segs = useMemo(() => parseConflicts(content), [content]);
  const [choices, setChoices] = useState<Map<number, Choice>>(new Map());
  const [showFull, setShowFull] = useState(false);
  const [versions, setVersions] = useState<{ ours: string; theirs: string } | null>(null);

  useEffect(() => setChoices(new Map()), [path]);
  useEffect(() => {
    void Promise.all([gitApi.stageVersion(root, 2, rel), gitApi.stageVersion(root, 3, rel)]).then(([ours, theirs]) =>
      setVersions(ours || theirs ? { ours, theirs } : null),
    );
  }, [root, rel]);

  const conflictIdx = segs.flatMap((s, i) => (s.kind === "conflict" ? [i] : []));
  const resolvedCount = conflictIdx.filter((i) => choices.has(i)).length;
  const done = resolvedCount === conflictIdx.length;

  const set = (i: number, c: Choice) => setChoices(new Map(choices).set(i, c));

  const apply = async () => {
    const text = conflictIdx.length ? resolveSegments(segs, choices) : content;
    useApp.getState().setDocContent(path, text);
    await useApp.getState().saveDoc(path);
    try {
      await gitApi.stage(root, [rel]);
      toast.success(`${path} marked as resolved`);
    } catch (e) {
      toast.error(String(e));
    }
    await useApp.getState().refreshGit();
    await useApp.getState().openFile(path, "edit");
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b px-4 py-2 text-sm">
        <FileWarning className="size-4 text-destructive" />
        <span className="font-medium">Resolve conflicts</span>
        <span className="text-muted-foreground">
          {resolvedCount}/{conflictIdx.length} resolved
        </span>
        <div className="ml-auto flex gap-2">
          {versions && (
            <Button size="sm" variant="ghost" onClick={() => setShowFull(!showFull)}>
              {showFull ? "Hide" : "Compare"} full versions
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => void useApp.getState().openFile(path, "edit")}>
            Edit manually
          </Button>
          <Button size="sm" disabled={!done} onClick={() => void apply()}>
            <Check /> Mark resolved
          </Button>
        </div>
      </div>
      {showFull && versions && (
        <div className="h-72 shrink-0 border-b">
          <div className="flex text-[11px] text-muted-foreground">
            <div className="flex-1 px-3">Mine (HEAD)</div>
            <div className="flex-1 px-3">Theirs (incoming)</div>
          </div>
          <div className="h-[calc(100%-18px)]">
            <DiffViewer left={versions.ours} right={versions.theirs} mode="split" />
          </div>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto px-4 py-3 font-mono text-[13px]">
        {conflictIdx.length === 0 && (
          <div className="font-sans text-sm text-muted-foreground">
            No conflict markers left in this file. Mark it resolved to stage it.
          </div>
        )}
        {segs.map((s, i) =>
          s.kind === "text" ? (
            <pre key={i} className="whitespace-pre-wrap text-muted-foreground">
              {s.text}
            </pre>
          ) : (
            <div key={i} className={cn("my-2 rounded-lg border-2 font-sans", choices.has(i) ? "border-success/50" : "border-destructive/50")}>
              <div className="grid grid-cols-2 divide-x">
                <Side title={`Mine · ${s.oursLabel || "HEAD"}`} text={s.ours} active={choices.get(i) === "ours"} tone="current" />
                <Side title={`Theirs · ${s.theirsLabel || "incoming"}`} text={s.theirs} active={choices.get(i) === "theirs"} tone="incoming" />
              </div>
              <div className="flex flex-wrap items-center gap-1 border-t bg-muted/30 p-1.5">
                {CHOICES.map((c) => (
                  <Button key={c.key} size="xs" variant={choices.get(i) === c.key ? "default" : "outline"} onClick={() => set(i, c.key)}>
                    {c.label}
                  </Button>
                ))}
                {s.base !== null && (
                  <Button size="xs" variant={choices.get(i) === "base" ? "default" : "outline"} onClick={() => set(i, "base")}>
                    Original
                  </Button>
                )}
                <Button
                  size="xs"
                  variant={typeof choices.get(i) === "object" ? "default" : "ghost"}
                  onClick={() => set(i, { custom: s.ours + s.theirs })}
                >
                  Custom…
                </Button>
              </div>
              {typeof choices.get(i) === "object" && (
                <Textarea
                  className="rounded-none border-0 border-t font-mono text-[13px]"
                  rows={6}
                  value={(choices.get(i) as { custom: string }).custom}
                  onChange={(e) => set(i, { custom: e.target.value })}
                />
              )}
            </div>
          ),
        )}
      </div>
    </div>
  );
}

function Side({ title, text, active, tone }: { title: string; text: string; active: boolean; tone: "current" | "incoming" }) {
  return (
    <div className={cn("min-w-0", active && (tone === "current" ? "bg-merge-current/10" : "bg-merge-incoming/10"))}>
      <div className={cn("px-2 py-1 text-[11px] font-semibold", tone === "current" ? "text-merge-current" : "text-merge-incoming")}>
        {title}
      </div>
      <pre className="overflow-auto px-2 pb-2 font-mono text-[13px] whitespace-pre-wrap">{text || <span className="text-muted-foreground italic">(empty)</span>}</pre>
    </div>
  );
}
