import { useEffect, useMemo, useState } from "react";
import { FileText, Link2, ListTree } from "lucide-react";
import { toast } from "sonner";
import { useApp } from "@/lib/store";
import { useVault, vaultFiles } from "@/lib/vault";
import { backlinks, headings, type Backlink } from "@/lib/links";
import { conceptMeta, isMarkdown } from "@/lib/okf";

function useBacklinks(path: string | null): { list: Backlink[]; titles: Map<string, string> } | null {
  const root = useApp((s) => s.root);
  const tree = useApp((s) => s.tree);
  const version = useVault((s) => s.version);
  const [state, setState] = useState<{ list: Backlink[]; titles: Map<string, string> } | null>(null);
  useEffect(() => {
    if (!root || !path) return setState(null);
    let cancelled = false;
    void vaultFiles(root, useApp.getState().tree, useApp.getState().docs).then((files) => {
      if (cancelled) return;
      const list = backlinks(files, path);
      const titles = new Map([...new Set(list.map((b) => b.path))].map((p) => [p, conceptMeta(p, files.get(p) ?? "").title]));
      setState({ list, titles });
    });
    return () => {
      cancelled = true;
    };
  }, [root, tree, version, path]);
  return state;
}

function Section({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-1">
      <div className="flex items-center gap-1.5 px-1 text-xs font-semibold text-muted-foreground uppercase [&_svg]:size-3.5">
        {icon}
        {title}
      </div>
      {children}
    </section>
  );
}

export function OutlinePanel() {
  const path = useApp((s) => s.openPath);
  const content = useApp((s) => s.content);
  const outline = useMemo(() => (path && isMarkdown(path) ? headings(content) : []), [path, content]);
  const links = useBacklinks(path);
  if (!path) return <p className="p-4 text-sm text-muted-foreground">Open a note to see its outline and backlinks.</p>;
  const minLevel = Math.min(...outline.map((h) => h.level));
  const go = (p: string, line: number) => void useApp.getState().revealLine(p, line).catch((e) => toast.error(String(e)));
  const byNote = new Map<string, Backlink[]>();
  for (const b of links?.list ?? []) byNote.set(b.path, [...(byNote.get(b.path) ?? []), b]);

  return (
    <div className="space-y-5 p-3">
      <Section icon={<ListTree />} title="Outline">
        {outline.length === 0 ? (
          <p className="px-1 text-xs text-muted-foreground">No headings.</p>
        ) : (
          <div>
            {outline.map((h) => (
              <button
                key={h.line}
                className="block w-full truncate rounded-md py-0.5 pr-2 text-left text-[13px] hover:bg-muted"
                style={{ paddingLeft: 4 + (h.level - minLevel) * 12 }}
                onClick={() => go(path, h.line)}
                title={h.text}
              >
                {h.text}
              </button>
            ))}
          </div>
        )}
      </Section>
      <Section icon={<Link2 />} title={`Linked from${byNote.size ? ` (${byNote.size})` : ""}`}>
        {!links ? (
          <p className="px-1 text-xs text-muted-foreground">Loading…</p>
        ) : byNote.size === 0 ? (
          <p className="px-1 text-xs text-muted-foreground">No other note links here.</p>
        ) : (
          [...byNote].map(([p, list]) => (
            <div key={p} className="mb-1">
              <button
                className="flex w-full items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-[13px] font-medium hover:bg-muted"
                onClick={() => go(p, list[0].line)}
                title={p}
              >
                <FileText className="size-3.5 shrink-0 opacity-70" />
                <span className="truncate">{links.titles.get(p)}</span>
              </button>
              {list.map((b) => (
                <button
                  key={b.line}
                  className="block w-full truncate rounded-md py-0.5 pr-2 pl-6 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                  onClick={() => go(p, b.line)}
                  title={b.text}
                >
                  {b.text}
                </button>
              ))}
            </div>
          ))
        )}
      </Section>
    </div>
  );
}
