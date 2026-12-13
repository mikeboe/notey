import { useEffect, useMemo, useState } from "react";
import { stringify } from "yaml";
import { BadgeCheck, Plus, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { splitFrontmatter, updateFrontmatter, type FrontmatterData } from "@/lib/frontmatter";
import { OKF_STATUS, OKF_TYPES, RESERVED, allMarkdown, basename } from "@/lib/okf";
import { fs, gitRaw } from "@/lib/backend";
import { repoOf, useApp } from "@/lib/store";
import { KNOWN_KEYS, asList, fromLocalInput, nowIso, pickSource, toLocalInput, trustTier, type Actor, type Source } from "./okfFields";
import { SourceResourceInput } from "./SourceResourceInput";

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label className="text-xs text-muted-foreground">
        {label}
        {hint && <span className="ml-1 font-normal opacity-70">{hint}</span>}
      </Label>
      {children}
    </div>
  );
}

/** Collects `type` values already used in the vault for the type suggestions. */
function useVaultTypes(): string[] {
  const root = useApp((s) => s.root);
  const tree = useApp((s) => s.tree);
  const [types, setTypes] = useState<string[]>([]);
  useEffect(() => {
    if (!root) return;
    let cancelled = false;
    const paths = allMarkdown(tree).filter((p) => !RESERVED.has(basename(p))).slice(0, 500);
    void Promise.all(paths.map((p) => fs.readOrNull(root, p))).then((texts) => {
      if (cancelled) return;
      const found = new Set<string>();
      for (const t of texts) {
        const ty = t ? splitFrontmatter(t).data.type : undefined;
        if (typeof ty === "string" && ty.trim()) found.add(ty.trim());
      }
      setTypes([...found]);
    });
    return () => {
      cancelled = true;
    };
  }, [root, tree]);
  return useMemo(() => [...new Set([...types, ...OKF_TYPES])].sort((a, b) => a.localeCompare(b)), [types]);
}

function TagInput({ tags, onChange }: { tags: string[]; onChange(t: string[]): void }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const parts = draft
      .split(",")
      .map((t) => t.trim().replace(/^#/, ""))
      .filter(Boolean);
    if (parts.length) onChange([...new Set([...tags, ...parts])]);
    setDraft("");
  };
  return (
    <div className="flex min-h-8 flex-wrap items-center gap-1 rounded-lg border px-1.5 py-1">
      {tags.map((t) => (
        <span key={t} className="inline-flex items-center gap-0.5 rounded-md bg-secondary px-1.5 py-0.5 text-xs">
          <button className="hover:underline" title={`Show notes tagged ${t}`} onClick={() => useApp.getState().searchFor(`#${t}`)}>
            {t}
          </button>
          <button aria-label={`Remove tag ${t}`} onClick={() => onChange(tags.filter((x) => x !== t))}>
            <X className="size-3 opacity-60 hover:opacity-100" />
          </button>
        </span>
      ))}
      <input
        className="min-w-16 flex-1 bg-transparent text-sm outline-none"
        placeholder={tags.length ? "" : "add tag…"}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            add();
          } else if (e.key === "Backspace" && !draft && tags.length) onChange(tags.slice(0, -1));
        }}
        onBlur={add}
      />
    </div>
  );
}

