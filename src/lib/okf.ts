/**
 * Open Knowledge Format (OKF v0.2) helpers that work without any AI:
 * index.md generation, log.md maintenance and bundle validation.
 * Spec: https://github.com/GoogleCloudPlatform/knowledge-catalog/blob/main/okf/SPEC.md
 */
import { splitFrontmatter, type FrontmatterData } from "./frontmatter";

export const OKF_VERSION = "0.2";
export const OKF_TYPES = [
  "Concept",
  "Guide",
  "Playbook",
  "Reference",
  "Glossary Term",
  "Decision",
  "Meeting Note",
  "Project",
  "Person",
  "Table",
  "Metric",
  "Attested Computation",
];
export const OKF_STATUS = ["draft", "stable", "deprecated"] as const;
export const RESERVED = new Set(["index.md", "log.md"]);
export const INDEX_START = "<!-- okf:index:start -->";
export const INDEX_END = "<!-- okf:index:end -->";

export interface TreeNode {
  name: string;
  path: string;
  is_dir: boolean;
  children: TreeNode[];
}

export interface ConceptMeta {
  path: string;
  title: string;
  description?: string;
  type?: string;
  status?: string;
}

export const isMarkdown = (p: string) => /\.mdx?$/i.test(p);
export const dirname = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
export const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
export const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** `name`, or the first free `<stem> <n><ext>` with n = first, first + 1 … where `taken` says a name is used. */
export async function uniqueName(name: string, taken: (name: string) => boolean | Promise<boolean>, first = 1): Promise<string> {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  if (!(await taken(name))) return name;
  for (let i = first; i < first + 1000; i++) {
    const candidate = `${stem} ${i}${ext}`;
    if (!(await taken(candidate))) return candidate;
  }
  throw new Error(`no free file name for ${name}`);
}

/**
 * Top-level folders kept outside the bundle (stored in `.notey.json`): no index.md,
 * no log entries, no validation. Only root-level folders can be excluded so a bundle
 * never mixes checked and unchecked parts.
 */
export function isExcluded(path: string, excluded: readonly string[]): boolean {
  const top = path.split("/")[0];
  return excluded.includes(top) && (path.includes("/") || path === top);
}

/** Whether git ignores `path`, given `git ls-files --ignored --directory` output (folders end in "/"). */
export function isIgnored(path: string, ignored: readonly string[]): boolean {
  return ignored.some((i) => (i.endsWith("/") ? path === i.slice(0, -1) || path.startsWith(i) : path === i));
}

export function titleFromPath(p: string): string {
  return basename(p)
    .replace(/\.mdx?$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/^\w/, (c) => c.toUpperCase());
}

export function conceptMeta(path: string, text: string): ConceptMeta {
  const { data, body } = splitFrontmatter(text);
  return conceptMetaOf(path, data, body);
}

/** `conceptMeta` for an already split note. */
export function conceptMetaOf(path: string, data: FrontmatterData, body: string): ConceptMeta {
  const h1 = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  return {
    path,
    title: str(data.title) ?? h1 ?? titleFromPath(path),
    description: str(data.description),
    type: str(data.type),
    status: str(data.status),
  };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : undefined;
}

function oneLine(s: string) {
  return s.replace(/\s+/g, " ").trim();
}

export function findDir(tree: TreeNode[], dir: string): TreeNode[] | null {
  if (!dir) return tree;
  let level = tree;
  for (const part of dir.split("/")) {
    const next = level.find((n) => n.is_dir && n.name === part);
    if (!next) return null;
    level = next.children;
  }
  return level;
}

export function allDirs(tree: TreeNode[], prefix = ""): string[] {
  const out = [prefix];
  for (const n of tree) if (n.is_dir) out.push(...allDirs(n.children, n.path));
  return out;
}

/** Every file path of the tree (notes and attachments). */
export function allFiles(tree: TreeNode[]): string[] {
  return tree.flatMap((n) => (n.is_dir ? allFiles(n.children) : [n.path]));
}

export function allMarkdown(tree: TreeNode[]): string[] {
  return tree.flatMap((n) => (n.is_dir ? allMarkdown(n.children) : isMarkdown(n.path) ? [n.path] : []));
}

/**
 * Builds the generated block of a folder's index.md: one section per concept
 * `type` (alphabetical), plus a "Folders" section linking sub-indexes.
 */
