/**
 * VS Code colour themes fetched live from the Open VSX registry (https://open-vsx.org), the
 * open marketplace VSCodium and others use. Search lists theme extensions, the extension's
 * package.json lists its themes, and each theme file is read through the registry's unpkg
 * view; all of it is served with `Access-Control-Allow-Origin: *`, so the webview fetches it
 * directly. The result goes through the same mapping as an imported `.json` (`vscodeToTheme`).
 */
import { parseJsonc, vscodeToTheme, type ThemeDef } from "./themes";

export const OPEN_VSX = "https://open-vsx.org";

export interface GalleryExtension {
  namespace: string;
  name: string;
  version: string;
  displayName: string;
  description: string;
  downloads: number;
  icon?: string;
}

/** One theme an extension contributes (`contributes.themes[]`). */
export interface GalleryTheme {
  label: string;
  /** `vs` (light), `vs-dark`, `hc-black` or `hc-light`. */
  uiTheme: string;
  /** Path inside the extension, e.g. `./themes/Night Owl-color-theme.json`. */
  path: string;
}

type Fetch = (url: string) => Promise<Response>;
type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");

async function getText(f: Fetch, url: string): Promise<string> {
  const res = await f(url);
  if (!res.ok) throw new Error(`Open VSX answered ${res.status} for ${decodeURI(new URL(url).pathname)}`);
  return res.text();
}

const enc = (s: string) => encodeURIComponent(s);

/**
 * Theme extensions matching `query`, by relevance. VS Code's built-in themes (`vscode.*`) are left
 * out: the registry does not serve their files.
 */
export async function searchThemes(query: string, f: Fetch = fetch, size = 30): Promise<GalleryExtension[]> {
  const url = `${OPEN_VSX}/api/-/search?category=Themes&size=${size}&query=${enc(query.trim())}`;
  const data: unknown = JSON.parse(await getText(f, url));
  const list = isRec(data) && Array.isArray(data.extensions) ? data.extensions : [];
  return list.filter(isRec).flatMap((e) => {
    const namespace = str(e.namespace), name = str(e.name), version = str(e.version);
    if (!namespace || !name || !version || namespace === "vscode" || e.deprecated === true) return [];
    const icon = isRec(e.files) ? str(e.files.icon) : "";
    return [{
      namespace,
      name,
      version,
      displayName: str(e.displayName) || name,
      description: str(e.description),
      downloads: typeof e.downloadCount === "number" ? e.downloadCount : 0,
      ...(icon ? { icon } : {}),
    }];
  });
}

const base = (x: GalleryExtension) => `${OPEN_VSX}/vscode/unpkg/${enc(x.namespace)}/${enc(x.name)}/${enc(x.version)}/extension`;

/** URL of a file inside the extension; `path` is relative to the extension root. */
export function fileUrl(x: GalleryExtension, path: string): string {
  const parts: string[] = [];
  for (const p of path.replace(/\\/g, "/").split("/")) {
    if (!p || p === ".") continue;
    if (p === "..") parts.pop();
    else parts.push(p);
  }
  return `${base(x)}/${parts.map(enc).join("/")}`;
}

/** The colour themes the extension contributes. */
export async function extensionThemes(x: GalleryExtension, f: Fetch = fetch): Promise<GalleryTheme[]> {
  const manifest = parseJsonc(await getText(f, fileUrl(x, "package.json")));
  const themes = isRec(manifest) && isRec(manifest.contributes) && Array.isArray(manifest.contributes.themes) ? manifest.contributes.themes : [];
  return themes.filter(isRec).flatMap((t) => {
    const path = str(t.path);
    return path ? [{ label: str(t.label) || path.replace(/^.*\//, "").replace(/\.json$/i, ""), uiTheme: str(t.uiTheme), path }] : [];
  });
}

/** A search hit together with the colour themes it contributes (listed when the manifest was readable). */
export interface ColorThemeExtension extends GalleryExtension {
  /** Undefined when the manifest could not be read: the list is fetched again on demand. */
  themes?: GalleryTheme[];
}

/**
 * `searchThemes`, keeping only extensions that contribute colour themes: the registry's Themes
 * category also holds icon and product-icon themes, which only their manifests tell apart. The
 * manifests are read in parallel; one that fails keeps its extension (benefit of the doubt).
 */
export async function searchColorThemes(query: string, f: Fetch = fetch): Promise<ColorThemeExtension[]> {
  const hits = await searchThemes(query, f);
  const lists = await Promise.all(hits.map((x) => extensionThemes(x, f).catch(() => undefined)));
  return hits.flatMap((x, i) => {
    const themes = lists[i];
    if (!themes) return [x];
    return themes.length ? [{ ...x, themes }] : [];
  });
}

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : "");

/**
 * Reads a theme file and the files it `include`s (a base theme, as VS Code does: the including
 * file's colours and token rules win). Token colours given as a `.tmTheme` path are skipped.
 */
async function readThemeFile(x: GalleryExtension, path: string, f: Fetch, depth = 0): Promise<Rec> {
  if (depth > 5) throw new Error("Theme includes nest too deep");
  const json = parseJsonc(await getText(f, fileUrl(x, path)));
  if (!isRec(json)) throw new Error(`${path} is not a theme`);
  const own = { ...json, tokenColors: Array.isArray(json.tokenColors) ? json.tokenColors : [] };
  if (typeof json.include !== "string") return own;
  const parent = await readThemeFile(x, dirOf(path) + json.include, f, depth + 1);
  return {
    ...parent,
    ...own,
    colors: { ...(isRec(parent.colors) ? parent.colors : {}), ...(isRec(json.colors) ? json.colors : {}) },
    // On equally specific scopes the mapping keeps the first rule, so the including file's go first.
    tokenColors: [...own.tokenColors, ...(parent.tokenColors as unknown[])],
  };
}

/** Downloads one of the extension's themes and maps it onto Notey's tokens. */
export async function fetchGalleryTheme(x: GalleryExtension, t: GalleryTheme, f: Fetch = fetch): Promise<ThemeDef> {
  const json = await readThemeFile(x, t.path, f);
  // The manifest's label and uiTheme are what VS Code shows; theme files often lack name or type.
  const type = /^(vs|hc-light)$/.test(t.uiTheme) ? "light" : t.uiTheme ? "dark" : json.type;
  const theme = vscodeToTheme({ ...json, name: t.label, ...(type ? { type } : {}) }, t.label);
  return { ...theme, id: galleryThemeId(x, t) };
}

/** The id an installed gallery theme gets: unique per extension and theme label. */
export function galleryThemeId(x: GalleryExtension, t: GalleryTheme): string {
  return `vscode:${x.namespace}.${x.name}:${t.label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}
