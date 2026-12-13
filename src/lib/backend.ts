/**
 * Typed access to the Tauri commands. When the UI runs in a plain browser
 * (`npm run dev`) an in-memory demo vault is used instead, so the interface can
 * be developed without the native shell.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { TreeNode } from "./okf";
import { LOG_FORMAT, parseConfigValue, parseLog, parseStatus, type Commit, type ConfigValue, type StatusResult } from "./gitparse";
import { isWorkspaceRoot, locate, mountsOf, prefixTree, rootsOf, splitPath } from "./workspace";
import {
  TRANSCRIPTION_EVENTS,
  parseModels,
  parseStartResponse,
  parseTranscriptionEvent,
  parsePendingSessions,
  parseTranscriptionStatus,
  type QuitChoice,
  type StartRequest,
  type PendingSession,
  type TranscriptionEvent,
  type TranscriptionStatus,
} from "./transcription";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface GitOutput {
  code: number;
  stdout: string;
  stderr: string;
}

export class GitError extends Error {}

// ---------------------------------------------------------------- browser mock
const demo = new Map<string, string>([
  ["index.md", '---\nokf_version: "0.2"\n---\n\n# Index\n\nDemo vault (browser mode).\n'],
  ["log.md", "# Directory Update Log\n\n## 2026-10-30\n\n* **Creation**: Demo vault\n"],
  [
    "welcome.md",
    '---\ntype: Guide\ntitle: Welcome\ndescription: How this editor works.\nstatus: stable\ntags: [intro]\n---\n\n# Welcome\n\nThis is **Notey** running in browser demo mode. See [Concepts](concepts/okf.md).\n',
  ],
  [
    "concepts/okf.md",
    "---\ntype: Concept\ntitle: Open Knowledge Format\ndescription: Markdown + YAML frontmatter bundles.\n---\n\n# OKF\n\n- `type` is required\n- `index.md` per folder\n",
  ],
]);

function demoTree(): TreeNode[] {
  const root: TreeNode[] = [];
  for (const path of [...demo.keys()].sort()) {
    const parts = path.split("/");
    let level = root;
    parts.forEach((name, i) => {
      const p = parts.slice(0, i + 1).join("/");
      const isDir = i < parts.length - 1 || demo.get(path) === "\0dir";
      let node = level.find((n) => n.name === name);
      if (!node) {
        node = { name, path: p, is_dir: isDir, children: [] };
        level.push(node);
      }
      level = node.children;
    });
  }
  const sort = (ns: TreeNode[]) => {
    ns.sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name));
    ns.forEach((n) => sort(n.children));
  };
  sort(root);
  return root;
}

async function mock(cmd: string, a: Record<string, any>): Promise<any> {
  switch (cmd) {
    case "list_tree":
      return demoTree();
    case "read_text":
      if (!demo.has(a.path)) throw new Error(`not found: ${a.path}`);
      return demo.get(a.path);
    case "write_text":
      demo.set(a.path, a.content);
      return;
    case "write_binary":
      demo.set(a.path, `\0b64:${a.base64}`);
      return;
    case "read_binary": {
      const v = demo.get(a.path);
      if (!v?.startsWith("\0b64:")) throw new Error(`not found: ${a.path}`);
      return v.slice(5);
    }
    case "path_exists":
      return demo.has(a.path) || [...demo.keys()].some((k) => k.startsWith(`${a.path}/`));
    case "create_dir":
      demo.set(a.path, "\0dir");
      return;
    case "rename_path":
      for (const k of [...demo.keys()])
        if (k === a.from || k.startsWith(`${a.from}/`)) {
          demo.set(a.to + k.slice(a.from.length), demo.get(k)!);
          demo.delete(k);
        }
      return;
    case "delete_path":
      for (const k of [...demo.keys()]) if (k === a.path || k.startsWith(`${a.path}/`)) demo.delete(k);
      return;
    case "git":
      return { code: 128, stdout: "", stderr: "git is not available in browser demo mode" };
    default:
      throw new Error(`${cmd} is not available in browser demo mode`);
  }
}

/** Browser + `NOTEY_VAULT` dev server: real files and git via scripts/devBridge.ts. */
export const devVault: string | null = typeof __NOTEY_DEV_VAULT__ === "undefined" ? null : __NOTEY_DEV_VAULT__;

