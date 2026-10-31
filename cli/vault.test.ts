import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TOOLS } from "./mcp";
import { Vault } from "./vault";

const AUTO = { log: true, index: true };
let dir: string;

function put(rel: string, text: string) {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
}
const get = (rel: string) => readFileSync(path.join(dir, rel), "utf8");

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "notey-cli-"));
  put("concepts/okf.md", "---\ntype: Concept\ntitle: OKF\ndescription: The format\n---\n\n# OKF\n\nSee [guide](../guide.md).\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("cli vault", () => {
  it("validates like the app", () => {
    const issues = new Vault(dir).validate();
    expect(issues.map((i) => i.message)).toEqual([
      "Folder has concepts but no index.md",
      "Bundle root has no log.md",
      "Broken link → ../guide.md",
    ]);
  });

  it("creates notes from templates, logs and indexes them", () => {
    const v = new Vault(dir);
    v.rebuildAllIndexes();
    expect(v.create("guide", { type: "Guide", title: "Start" }, AUTO)).toBe("guide.md");
    expect(get("guide.md")).toContain("type: Guide");
    expect(get("log.md")).toContain("**Creation**: [Start](/guide.md)");
    expect(get("index.md")).toContain("* [Start](guide.md)");
    expect(v.validate().filter((i) => i.severity === "error")).toEqual([]);
    expect(() => v.create("x", { type: "Nope" }, AUTO)).toThrow(/unknown OKF type/);
  });

  it("renames with link updates", () => {
    const v = new Vault(dir);
    put("guide.md", "---\ntype: Guide\ntitle: G\n---\n");
    const r = v.rename("guide.md", "guides/start.md", { ...AUTO, links: true });
    expect(r.linksUpdated).toContain("concepts/okf.md");
    expect(get("concepts/okf.md")).toContain("[guide](../guides/start.md)");
    expect(get("log.md")).toContain("(was `/guide.md`)");
  });

  it("refreshes the folder index only when listing metadata changes", () => {
    const v = new Vault(dir);
    v.rebuildIndex("concepts");
    const before = get("concepts/index.md");
    v.write("concepts/okf.md", get("concepts/okf.md") + "\nMore.\n", AUTO);
    expect(get("concepts/index.md")).toBe(before);
    v.write("concepts/okf.md", get("concepts/okf.md").replace("title: OKF", "title: OKF 2"), AUTO);
    expect(get("concepts/index.md")).toContain("[OKF 2](okf.md)");
  });

  it("keeps excluded folders out of the bundle", () => {
    put(".notey.json", JSON.stringify({ excluded: ["private"] }));
    put("private/x.md", "no frontmatter");
    const v = new Vault(dir);
    expect(v.validate().some((i) => i.path.startsWith("private/"))).toBe(false);
    expect(v.list().find((n) => n.path === "private/x.md")?.outsideBundle).toBe(true);
  });

  it("rejects paths outside the vault", () => {
    expect(() => new Vault(dir).read("../secret.md")).toThrow(/escapes vault/);
  });

  it("exposes the operations as MCP tools", () => {
    const tool = (name: string) => TOOLS.find((t) => t.name === name)!;
    const v = new Vault(dir);
    expect(tool("search_notes").run(v, { query: "guide" })).toMatchObject([{ path: "concepts/okf.md" }]);
    tool("append_log").run(v, { text: "hello" });
    expect(get("log.md")).toContain("**Note**: hello");
  });
});
