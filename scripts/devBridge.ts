/**
 * Dev-only Vite middleware that implements the Tauri file/git commands in Node, so
 * the UI can run in a normal browser against a real folder:
 *
 *   NOTEY_VAULT=/path/to/vault npm run dev   → open http://localhost:1420
 *
 * Mirrors src-tauri/src/{fsops,git}.rs. Never enabled in production builds.
 */
import type { Plugin } from "vite";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import type { ServerResponse } from "node:http";
import { promises as fsp, existsSync, statSync } from "node:fs";
import path from "node:path";

const ALLOWED = new Set([
  "init", "status", "add", "rm", "restore", "reset", "commit", "log", "show", "diff", "branch", "checkout",
  "switch", "merge", "pull", "push", "fetch", "rev-parse", "ls-files", "remote", "stash", "config", "cat-file",
]);

function resolve(root: string, rel: string) {
  const p = path.resolve(root, rel.replace(/^\/+/, ""));
  if (p !== root && !p.startsWith(root + path.sep)) throw new Error(`path escapes vault: ${rel}`);
  return p;
}

async function walk(root: string, dir: string): Promise<unknown[]> {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const nodes = await Promise.all(
    entries
      .filter((e) => !e.name.startsWith(".") && !(e.isDirectory() && ["node_modules", "target", "dist"].includes(e.name)))
      .map(async (e) => {
        const p = path.join(dir, e.name);
        return {
          name: e.name,
          path: path.relative(root, p).split(path.sep).join("/"),
          is_dir: e.isDirectory(),
          children: e.isDirectory() ? await walk(root, p) : [],
        };
      }),
  );
  return (nodes as { name: string; is_dir: boolean }[]).sort(
    (a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
  );
}

function git(root: string, args: string[], stdin: string | null) {
  if (!ALLOWED.has(args[0])) throw new Error(`git subcommand not allowed: ${args[0]}`);
  return new Promise((res) => {
    const child = execFile(
      "git",
      ["-c", "core.quotepath=off", "-c", "color.ui=false", ...args],
      { cwd: root, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" }, maxBuffer: 64 << 20 },
      (err, stdout, stderr) => res({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
    if (stdin !== null) child.stdin?.end(stdin);
    else child.stdin?.end();
  });
}

// ---------------------------------------------------------------- terminal
// scripts/devPty.py gives the shell a pseudo terminal without native Node modules
// (resizes go over fd 3). Output streams to the browser over SSE.
const terms = new Map<number, { child: ChildProcess; buffer: string[]; streams: Set<ServerResponse> }>();
let nextTerm = 1;

function termOpen(root: string, dir: string, cols: number, rows: number) {
  const id = nextTerm++;
  const shell = process.env.SHELL || "/bin/zsh";
  const helper = path.join(path.dirname(new URL(import.meta.url).pathname), "devPty.py");
  const child = spawn("python3", [helper, String(cols), String(rows), shell], {
    cwd: resolve(root, dir),
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    env: { ...process.env, TERM: "xterm-256color", COLUMNS: String(cols), LINES: String(rows), TERM_PROGRAM: "notey" },
  });
  const t = { child, buffer: [] as string[], streams: new Set<ServerResponse>() };
  const send = (event: string, data: string) => {
    if (!t.streams.size) t.buffer.push(JSON.stringify({ event, data }));
    for (const r of t.streams) r.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  child.stdout?.on("data", (d: Buffer) => send("data", d.toString("utf8")));
  child.stderr?.on("data", (d: Buffer) => send("data", d.toString("utf8")));
  child.on("exit", () => {
    send("exit", "");
    for (const r of t.streams) r.end();
    terms.delete(id);
  });
  terms.set(id, t);
  return id;
}

async function handle(cmd: string, a: Record<string, any>) {
  const root = a.root as string;
  switch (cmd) {
    case "list_tree":
      return walk(root, root);
    case "read_text":
      return fsp.readFile(resolve(root, a.path), "utf8");
    case "write_text": {
      const p = resolve(root, a.path);
      await fsp.mkdir(path.dirname(p), { recursive: true });
      return fsp.writeFile(p, a.content);
    }
    case "write_binary": {
      const p = resolve(root, a.path);
      await fsp.mkdir(path.dirname(p), { recursive: true });
      return fsp.writeFile(p, Buffer.from(a.base64, "base64"));
    }
    case "read_binary":
      return (await fsp.readFile(resolve(root, a.path))).toString("base64");
    case "copy_into_vault": {
      const dst = resolve(root, a.path);
      if (existsSync(dst)) throw new Error(`already exists: ${a.path}`);
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      return fsp.copyFile(a.source, dst);
    }
    case "absolute_path":
      return resolve(root, a.path);
    case "path_exists":
      return existsSync(resolve(root, a.path));
    case "create_dir":
      return fsp.mkdir(resolve(root, a.path), { recursive: true });
    case "rename_path": {
      const to = resolve(root, a.to);
      if (existsSync(to)) throw new Error(`already exists: ${a.to}`);
      await fsp.mkdir(path.dirname(to), { recursive: true });
      return fsp.rename(resolve(root, a.from), to);
    }
    case "delete_path": {
      if (!a.path.replace(/\//g, "")) throw new Error("refusing to delete the vault root");
      const p = resolve(root, a.path);
      return statSync(p).isDirectory() ? fsp.rm(p, { recursive: true }) : fsp.unlink(p);
    }
    case "git":
      return git(root, a.args, a.stdin ?? null);
    case "term_open":
      return termOpen(root, a.dir, a.cols, a.rows);
    case "term_write":
      terms.get(a.id)?.child.stdin?.write(a.data);
      return;
    case "term_resize":
      (terms.get(a.id)?.child.stdio[3] as NodeJS.WritableStream | undefined)?.write(`${a.cols} ${a.rows}\n`);
      return;
    case "term_close":
      terms.get(a.id)?.child.kill("SIGHUP");
      return;
    default:
      throw new Error(`${cmd} is not available in the dev bridge`);
  }
}

export function devBridge(): Plugin {
  const vault = process.env.NOTEY_VAULT;
  return {
    name: "notey-dev-bridge",
    apply: "serve",
    config: () => ({ define: { __NOTEY_DEV_VAULT__: JSON.stringify(vault ? path.resolve(vault) : null) } }),
    configureServer(server) {
      if (!vault) return;
      server.middlewares.use("/__notey/term", (req, res) => {
        const id = Number(new URL(req.url ?? "", "http://x").searchParams.get("id"));
        const t = terms.get(id);
        if (!t) return void res.end();
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        for (const b of t.buffer.splice(0)) {
          const { event, data } = JSON.parse(b);
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        }
        t.streams.add(res);
        req.on("close", () => t.streams.delete(res));
      });
      server.middlewares.use("/__notey/invoke", (req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", async () => {
          try {
            const { cmd, args } = JSON.parse(body);
            const result = await handle(cmd, args);
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ ok: true, result: result ?? null }));
          } catch (e) {
            res.end(JSON.stringify({ ok: false, error: String(e instanceof Error ? e.message : e) }));
          }
        });
      });
    },
  };
}
