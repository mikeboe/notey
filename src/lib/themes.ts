/**
 * Colour themes. A theme is a set of CSS custom properties (the tokens below) applied to
 * <html>; every colour in the app — UI, editor, preview, terminal — reads them. The
 * defaults live in index.css (`:root` = Light, `.dark` = Dark); other themes override
 * any subset, and the `.dark` class follows the theme type so `dark:` variants still work.
 *
 * VS Code themes (`*.json` with `colors` / `tokenColors`) can be imported and are mapped
 * onto the same tokens.
 */

export type ThemeType = "light" | "dark";

export interface ThemeDef {
  id: string;
  name: string;
  type: ThemeType;
  /** Token (CSS custom property without `--`) → CSS colour. */
  colors: Record<string, string>;
  imported?: boolean;
}

/** Every token a theme may set. */
export const TOKENS = [
  // shadcn/ui
  "background", "foreground", "card", "card-foreground", "popover", "popover-foreground",
  "primary", "primary-foreground", "secondary", "secondary-foreground", "muted", "muted-foreground",
  "accent", "accent-foreground", "destructive", "border", "input", "ring",
  "sidebar", "sidebar-foreground", "sidebar-primary", "sidebar-primary-foreground",
  "sidebar-accent", "sidebar-accent-foreground", "sidebar-border", "sidebar-ring",
  // app semantics
  "success", "warning", "info", "link", "highlight", "selection", "line-highlight",
  "git-added", "git-modified", "git-deleted", "git-renamed", "git-conflict",
  "merge-current", "merge-incoming",
  // Markdown / code syntax
  "syntax-heading", "syntax-strong", "syntax-emphasis", "syntax-code", "syntax-quote", "syntax-url",
  "syntax-keyword", "syntax-string", "syntax-number", "syntax-property", "syntax-comment",
  // terminal
  "ansi-black", "ansi-red", "ansi-green", "ansi-yellow", "ansi-blue", "ansi-magenta", "ansi-cyan", "ansi-white",
  "ansi-bright-black", "ansi-bright-red", "ansi-bright-green", "ansi-bright-yellow",
  "ansi-bright-blue", "ansi-bright-magenta", "ansi-bright-cyan", "ansi-bright-white",
] as const;

const ansi = (c: string[]) =>
  Object.fromEntries(
    ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"].flatMap((n, i) => [
      [`ansi-${n}`, c[i]],
      [`ansi-bright-${n}`, c[i + 8]],
    ]),
  );

