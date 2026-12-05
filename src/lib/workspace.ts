/**
 * Workspaces: one window can show several vaults side by side (VS Code "multi-root").
 *
 * With one vault the window's root is the vault folder and paths are vault-relative, exactly
 * as before. With two or more, the root is a *virtual* root (`notey-workspace:` + JSON of the
 * mounts) and every path starts with the mount name of its vault: `notes/ideas/a.md` is
 * `ideas/a.md` in the vault mounted as `notes`. `lib/backend.ts` routes file system calls of a
 * virtual root to the right vault; git and OKF code work on one vault at a time (`splitPath`).
 * Everything here is pure.
 */
import { resolveLink, type TreeNode } from "./okf";

export interface Mount {
  /** First path segment of the vault's files ("" for a single-vault window). */
  name: string;
  /** Absolute folder. */
  root: string;
}

const SCHEME = "notey-workspace:";

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

/** Mount names for vault folders: the folder name, made unique with " 2", " 3" … */
export function mountsFor(roots: string[]): Mount[] {
  const used = new Set<string>();
  return roots.map((root) => {
    const base = baseName(root).replace(/\//g, "-") || "vault";
    let name = base;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base} ${i}`;
    used.add(name.toLowerCase());
    return { name, root };
  });
}

/** The window root for `roots`: the folder itself for one vault, a virtual root for several. */
export function workspaceRoot(roots: string[]): string {
  if (roots.length === 1) return roots[0];
  return SCHEME + JSON.stringify(mountsFor(roots));
}

export const isWorkspaceRoot = (root: string) => root.startsWith(SCHEME);

/** Vaults of a window root (one mount named "" for a plain vault root). */
export function mountsOf(root: string): Mount[] {
  if (!isWorkspaceRoot(root)) return [{ name: "", root }];
  try {
    const m = JSON.parse(root.slice(SCHEME.length));
    return Array.isArray(m) ? m.filter((x) => typeof x?.name === "string" && typeof x?.root === "string") : [];
  } catch {
    return [];
  }
}

/** Absolute vault folders of a window root. */
export const rootsOf = (root: string) => mountsOf(root).map((m) => m.root);

export interface Located {
  mount: Mount;
  /** Path inside the vault ("" = the vault folder itself). */
  rel: string;
  /** What to put in front of a vault path to get the workspace path ("" or "name/"). */
  prefix: string;
}

/** Splits a window path into its vault and the vault-relative path; null when it is in no vault. */
export function splitPath(root: string, path: string): Located | null {
  const clean = path.replace(/^\/+/, "");
  if (!isWorkspaceRoot(root)) return { mount: { name: "", root }, rel: clean, prefix: "" };
  const seg = clean.split("/")[0];
  const mount = mountsOf(root).find((m) => m.name === seg);
  if (!mount) return null;
  return { mount, rel: clean.slice(seg.length + 1), prefix: `${seg}/` };
}

/** Like `splitPath`, but throws for paths outside every vault (the workspace root itself). */
export function locate(root: string, path: string): Located {
  const l = splitPath(root, path);
  if (!l) throw new Error(path ? `/${path} is not inside a vault of this workspace` : "Pick a vault folder of the workspace first");
  return l;
}

/** Workspace path of a vault-relative path. */
export const join = (prefix: string, rel: string) => (rel ? prefix + rel : prefix.replace(/\/$/, ""));

/**
 * Resolves a Markdown link written in `fromPath`. Absolute links (`/a/b.md`) start at the root
 * of the note's own vault, not at the workspace root.
 */
export function resolveVaultLink(root: string, fromPath: string, target: string): string | null {
  const l = splitPath(root, fromPath);
  if (!l || !l.prefix) return resolveLink(fromPath, target);
  const rel = resolveLink(l.rel, target);
  return rel === null ? null : join(l.prefix, rel);
}

/** A vault's tree as seen in the workspace (paths start with `prefix`). */
export function prefixTree(nodes: TreeNode[], prefix: string): TreeNode[] {
  if (!prefix) return nodes;
  return nodes.map((n) => ({ ...n, path: prefix + n.path, children: prefixTree(n.children, prefix) }));
}

/** The part of a workspace tree below `prefix`, with vault-relative paths. */
export function vaultTree(tree: TreeNode[], prefix: string): TreeNode[] {
  if (!prefix) return tree;
  const strip = (ns: TreeNode[]): TreeNode[] => ns.map((n) => ({ ...n, path: n.path.slice(prefix.length), children: strip(n.children) }));
  return strip(tree.find((n) => n.is_dir && `${n.path}/` === prefix)?.children ?? []);
}

/**
 * Maps the paths of a window when its vaults change (e.g. one vault → two): `null` for paths
 * of a vault that is no longer part of the window.
 */
export function remapPath(fromRoot: string, toRoot: string): (path: string) => string | null {
  const target = new Map(mountsOf(toRoot).map((m) => [m.root, m] as const));
  return (path) => {
    const l = splitPath(fromRoot, path);
    const m = l && target.get(l.mount.root);
    if (!l || !m) return null;
    return join(m.name ? `${m.name}/` : "", l.rel);
  };
}
