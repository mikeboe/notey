/**
 * Attachments: pasted / dropped files are stored next to the note that references
 * them, and linked with a relative Markdown link (images as `![](…)`).
 */
import { fs } from "./backend";
import { basename, dirname, joinPath } from "./okf";
import { resolveVaultLink } from "./workspace";

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i;
const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  avif: "image/avif",
  ico: "image/x-icon",
  pdf: "application/pdf",
};
const EXT_FOR_MIME: Record<string, string> = Object.fromEntries(Object.entries(MIME).map(([ext, m]) => [m, ext]));

export const isImagePath = (p: string) => IMAGE_EXT.test(p);
const ext = (p: string) => p.slice(p.lastIndexOf(".") + 1).toLowerCase();

/** `Pasted image 20261030-221503.png` (Obsidian style) for nameless clipboard images. */
export function pastedName(mime: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `Pasted image ${stamp}.${EXT_FOR_MIME[mime] ?? "png"}`;
}

/** Characters that break Markdown link targets are percent-encoded; the rest stays readable. */
export function encodeLinkTarget(name: string): string {
  return name.replace(/[ ()<>%]/g, (c) => encodeURIComponent(c));
}

export function markdownFor(name: string): string {
  const target = encodeLinkTarget(name);
  return isImagePath(name) ? `![${name.replace(/\.[^.]+$/, "")}](${target})` : `[${name}](${target})`;
}

/** Picks a free file name in `dir` by appending ` 1`, ` 2`, … before the extension. */
export async function freeName(root: string, dir: string, name: string): Promise<string> {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const suffix = dot > 0 ? name.slice(dot) : "";
  for (let i = 0; i < 1000; i++) {
    const candidate = i === 0 ? name : `${stem} ${i}${suffix}`;
    if (!(await fs.exists(root, joinPath(dir, candidate)))) return candidate;
  }
  throw new Error(`no free file name for ${name}`);
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Saves browser `File`s (clipboard / DOM drop) next to `notePath`; returns Markdown to insert. */
export async function saveFiles(root: string, notePath: string, files: File[]): Promise<string[]> {
  const dir = dirname(notePath);
  const out: string[] = [];
  for (const f of files) {
    // Clipboard screenshots arrive as "image.png"; give them a unique, descriptive name.
    const raw = !f.name || /^image\.\w+$/i.test(f.name) ? pastedName(f.type) : f.name;
    const name = await freeName(root, dir, raw);
    await fs.writeBinary(root, joinPath(dir, name), toBase64(await f.arrayBuffer()));
    out.push(markdownFor(name));
  }
  return out;
}

/** Copies files from absolute paths (Tauri drag & drop) next to `notePath`. */
export async function copyFiles(root: string, notePath: string, sources: string[]): Promise<string[]> {
  const dir = dirname(notePath);
  const out: string[] = [];
  for (const src of sources) {
    const name = await freeName(root, dir, basename(src.replace(/\\/g, "/")));
    await fs.copyIntoVault(root, src, joinPath(dir, name));
    out.push(markdownFor(name));
  }
  return out;
}

const cache = new Map<string, Promise<string | null>>();

/** Data URL for an image referenced from `notePath` (null for remote / missing images). */
export function imageDataUrl(root: string, notePath: string, src: string): Promise<string | null> {
  if (/^(https?:|data:)/i.test(src)) return Promise.resolve(src);
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return Promise.resolve(null);
  const path = resolveVaultLink(root, notePath, src);
  if (!path) return Promise.resolve(null);
  const key = `${root}\n${path}`;
  let p = cache.get(key);
  if (!p) {
    p = fs
      .readBinary(root, path)
      .then((b64) => `data:${MIME[ext(path)] ?? "application/octet-stream"};base64,${b64}`)
      .catch(() => {
        cache.delete(key); // retry later, e.g. once the file has been written
        return null;
      });
    cache.set(key, p);
  }
  return p;
}