export const BUILTIN_THEMES: ThemeDef[] = [
  { id: "light", name: "Light", type: "light", colors: {} },
  { id: "dark", name: "Dark", type: "dark", colors: {} },
  {
    // After Sarah Drasner's Night Owl for VS Code.
    id: "night-owl",
    name: "Night Owl",
    type: "dark",
    colors: {
      background: "#011627", foreground: "#d6deeb", card: "#011627", "card-foreground": "#d6deeb",
      popover: "#0b2942", "popover-foreground": "#d6deeb",
      primary: "#7e57c2", "primary-foreground": "#ffffff", secondary: "#0b2942", "secondary-foreground": "#d6deeb",
      muted: "#0b2942", "muted-foreground": "#5f7e97", accent: "#1d3b53", "accent-foreground": "#ffffff",
      destructive: "#ef5350", border: "#122d42", input: "#1d3b53", ring: "#7e57c2",
      sidebar: "#01111d", "sidebar-foreground": "#89a4bb", "sidebar-primary": "#7e57c2",
      "sidebar-primary-foreground": "#ffffff", "sidebar-accent": "#234d708c", "sidebar-accent-foreground": "#ffffff",
      "sidebar-border": "#122d42", "sidebar-ring": "#7e57c2",
      success: "#addb67", warning: "#ffcb8b", info: "#82aaff", link: "#82aaff", highlight: "#1085bb5d",
      selection: "#1d3b53", "line-highlight": "#0b2942",
      "git-added": "#c5e478", "git-modified": "#a2bffc", "git-deleted": "#ef5350", "git-renamed": "#82aaff",
      "git-conflict": "#ffeb95", "merge-current": "#82aaff", "merge-incoming": "#c792ea",
      "syntax-heading": "#82aaff", "syntax-strong": "#c5e478", "syntax-emphasis": "#c792ea", "syntax-code": "#80cbc4",
      "syntax-quote": "#697098", "syntax-url": "#ff869a", "syntax-keyword": "#c792ea", "syntax-string": "#ecc48d",
      "syntax-number": "#f78c6c", "syntax-property": "#7fdbca", "syntax-comment": "#637777",
      ...ansi([
        "#011627", "#ef5350", "#22da6e", "#addb67", "#82aaff", "#c792ea", "#21c7a8", "#ffffff",
        "#575656", "#ef5350", "#22da6e", "#ffeb95", "#82aaff", "#c792ea", "#7fdbca", "#ffffff",
      ]),
    },
  },
  {
    // Night Owl's light sibling.
    id: "light-owl",
    name: "Light Owl",
    type: "light",
    colors: {
      background: "#fbfbfb", foreground: "#403f53", card: "#fbfbfb", "card-foreground": "#403f53",
      popover: "#ffffff", "popover-foreground": "#403f53",
      primary: "#2aa298", "primary-foreground": "#ffffff", secondary: "#f0f0f0", "secondary-foreground": "#403f53",
      muted: "#f0f0f0", "muted-foreground": "#7a8181", accent: "#e0e7ea", "accent-foreground": "#403f53",
      destructive: "#de3d3b", border: "#d9d9d9", input: "#d9d9d9", ring: "#2aa298",
      sidebar: "#f0f0f0", "sidebar-foreground": "#403f53", "sidebar-primary": "#2aa298",
      "sidebar-primary-foreground": "#ffffff", "sidebar-accent": "#d3e8f8", "sidebar-accent-foreground": "#403f53",
      "sidebar-border": "#d9d9d9", "sidebar-ring": "#2aa298",
      success: "#08916a", warning: "#c08000", info: "#4876d6", link: "#4876d6", highlight: "#e0af0255",
      selection: "#e0e0e0", "line-highlight": "#f0f0f0",
      "git-added": "#08916a", "git-modified": "#4876d6", "git-deleted": "#de3d3b", "git-renamed": "#994cc3",
      "git-conflict": "#c08000", "merge-current": "#4876d6", "merge-incoming": "#994cc3",
      "syntax-heading": "#4876d6", "syntax-strong": "#4876d6", "syntax-emphasis": "#994cc3", "syntax-code": "#0c969b",
      "syntax-quote": "#7a8181", "syntax-url": "#994cc3", "syntax-keyword": "#994cc3", "syntax-string": "#c96765",
      "syntax-number": "#aa0982", "syntax-property": "#0c969b", "syntax-comment": "#989fb1",
      ...ansi([
        "#403f53", "#de3d3b", "#08916a", "#e0af02", "#288ed7", "#d6438a", "#2aa298", "#f0f0f0",
        "#403f53", "#de3d3b", "#08916a", "#daaa01", "#288ed7", "#d6438a", "#2aa298", "#f0f0f0",
      ]),
    },
  },
];

// ---------------------------------------------------------------- VS Code import

/** Parses JSON with comments and trailing commas (VS Code theme files are JSONC). */
export function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

interface TokenRule {
  scope?: string | string[];
  settings?: { foreground?: string };
}

/** Foreground of the most specific `tokenColors` rule matching one of `scopes` (tried in order). */
function scopeColor(rules: TokenRule[], scopes: string[]): string | undefined {
  for (const want of scopes) {
    let best: { len: number; color: string } | undefined;
    for (const r of rules) {
      const color = r.settings?.foreground;
      if (!color || !r.scope) continue;
      const selectors = (Array.isArray(r.scope) ? r.scope : r.scope.split(",")).map((s) => s.trim());
      for (const sel of selectors) {
        // Only plain scopes; descendant selectors ("meta.x string") are too specific to map.
        if (sel.includes(" ")) continue;
        if ((want === sel || want.startsWith(sel + ".")) && sel.length > (best?.len ?? -1)) best = { len: sel.length, color };
      }
    }
    if (best) return best.color;
  }
  return undefined;
}