export function PropertiesPanel() {
  const root = useApp((s) => s.root);
  const path = useApp((s) => s.openPath);
  const content = useApp((s) => s.content);
  const setContent = useApp((s) => s.setContent);
  const types = useVaultTypes();

  if (!path) return <Empty text="Open a note to edit its properties." />;
  const name = basename(path);
  if (name === "index.md" || name === "log.md")
    return (
      <Empty
        text={`${name} is a reserved OKF file and carries no concept frontmatter${name === "index.md" ? " (the bundle root only declares okf_version)" : ""}.`}
      />
    );

  const { data, error } = splitFrontmatter(content);
  if (error)
    return <Empty text={`The frontmatter is not valid YAML, so the form is disabled. Fix it in the editor: ${error}`} />;

  const patch = (p: FrontmatterData) => {
    try {
      setContent(updateFrontmatter(content, p));
    } catch (e) {
      toast.error(String(e));
    }
  };
  const s = (k: string) => (data[k] == null ? "" : String(data[k]));
  const tags = asList<unknown>(data.tags).map(String);
  const verified = asList<Actor>(data.verified);
  const sources = asList<Source>(data.sources);
  const generated = (data.generated && typeof data.generated === "object" ? data.generated : {}) as Actor;
  const custom = Object.entries(data).filter(([k]) => !KNOWN_KEYS.has(k));
  const tier = trustTier(data.verified);

  const markVerified = async () => {
    const email = root && path ? (await gitRaw(repoOf(path).root, ["config", "user.email"])).stdout.trim() : "";
    const by = `human:${email || "me"}`;
    patch({ verified: [...verified, { by, at: nowIso() }] });
  };

  return (
    <div className="space-y-4 p-4 text-sm">
      {!s("type") && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-200">
          OKF requires a <code>type</code>. Pick one below.
        </div>
      )}
      <Field label="Type" hint="required">
        <Input list="okf-types" value={s("type")} placeholder="Concept" onChange={(e) => patch({ type: e.target.value })} />
        <datalist id="okf-types">
          {types.map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>
      </Field>
      <Field label="Title">
        <Input value={s("title")} onChange={(e) => patch({ title: e.target.value })} />
      </Field>
      <Field label="Description" hint="one sentence">
        <Textarea rows={2} value={s("description")} onChange={(e) => patch({ description: e.target.value })} />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Status">
          <Select value={s("status") || "stable"} onValueChange={(v) => patch({ status: v === "stable" && !data.status ? undefined : v })}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {OKF_STATUS.map((st) => (
                <SelectItem key={st} value={st}>
                  {st}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label="Stale after">
          <Input
            type="datetime-local"
            value={toLocalInput(data.stale_after)}
            onChange={(e) => patch({ stale_after: fromLocalInput(e.target.value) })}
          />
        </Field>
      </div>
      <Field label="Tags">
        <TagInput tags={tags} onChange={(t) => patch({ tags: t })} />
      </Field>
      <Field label="Resource" hint="URI this concept describes">
        <Input value={s("resource")} placeholder="https://…" onChange={(e) => patch({ resource: e.target.value })} />
      </Field>

      <Separator />
      <div className="flex items-center justify-between">
        <div className="text-xs font-medium">Trust</div>
        <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{tier}</span>
      </div>
      <Field label="Generated by" hint="actor, e.g. producer/1.0">
        <div className="grid grid-cols-2 gap-2">
          <Input
            value={generated.by ?? ""}
            placeholder="by"
            onChange={(e) => patch({ generated: e.target.value || generated.at ? { ...generated, by: e.target.value || undefined } : undefined })}
          />
          <Input
            type="datetime-local"
            value={toLocalInput(generated.at)}
            onChange={(e) => patch({ generated: { ...generated, at: fromLocalInput(e.target.value) } })}
          />
        </div>
      </Field>
      <div className="space-y-1.5">
        <Label className="text-xs text-muted-foreground">Verified</Label>
        {verified.map((v, i) => (
          <div key={i} className="flex items-center gap-1 text-xs">
            <BadgeCheck className="size-3.5 shrink-0 text-emerald-600" />
            <span className="truncate">{v.by}</span>
            <span className="ml-auto shrink-0 text-muted-foreground">{v.at ? new Date(v.at).toLocaleDateString() : ""}</span>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Remove verification"
              onClick={() => patch({ verified: verified.filter((_, j) => j !== i) })}
            >
              <X />
            </Button>
          </div>
        ))}
        <Button variant="outline" size="sm" onClick={() => void markVerified()}>
          <BadgeCheck /> Mark verified by me
        </Button>
      </div>

      <Separator />
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label className="text-xs text-muted-foreground">Sources</Label>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Add source"
            onClick={() => patch({ sources: [...sources, { id: `s${sources.length + 1}`, resource: "" }] })}
          >
            <Plus />
          </Button>
        </div>
        {sources.map((src, i) => {
          const upd = (p: Source) => patch({ sources: sources.map((x, j) => (j === i ? { ...x, ...p } : x)) });
          return (
            // Keyed per note: switching notes remounts the row, so the picker never keeps the last note's list.
            <div key={`${path}#${i}`} className="space-y-1 rounded-lg border p-2">
              <div className="flex gap-1">
                <Input className="h-7 w-16" value={src.id ?? ""} placeholder="id" onChange={(e) => upd({ id: e.target.value || undefined })} />
                <Input className="h-7" value={src.title ?? ""} placeholder="title" onChange={(e) => upd({ title: e.target.value || undefined })} />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Remove source"
                  onClick={() => patch({ sources: sources.filter((_, j) => j !== i) })}
                >
                  <Trash2 />
                </Button>
              </div>
              <SourceResourceInput
                value={src.resource ?? ""}
                onChange={(resource) => upd({ resource })}
                onPick={(note, prefix) => upd(pickSource(src, note, prefix))}
              />
              {src.id && <div className="text-[11px] text-muted-foreground">Cite in text with [^{src.id}]</div>}
            </div>
          );
        })}
      </div>

      {custom.length > 0 && (
        <>
          <Separator />
          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">Other keys (edit in source)</Label>
            <pre className="overflow-auto rounded-lg bg-muted/50 p-2 text-xs">{stringify(Object.fromEntries(custom))}</pre>
          </div>
        </>
      )}
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="p-4 text-sm text-muted-foreground">{text}</div>;
}
