/**
 * Integrated terminal below the editor (⌃`): login shells in vault folders, one tab each.
 * Sessions live in Rust (src-tauri/src/term.rs); xterm.js renders them. Every session's
 * xterm stays mounted so scrollback survives tab switches.
 */
import { useEffect, useRef } from "react";
import { create } from "zustand";
import { Plus, SquareTerminal, X } from "lucide-react";
import { toast } from "sonner";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { term } from "@/lib/backend";
import { useApp } from "@/lib/store";
import { basename, dirname } from "@/lib/okf";

interface Session {
  /** Local key; `id` is the Rust session id once the shell runs. */
  key: number;
  id: number | null;
  dir: string;
}

interface TermStore {
  sessions: Session[];
  active: number | null;
}

const useTerms = create<TermStore>(() => ({ sessions: [], active: null }));
let nextKey = 1;

/** Folder of the current note ("" = vault root). */
export function currentFolder(): string {
  const p = useApp.getState().openPath;
  return p ? dirname(p) : "";
}

/** Opens a new terminal in `dir` and shows the panel. */
export function openTerminal(dir = currentFolder()) {
  if (!term.available) return void toast.info("The terminal needs the desktop app");
  const key = nextKey++;
  useTerms.setState((s) => ({ sessions: [...s.sessions, { key, id: null, dir }], active: key }));
  useApp.getState().set({ terminalOpen: true });
}

/** ⌃`: shows the panel (opening a first terminal) or hides it. */
export function toggleTerminal() {
  const app = useApp.getState();
  if (app.terminalOpen) return app.set({ terminalOpen: false });
  if (!useTerms.getState().sessions.length) return openTerminal();
  app.set({ terminalOpen: true });
}

function closeSession(key: number) {
  const s = useTerms.getState().sessions.find((x) => x.key === key);
  if (s?.id != null) void term.close(s.id);
  removeSession(key);
}

function removeSession(key: number) {
  useTerms.setState((st) => {
    const sessions = st.sessions.filter((x) => x.key !== key);
    return { sessions, active: st.active === key ? (sessions[sessions.length - 1]?.key ?? null) : st.active };
  });
  if (!useTerms.getState().sessions.length) useApp.getState().set({ terminalOpen: false });
}

