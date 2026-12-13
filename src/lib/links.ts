/**
 * Vault-wide note helpers without side effects: link rewriting after renames,
 * backlinks, outline, full-text / tag search. All paths are vault-relative.
 */
import { splitFrontmatter, type FrontmatterData } from "./frontmatter";
import { basename, conceptMeta, conceptMetaOf, dirname, encodeLink, isMarkdown, localLinks, resolveLink } from "./okf";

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

/**
 * An inline link or image: group 1 is `[text](` (the text may contain escaped brackets), group 2 the target,
 * group 3 an optional title and the `)`. Global: use with `matchAll` or `replace`, not `test` or `exec`.
 *
 * @internal exported for tests
 */
export const INLINE_LINK = /(!?\[(?:[^\]\\]|\\.)*\]\()(<[^>\n]*>|[^)\s]+)((?:\s+(?:"[^"]*"|'[^']*'))?\))/g;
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
  return tagsOf(splitFrontmatter(text).data);
}

/** `noteTags` for already parsed frontmatter. */
function tagsOf(data: FrontmatterData): string[] {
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

export interface NoteSuggestion {
  /** Vault-relative path. */
  path: string;
  title: string;
  /** One line shown under the title: matching body line, else type and tags, else description. */
  context: string;
  /** For ordering and tests only. */
  score: number;
}

export interface SuggestQuery {
  /** The current note; never suggested. */
  from: string;
  /** Alternatives: all words of a term must match, scores of matching terms add up. */
  terms: string[];
  limit?: number;
  /** Cache scope of `files` (the vault's workspace prefix); records of other scopes are kept. */
  scope?: string;
}

const EDGE_PUNCT = /^\p{P}+|\p{P}+$/gu;
const EXCERPT_BEFORE = 30;
const EXCERPT_MAX = 120;
const TITLE_PREFIX_BONUS = 100;

/** Lowercased words of `s`: split on whitespace, edge punctuation stripped, empty words dropped. */
function words(s: string): string[] {
  return s
    .split(/\s+/)
    .map((w) => w.replace(EDGE_PUNCT, "").toLocaleLowerCase())
    .filter(Boolean);
}

/** What the ranking needs of one note, built from a single frontmatter parse. */
interface NoteRecord {
  title: string;
  type: string | undefined;
  description: string | undefined;
  tags: string[];
  body: string;
  lowerBody: string;
  /** Title words joined by one space, compared with the query terms for the prefix bonus. */
  titleKey: string;
  /** Lowercased fields with their weight, best first. */
  fields: [string, number][];
  /** Vault paths this note links to; filled on first use by the related-notes ranking. */
  links: Set<string> | undefined;
}

type RecordCache = Map<string, { text: string; record: NoteRecord }>;

/**
 * Records per scope (one per vault), then by path, reused while the note text is unchanged
 * (the vault cache reuses its strings). Scopes keep vaults with equal relative paths apart.
 */
const scopes = new Map<string, RecordCache>();

function recordCache(scope: string): RecordCache {
  let cache = scopes.get(scope);
  if (!cache) scopes.set(scope, (cache = new Map()));
  return cache;
}

function noteRecord(records: RecordCache, path: string, text: string): NoteRecord {
  const cached = records.get(path);
  if (cached && cached.text === text) return cached.record;
  const { data, body } = splitFrontmatter(text);
  const meta = conceptMetaOf(path, data, body);
  const tags = tagsOf(data);
  const lowerBody = body.toLocaleLowerCase();
  const record: NoteRecord = {
    title: meta.title,
    type: meta.type,
    description: meta.description,
    tags,
    body,
    lowerBody,
    titleKey: words(meta.title).join(" "),
    fields: [
      [meta.title.toLocaleLowerCase(), 8],
      [basename(path).replace(/\.mdx?$/i, "").toLocaleLowerCase(), 6],
      [(meta.description ?? "").toLocaleLowerCase(), 4],
      [tags.join("\n").toLocaleLowerCase(), 3],
      [lowerBody, 1],
    ],
    links: undefined,
  };
  records.set(path, { text, record });
  return record;
}

/** Drops a scope's records of notes no longer in `files` once that scope has grown well past it. */
function pruneRecords(records: RecordCache, files: Map<string, string>) {
  if (records.size <= files.size * 2 + 100) return;
  for (const path of records.keys()) if (!files.has(path)) records.delete(path);
}

/** Excerpt of `line` around `at`: ≤ 30 characters before it, ≤ 120 in total, `…` where cut. */
function excerpt(line: string, at: number): string {
  const start = Math.max(0, at - EXCERPT_BEFORE);
  const s = (start > 0 ? "…" : "") + line.slice(start);
  return s.length > EXCERPT_MAX ? `${s.slice(0, EXCERPT_MAX - 1)}…` : s;
}

/** Lowercase that keeps every character's length, so indexes stay valid in the original. */
function sameLengthLower(s: string): string {
  return Array.from(s, (c) => {
    const l = c.toLocaleLowerCase();
    return l.length === c.length ? l : c;
  }).join("");
}

function firstIndex(lower: string, query: string[]): number {
  let at = -1;
  for (const w of query) {
    const i = lower.indexOf(w);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  return at;
}

/** First body line containing a query word, else type and tags, else description. */
function contextLine(r: NoteRecord, query: string[]): string {
  const pos = firstIndex(r.lowerBody, query);
  if (pos >= 0 && r.lowerBody.length === r.body.length) {
    const start = r.body.lastIndexOf("\n", pos - 1) + 1;
    const end = r.body.indexOf("\n", pos);
    const raw = r.body.slice(start, end < 0 ? undefined : end);
    return excerpt(raw.trim(), pos - start - (raw.length - raw.trimStart().length));
  }
  if (pos >= 0) {
    // Lowercasing changed the length somewhere: match line by line on a length-keeping lowercase.
    for (const raw of r.body.split("\n")) {
      const line = raw.trim();
      const at = firstIndex(sameLengthLower(line), query);
      if (at >= 0) return excerpt(line, at);
    }
  }
  const meta = [r.type, r.tags.map((t) => `#${t}`).join(" ")].filter(Boolean).join(" · ");
  return meta || r.description || "";
}

/** Vault paths `path` links to (relative or vault-absolute `/x.md`), cached in its record. */
function outgoingLinks(r: NoteRecord, path: string, text: string): Set<string> {
  if (r.links) return r.links;
  const links = new Set<string>();
  for (const target of localLinks(text)) {
    try {
      const to = resolveLink(path, target);
      if (to) links.add(to);
    } catch {
      // A malformed percent escape points nowhere.
    }
  }
  r.links = links;
  return links;
}

/** Related-note groups, best first; the score is the group plus the number of shared tags. */
const RELATED_BACKLINK = 2;
const RELATED_FOLDER = 1;
const RELATED_TAGS = 3;

/**
 * Related notes of `q.from` for an empty query: notes sharing frontmatter tags (case-insensitive,
 * score 3 + shared tags), then notes linking to it (2), then notes in its folder (1). A note
 * counts in its best group only. Notes `from` already links to are left out.
 */
function relatedNotes(files: Map<string, string>, q: SuggestQuery, records: RecordCache): NoteSuggestion[] {
  const fromText = files.get(q.from);
  let fromTags = new Set<string>();
  let fromLinks = new Set<string>();
  if (fromText !== undefined) {
    const r = noteRecord(records, q.from, fromText);
    fromTags = new Set(r.tags.map((t) => t.toLocaleLowerCase()));
    fromLinks = outgoingLinks(r, q.from, fromText);
  }
  const folder = dirname(q.from);
  const out: Ranked[] = [];
  for (const [path, text] of files) {
    if (path === q.from || !isMarkdown(path) || fromLinks.has(path)) continue;
    const r = noteRecord(records, path, text);
    let score = 0;
    if (fromTags.size) {
      const shared = new Set(r.tags.map((t) => t.toLocaleLowerCase()).filter((t) => fromTags.has(t))).size;
      if (shared) score = RELATED_TAGS + shared;
    }
    if (!score && outgoingLinks(r, path, text).has(q.from)) score = RELATED_BACKLINK;
    if (!score && dirname(path) === folder) score = RELATED_FOLDER;
    if (score) out.push({ path, r, score, matched: 0 });
  }
  pruneRecords(records, files);
  return rankedSuggestions(out, [], q.limit);
}

/** A matching note before its context line is built. */
interface Ranked {
  path: string;
  r: NoteRecord;
  score: number;
  matched: number;
}

/**
 * Sorts by matched terms, then score, then shorter and alphabetically earlier path, keeps the
 * first `limit` and only then builds their context lines (the costly part).
 */
function rankedSuggestions(out: Ranked[], query: string[], limit = 20): NoteSuggestion[] {
  out.sort(
    (a, b) =>
      b.matched - a.matched || b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path),
  );
  return out
    .slice(0, limit)
    .map(({ path, r, score }) => ({ path, title: r.title, context: contextLine(r, query), score }));
}

/** Best field weight for one word in a note, 0 when it is nowhere. */
function wordScore(fields: readonly [string, number][], word: string): number {
  for (const [text, weight] of fields) if (text.includes(word)) return weight;
  return 0;
}

/**
 * Keyword ranking of the Markdown notes in `files` (one vault, vault-relative paths).
 * Per word the best field counts: title 8, file name 6, description 4, tag 3, body 1.
 * A term matches when all its words do; matching terms add up; a title starting with
 * any term adds 100 once. Notes matching more terms come first, then higher scores.
 * Without any word in `terms` (empty or punctuation only) it lists related notes instead
 * (see `relatedNotes`). Never returns `from`, never throws.
 */
export function suggestNotes(files: Map<string, string>, q: SuggestQuery): NoteSuggestion[] {
  const terms = q.terms.map(words).filter((ws) => ws.length > 0);
  const records = recordCache(q.scope ?? "");
  if (!terms.length) return relatedNotes(files, q, records);
  const phrases = terms.map((ws) => ws.join(" "));
  const allWords = [...new Set(terms.flat())];
  const out: Ranked[] = [];
  for (const [path, text] of files) {
    if (path === q.from || !isMarkdown(path)) continue;
    const r = noteRecord(records, path, text);
    let score = 0;
    let matched = 0;
    for (const ws of terms) {
      let sum = 0;
      for (const w of ws) {
        const s = wordScore(r.fields, w);
        if (!s) {
          sum = 0;
          break;
        }
        sum += s;
      }
      if (sum) {
        score += sum;
        matched++;
      }
    }
    if (!score) continue;
    if (phrases.some((p) => r.titleKey.startsWith(p))) score += TITLE_PREFIX_BONUS;
    out.push({ path, r, score, matched });
  }
  pruneRecords(records, files);
  return rankedSuggestions(out, allWords, q.limit);
}