async function bridge<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const res = await fetch("/__notey/invoke", { method: "POST", body: JSON.stringify({ cmd, args }) });
  const json = await res.json();
  if (!json.ok) throw json.error;
  return json.result as T;
}

function call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  if (isTauri) return invoke<T>(cmd, args);
  return devVault ? bridge<T>(cmd, args) : mock(cmd, args);
}

// ---------------------------------------------------------------- filesystem
/**
 * File system calls take the window root and a window path. For a workspace of several vaults
 * (see lib/workspace.ts) they are routed to the vault the path belongs to.
 */
function at(root: string, path: string): { root: string; path: string } {
  if (!isWorkspaceRoot(root)) return { root, path };
  const l = locate(root, path);
  return { root: l.mount.root, path: l.rel };
}

/** Like `at`, for writes: the vault folder itself cannot be the target. */
function inside(root: string, path: string, what: string): { root: string; path: string } {
  const a = at(root, path);
  if (isWorkspaceRoot(root) && !a.path) throw new Error(`Cannot ${what} a vault folder of the workspace; remove it from the workspace instead`);
  return a;
}

async function tree(root: string): Promise<TreeNode[]> {
  if (!isWorkspaceRoot(root)) return call<TreeNode[]>("list_tree", { root });
  return Promise.all(
    mountsOf(root).map(async (m) => ({
      name: m.name,
      path: m.name,
      is_dir: true,
      children: prefixTree(await call<TreeNode[]>("list_tree", { root: m.root }).catch(() => []), `${m.name}/`),
    })),
  );
}

export const fs = {
  tree,
  read: async (root: string, path: string) => call<string>("read_text", at(root, path)),
  write: async (root: string, path: string, content: string) => call<void>("write_text", { ...inside(root, path, "write"), content }),
  exists: async (root: string, path: string) => (isWorkspaceRoot(root) && !splitPath(root, path) ? Promise.resolve(path === "") : call<boolean>("path_exists", at(root, path))),
  mkdir: async (root: string, path: string) => call<void>("create_dir", inside(root, path, "create")),
  rename: async (root: string, from: string, to: string) => {
    const a = inside(root, from, "rename");
    const b = inside(root, to, "move onto");
    if (a.root !== b.root) throw new Error("Moving between vaults is not supported; copy the file instead");
    return call<void>("rename_path", { root: a.root, from: a.path, to: b.path });
  },
  remove: async (root: string, path: string) => call<void>("delete_path", inside(root, path, "delete")),
  writeBinary: async (root: string, path: string, base64: string) => call<void>("write_binary", { ...inside(root, path, "write"), base64 }),
  readBinary: async (root: string, path: string) => call<string>("read_binary", at(root, path)),
  copyIntoVault: async (root: string, source: string, path: string) => call<void>("copy_into_vault", { ...inside(root, path, "write"), source }),
  absolutePath: async (root: string, path: string) => call<string>("absolute_path", at(root, path)),
  /** Starts the native file watcher for every vault of the window (desktop only), see `onVaultChange`. */
  watch: (root: string) => (isTauri ? call<void>("watch_vault", { roots: rootsOf(root) }) : Promise.resolve()),
  unwatch: () => (isTauri ? call<void>("unwatch_vault") : Promise.resolve()),
  readOrNull: async (root: string, path: string) => {
    try {
      return await fs.read(root, path);
    } catch {
      return null;
    }
  },
};

export interface VaultChange {
  /** Vault folder the paths are relative to. */
  root: string;
  paths: string[];
  git: boolean;
}

/** External file changes in the watched vaults of this window (desktop only). */
export async function onVaultChange(cb: (c: VaultChange) => void): Promise<UnlistenFn> {
  if (!isTauri) return () => {};
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  return getCurrentWebviewWindow().listen<VaultChange>("vault://changed", (e) => cb(e.payload));
}

/**
 * Opens vault folders in a new window; no folders opens the welcome screen. The window starts
 * with them as its workspace (see `startupRoots`). On the desktop, a single vault that is already
 * open on its own in another window focuses that window instead.
 */
export async function openWindow(roots: string[] = []): Promise<void> {
  if (isTauri) return call<void>("open_window", { roots });
  window.open(`${location.pathname}?workspace=${encodeURIComponent(JSON.stringify(roots))}`, "_blank");
}