const VSCODE_COLORS: Record<string, string[]> = {
  background: ["editor.background"],
  foreground: ["editor.foreground", "foreground"],
  card: ["editor.background"],
  "card-foreground": ["editor.foreground", "foreground"],
  popover: ["editorWidget.background", "quickInput.background", "dropdown.background", "editor.background"],
  "popover-foreground": ["editorWidget.foreground", "quickInput.foreground", "foreground", "editor.foreground"],
  primary: ["button.background", "focusBorder"],
  "primary-foreground": ["button.foreground"],
  secondary: ["button.secondaryBackground", "input.background"],
  "secondary-foreground": ["button.secondaryForeground", "foreground"],
  muted: ["input.background", "editorWidget.background"],
  "muted-foreground": ["descriptionForeground", "editorLineNumber.foreground", "tab.inactiveForeground"],
  accent: ["list.hoverBackground", "list.inactiveSelectionBackground", "list.activeSelectionBackground"],
  "accent-foreground": ["list.hoverForeground", "list.activeSelectionForeground", "foreground"],
  destructive: ["errorForeground", "editorError.foreground"],
  border: ["panel.border", "editorGroup.border", "sideBar.border", "contrastBorder", "editorWidget.border"],
  input: ["input.border", "dropdown.border", "panel.border", "contrastBorder"],
  ring: ["focusBorder"],
  sidebar: ["sideBar.background", "activityBar.background", "editor.background"],
  "sidebar-foreground": ["sideBar.foreground", "foreground"],
  "sidebar-primary": ["button.background", "focusBorder"],
  "sidebar-primary-foreground": ["button.foreground"],
  "sidebar-accent": ["list.activeSelectionBackground", "list.hoverBackground"],
  "sidebar-accent-foreground": ["list.activeSelectionForeground", "foreground"],
  "sidebar-border": ["sideBar.border", "panel.border", "contrastBorder"],
  "sidebar-ring": ["focusBorder"],
  success: ["gitDecoration.addedResourceForeground", "terminal.ansiGreen"],
  warning: ["editorWarning.foreground", "list.warningForeground", "terminal.ansiYellow"],
  info: ["editorInfo.foreground", "terminal.ansiBlue"],
  link: ["textLink.foreground"],
  highlight: ["editor.findMatchHighlightBackground", "editor.findMatchBackground"],
  selection: ["editor.selectionBackground"],
  "line-highlight": ["editor.lineHighlightBackground"],
  "git-added": ["gitDecoration.addedResourceForeground", "gitDecoration.untrackedResourceForeground"],
  "git-modified": ["gitDecoration.modifiedResourceForeground"],
  "git-deleted": ["gitDecoration.deletedResourceForeground"],
  "git-renamed": ["gitDecoration.renamedResourceForeground", "editorInfo.foreground"],
  "git-conflict": ["gitDecoration.conflictingResourceForeground"],
  "merge-current": ["terminal.ansiBlue"],
  "merge-incoming": ["terminal.ansiMagenta"],
  ...Object.fromEntries(
    ["Black", "Red", "Green", "Yellow", "Blue", "Magenta", "Cyan", "White"].flatMap((n) => [
      [`ansi-${n.toLowerCase()}`, [`terminal.ansi${n}`]],
      [`ansi-bright-${n.toLowerCase()}`, [`terminal.ansiBright${n}`]],
    ]),
  ),
};

const VSCODE_SCOPES: Record<string, string[]> = {
  "syntax-heading": ["markup.heading.markdown", "markup.heading", "entity.name.section.markdown"],
  "syntax-strong": ["markup.bold.markdown", "markup.bold"],
  "syntax-emphasis": ["markup.italic.markdown", "markup.italic"],
  "syntax-code": ["markup.inline.raw.string.markdown", "markup.inline.raw", "markup.raw"],
  "syntax-quote": ["markup.quote.markdown", "markup.quote"],
  "syntax-url": ["markup.underline.link.markdown", "markup.underline.link", "string.other.link"],
  "syntax-keyword": ["keyword", "storage.type", "storage"],
  "syntax-string": ["string.quoted", "string"],
  "syntax-number": ["constant.numeric", "constant.language", "constant"],
  "syntax-property": ["support.type.property-name", "meta.object-literal.key", "variable.other.property", "entity.name.tag.yaml"],
  "syntax-comment": ["comment"],
};

