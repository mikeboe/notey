/** Opening links and non-Markdown files from the editor, preview and file tree. */
import { toast } from "sonner";
import { fs, isTauri } from "./backend";
import { isImagePath } from "./attachments";
import { findDir, isMarkdown, joinPath } from "./okf";
import { resolveVaultLink } from "./workspace";
import { useApp } from "./store";
import type { OpenOptions } from "./tabs";

export async function openExternalUrl(url: string) {
  if (isTauri) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } else window.open(url, "_blank");
}

/** Opens a vault file with the OS default app. */
export async function openWithDefaultApp(path: string) {
  const root = useApp.getState().root;
  if (!root) return;
  if (!isTauri) return toast.info("Opening files needs the desktop app");
  const { openPath } = await import("@tauri-apps/plugin-opener");
  await openPath(await fs.absolutePath(root, path));
}

export async function revealInFinder(path: string) {
  const root = useApp.getState().root;
  if (!root || !isTauri) return;
  const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
  await revealItemInDir(await fs.absolutePath(root, path));
}

/** Notes open in the editor, images in the viewer, everything else in its default app. */
export async function openVaultFile(path: string, opts: OpenOptions = {}) {
  const st = useApp.getState();
  if (isMarkdown(path)) return st.openFile(path, undefined, opts);
  if (isImagePath(path) || /\.pdf$/i.test(path)) return st.openAttachment(path, opts);
  return openWithDefaultApp(path);
}

/** The folder's index.md path, when the folder has one. */
export function folderIndex(dir: string): string | null {
  const level = findDir(useApp.getState().tree, dir);
  return level?.some((n) => !n.is_dir && n.name === "index.md") ? joinPath(dir, "index.md") : null;
}

/** A folder opens as its index.md (the bundle's listing of its notes and subfolders). */
export async function openFolder(dir: string, opts: OpenOptions = {}): Promise<boolean> {
  const index = folderIndex(dir);
  if (!index) return false;
  await useApp.getState().openFile(index, undefined, opts);
  return true;
}

/** Follows a link written in `fromPath`. */
export async function followLink(fromPath: string, href: string) {
  try {
    if (/^(https?|mailto):/i.test(href)) return await openExternalUrl(href);
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return toast.info(`Not opening ${href.split(":")[0]}: links`);
    if (href.startsWith("#")) return;
    const root = useApp.getState().root;
    const target = root ? resolveVaultLink(root, fromPath, href) : null;
    if (!target) return;
    // `[x](folder)` without the trailing slash: the folder's index, as for `folder/`.
    if (findDir(useApp.getState().tree, target)) {
      if (!(await openFolder(target))) toast.info(`/${target} has no index.md`);
      return;
    }
    if (root && !(await fs.exists(root, target))) return toast.info(`/${target} does not exist`);
    await openVaultFile(target);
  } catch (e) {
    toast.error(String(e));
  }
}
