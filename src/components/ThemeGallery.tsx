import { useEffect, useState, useSyncExternalStore } from "react";
import { Check, ChevronDown, ChevronRight, Download, Loader2, Search } from "lucide-react";
import { toast } from "sonner";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { addImportedTheme, importedThemes, subscribeThemes, themesVersion } from "@/lib/themes";
import { extensionThemes, fetchGalleryTheme, galleryThemeId, searchColorThemes, type ColorThemeExtension, type GalleryExtension, type GalleryTheme } from "@/lib/themeGallery";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const key = (x: GalleryExtension) => `${x.namespace}.${x.name}`;
const compact = new Intl.NumberFormat(undefined, { notation: "compact" });

/** Search Open VSX for colour themes and install them; installed themes join the imported ones. */
export function ThemeGallery() {
  useSyncExternalStore(subscribeThemes, themesVersion);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ColorThemeExtension[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [themes, setThemes] = useState<Record<string, GalleryTheme[] | "loading" | { error: string }>>({});
  const [installing, setInstalling] = useState<string | null>(null);
  const installedIds = new Set(importedThemes().map((t) => t.id));

  useEffect(() => {
    let live = true;
    setLoading(true);
    const timer = setTimeout(() => {
      searchColorThemes(query)
        .then((r) => {
          if (!live) return;
          setResults(r);
          setError(null);
          // The theme lists came with the search: expanding a result needs no further request.
          setThemes((s) => ({ ...s, ...Object.fromEntries(r.flatMap((x) => (x.themes ? [[key(x), x.themes]] : []))) }));
        })
        .catch((e) => live && setError(errText(e)))
        .finally(() => live && setLoading(false));
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query]);

  const toggle = (x: GalleryExtension) => {
    const k = key(x);
    setOpen((o) => (o === k ? null : k));
    if (themes[k] && !(typeof themes[k] === "object" && "error" in themes[k])) return;
    setThemes((s) => ({ ...s, [k]: "loading" }));
    extensionThemes(x)
      .then((list) => setThemes((s) => ({ ...s, [k]: list })))
      .catch((e) => setThemes((s) => ({ ...s, [k]: { error: errText(e) } })));
  };

  const install = async (x: GalleryExtension, t: GalleryTheme) => {
    const id = `${key(x)}:${t.path}`;
    setInstalling(id);
    try {
      const def = await fetchGalleryTheme(x, t);
      addImportedTheme(def);
      toast.success(`Installed “${def.name}”`);
    } catch (e) {
      toast.error(`${t.label}: ${errText(e)}`);
    } finally {
      setInstalling(null);
    }
  };

  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search Open VSX themes, e.g. Catppuccin"
          className="pl-8"
          aria-label="Search Open VSX themes"
        />
        {loading && <Loader2 className="absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 animate-spin text-muted-foreground" />}
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
      {results && (
        <div className="max-h-72 overflow-y-auto rounded-md border">
          {results.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">No themes found.</p>}
          {results.map((x) => {
            const k = key(x);
            const expanded = open === k;
            const list = themes[k];
            return (
              <div key={k} className="border-b last:border-b-0">
                <button
                  type="button"
                  onClick={() => toggle(x)}
                  aria-expanded={expanded}
                  className="flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left hover:bg-accent"
                >
                  {expanded ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
                  {x.icon ? <img src={x.icon} alt="" className="size-6 shrink-0 rounded object-contain" loading="lazy" /> : <div className="size-6 shrink-0 rounded bg-muted" />}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm">{x.displayName}</span>
                    <span className="block truncate text-xs text-muted-foreground">{x.description || k}</span>
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{compact.format(x.downloads)} ↓</span>
                </button>
                {expanded && (
                  <div className="space-y-0.5 bg-muted/40 px-2.5 py-1.5 pl-10">
                    {list === "loading" && <p className="text-xs text-muted-foreground">Loading…</p>}
                    {list && typeof list === "object" && "error" in list && <p className="text-xs text-destructive">{list.error}</p>}
                    {Array.isArray(list) && list.length === 0 && <p className="text-xs text-muted-foreground">This extension has no colour themes.</p>}
                    {Array.isArray(list) &&
                      list.map((t) => {
                        const id = `${k}:${t.path}`;
                        const busy = installing === id;
                        const installed = installedIds.has(galleryThemeId(x, t));
                        return (
                          <div key={t.path} className="flex items-center gap-2 text-sm">
                            <span className="flex-1 truncate">{t.label}</span>
                            <span className="text-xs text-muted-foreground">{/^(vs|hc-light)$/.test(t.uiTheme) ? "light" : "dark"}</span>
                            <Button size="xs" variant={installed ? "ghost" : "outline"} disabled={busy} onClick={() => void install(x, t)} className={cn(installed && "text-muted-foreground")}>
                              {busy ? <Loader2 className="animate-spin" /> : installed ? <Check /> : <Download />}
                              {installed ? "Reinstall" : "Install"}
                            </Button>
                          </div>
                        );
                      })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