/**
 * Vault folders this window was opened with by `openWindow`: `[]` for a new window on the
 * welcome screen, `undefined` when it was not opened that way (the first window).
 */
export function startupRoots(): string[] | undefined {
  const w = window as { __NOTEY_WORKSPACE__?: unknown };
  let v: unknown = w.__NOTEY_WORKSPACE__;
  if (v === undefined) {
    const q = new URLSearchParams(location.search).get("workspace");
    try {
      v = q ? JSON.parse(q) : undefined;
    } catch {
      v = undefined;
    }
  }
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;
}

/** Sets the native window title (desktop only). */
export function setWindowTitle(title: string) {
  if (!isTauri) return;
  void import("@tauri-apps/api/webviewWindow")
    .then(({ getCurrentWebviewWindow }) => getCurrentWebviewWindow().setTitle(title))
    .catch(() => undefined);
}

/** Events the backend sends to this window only (each window has its own vaults and terminals). */
async function windowListen<T>(event: string, cb: (e: { payload: T }) => void): Promise<UnlistenFn> {
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  return getCurrentWebviewWindow().listen<T>(event, cb);
}

/** Integrated terminal (desktop only): a login shell in a vault folder. */
const termListeners = { data: new Set<(id: number, d: string) => void>(), exit: new Set<(id: number) => void>() };

export const term = {
  available: isTauri || !!devVault,
  open: async (root: string, dir: string, cols: number, rows: number) => {
    const a = isWorkspaceRoot(root) ? at(root, dir || mountsOf(root)[0]?.name || "") : { root, path: dir };
    const id = await call<number>("term_open", { root: a.root, dir: a.path, cols, rows });
    if (!isTauri) {
      // Dev bridge: output arrives over server-sent events.
      const es = new EventSource(`/__notey/term?id=${id}`);
      es.addEventListener("data", (e) => termListeners.data.forEach((cb) => cb(id, JSON.parse((e as MessageEvent).data))));
      es.addEventListener("exit", () => {
        es.close();
        termListeners.exit.forEach((cb) => cb(id));
      });
    }
    return id;
  },
  write: (id: number, data: string) => call<void>("term_write", { id, data }),
  resize: (id: number, cols: number, rows: number) => call<void>("term_resize", { id, cols, rows }),
  close: (id: number) => call<void>("term_close", { id }),
  onData: (cb: (id: number, data: string) => void): Promise<UnlistenFn> =>
    isTauri
      ? windowListen<{ id: number; data: string }>("term://data", (e) => cb(e.payload.id, e.payload.data))
      : Promise.resolve((termListeners.data.add(cb), () => void termListeners.data.delete(cb))),
  onExit: (cb: (id: number) => void): Promise<UnlistenFn> =>
    isTauri
      ? windowListen<number>("term://exit", (e) => cb(e.payload))
      : Promise.resolve((termListeners.exit.add(cb), () => void termListeners.exit.delete(cb))),
};

/**
 * Meeting transcription (desktop only, SDD Internal API Changes): commands of the transcription
 * supervisor and its `transcription://*` events, broadcast to every window. Responses and events
 * are parsed here; the rest of the app gets typed values. Hidden in the browser (also with the dev
 * bridge): `available` is false there.
 */
