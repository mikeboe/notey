/**
 * Vault operations for the CLI and the MCP server: the same OKF maintenance the app runs
 * (index.md, log.md, validation, link updates on rename), on plain files with Node's fs.
 * All paths are vault-relative and checked to stay inside the vault.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as okf from "../src/lib/okf";
import { bundleLink, conceptMeta, dirname, type ConceptMeta, type Issue, type TreeNode } from "../src/lib/okf";
import { backlinks, linkUpdatesForRename, searchVault, type Backlink, type SearchResult } from "../src/lib/links";

/** Same as the app's file tree (src-tauri/src/fsops.rs): dot entries and build folders are skipped. */
const SKIP_DIRS = new Set(["node_modules", "target", "dist"]);
const VAULT_CONFIG = ".notey.json";

export interface Automation {
  /** Append to log.md on create / update / rename. */
  log: boolean;
  /** Refresh index.md of affected folders that already have one. */
  index: boolean;
}

export class Vault {
  readonly root: string;
  private excluded: string[];
  private ignored: string[];

  constructor(root: string) {
    this.root = path.resolve(root);
    if (!existsSync(this.root) || !statSync(this.root).isDirectory()) throw new Error(`not a directory: ${root}`);
    this.excluded = readExcluded(this.root);
    this.ignored = gitIgnored(this.root);
  }

  // ------------------------------------------------------------ files

  /** Absolute path for a vault-relative one; rejects paths that leave the vault. */
  abs(rel: string): string {
    const clean = rel.replace(/\\/g, "/").replace(/^\/+/, "");
    if (clean.split("/").some((s) => s === "..")) throw new Error(`path escapes vault: ${rel}`);
    return path.join(this.root, clean);
  }

  rel(p: string): string {
    return p.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\//, "");
  }

  exists(rel: string) {
    return existsSync(this.abs(rel));
  }

  read(rel: string): string {
    const p = this.abs(rel);
    if (!existsSync(p) || statSync(p).isDirectory()) throw new Error(`no such note: /${this.rel(rel)}`);
    return readFileSync(p, "utf8");
  }

  readOrNull(rel: string): string | null {
    try {
      return this.read(rel);
    } catch {
      return null;
    }
  }

  private writeRaw(rel: string, text: string) {
    const p = this.abs(rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, text);
  }

  tree(): TreeNode[] {
    return walk(this.root, this.root);
  }

  /** In an excluded top-level folder or ignored by git. */
  outside(p: string): boolean {
    return !!p && (okf.isExcluded(p, this.excluded) || okf.isIgnored(p, this.ignored));
  }

  /** Every Markdown note in the vault with its text. */
  files(tree = this.tree()): Map<string, string> {
    const out = new Map<string, string>();
    for (const p of okf.allMarkdown(tree)) out.set(p, this.readOrNull(p) ?? "");
    return out;
  }

  // ------------------------------------------------------------ queries

  validate(): Issue[] {
    const tree = this.tree();
    return okf.validateBundle(tree, this.files(tree), new Date(), (p) => this.outside(p));
  }

  list(dir = ""): (ConceptMeta & { outsideBundle: boolean })[] {
    const prefix = dir ? `${this.rel(dir).replace(/\/+$/, "")}/` : "";
    return [...this.files()]
      .filter(([p]) => p.startsWith(prefix))
      .map(([p, text]) => ({ ...conceptMeta(p, text), outsideBundle: this.outside(p) }));
  }

  search(query: string, limit = 50): SearchResult[] {
    return searchVault(this.files(), query).slice(0, limit);
  }

  backlinks(target: string): Backlink[] {
    return backlinks(this.files(), this.rel(target));
  }

  // ------------------------------------------------------------ OKF maintenance

  rebuildIndex(dir: string): { path: string; changed: boolean } {
    dir = this.rel(dir).replace(/\/+$/, "");
    if (dir && this.outside(dir)) throw new Error(`/${dir} is outside the bundle`);
    const level = okf.findDir(this.tree(), dir);
    if (!level) throw new Error(`no such folder: /${dir}`);
    const subdirs = level
      .filter((n) => n.is_dir && !this.outside(n.path))
      .map((n) => {
        const intro = this.readOrNull(okf.joinPath(n.path, "index.md"))
          ?.split(okf.INDEX_START)[0]
          .split("\n")
          .find((l) => l.trim() && !l.startsWith("#") && !l.startsWith("---"));
        return { name: n.name, description: intro?.trim() };
      });
    const concepts = level
      .filter((n) => !n.is_dir && okf.isMarkdown(n.name) && !okf.RESERVED.has(n.name) && !this.outside(n.path))
      .map((n) => conceptMeta(n.path, this.readOrNull(n.path) ?? ""));
    const indexPath = okf.joinPath(dir, "index.md");
    const existing = this.readOrNull(indexPath);
    const next = okf.renderIndex(existing, dir, okf.buildIndexBlock(subdirs, concepts));
    if (next !== existing) this.writeRaw(indexPath, next);
    return { path: indexPath, changed: next !== existing };
  }

