import { useEffect, useMemo, useRef, useState } from "react";
import { FileText, Hash, Search, X } from "lucide-react";
import { toast } from "sonner";
import { useApp } from "@/lib/store";
import { useVault, vaultFiles } from "@/lib/vault";
import { searchVault, tagCounts, type SearchHit, type SearchResult } from "@/lib/links";
import { cn } from "@/lib/utils";

const MAX_FILES = 200;

/** Text and tags of all notes, reloaded when the vault cache changes. */
function useVaultTexts() {
  const root = useApp((s) => s.root);
  const tree = useApp((s) => s.tree);
  const version = useVault((s) => s.version);
  const [files, setFiles] = useState<Map<string, string> | null>(null);
  useEffect(() => {
    if (!root) return;
    let cancelled = false;
    void vaultFiles(root, useApp.getState().tree, useApp.getState().docs).then((f) => !cancelled && setFiles(f));
    return () => {
      cancelled = true;
    };
  }, [root, tree, version]);
  return files;
}

function Snippet({ hit }: { hit: SearchHit }) {
  // Show the match with some context, trimmed on the left for long lines.
  const start = Math.max(0, hit.from - 30);
  const text = hit.text;
  return (
    <span className="truncate">
      {start > 0 && "…"}
      {text.slice(start, hit.from).trimStart()}
      <mark className="rounded-sm bg-amber-200/70 text-foreground dark:bg-amber-500/40">{text.slice(hit.from, hit.to)}</mark>
      {text.slice(hit.to, hit.to + 120)}
    </span>
  );
}

function ResultGroup({ r }: { r: SearchResult }) {
  const [open, setOpen] = useState(true);
  const go = (line?: number) => {
    const st = useApp.getState();
    void (line ? st.revealLine(r.path, line) : st.openFile(r.path)).catch((e) => toast.error(String(e)));
  };
  return (
    <div className="mb-1">
      <button
        className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[13px] hover:bg-muted"
        onClick={() => (r.hits.length ? setOpen(!open) : go())}
        onDoubleClick={() => go()}
        title={r.path}
      >
        <FileText className="size-3.5 shrink-0 opacity-70" />
        <span className="truncate font-medium">{r.title}</span>
        <span className="truncate text-[11px] text-muted-foreground">{r.path}</span>
        {r.hits.length > 0 && <span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 text-[10px] text-muted-foreground">{r.hits.length}</span>}
      </button>
      {open &&
        r.hits.map((h) => (
          <button
            key={h.line}
            className="flex w-full items-baseline gap-2 rounded-md py-0.5 pr-2 pl-6 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => go(h.line)}
          >
            <span className="w-6 shrink-0 text-right text-[10px] tabular-nums opacity-60">{h.line}</span>
            <Snippet hit={h} />
          </button>
        ))}
    </div>
  );
}

export function SearchPanel() {
  const query = useApp((s) => s.searchQuery);
  const seq = useApp((s) => s.searchSeq);
  const set = useApp((s) => s.set);
  const files = useVaultTexts();
  const input = useRef<HTMLInputElement>(null);
  const [debounced, setDebounced] = useState(query);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [seq]);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 120);
    return () => clearTimeout(t);
  }, [query]);

  const results = useMemo(() => (files ? searchVault(files, debounced) : []), [files, debounced]);
  const tags = useMemo(() => (files ? tagCounts(files) : []), [files]);
  const hits = results.reduce((n, r) => n + r.hits.length, 0);

  return (
    <div className="flex h-full flex-col">
      <div className="p-1.5">
        <div className="flex items-center gap-1.5 rounded-md border bg-background px-2 focus-within:ring-2 focus-within:ring-ring/40">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={input}
            className="h-7 min-w-0 flex-1 bg-transparent text-sm outline-none"
            placeholder="Search notes, or #tag"
            value={query}
            onChange={(e) => set({ searchQuery: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Escape") set({ searchQuery: "" });
              if (e.key === "Enter" && results[0]) {
                const r = results[0];
                void (r.hits[0] ? useApp.getState().revealLine(r.path, r.hits[0].line) : useApp.getState().openFile(r.path));
              }
            }}
          />
          {query && (
            <button aria-label="Clear search" onClick={() => set({ searchQuery: "" })}>
              <X className="size-3.5 text-muted-foreground hover:text-foreground" />
            </button>
          )}
        </div>
        {debounced.trim() && files && (
          <div className="px-1 pt-1.5 text-[11px] text-muted-foreground">
            {results.length === 0
              ? "No results"
              : hits
                ? `${hits} match${hits === 1 ? "" : "es"} in ${results.length} note${results.length === 1 ? "" : "s"}`
                : `${results.length} note${results.length === 1 ? "" : "s"}`}
          </div>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-2">
        {!files && <div className="p-2 text-xs text-muted-foreground">Loading notes…</div>}
        {files && !debounced.trim() && (
          <div className="space-y-2 p-1">
            <div className="text-xs font-semibold text-muted-foreground uppercase">Tags</div>
            {tags.length === 0 ? (
              <p className="text-xs text-muted-foreground">No tags yet. Add them in the Properties panel.</p>
            ) : (
              <div className="flex flex-wrap gap-1">
                {tags.map(({ tag, count }) => (
                  <button
                    key={tag}
                    className={cn("inline-flex items-center gap-0.5 rounded-md bg-secondary px-1.5 py-0.5 text-xs hover:bg-secondary/70")}
                    onClick={() => set({ searchQuery: `#${tag}` })}
                  >
                    <Hash className="size-3 opacity-60" />
                    {tag}
                    <span className="ml-0.5 text-[10px] text-muted-foreground">{count}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {results.slice(0, MAX_FILES).map((r) => (
          <ResultGroup key={r.path} r={r} />
        ))}
        {results.length > MAX_FILES && <div className="p-2 text-xs text-muted-foreground">{results.length - MAX_FILES} more notes not shown</div>}
      </div>
    </div>
  );
}
