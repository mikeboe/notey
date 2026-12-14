import { describe, expect, it } from "vitest";
import { splitFrontmatter, updateFrontmatter } from "./frontmatter";
import { appendLog, buildIndexBlock, escapeLinkText, localLinks, renderIndex, resolveLink, uniqueName, validateBundle, conceptMeta, issueSummary, type TreeNode } from "./okf";
import { hasConflictMarkers, parseConflicts, resolveSegments } from "./conflict";
import { parseConfigValue, parseLog, parseStatus } from "./gitparse";

describe("frontmatter", () => {
  it("splits and parses", () => {
    const s = splitFrontmatter("---\ntype: Concept\ntags: [a, b]\n---\n# Hi\n");
    expect(s.data).toEqual({ type: "Concept", tags: ["a", "b"] });
    expect(s.body).toBe("# Hi\n");
  });

  it("returns body when no frontmatter", () => {
    expect(splitFrontmatter("# Hi").raw).toBeNull();
  });

  it("updates keys preserving order, comments and unknown keys", () => {
    const src = "---\n# keep me\ntype: Concept\ncustom: 1\ntitle: Old\n---\nBody\n";
    const out = updateFrontmatter(src, { title: "New", description: "", status: "draft" });
    expect(out).toBe("---\n# keep me\ntype: Concept\ncustom: 1\ntitle: New\nstatus: draft\n---\nBody\n");
  });

  it("adds frontmatter to a plain note", () => {
    expect(updateFrontmatter("# Hi\n", { type: "Guide" })).toBe("---\ntype: Guide\n---\n\n# Hi\n");
  });

  it("removes the block when all keys are cleared", () => {
    expect(updateFrontmatter("---\ntype: A\n---\nBody", { type: undefined })).toBe("Body");
  });
});

describe("okf index", () => {
  const block = buildIndexBlock(
    [{ name: "guides" }],
    [
      { path: "b.md", title: "Beta", type: "Concept", description: "second" },
      { path: "a b.md", title: "Alpha", type: "Concept", status: "draft" },
      { path: "c.md", title: "Gamma", type: "Playbook" },
    ],
  );

  it("groups by type and links subfolders", () => {
    expect(block).toBe(
      [
        "## Folders",
        "",
        "* [guides](guides/)",
        "",
        "## Concept",
        "",
        "* [Alpha](a%20b.md) _(draft)_",
        "* [Beta](b.md) - second",
        "",
        "## Playbook",
        "",
        "* [Gamma](c.md)",
      ].join("\n"),
    );
  });

  it("root index carries okf_version and keeps hand-written text", () => {
    const first = renderIndex(null, "", block);
    expect(first.startsWith('---\nokf_version: "0.2"\n---\n\n# Index\n')).toBe(true);
    const edited = first.replace("# Index\n", "# Index\n\nWelcome!\n");
    const second = renderIndex(edited, "", "## X");
    expect(second).toContain("Welcome!");
    expect(second).toContain("<!-- okf:index:start -->\n## X\n<!-- okf:index:end -->");
    expect(second).not.toContain("Playbook");
  });

  it("sub-folder index has no frontmatter", () => {
    expect(renderIndex(null, "guides", "x").startsWith("# guides")).toBe(true);
  });

  it("derives meta from frontmatter or heading", () => {
    expect(conceptMeta("x/my-note.md", "# Heading\n").title).toBe("Heading");
    expect(conceptMeta("x/my-note.md", "text").title).toBe("My note");
  });
});

describe("okf log", () => {
  it("creates log, groups by date newest first and dedupes", () => {
    let log = appendLog(null, "2026-10-29", "**Creation**: A");
    log = appendLog(log, "2026-10-30", "**Update**: B");
    log = appendLog(log, "2026-10-30", "**Update**: C");
    expect(appendLog(log, "2026-10-30", "**Update**: C")).toBe(log);
    expect(log).toBe(
      "# Directory Update Log\n\n## 2026-10-30\n\n* **Update**: C\n* **Update**: B\n\n## 2026-10-29\n\n* **Creation**: A\n",
    );
  });
});