  /** Rebuilds every index.md in the bundle, deepest folders first so parents see fresh child intros. */
  rebuildAllIndexes(): { path: string; changed: boolean }[] {
    const dirs = okf.allDirs(this.tree()).filter((d) => !d || !this.outside(d));
    return dirs.sort((a, b) => b.split("/").length - a.split("/").length).map((d) => this.rebuildIndex(d));
  }

  addLog(kind: okf.LogKind, text: string): boolean {
    const existing = this.readOrNull("log.md");
    const next = okf.appendLog(existing, okf.today(), `**${kind}**: ${text}`);
    if (next !== existing) this.writeRaw("log.md", next);
    return next !== existing;
  }

  /** The app's afterChange: log entry for the note, refresh existing index.md files of `dirs`. */
  private afterChange(kind: okf.LogKind, p: string, dirs: string[], auto: Automation, extra?: string) {
    if (okf.RESERVED.has(okf.basename(p))) return;
    if (auto.log && okf.isMarkdown(p) && !this.outside(p)) {
      const text = kind === "Deletion" ? null : this.readOrNull(p);
      const link = kind === "Deletion" ? `\`/${p}\`` : bundleLink(p, text ? conceptMeta(p, text).title : undefined);
      this.addLog(kind, extra ? `${link} ${extra}` : link);
    }
    if (auto.index)
      for (const d of new Set(dirs.filter((d) => !this.outside(d))))
        if (this.exists(okf.joinPath(d, "index.md"))) this.rebuildIndex(d);
  }

  // ------------------------------------------------------------ writes

  create(rel: string, opts: { type?: string; title?: string; body?: string }, auto: Automation): string {
    rel = this.rel(rel);
    if (!okf.isMarkdown(rel)) rel += ".md";
    if (this.exists(rel)) throw new Error(`already exists: /${rel}`);
    const type = opts.type ?? "Concept";
    if (!okf.OKF_TYPES.includes(type)) throw new Error(`unknown OKF type "${type}" (one of: ${okf.OKF_TYPES.join(", ")})`);
    const text = opts.body ?? okf.newConceptTemplate(opts.title ?? okf.titleFromPath(rel), type);
    this.writeRaw(rel, text);
    this.afterChange("Creation", rel, [dirname(rel)], auto);
    return rel;
  }

  write(rel: string, text: string, auto: Automation): { path: string; created: boolean } {
    rel = this.rel(rel);
    const before = this.readOrNull(rel);
    if (before === text) return { path: rel, created: false };
    this.writeRaw(rel, text);
    const created = before === null;
    // Saves update the folder index only when the note's title / description / type changed.
    const meta = (t: string | null) => (t === null ? null : JSON.stringify(conceptMeta(rel, t)));
    const dirs = created || meta(before) !== meta(text) ? [dirname(rel)] : [];
    this.afterChange(created ? "Creation" : "Update", rel, dirs, auto);
    return { path: rel, created };
  }

  /** Renames a note or folder and rewrites links to it across the vault. */
  rename(from: string, to: string, auto: Automation & { links: boolean }): { path: string; linksUpdated: string[] } {
    from = this.rel(from).replace(/\/+$/, "");
    to = this.rel(to).replace(/\/+$/, "");
    if (!this.exists(from)) throw new Error(`no such file or folder: /${from}`);
    if (this.exists(to)) throw new Error(`already exists: /${to}`);
    const updates = auto.links ? linkUpdatesForRename(this.files(), from, to) : new Map<string, string>();
    mkdirSync(path.dirname(this.abs(to)), { recursive: true });
    renameSync(this.abs(from), this.abs(to));
    for (const [p, text] of updates) this.writeRaw(p, text);
    this.afterChange("Rename", to, [dirname(from), dirname(to)], auto, `(was \`/${from}\`)`);
    return { path: to, linksUpdated: [...updates.keys()] };
  }
}

function walk(root: string, dir: string): TreeNode[] {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const nodes: TreeNode[] = [];
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    const isDir = e.isDirectory() || (e.isSymbolicLink() && statSync(p, { throwIfNoEntry: false })?.isDirectory() === true);
    if (isDir && SKIP_DIRS.has(e.name)) continue;
    nodes.push({
      name: e.name,
      path: path.relative(root, p).split(path.sep).join("/"),
      is_dir: isDir,
      children: isDir ? walk(root, p) : [],
    });
  }
  return nodes.sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

function readExcluded(root: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(path.join(root, VAULT_CONFIG), "utf8"));
    return Array.isArray(raw.excluded) ? raw.excluded.filter((x: unknown): x is string => typeof x === "string" && !x.includes("/")) : [];
  } catch {
    return [];
  }
}

/** Untracked paths git ignores (folders end in "/"); empty outside a repository. */
function gitIgnored(root: string): string[] {
  try {
    const out = execFileSync("git", ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}