/** Maps a VS Code colour theme onto our tokens. Missing keys fall back to the Light/Dark defaults. */
export function vscodeToTheme(json: unknown, fallbackName = "Imported theme"): ThemeDef {
  if (!json || typeof json !== "object") throw new Error("Not a VS Code theme (expected a JSON object)");
  const t = json as { name?: string; type?: string; colors?: Record<string, string>; tokenColors?: TokenRule[] | string };
  const vc = t.colors ?? {};
  const rules = Array.isArray(t.tokenColors) ? t.tokenColors : [];
  if (!Object.keys(vc).length && !rules.length) throw new Error("Not a VS Code theme (no colors or tokenColors)");
  const colors: Record<string, string> = {};
  for (const [token, keys] of Object.entries(VSCODE_COLORS)) {
    const v = keys.map((k) => vc[k]).find(Boolean);
    if (v) colors[token] = v;
  }
  for (const [token, scopes] of Object.entries(VSCODE_SCOPES)) {
    const v = scopeColor(rules, scopes);
    if (v) colors[token] = v;
  }
  colors.link ??= colors["syntax-url"] ?? colors.primary;
  const type: ThemeType = t.type === "light" || t.type === "hc-light" ? "light" : t.type ? "dark" : guessType(colors.background);
  const name = t.name?.trim() || fallbackName;
  return { id: `vscode:${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, name, type, colors, imported: true };
}

/** Light or dark from a hex background (themes without `type`). */
function guessType(bg: string | undefined): ThemeType {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(bg ?? "");
  if (!m) return "dark";
  const [r, g, b] = m.slice(1).map((h) => parseInt(h, 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 140 ? "light" : "dark";
}

// ---------------------------------------------------------------- runtime

/** "system" follows the OS between the preferred light and dark theme. */
export interface ThemePrefs {
  theme: string;
  light: string;
  dark: string;
}

const KEY = { theme: "notey.theme", light: "notey.theme.light", dark: "notey.theme.dark", imported: "notey.themes" };

export function loadPrefs(): ThemePrefs {
  return {
    theme: localStorage.getItem(KEY.theme) ?? "system",
    light: localStorage.getItem(KEY.light) ?? "light",
    dark: localStorage.getItem(KEY.dark) ?? "dark",
  };
}

export function importedThemes(): ThemeDef[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY.imported) ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export const allThemes = () => [...BUILTIN_THEMES, ...importedThemes()];

const listeners = new Set<() => void>();
let version = 0;
export const subscribeThemes = (f: () => void) => (listeners.add(f), () => void listeners.delete(f));
export const themesVersion = () => version;

function changed() {
  version++;
  applyTheme();
  for (const f of listeners) f();
}

export function savePrefs(p: Partial<ThemePrefs>) {
  for (const [k, v] of Object.entries(p)) localStorage.setItem(KEY[k as keyof ThemePrefs], v);
  changed();
}

/** Adds (or replaces, by id) an imported theme and selects it. */
export function addImportedTheme(t: ThemeDef) {
  localStorage.setItem(KEY.imported, JSON.stringify([...importedThemes().filter((x) => x.id !== t.id), t]));
  savePrefs({ theme: t.id });
}

export function removeImportedTheme(id: string) {
  localStorage.setItem(KEY.imported, JSON.stringify(importedThemes().filter((x) => x.id !== id)));
  const p = loadPrefs();
  savePrefs({
    theme: p.theme === id ? "system" : p.theme,
    light: p.light === id ? "light" : p.light,
    dark: p.dark === id ? "dark" : p.dark,
  });
}

const prefersDark = () => window.matchMedia("(prefers-color-scheme: dark)").matches;

/** The theme currently in effect. */
export function activeTheme(p = loadPrefs()): ThemeDef {
  const id = p.theme === "system" ? (prefersDark() ? p.dark : p.light) : p.theme;
  const themes = allThemes();
  return themes.find((t) => t.id === id) ?? themes.find((t) => t.id === (prefersDark() ? "dark" : "light"))!;
}

let applied: string[] = [];

export function applyTheme() {
  const t = activeTheme();
  const root = document.documentElement;
  for (const k of applied) root.style.removeProperty(`--${k}`);
  applied = Object.keys(t.colors).filter((k) => (TOKENS as readonly string[]).includes(k));
  for (const k of applied) root.style.setProperty(`--${k}`, t.colors[k]);
  root.classList.toggle("dark", t.type === "dark");
  root.style.colorScheme = t.type;
  root.dataset.theme = t.id;
}

/** Applies the theme and keeps it in sync with the OS appearance and other windows. */
export function initTheme() {
  applyTheme();
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", changed);
  window.addEventListener("storage", (e) => {
    if (e.key?.startsWith("notey.theme")) changed();
  });
}