describe("okf validation", () => {
  const tree: TreeNode[] = [
    { name: "a.md", path: "a.md", is_dir: false, children: [] },
    { name: "sub", path: "sub", is_dir: true, children: [{ name: "b.md", path: "sub/b.md", is_dir: false, children: [] }] },
  ];
  it("reports missing type, missing index and broken links", () => {
    const files = new Map([
      ["a.md", "---\ntitle: A\n---\n[b](sub/b.md) [x](missing.md) [web](https://x.y)"],
      ["sub/b.md", "---\ntype: Concept\ntitle: B\ndescription: d\nstatus: wip\n---\n[a](../a.md)"],
    ]);
    const msgs = validateBundle(tree, files).map((i) => `${i.path}: ${i.message}`);
    expect(msgs).toContain("a.md: Missing required `type`");
    expect(msgs).toContain("a.md: Broken link → missing.md");
    expect(msgs).toContain('sub/b.md: Invalid status "wip"');
    expect(msgs).toContain("sub/index.md: Folder has concepts but no index.md");
    expect(msgs.filter((m) => m.startsWith("sub/b.md: Broken"))).toEqual([]);
  });

  it("summarises issue counts with singular and plural", () => {
    const issue = (severity: "error" | "warning") => ({ path: "a.md", severity, message: "m" });
    expect(issueSummary([issue("error"), issue("warning"), issue("warning")])).toBe("1 error, 2 warnings");
    expect(issueSummary([issue("error"), issue("error"), issue("warning")])).toBe("2 errors, 1 warning");
    expect(issueSummary([])).toBe("0 errors, 0 warnings");
  });

  it("resolves links", () => {
    expect(resolveLink("x/y/z.md", "../a.md")).toBe("x/a.md");
    expect(resolveLink("x/y/z.md", "/tables/c%20d.md#h")).toBe("tables/c d.md");
    expect(resolveLink("x/z.md", "sub/")).toBe("x/sub/index.md");
  });
});

describe("okf link text", () => {
  it("localLinks finds links whose text contains escaped brackets", () => {
    expect(localLinks("[a\\]b](x.md)")).toEqual(["x.md"]);
    expect(localLinks("[a\\[b\\]](x.md) and [c](https://e)")).toEqual(["x.md"]);
  });

  it("escapeLinkText round-trips through localLinks as one link", () => {
    expect(escapeLinkText("a\\b [c] d")).toBe("a\\\\b \\[c\\] d");
    expect(localLinks(`[${escapeLinkText("x](y.md) [")}](z.md)`)).toEqual(["z.md"]);
  });
});

describe("conflicts", () => {
  const text = "a\n<<<<<<< HEAD\nmine\n||||||| base\norig\n=======\ntheirs\n>>>>>>> feature\nz\n";
  it("parses diff3 conflicts", () => {
    expect(hasConflictMarkers(text)).toBe(true);
    const segs = parseConflicts(text);
    expect(segs).toHaveLength(3);
    expect(segs[1]).toMatchObject({ kind: "conflict", ours: "mine\n", base: "orig\n", theirs: "theirs\n", theirsLabel: "feature" });
    expect(resolveSegments(segs, new Map([[1, "both"]]))).toBe("a\nmine\ntheirs\nz\n");
    expect(resolveSegments(segs, new Map([[1, { custom: "x\n" }]]))).toBe("a\nx\nz\n");
  });
  it("keeps unmatched markers as text", () => {
    expect(parseConflicts("<<<<<<< HEAD\nno end\n")).toEqual([{ kind: "text", text: "<<<<<<< HEAD\nno end\n" }]);
  });
});

describe("git parsing", () => {
  it("parses porcelain status", () => {
    const out = "## main...origin/main [ahead 2, behind 1]\0M  a.md\0?? new.md\0UU c.md\0R  n.md\0o.md\0";
    const s = parseStatus(out);
    expect(s.branch).toEqual({ branch: "main", upstream: "origin/main", ahead: 2, behind: 1 });
    expect(s.files.map((f) => [f.path, f.conflicted, f.untracked, f.from])).toEqual([
      ["a.md", false, false, undefined],
      ["new.md", false, true, undefined],
      ["c.md", true, false, undefined],
      ["n.md", false, false, "o.md"],
    ]);
  });
  it("parses fresh repo branch", () => {
    expect(parseStatus("## No commits yet on main\0").branch.branch).toBe("main");
  });
  it("parses log", () => {
    expect(parseLog("h1\x1fs1\x1fMe\x1f2026-01-01T00:00:00+01:00\x1fmsg\x1fHEAD -> main\x1e\n")).toEqual([
      { hash: "h1", short: "s1", author: "Me", date: "2026-01-01T00:00:00+01:00", subject: "msg", refs: "HEAD -> main" },
    ]);
  });
});

describe("uniqueName", () => {
  it("adds ` 1`, ` 2` … before the extension, from `first`", async () => {
    const taken = new Set(["a.md", "a 1.md", "a 2.md"]);
    expect(await uniqueName("b.md", (n) => taken.has(n))).toBe("b.md");
    expect(await uniqueName("a.md", (n) => taken.has(n))).toBe("a 3.md");
    expect(await uniqueName("x.md", async (n) => n === "x.md", 2)).toBe("x 2.md");
    expect(await uniqueName("noext", (n) => n === "noext")).toBe("noext 1");
  });
});

describe("parseConfigValue", () => {
  it("reads the scope and value of `git config --show-scope --get`", () => {
    expect(parseConfigValue("global\tJane Doe\n")).toEqual({ value: "Jane Doe", scope: "global" });
    expect(parseConfigValue("local\tjane@example.com\n")).toEqual({ value: "jane@example.com", scope: "local" });
    expect(parseConfigValue("odd\tx\tz\n")).toEqual({ value: "x\tz", scope: "unknown" });
  });
  it("is null when the key is unset or empty", () => {
    expect(parseConfigValue("")).toBeNull();
    expect(parseConfigValue("global\t\n")).toBeNull();
  });
});
