/**
 * Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0, no SDK dependency).
 * Exposes the vault operations as tools; every write runs the same OKF maintenance as the app.
 */
import { createInterface } from "node:readline";
import { OKF_TYPES } from "../src/lib/okf";
import { Vault } from "./vault";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

interface Tool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  run: (vault: Vault, args: Record<string, any>) => unknown;
}

const str = (description: string) => ({ type: "string", description });
const bool = (description: string) => ({ type: "boolean", description });
const automation = (a: Record<string, any>) => ({ log: a.log !== false, index: a.index !== false });
const autoProps = {
  log: bool("Append an entry to log.md (default true)."),
  index: bool("Refresh index.md of affected folders that have one (default true)."),
};

export const TOOLS: Tool[] = [
  {
    name: "validate_bundle",
    description: "Validate the OKF bundle: required frontmatter, index.md / log.md rules, stale concepts, broken links.",
    inputSchema: { type: "object", properties: {} },
    run: (v) => {
      const issues = v.validate();
      return { errors: issues.filter((i) => i.severity === "error").length, warnings: issues.filter((i) => i.severity === "warning").length, issues };
    },
  },
  {
    name: "list_notes",
    description: "List Markdown notes with their OKF metadata (title, type, status, description).",
    inputSchema: { type: "object", properties: { dir: str("Only notes below this folder (vault-relative).") } },
    run: (v, a) => v.list(a.dir ?? ""),
  },
  {
    name: "read_note",
    description: "Read a note's full Markdown text.",
    inputSchema: { type: "object", properties: { path: str("Vault-relative path, e.g. concepts/okf.md.") }, required: ["path"] },
    run: (v, a) => v.read(a.path),
  },
  {
    name: "search_notes",
    description: "Case-insensitive full-text search over notes. `#tag` or `tag:name` lists notes with that frontmatter tag.",
    inputSchema: { type: "object", properties: { query: str("Search text or #tag."), limit: { type: "number", description: "Max notes (default 50)." } }, required: ["query"] },
    run: (v, a) => v.search(a.query, a.limit ?? 50),
  },
  {
    name: "backlinks",
    description: "Notes that link to the given note, one entry per linking line.",
    inputSchema: { type: "object", properties: { path: str("Vault-relative path of the target note.") }, required: ["path"] },
    run: (v, a) => v.backlinks(a.path),
  },
  {
    name: "create_note",
    description: `Create a note from the OKF template of a type (${OKF_TYPES.join(", ")}), or with the given body. Logs the creation and refreshes the folder index.`,
    inputSchema: {
      type: "object",
      properties: {
        path: str("Vault-relative path; .md is appended if missing."),
        type: str("OKF type (default Concept)."),
        title: str("Title (default: from the file name)."),
        body: str("Full Markdown text including frontmatter; replaces the template."),
        ...autoProps,
      },
      required: ["path"],
    },
    run: (v, a) => ({ path: v.create(a.path, { type: a.type, title: a.title, body: a.body }, automation(a)) }),
  },
  {
    name: "write_note",
    description: "Write a note's full text (creates it if missing). Logs an update and refreshes the folder index when title/description/type/status changed.",
    inputSchema: { type: "object", properties: { path: str("Vault-relative path."), content: str("Full Markdown text."), ...autoProps }, required: ["path", "content"] },
    run: (v, a) => v.write(a.path, a.content, automation(a)),
  },
  {
    name: "rename_note",
    description: "Rename or move a note or folder and rewrite links to it in all notes. Logs the rename and refreshes both folder indexes.",
    inputSchema: {
      type: "object",
      properties: { from: str("Current vault-relative path."), to: str("New vault-relative path."), links: bool("Rewrite links (default true)."), ...autoProps },
      required: ["from", "to"],
    },
    run: (v, a) => v.rename(a.from, a.to, { ...automation(a), links: a.links !== false }),
  },
  {
    name: "rebuild_index",
    description: "Regenerate index.md for a folder (or every folder with all=true). Hand-written text outside the okf:index markers is kept.",
    inputSchema: { type: "object", properties: { dir: str("Vault-relative folder; empty for the bundle root."), all: bool("Rebuild every folder in the bundle.") } },
    run: (v, a) => (a.all ? v.rebuildAllIndexes() : [v.rebuildIndex(a.dir ?? "")]),
  },
  {
    name: "append_log",
    description: "Add an entry under today's date in the root log.md.",
    inputSchema: {
      type: "object",
      properties: { text: str("Entry text (Markdown)."), kind: { type: "string", enum: ["Note", "Creation", "Update", "Deletion", "Rename", "Deprecation"], description: "Entry kind (default Note)." } },
      required: ["text"],
    },
    run: (v, a) => ({ changed: v.addLog(a.kind ?? "Note", a.text) }),
  },
];

export function serveMcp(root: string, version: string) {
  // Opened per call so the server picks up .notey.json / .gitignore changes.
  const vault = () => new Vault(root);
  vault();
  const send = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  const reply = (id: unknown, result: unknown) => send({ jsonrpc: "2.0", id, result });
  const fail = (id: unknown, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });

  const handle = (msg: any) => {
    const { id, method, params } = msg ?? {};
    const isRequest = id !== undefined && id !== null;
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        return reply(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "notey", version },
          instructions: `Notes vault at ${root} in Open Knowledge Format (OKF). Use these tools instead of editing files directly so log.md and index.md stay in sync, and run validate_bundle after changes.`,
        });
      }
      case "ping":
        return reply(id, {});
      case "tools/list":
        return reply(id, { tools: TOOLS.map(({ run: _, ...t }) => t) });
      case "tools/call": {
        const tool = TOOLS.find((t) => t.name === params?.name);
        if (!tool) return fail(id, -32602, `Unknown tool: ${params?.name}`);
        try {
          const out = tool.run(vault(), params?.arguments ?? {});
          return reply(id, { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 2) }] });
        } catch (e) {
          return reply(id, { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
        }
      }
      default:
        // Notifications (initialized, cancelled, …) need no answer.
        if (isRequest) fail(id, -32601, `Method not found: ${method}`);
    }
  };

  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return fail(null, -32700, "Parse error");
    }
    for (const m of Array.isArray(msg) ? msg : [msg]) handle(m);
  });
  rl.on("close", () => process.exit(0));
}