export function buildIndexBlock(
  subdirs: { name: string; description?: string }[],
  concepts: ConceptMeta[],
): string {
  const lines: string[] = [];
  if (subdirs.length) {
    lines.push("## Folders", "");
    for (const d of subdirs) {
      lines.push(`* [${d.name}](${encodeLink(d.name)}/)${d.description ? ` - ${oneLine(d.description)}` : ""}`);
    }
    lines.push("");
  }
  const groups = new Map<string, ConceptMeta[]>();
  for (const c of concepts) {
    const key = c.type ?? "Untyped";
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  for (const key of [...groups.keys()].sort((a, b) => a.localeCompare(b))) {
    lines.push(`## ${key}`, "");
    for (const c of groups.get(key)!.sort((a, b) => a.title.localeCompare(b.title))) {
      const flag = c.status === "deprecated" ? " _(deprecated)_" : c.status === "draft" ? " _(draft)_" : "";
      lines.push(
        `* [${c.title}](${encodeLink(basename(c.path))})${flag}${c.description ? ` - ${oneLine(c.description)}` : ""}`,
      );
    }
    lines.push("");
  }
  if (!lines.length) lines.push("_This folder has no concepts yet._", "");
  return lines.join("\n").trimEnd();
}

export function encodeLink(name: string) {
  return name.replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/**
 * Link text safe inside `[...]`: backslashes and brackets are escaped, so a title cannot close the text
 * early (and so disguise another link), and line breaks become a space, so the link stays on one line.
 */
export function escapeLinkText(text: string): string {
  return text.replace(/[\\[\]]/g, "\\$&").replace(/\r?\n/g, " ");
}

/**
 * Merges a freshly generated block into an existing index.md. Content outside the
 * `okf:index` markers (hand-written intro etc.) is preserved. Only the bundle root
 * index carries frontmatter (`okf_version`).
 */
export function renderIndex(existing: string | null, dir: string, block: string): string {
  const generated = `${INDEX_START}\n${block}\n${INDEX_END}`;
  const isRoot = dir === "";
  let body: string;
  if (existing) {
    const { body: b } = splitFrontmatter(existing);
    const s = b.indexOf(INDEX_START);
    const e = b.indexOf(INDEX_END);
    body =
      s >= 0 && e > s
        ? b.slice(0, s) + generated + b.slice(e + INDEX_END.length)
        : `${b.trimEnd()}\n\n${generated}\n`;
  } else {
    const heading = isRoot ? "Index" : basename(dir);
    body = `# ${heading}\n\n${generated}\n`;
  }
  if (!body.endsWith("\n")) body += "\n";
  return isRoot ? `---\nokf_version: "${OKF_VERSION}"\n---\n\n${body.replace(/^\n+/, "")}` : body.replace(/^\n+/, "");
}

export type LogKind = "Creation" | "Update" | "Deletion" | "Rename" | "Deprecation" | "Note";

export function today(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function bundleLink(path: string, title?: string) {
  return `[${title ?? titleFromPath(path)}](/${encodeLink(path)})`;
}

/**
 * Adds an entry to log.md under today's `## YYYY-MM-DD` heading (newest first).
 * Returns the unchanged text when an identical entry already exists today, which
 * keeps repeated saves from spamming the log.
 */
export function appendLog(existing: string | null, date: string, entry: string): string {
  const line = `* ${entry}`;
  const text = existing?.trim() ? existing : "# Directory Update Log\n";
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const headingIdx = lines.findIndex((l) => l.trim() === `## ${date}`);
  if (headingIdx >= 0) {
    let end = headingIdx + 1;
    while (end < lines.length && !/^##\s/.test(lines[end])) end++;
    if (lines.slice(headingIdx + 1, end).some((l) => l.trim() === line)) return text;
    let insertAt = headingIdx + 1;
    while (insertAt < end && lines[insertAt].trim() === "") insertAt++;
    lines.splice(insertAt, 0, line);
    return lines.join("\n");
  }
  const firstDate = lines.findIndex((l) => /^##\s+\d{4}-\d{2}-\d{2}/.test(l));
  const block = [`## ${date}`, "", line, ""];
  if (firstDate >= 0) lines.splice(firstDate, 0, ...block);
  else {
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    lines.push("", ...block);
  }
  return lines.join("\n").replace(/\n*$/, "\n");
}

export interface Issue {
  path: string;
  severity: "error" | "warning";
  message: string;
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "1 error, 2 warnings": the issue counts for the bundle panel and `notey validate`. */
export function issueSummary(issues: Issue[]): string {
  const errors = issues.filter((i) => i.severity === "error").length;
  return `${count(errors, "error")}, ${count(issues.length - errors, "warning")}`;
}

/** Validates the bundle. `files` maps vault-relative markdown paths to their text; `skip` marks paths outside the bundle. */
export function validateBundle(tree: TreeNode[], files: Map<string, string>, now = new Date(), skip: (path: string) => boolean = () => false): Issue[] {
  const issues: Issue[] = [];
  const existing = new Set(allMarkdown(tree));
  const dirs = allDirs(tree).filter((d) => !d || !skip(d));
  for (const dir of dirs) {
    const level = findDir(tree, dir) ?? [];
    const hasConcepts = level.some((n) => !n.is_dir && isMarkdown(n.name) && !RESERVED.has(n.name) && !skip(n.path));
    if (hasConcepts && !level.some((n) => n.name === "index.md")) {
      issues.push({ path: joinPath(dir, "index.md"), severity: "warning", message: "Folder has concepts but no index.md" });
    }
  }
  if (!existing.has("log.md")) issues.push({ path: "log.md", severity: "warning", message: "Bundle root has no log.md" });

  for (const [path, text] of files) {
    if (skip(path)) continue;
    const name = basename(path);
    const { data, raw, error } = splitFrontmatter(text);
    if (error) {
      issues.push({ path, severity: "error", message: `Invalid frontmatter: ${error}` });
      continue;
    }
    if (name === "index.md") {
      const keys = Object.keys(data);
      if (path === "index.md") {
        if (!data.okf_version) issues.push({ path, severity: "warning", message: "Root index.md should declare okf_version" });
        if (keys.some((k) => k !== "okf_version"))
          issues.push({ path, severity: "warning", message: "Root index.md should only carry okf_version" });
      } else if (raw !== null) {
        issues.push({ path, severity: "error", message: "index.md must not carry frontmatter" });
      }
    } else if (name === "log.md") {
      for (const m of text.matchAll(/^##\s+(.+)$/gm)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(m[1].trim()))
          issues.push({ path, severity: "warning", message: `Log heading is not an ISO date: "${m[1]}"` });
      }
    } else {
      if (!str(data.type)) issues.push({ path, severity: "error", message: "Missing required `type`" });
      if (!str(data.title)) issues.push({ path, severity: "warning", message: "No `title` (recommended)" });
      if (!str(data.description)) issues.push({ path, severity: "warning", message: "No `description` (recommended)" });
      if (data.status !== undefined && !OKF_STATUS.includes(data.status as never))
        issues.push({ path, severity: "error", message: `Invalid status "${String(data.status)}"` });
      const stale = data.stale_after ? new Date(String(data.stale_after)) : null;
      if (stale && !isNaN(+stale) && now >= stale) issues.push({ path, severity: "warning", message: "Concept is stale" });
    }
    for (const target of localLinks(text)) {
      const resolved = resolveLink(path, target);
      if (resolved && isMarkdown(resolved) && !existing.has(resolved))
        issues.push({ path, severity: "warning", message: `Broken link → ${target}` });
    }
  }
  return issues;
}

export function localLinks(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?<!!)\[(?:[^\]\\]|\\.)*\]\(([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g)) {
    const t = m[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith("#")) continue;
    out.push(t);
  }
  return out;
}

/** Resolves a markdown link from `fromPath` to a vault-relative path (null for folders). */
export function resolveLink(fromPath: string, target: string): string | null {
  const clean = decodeURIComponent(target.split("#")[0]);
  if (!clean) return null;
  const parts = clean.startsWith("/") ? [] : dirname(fromPath).split("/").filter(Boolean);
  for (const seg of clean.replace(/^\//, "").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  if (clean.endsWith("/")) return [...parts, "index.md"].join("/");
  return parts.join("/");
}

/** Body sections a new note of an OKF type starts with (after its `# Title`). */
export const TYPE_TEMPLATES: Record<string, string> = {
  Concept: "",
  Guide: "## Overview\n\n## Steps\n\n1. \n",
  Playbook: "## When to use\n\n## Steps\n\n1. \n\n## Escalation\n",
  Reference: "## Summary\n\n## Details\n",
  "Glossary Term": "**Definition:** \n\n## Related terms\n",
  Decision: "## Context\n\n## Decision\n\n## Alternatives considered\n\n## Consequences\n",
  "Meeting Note": "**Date:** {{date}}\n**Attendees:** \n\n## Agenda\n\n## Notes\n\n## Action items\n\n- [ ] \n",
  Project: "## Goal\n\n## Scope\n\n## Status\n\n## Links\n",
  Person: "**Role:** \n**Team:** \n\n## Responsibilities\n\n## Contact\n",
  Table: "| Column | Column |\n| ------ | ------ |\n|        |        |\n",
  Metric: "**Definition:** \n**Unit:** \n**Owner:** \n\n## How it is computed\n\n## Caveats\n",
};

export function newConceptTemplate(title: string, type = "Concept", date = today()): string {
  const body = (TYPE_TEMPLATES[type] ?? "").replace(/\{\{date\}\}/g, date);
  return `---\ntype: ${type}\ntitle: ${JSON.stringify(title)}\ndescription: ""\nstatus: draft\ntags: []\n---\n\n# ${title}\n\n${body}`;
}
