/**
 * Vault-wide note helpers without side effects: link rewriting after renames,
 * backlinks, outline, full-text / tag search. All paths are vault-relative.
 */
import { splitFrontmatter } from "./frontmatter";
import { basename, conceptMeta, dirname, encodeLink, localLinks, resolveLink } from "./okf";

const EXTERNAL = /^[a-z][a-z0-9+.-]*:/i;

/** Link from the file `fromFile` to the vault path `to` ("a/b.md", "c/d.md" → "../c/d.md"). */
export function relativePath(fromFile: string, to: string): string {
  const a = dirname(fromFile).split("/").filter(Boolean);
  const b = to.split("/").filter(Boolean);
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/");
}

/** Maps a path through a rename of `from` (file or folder) to `to`; other paths are returned as is. */
export function movedPath(from: string, to: string) {
  return (p: string) => (p === from ? to : p.startsWith(`${from}/`) ? to + p.slice(from.length) : p);
}

function decode(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Vault path of `path` written in the file `fromFile`, taken literally (no decoding, `#` is part of
 * the name); `/…` starts at the vault root. Null when it climbs above the root.
 */
export function walkPath(fromFile: string, path: string, absolute = path.startsWith("/")): string | null {
  const parts = absolute ? [] : dirname(fromFile).split("/").filter(Boolean);
  for (const seg of path.replace(/\/+$/, "").replace(/^\//, "").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/") || null;
}

/** Vault path a link target points to, without the folder → index.md mapping of `resolveLink`. */
function targetPath(fromFile: string, target: string): string | null {
  const clean = decode(target).replace(/\/+$/, "");
  if (!clean && !target.startsWith("/")) return null;
  return walkPath(fromFile, clean, clean.startsWith("/") || target.startsWith("/"));
}

/** New spelling of one link target, or null when it does not need to change. */
function rewriteTarget(raw: string, oldSelf: string, newSelf: string, move: (p: string) => string): string | null {
  const angle = raw.startsWith("<") && raw.endsWith(">");
  const t = angle ? raw.slice(1, -1) : raw;
  if (!t || EXTERNAL.test(t) || t.startsWith("#")) return null;
  const hashAt = t.indexOf("#");
  const pathPart = hashAt >= 0 ? t.slice(0, hashAt) : t;
  const hash = hashAt >= 0 ? t.slice(hashAt) : "";
  const resolved = targetPath(oldSelf, pathPart);
  if (!resolved) return null;
  const next = move(resolved);
  if (next === resolved && oldSelf === newSelf) return null;
  const isDir = pathPart.endsWith("/");
  let out = pathPart.startsWith("/") ? `/${next}` : relativePath(newSelf, next);
  if (pathPart.startsWith("./") && !out.startsWith("../") && !out.startsWith("/")) out = `./${out}`;
  if (isDir) out += "/";
  const spelled = angle ? `<${out}${hash}>` : encodeLink(out) + hash;
  return spelled === raw ? null : spelled;
}

const INLINE_LINK = /(!?\[(?:[^\]\\]|\\.)*\]\()(<[^>\n]*>|[^)\s]+)((?:\s+(?:"[^"]*"|'[^']*'))?\))/g;
const REF_DEF = /^(\s{0,3}\[[^\]]+\]:\s*)(<[^>\n]*>|\S+)(.*)$/;

/**
 * Rewrites the relative links (and images) of a note after a rename. `oldSelf` / `newSelf`
 * are where the note itself was and is now, `move` maps old target paths to new ones.
 * Fenced code blocks are left alone. Returns the text unchanged when nothing had to change.
 */
export function rewriteLinks(text: string, oldSelf: string, newSelf: string, move: (p: string) => string): string {
  let fence: string | null = null;
  const lines = text.split("\n");
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    let next = line.replace(INLINE_LINK, (m, open: string, target: string, close: string) => {
      const r = rewriteTarget(target, oldSelf, newSelf, move);
      return r === null ? m : open + r + close;
    });
    const ref = REF_DEF.exec(next);
    if (ref) {
      const r = rewriteTarget(ref[2], oldSelf, newSelf, move);
      if (r !== null) next = ref[1] + r + ref[3];
    }
    if (next !== line) {
      lines[i] = next;
      changed = true;
    }
  }
  return changed ? lines.join("\n") : text;
}

/**
 * Link updates for renaming `from` to `to`. `files` maps every Markdown file (old paths)
 * to its text; the result maps new paths to new text, only for files that changed.
 */
export function linkUpdatesForRename(files: Map<string, string>, from: string, to: string): Map<string, string> {
  const move = movedPath(from, to);
  const out = new Map<string, string>();
  for (const [path, text] of files) {
    const next = rewriteLinks(text, path, move(path), move);
    if (next !== text) out.set(move(path), next);
  }
  return out;
}

export interface LineHit {
  /** 1-based line number. */
  line: number;
  text: string;
}

export interface Backlink extends LineHit {
  path: string;
}

/** Notes linking to `target` (one entry per linking line). */
export function backlinks(files: Map<string, string>, target: string): Backlink[] {
  const out: Backlink[] = [];
  for (const [path, text] of files) {
    if (path === target || !localLinks(text).some((l) => resolveLink(path, l) === target)) continue;
    text.split("\n").forEach((l, i) => {
      if (localLinks(l).some((x) => resolveLink(path, x) === target)) out.push({ path, line: i + 1, text: l.trim() });
    });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
}

export interface Heading {
  level: number;
  text: string;
  /** 1-based line number. */
  line: number;
}

/** ATX headings outside frontmatter and code fences. */
export function headings(text: string): Heading[] {
  const lines = text.split("\n");
  const out: Heading[] = [];
  let i = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, j) => j > 0 && /^(---|\.\.\.)\s*$/.test(l));
    if (end > 0) i = end + 1;
  }
  let fence: string | null = null;
  for (; i < lines.length; i++) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(lines[i]);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const h = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(lines[i]);
    if (h && h[2]) out.push({ level: h[1].length, text: h[2].replace(/[*_`]/g, ""), line: i + 1 });
  }
  return out;
}

/** Frontmatter `tags` of a note (list or comma-separated string), without a leading `#`. */
export function noteTags(text: string): string[] {
  const { data } = splitFrontmatter(text);
  const raw = data.tags;
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  return [...new Set(list.map((t) => String(t).trim().replace(/^#/, "")).filter(Boolean))];
}

/** Every tag in the vault with the number of notes carrying it, most used first. */
export function tagCounts(files: Map<string, string>): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const text of files.values()) for (const t of noteTags(text)) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export interface SearchHit extends LineHit {
  /** Match offsets inside `text`. */
  from: number;
  to: number;
}

export interface SearchResult {
  path: string;
  title: string;
  /** Path or title matched (also true for tag queries). */
  nameMatch: boolean;
  hits: SearchHit[];
}

/**
 * Case-insensitive search over all notes. `#tag` (or `tag:name`) lists the notes with that
 * frontmatter tag; anything else matches note text, titles and paths.
 */
export function searchVault(files: Map<string, string>, query: string, maxHitsPerFile = 20): SearchResult[] {
  const q = query.trim();
  if (!q) return [];
  const tag = /^(?:#|tag:)(\S+)$/i.exec(q)?.[1]?.toLowerCase();
  const results: SearchResult[] = [];
  for (const [path, text] of files) {
    const title = conceptMeta(path, text).title;
    if (tag) {
      if (noteTags(text).some((t) => t.toLowerCase() === tag)) results.push({ path, title, nameMatch: true, hits: [] });
      continue;
    }
    const needle = q.toLowerCase();
    const hits: SearchHit[] = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length && hits.length < maxHitsPerFile; i++) {
      const at = lines[i].toLowerCase().indexOf(needle);
      if (at >= 0) hits.push({ line: i + 1, text: lines[i], from: at, to: at + needle.length });
    }
    const nameMatch = title.toLowerCase().includes(needle) || basename(path).toLowerCase().includes(needle);
    if (hits.length || nameMatch) results.push({ path, title, nameMatch, hits });
  }
  // Title / file name matches first, then by number of hits.
  return results.sort((a, b) => Number(b.nameMatch) - Number(a.nameMatch) || b.hits.length - a.hits.length || a.path.localeCompare(b.path));
}
