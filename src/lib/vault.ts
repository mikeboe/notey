/**
 * Cached text of every Markdown note in the open vault, for search, backlinks, tags,
 * link completion and link updates on rename. Unsaved editor buffers win over disk.
 *
 * The store keeps it current: saves update single entries, tree refreshes and file
 * watcher events drop it. `useVault().version` changes whenever it does.
 */
import { create } from "zustand";
import { fs } from "./backend";
import { allMarkdown, conceptMeta, type TreeNode } from "./okf";

export const useVault = create<{ version: number }>(() => ({ version: 0 }));

let cache: { root: string; files: Map<string, string> } | null = null;
let loading: { root: string; promise: Promise<Map<string, string>> } | null = null;
let titles: { version: number; list: NoteRef[] } | null = null;

const bump = () => useVault.setState((s) => ({ version: s.version + 1 }));

/** Drops the cache (external changes, structural edits). */
export function invalidateVault() {
  cache = null;
  loading = null;
  bump();
}

/** Records the saved text of one note. */
export function putNote(path: string, text: string) {
  if (cache && cache.files.get(path) !== text) {
    cache.files.set(path, text);
    bump();
  }
}

/** Text of all notes, with `docs` (open buffers) applied on top. */
export async function vaultFiles(
  root: string,
  tree: TreeNode[],
  docs: Record<string, { content: string }> = {},
): Promise<Map<string, string>> {
  let files: Map<string, string>;
  if (cache?.root === root) files = cache.files;
  else {
    if (loading?.root !== root) {
      const promise = (async () => {
        const paths = allMarkdown(tree);
        const texts = await Promise.all(paths.map((p) => fs.readOrNull(root, p)));
        const m = new Map<string, string>();
        paths.forEach((p, i) => texts[i] !== null && m.set(p, texts[i]!));
        return m;
      })();
      loading = { root, promise };
    }
    const mine = loading!;
    files = await mine.promise;
    // Only keep the result if nothing invalidated it while reading.
    if (loading === mine) {
      cache = { root, files };
      loading = null;
    }
  }
  const out = new Map(files);
  for (const [p, d] of Object.entries(docs)) if (out.has(p)) out.set(p, d.content);
  return out;
}

export interface NoteRef {
  path: string;
  title: string;
}

/** Path and title of every note (for link completion). */
export async function noteRefs(root: string, tree: TreeNode[]): Promise<NoteRef[]> {
  const v = useVault.getState().version;
  if (titles?.version === v && cache?.root === root) return titles.list;
  const files = await vaultFiles(root, tree);
  const list = [...files].map(([path, text]) => ({ path, title: conceptMeta(path, text).title }));
  titles = { version: useVault.getState().version, list };
  return list;
}

/** Re-reads changed paths (file watcher) into the cache; non-Markdown paths are ignored. */
export async function syncNotes(root: string, paths: string[]) {
  const c = cache;
  if (!c || c.root !== root) return;
  let changed = false;
  for (const p of paths) {
    if (!/\.mdx?$/i.test(p)) continue;
    const text = await fs.readOrNull(root, p);
    if (text === null ? c.files.delete(p) : c.files.get(p) !== text) changed = true;
    if (text !== null) c.files.set(p, text);
  }
  // A folder rename or delete only reports the folder: start over.
  if (paths.some((p) => !/\.\w+$/.test(p))) return invalidateVault();
  if (changed) bump();
}