export const transcription = {
  available: async (): Promise<boolean> => (isTauri ? call<boolean>("transcription_available").then((v) => v === true, () => false) : false),
  start: async (request: StartRequest) => parseStartResponse(await call<unknown>("transcription_start", { request })),
  /** Resolves once `stop` is sent; the end arrives as `finished` or `error`. */
  stop: () => call<void>("transcription_stop"),
  status: async (): Promise<TranscriptionStatus | null> => parseTranscriptionStatus(await call<unknown>("transcription_status")) ?? null,
  /** The models with their backend state: downloaded, a running Settings download, the last failure. */
  models: async () => parseModels(await call<unknown>("transcription_models")),
  /** Starts a Settings download in the backend (joined if it runs); progress arrives as `transcription://model`. */
  downloadModel: (modelId: string) => call<void>("transcription_model_download", { modelId }),
  /** Cancels a Settings download; the partial file stays, so the next download resumes. */
  cancelModelDownload: (modelId: string) => call<void>("transcription_model_cancel", { modelId }),
  /** Deletes a downloaded model; refused (MODEL_IN_USE, MODEL_BUSY) while a session or download uses it. */
  deleteModel: (modelId: string) => call<void>("transcription_model_delete", { modelId }),
  /** Interrupted sessions left in the sessions folder (not the running one), recoverable first. */
  pendingSessions: async (): Promise<PendingSession[]> => parsePendingSessions(await call<unknown>("transcription_pending_sessions")),
  /** Finishes an interrupted session as the running session; resolves once it started. */
  recover: (sessionId: string) => call<void>("transcription_recover", { sessionId }),
  discard: (sessionId: string) => call<void>("transcription_discard", { sessionId }),
  /** Resolves once `retry` is sent (no acknowledgement); offered only after DOWNLOAD_FAILED. */
  retryDownload: () => call<void>("transcription_retry_download"),
  /** The answer to `transcription://quit-requested` (Stop & finish quits once the session ended). */
  confirmQuit: (choice: QuitChoice) => call<void>("transcription_confirm_quit", { choice }),
  /**
   * ⌘Q or closing the last window during a session: the backend asks this window (the focused
   * one) and holds the quit until `confirmQuit`.
   */
  onQuitRequested: async (cb: () => void): Promise<UnlistenFn> => (isTauri ? windowListen<unknown>("transcription://quit-requested", () => cb()) : () => {}),
  /** Every well-formed `transcription://*` event (malformed payloads are dropped with a warning). */
  onEvent: async (cb: (e: TranscriptionEvent) => void): Promise<UnlistenFn> => {
    if (!isTauri) return () => {};
    const offs = await Promise.all(
      TRANSCRIPTION_EVENTS.map((name) =>
        listen<unknown>(name, ({ event, payload }) => {
          const e = parseTranscriptionEvent({ event, payload });
          if (e) cb(e);
          else console.warn(`notey: ignoring malformed ${event}`, payload);
        }),
      ),
    );
    return () => offs.forEach((off) => off());
  },
};

export async function pickFolder(title?: string): Promise<string | null> {
  if (!isTauri) return devVault ?? "/demo-vault";
  const { open } = await import("@tauri-apps/plugin-dialog");
  const res = await open({ directory: true, multiple: false, title: title ?? "Open vault folder" });
  return typeof res === "string" ? res : null;
}

// ---------------------------------------------------------------- git
export async function gitRaw(root: string, args: string[], stdin?: string): Promise<GitOutput> {
  return call<GitOutput>("git", { root, args, stdin: stdin ?? null });
}

export async function git(root: string, args: string[], stdin?: string): Promise<string> {
  const out = await gitRaw(root, args, stdin);
  if (out.code !== 0) throw new GitError((out.stderr || out.stdout).trim() || `git ${args[0]} failed`);
  return out.stdout;
}