/** A theme colour as rgb(), which xterm can parse (the CSS tokens are oklch). */
function cssColor(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!v) return fallback;
  const c = document.createElement("canvas");
  c.width = c.height = 1;
  const ctx = c.getContext("2d");
  if (!ctx) return fallback;
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  return a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(2)})`;
}

const ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

/** xterm colours from the theme tokens; ANSI colours only when the theme defines them. */
function xtermTheme() {
  const dark = document.documentElement.classList.contains("dark");
  const fg = cssColor("--foreground", dark ? "#e5e5e5" : "#1f1f1f");
  const theme: Record<string, string> = {
    background: cssColor("--background", dark ? "#1e1e1e" : "#ffffff"),
    foreground: fg,
    cursor: fg,
    selectionBackground: cssColor("--selection", dark ? "rgba(120, 140, 255, 0.35)" : "rgba(60, 90, 220, 0.2)"),
  };
  const style = document.documentElement.style;
  for (const n of ANSI) {
    if (style.getPropertyValue(`--ansi-${n}`)) theme[n] = cssColor(`--ansi-${n}`, "");
    if (style.getPropertyValue(`--ansi-bright-${n}`)) theme[`bright${cap(n)}`] = cssColor(`--ansi-bright-${n}`, "");
  }
  return theme;
}

// Output arrives as global events; route them to the xterm of each session.
const writers = new Map<number, (data: string) => void>();
void term.onData((id, data) => writers.get(id)?.(data));
void term.onExit((id) => {
  const s = useTerms.getState().sessions.find((x) => x.id === id);
  if (s) removeSession(s.key);
});

/** Fits xterm to its box; skipped while hidden or collapsed (that would shrink the shell to 2 rows). */
function safeFit(host: HTMLElement | null, fit: FitAddon) {
  if (!host?.offsetParent || host.clientHeight < 40) return;
  try {
    fit.fit();
  } catch {
    /* renderer not ready yet; the next resize fits */
  }
}

function TermView({ session, visible }: { session: Session; visible: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const xterm = useRef<{ t: Terminal; fit: FitAddon } | null>(null);

  useEffect(() => {
    const root = useApp.getState().root;
    if (!host.current || !root) return;
    const t = new Terminal({
      // Nerd Fonts as fallbacks for prompt icons (powerlevel10k, starship …).
      fontFamily: 'ui-monospace, "SF Mono", Menlo, "MesloLGS NF", "MesloLGS Nerd Font", "JetBrainsMono Nerd Font", "Hack Nerd Font", "FiraCode Nerd Font", "Symbols Nerd Font", monospace',
      fontSize: 12.5,
      lineHeight: 1.2,
      cursorBlink: true,
      allowProposedApi: false,
      macOptionIsMeta: true,
      scrollback: 5000,
      theme: xtermTheme(),
    });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(host.current);
    xterm.current = { t, fit };
    requestAnimationFrame(() => safeFit(host.current, fit));
    let id: number | null = null;
    let disposed = false;
    t.onData((d) => id != null && void term.write(id, d));
    t.onResize(({ cols, rows }) => id != null && void term.resize(id, cols, rows));
    void term
      .open(root, session.dir, t.cols, t.rows)
      .then((sid) => {
        if (disposed) return void term.close(sid);
        id = sid;
        writers.set(sid, (d) => t.write(d));
        useTerms.setState((st) => ({ sessions: st.sessions.map((x) => (x.key === session.key ? { ...x, id: sid } : x)) }));
        t.focus();
      })
      .catch((e) => {
        toast.error(`Could not start the terminal: ${String(e)}`);
        removeSession(session.key);
      });
    // Follow theme switches: they change the class (light / dark) and the inline token values.
    const themeObserver = new MutationObserver(() => (t.options.theme = xtermTheme()));
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
    const resize = new ResizeObserver(() => {
      safeFit(host.current, fit);
    });
    resize.observe(host.current);
    return () => {
      disposed = true;
      themeObserver.disconnect();
      resize.disconnect();
      if (id != null) writers.delete(id);
      // xterm schedules a viewport sync on open; disposing synchronously (StrictMode remount) makes it throw.
      setTimeout(() => t.dispose(), 50);
      xterm.current = null;
    };
  }, [session.key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!visible || !xterm.current) return;
    safeFit(host.current, xterm.current.fit);
    xterm.current.t.focus();
  }, [visible]);

  return <div ref={host} className={cn("h-full w-full px-3 pt-2", !visible && "hidden")} />;
}

export function TerminalPanel() {
  const { sessions, active } = useTerms();
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-stretch border-b bg-muted/30 text-xs">
        <div className="flex min-w-0 flex-1 overflow-x-auto [scrollbar-width:none]">
          {sessions.map((s) => (
            <div
              key={s.key}
              role="tab"
              aria-selected={s.key === active}
              title={`/${s.dir}`}
              className={cn(
                "group/tt flex max-w-48 shrink-0 cursor-pointer items-center gap-1.5 border-r border-border/60 pr-1 pl-2.5 select-none",
                s.key === active ? "bg-background text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
              onClick={() => useTerms.setState({ active: s.key })}
            >
              <SquareTerminal className="size-3.5 shrink-0 opacity-70" />
              <span className="truncate">{s.dir ? basename(s.dir) : "vault"}</span>
              <button
                aria-label="Kill terminal"
                title="Kill terminal"
                className={cn("flex size-5 items-center justify-center rounded hover:bg-muted", s.key !== active && "opacity-0 group-hover/tt:opacity-100")}
                onClick={(e) => {
                  e.stopPropagation();
                  closeSession(s.key);
                }}
              >
                <X className="size-3" />
              </button>
            </div>
          ))}
        </div>
        <div className="flex shrink-0 items-center gap-0.5 px-1">
          <Button variant="ghost" size="icon-xs" aria-label="New terminal" title="New terminal in the current note's folder" onClick={() => openTerminal()}>
            <Plus />
          </Button>
          <Button variant="ghost" size="icon-xs" aria-label="Hide terminal" title="Hide terminal (⌃`)" onClick={() => useApp.getState().set({ terminalOpen: false })}>
            <X />
          </Button>
        </div>
      </div>
      <div className="relative min-h-0 flex-1 bg-background">
        {sessions.map((s) => (
          <TermView key={s.key} session={s} visible={s.key === active} />
        ))}
      </div>
    </div>
  );
}
