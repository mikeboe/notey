/**
 * notey — command-line access to a Notey vault for scripts and local agents.
 * `notey mcp` serves the same operations as an MCP server over stdio.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { OKF_TYPES, type Issue, type LogKind } from "../src/lib/okf";
import { serveMcp } from "./mcp";
import { Vault } from "./vault";

declare const __NOTEY_VERSION__: string;
const VERSION = typeof __NOTEY_VERSION__ === "undefined" ? "dev" : __NOTEY_VERSION__;

const HELP = `notey ${VERSION} — Git-native Markdown notes in Open Knowledge Format (OKF)

Usage: notey [--vault <dir>] <command> [options]

Commands:
  validate [--strict]               Check the OKF bundle (exit 1 on errors; --strict: also on warnings)
  list [dir]                        Notes with title, type and status
  read <path>                       Print a note
  search <query>                    Full-text search; "#tag" lists notes with a tag
  backlinks <path>                  Notes linking to <path>
  new <path> [--type T] [--title T] Create a note from the OKF template of a type
  write <path>                      Write a note from stdin
  rename <from> <to> [--no-links]   Rename/move a note or folder, rewriting links
  index [dir] [--all]               Rebuild index.md for a folder (or every folder)
  log <text> [--kind K]             Add an entry to log.md under today's date
  mcp                               Run an MCP server over stdio for local agents
  types                             List the OKF types

Options:
  --vault <dir>   Vault root (default: $NOTEY_VAULT or the current directory)
  --json          Machine-readable output
  --no-log        Don't append to log.md on writes
  --no-index      Don't refresh index.md files on writes
  -h, --help      Show this help
  -v, --version   Show the version
`;

function main(argv: string[]): number {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      vault: { type: "string" },
      json: { type: "boolean" },
      strict: { type: "boolean" },
      all: { type: "boolean" },
      type: { type: "string" },
      title: { type: "string" },
      kind: { type: "string" },
      "no-log": { type: "boolean" },
      "no-index": { type: "boolean" },
      "no-links": { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [cmd, ...args] = positionals;
  if (o.version) return out(VERSION);
  if (o.help || !cmd || cmd === "help") return out(HELP);

  const root = o.vault ?? process.env.NOTEY_VAULT ?? process.cwd();
  if (cmd === "mcp") {
    serveMcp(root, VERSION);
    return -1;
  }
  const vault = new Vault(root);
  const auto = { log: !o["no-log"], index: !o["no-index"] };
  const need = (n: number, usage: string) => {
    if (args.length < n) throw new UsageError(`usage: notey ${usage}`);
  };
  const json = (v: unknown) => out(JSON.stringify(v, null, 2));

  switch (cmd) {
    case "validate": {
      const issues = vault.validate();
      const errors = issues.filter((i) => i.severity === "error").length;
      const warnings = issues.length - errors;
      if (o.json) json({ errors, warnings, issues });
      else {
        for (const i of issues) out(formatIssue(i));
        out(issues.length ? `\n${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}` : "Bundle is valid.");
      }
      return errors || (o.strict && warnings) ? 1 : 0;
    }
    case "list": {
      const notes = vault.list(args[0]);
      if (o.json) return json(notes);
      for (const n of notes) out(`${n.path}\t${n.type ?? "-"}\t${n.status ?? "-"}\t${n.title}${n.outsideBundle ? "\t(outside bundle)" : ""}`);
      return 0;
    }
    case "read":
      need(1, "read <path>");
      process.stdout.write(vault.read(args[0]));
      return 0;
    case "search": {
      need(1, "search <query>");
      const results = vault.search(args.join(" "));
      if (o.json) return json(results);
      for (const r of results) {
        out(`${r.path}  ${r.title}`);
        for (const h of r.hits.slice(0, 5)) out(`  ${h.line}: ${h.text.trim()}`);
      }
      return results.length ? 0 : 1;
    }
    case "backlinks": {
      need(1, "backlinks <path>");
      const links = vault.backlinks(args[0]);
      if (o.json) return json(links);
      for (const l of links) out(`${l.path}:${l.line}: ${l.text}`);
      return 0;
    }
    case "new": {
      need(1, "new <path> [--type T] [--title T]");
      const p = vault.create(args[0], { type: o.type, title: o.title }, auto);
      return o.json ? json({ path: p }) : out(`Created ${p}`);
    }
    case "write": {
      need(1, "write <path>  (text on stdin)");
      const r = vault.write(args[0], readFileSync(0, "utf8"), auto);
      return o.json ? json(r) : out(`${r.created ? "Created" : "Wrote"} ${r.path}`);
    }
    case "rename": {
      need(2, "rename <from> <to>");
      const r = vault.rename(args[0], args[1], { ...auto, links: !o["no-links"] });
      if (o.json) return json(r);
      out(`Renamed to ${r.path}`);
      if (r.linksUpdated.length) out(`Updated links in ${r.linksUpdated.length} note${r.linksUpdated.length === 1 ? "" : "s"}`);
      return 0;
    }
    case "index": {
      const results = o.all ? vault.rebuildAllIndexes() : [vault.rebuildIndex(args[0] ?? "")];
      if (o.json) return json(results);
      for (const r of results) out(`${r.changed ? "updated  " : "unchanged"} ${r.path}`);
      return 0;
    }
    case "log": {
      need(1, "log <text> [--kind K]");
      const kinds: LogKind[] = ["Note", "Creation", "Update", "Deletion", "Rename", "Deprecation"];
      const kind = (o.kind ?? "Note") as LogKind;
      if (!kinds.includes(kind)) throw new UsageError(`--kind must be one of: ${kinds.join(", ")}`);
      vault.addLog(kind, args.join(" "));
      return 0;
    }
    case "types":
      return o.json ? json(OKF_TYPES) : out(OKF_TYPES.join("\n"));
    default:
      throw new UsageError(`unknown command "${cmd}" (see notey --help)`);
  }
}

class UsageError extends Error {}

function out(s: string): 0 {
  process.stdout.write(`${s}\n`);
  return 0;
}

function formatIssue(i: Issue) {
  return `${i.severity === "error" ? "error  " : "warning"}  ${i.path}: ${i.message}`;
}

try {
  const code = main(process.argv.slice(2));
  if (code >= 0) process.exitCode = code;
} catch (e) {
  process.stderr.write(`notey: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = e instanceof UsageError ? 2 : 1;
}