export const gitApi = {
  isRepo: async (root: string) => (await gitRaw(root, ["rev-parse", "--is-inside-work-tree"])).code === 0,
  init: (root: string) => git(root, ["init"]),
  status: async (root: string): Promise<StatusResult> =>
    parseStatus(await git(root, ["status", "--porcelain=v1", "-b", "-z", "--untracked-files=all"])),
  log: async (root: string, path?: string, limit = 200): Promise<Commit[]> => {
    const args = ["log", LOG_FORMAT, `-n${limit}`];
    if (path) args.push("--follow", "--", path);
    const out = await gitRaw(root, args);
    return out.code === 0 ? parseLog(out.stdout) : [];
  },
  /** File content at a revision (`""` when the file did not exist there). */
  show: async (root: string, rev: string, path: string) => {
    const out = await gitRaw(root, ["show", `${rev}:${path}`]);
    return out.code === 0 ? out.stdout : "";
  },
  /** Path of `path` as it was named at `rev` (follows renames). */
  pathAt: async (root: string, rev: string, path: string) => {
    const out = await gitRaw(root, ["log", "--follow", "--name-only", "--format=", "-n1", rev, "--", path]);
    return out.stdout.trim().split("\n")[0] || path;
  },
  changedFiles: async (root: string, rev: string) => {
    const out = await git(root, ["show", "--name-status", "--format=", rev]);
    return out
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [status, ...paths] = l.split("\t");
        return { status: status[0], path: paths[paths.length - 1] };
      });
  },
  stage: (root: string, paths: string[]) => git(root, ["add", "-A", "--", ...paths]),
  unstage: async (root: string, paths: string[]) => {
    const hasHead = (await gitRaw(root, ["rev-parse", "--verify", "HEAD"])).code === 0;
    return git(root, hasHead ? ["reset", "-q", "HEAD", "--", ...paths] : ["rm", "--cached", "-q", "--", ...paths]);
  },
  discard: async (root: string, path: string, untracked: boolean) =>
    untracked ? fs.remove(root, path) : git(root, ["checkout", "HEAD", "--", path]),
  commit: (root: string, message: string) => git(root, ["commit", "-F", "-"], message),
  branches: async (root: string) => {
    const out = await gitRaw(root, ["branch", "-a", "--format=%(refname:short)%09%(HEAD)"]);
    return out.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [name, head] = l.split("\t");
        return { name, current: head === "*", remote: name.includes("/") };
      })
      .filter((b) => !b.name.endsWith("/HEAD") && b.name !== "origin");
  },
  checkout: (root: string, branch: string) => git(root, ["checkout", branch]),
  createBranch: (root: string, branch: string) => git(root, ["checkout", "-b", branch]),
  merge: (root: string, branch: string) => gitRaw(root, ["merge", "--no-edit", branch]),
  mergeInProgress: async (root: string) => (await gitRaw(root, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0,
  abortMerge: (root: string) => git(root, ["merge", "--abort"]),
  /** Conflict stage versions: 1 = base, 2 = ours, 3 = theirs. */
  stageVersion: (root: string, stage: 1 | 2 | 3, path: string) => gitApi.show(root, `:${stage}`, path),
  fetch: (root: string) => git(root, ["fetch", "--all", "--prune"]),
  pull: (root: string) => gitRaw(root, ["pull", "--no-rebase", "--no-edit"]),
  push: async (root: string) => {
    const out = await gitRaw(root, ["push"]);
    if (out.code !== 0 && /no upstream branch/.test(out.stderr)) {
      const branch = (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      return git(root, ["push", "-u", "origin", branch]);
    }
    if (out.code !== 0) throw new GitError(out.stderr.trim());
    return out.stdout + out.stderr;
  },
  /** Paths git ignores in the vault (untracked ones; folders end in "/"). */
  ignored: async (root: string): Promise<string[]> => {
    const out = await gitRaw(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
    return out.code === 0 ? out.stdout.split("\0").filter(Boolean) : [];
  },
  remotes: async (root: string) => (await gitRaw(root, ["remote", "-v"])).stdout.trim(),
  /** Remotes with their fetch URLs. */
  remoteList: async (root: string): Promise<{ name: string; url: string }[]> => {
    const out = (await gitRaw(root, ["remote", "-v"])).stdout;
    const seen = new Map<string, string>();
    for (const l of out.split("\n")) {
      const m = /^(\S+)\s+(\S+)\s+\(fetch\)/.exec(l);
      if (m) seen.set(m[1], m[2]);
    }
    return [...seen].map(([name, url]) => ({ name, url }));
  },
  /** Git tracks `path` (a file, or a folder with at least one tracked file in it). */
  tracks: async (root: string, path: string) => (await gitRaw(root, ["ls-files", "--error-unmatch", "--", path])).code === 0,
  /** Stops tracking `path` without deleting it (`git rm --cached`). */
  untrack: (root: string, path: string) => git(root, ["rm", "-r", "--cached", "-q", "--", path]),
  addRemote: (root: string, name: string, url: string) => git(root, ["remote", "add", name, url]),
  setRemoteUrl: (root: string, name: string, url: string) => git(root, ["remote", "set-url", name, url]),
  removeRemote: (root: string, name: string) => git(root, ["remote", "remove", name]),
  /** The name and email commits in `root` are made with, and which config file sets each (null: unset). */
  identity: async (root: string): Promise<{ name: ConfigValue | null; email: ConfigValue | null }> => {
    const get = async (key: string) => {
      const out = await gitRaw(root, ["config", "--show-scope", "--get", key]);
      return out.code === 0 ? parseConfigValue(out.stdout) : null;
    };
    const [name, email] = await Promise.all([get("user.name"), get("user.email")]);
    return { name, email };
  },
};
