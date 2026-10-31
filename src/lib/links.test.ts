import { describe, expect, it } from "vitest";
import {
  backlinks,
  headings,
  linkUpdatesForRename,
  noteTags,
  relativePath,
  rewriteLinks,
  searchVault,
  tagCounts,
} from "./links";
import { cellAt, cellOffsets, cellStart, formatTable, parseAlign, parseInline, splitRow } from "./table";
import { isExcluded, isIgnored, newConceptTemplate, validateBundle, type TreeNode } from "./okf";

describe("relativePath", () => {
  it("walks up and down folders", () => {
    expect(relativePath("a.md", "b.md")).toBe("b.md");
    expect(relativePath("x/a.md", "x/b.md")).toBe("b.md");
    expect(relativePath("x/a.md", "y/b.md")).toBe("../y/b.md");
    expect(relativePath("x/y/a.md", "b.md")).toBe("../../b.md");
    expect(relativePath("a.md", "x/y/b.md")).toBe("x/y/b.md");
    expect(relativePath("x/a.md", "x/sub/b.md")).toBe("sub/b.md");
  });
});

describe("rewriteLinks", () => {
  const files = () =>
    new Map([
      ["index.md", "* [A](notes/a.md)\n* [B](notes/b.md#part)\n* [Notes](notes/)\n"],
      ["notes/a.md", "See [B](b.md), [root](../index.md) and ![img](pic.png).\n"],
      ["notes/b.md", "Back to [A](./a.md 'x') and [A again](a.md \"title\").\n"],
      ["other/c.md", "[A](../notes/a.md) [ext](https://x.y/a.md) [anchor](#a)\n```\n[A](../notes/a.md)\n```\n"],
      ["log.md", "* **Creation**: [A](/notes/a.md)\n"],
    ]);

  it("updates links to a renamed note", () => {
    const out = linkUpdatesForRename(files(), "notes/a.md", "notes/alpha.md");
    expect(out.get("index.md")).toBe("* [A](notes/alpha.md)\n* [B](notes/b.md#part)\n* [Notes](notes/)\n");
    expect(out.get("notes/b.md")).toBe("Back to [A](./alpha.md 'x') and [A again](alpha.md \"title\").\n");
    // Code blocks are left alone, external links and anchors too.
    expect(out.get("other/c.md")).toBe("[A](../notes/alpha.md) [ext](https://x.y/a.md) [anchor](#a)\n```\n[A](../notes/a.md)\n```\n");
    // Absolute (bundle) links stay absolute.
    expect(out.get("log.md")).toBe("* **Creation**: [A](/notes/alpha.md)\n");
    // The renamed note itself has unchanged relative links in the same folder.
    expect(out.has("notes/alpha.md")).toBe(false);
  });

  it("rewrites the moved note's own links when it changes folder", () => {
    const out = linkUpdatesForRename(files(), "notes/a.md", "deep/er/a.md");
    expect(out.get("deep/er/a.md")).toBe("See [B](../../notes/b.md), [root](../../index.md) and ![img](../../notes/pic.png).\n");
    expect(out.get("notes/b.md")).toBe("Back to [A](../deep/er/a.md 'x') and [A again](../deep/er/a.md \"title\").\n");
  });

  it("handles folder renames, keeping trailing slashes and anchors", () => {
    const out = linkUpdatesForRename(files(), "notes", "my notes");
    expect(out.get("index.md")).toBe("* [A](my%20notes/a.md)\n* [B](my%20notes/b.md#part)\n* [Notes](my%20notes/)\n");
    expect(out.get("other/c.md")).toContain("[A](../my%20notes/a.md)");
    // Links between notes inside the moved folder are still valid.
    expect(out.has("my notes/a.md")).toBe(false);
  });

  it("decodes encoded targets and reference definitions", () => {
    const text = "[x](my%20note.md)\n\n[ref]: my%20note.md\n";
    expect(rewriteLinks(text, "a.md", "a.md", (p) => (p === "my note.md" ? "renamed.md" : p))).toBe("[x](renamed.md)\n\n[ref]: renamed.md\n");
  });

  it("returns the same text when nothing changes", () => {
    const text = "[a](b.md)";
    expect(rewriteLinks(text, "a.md", "a.md", (p) => p)).toBe(text);
  });
});

describe("backlinks", () => {
  it("lists linking lines", () => {
    const files = new Map([
      ["a.md", "# A\n\nsee [B](b.md)\nnothing\n[again](./b.md#x)"],
      ["b.md", "[self](b.md)"],
      ["sub/c.md", "[B](../b.md)"],
      ["d.md", "![image](b.md) only an image"],
    ]);
    expect(backlinks(files, "b.md")).toEqual([
      { path: "a.md", line: 3, text: "see [B](b.md)" },
      { path: "a.md", line: 5, text: "[again](./b.md#x)" },
      { path: "sub/c.md", line: 1, text: "[B](../b.md)" },
    ]);
  });
});

describe("headings", () => {
  it("skips frontmatter and code", () => {
    const text = "---\ntitle: x\n# not a heading\n---\n# One\ntext\n## Two **bold** ##\n```\n# code\n```\n### Three";
    expect(headings(text)).toEqual([
      { level: 1, text: "One", line: 5 },
      { level: 2, text: "Two bold", line: 7 },
      { level: 3, text: "Three", line: 11 },
    ]);
  });
});

describe("tags and search", () => {
  const files = new Map([
    ["a.md", "---\ntitle: Alpha\ntags: [git, notes]\n---\nThe quick fox\nanother Fox\n"],
    ["b.md", "---\ntags: \"#git, ops\"\n---\nnothing here\n"],
    ["fox-facts.md", "plain"],
  ]);

  it("reads tags from lists and strings", () => {
    expect(noteTags(files.get("b.md")!)).toEqual(["git", "ops"]);
    expect(tagCounts(files)).toEqual([
      { tag: "git", count: 2 },
      { tag: "notes", count: 1 },
      { tag: "ops", count: 1 },
    ]);
  });

  it("finds text case-insensitively, names first", () => {
    const r = searchVault(files, "fox");
    expect(r.map((x) => x.path)).toEqual(["fox-facts.md", "a.md"]);
    expect(r[1].hits).toEqual([
      { line: 5, text: "The quick fox", from: 10, to: 13 },
      { line: 6, text: "another Fox", from: 8, to: 11 },
    ]);
    expect(r[1].title).toBe("Alpha");
  });

  it("filters by tag", () => {
    expect(searchVault(files, "#GIT").map((x) => x.path)).toEqual(["a.md", "b.md"]);
    expect(searchVault(files, "tag:ops").map((x) => x.path)).toEqual(["b.md"]);
    expect(searchVault(files, "  ")).toEqual([]);
  });
});

describe("tables", () => {
  it("splits rows with escaped pipes and code", () => {
    expect(splitRow("| a | b \\| c | `x|y` |")).toEqual(["a", "b \\| c", "`x|y`"]);
    expect(splitRow("a|b")).toEqual(["a", "b"]);
  });

  it("aligns columns and keeps alignment markers", () => {
    expect(formatTable(["|Name|Value|", "|:-|-:|", "|longer name|1|", "|x|"])).toEqual([
      "| Name        | Value |",
      "| :---------- | ----: |",
      "| longer name | 1     |",
      "| x           |       |",
    ]);
  });

  it("finds cells", () => {
    const row = "| ab | cd |";
    expect(cellAt(row, 2)).toBe(0);
    expect(cellAt(row, 7)).toBe(1);
    expect(cellStart(row, 0)).toBe(2);
    expect(cellStart(row, 1)).toBe(7);
  });
});

describe("templates", () => {
  it("adds type sections and today's date", () => {
    const t = newConceptTemplate("Weekly", "Meeting Note", "2026-10-31");
    expect(t).toContain("type: Meeting Note\n");
    expect(t).toContain("# Weekly\n\n**Date:** 2026-10-31\n");
    expect(t).toContain("## Action items");
    expect(newConceptTemplate("X")).toMatch(/# X\n\n$/);
  });
});

describe("folders outside the bundle", () => {
  const node = (path: string, children?: TreeNode[]): TreeNode => ({ name: path.split("/").pop()!, path, is_dir: !!children, children: children ?? [] });
  const tree = [node("drafts", [node("drafts/idea.md")]), node("docs", [node("docs/a.md")]), node("index.md"), node("log.md")];
  const files = new Map([
    ["drafts/idea.md", "no frontmatter at all"],
    ["docs/a.md", "---\ntype: Concept\ntitle: A\ndescription: d\n---\n"],
    ["index.md", '---\nokf_version: "0.2"\n---\n'],
    ["log.md", "# Log\n"],
  ]);

  it("matches only top-level folders and their contents", () => {
    expect(isExcluded("drafts", ["drafts"])).toBe(true);
    expect(isExcluded("drafts/x/y.md", ["drafts"])).toBe(true);
    expect(isExcluded("drafts-old/x.md", ["drafts"])).toBe(false);
    expect(isExcluded("docs/drafts/x.md", ["drafts"])).toBe(false);
    expect(isExcluded("", ["drafts"])).toBe(false);
  });

  it("matches git-ignored files and folders", () => {
    expect(isIgnored("private/a.md", ["private/"])).toBe(true);
    expect(isIgnored("private", ["private/"])).toBe(true);
    expect(isIgnored("private-ish.md", ["private/"])).toBe(false);
    expect(isIgnored("notes/secret.md", ["notes/secret.md"])).toBe(true);
    expect(isIgnored("notes/secret.md.bak", ["notes/secret.md"])).toBe(false);
  });

  it("skips excluded folders in validation", () => {
    const all = validateBundle(tree, files).map((i) => i.path);
    expect(all).toContain("drafts/idea.md");
    expect(all).toContain("drafts/index.md");
    const without = validateBundle(tree, files, new Date(), (p) => isExcluded(p, ["drafts"])).map((i) => i.path);
    expect(without.some((p) => p.startsWith("drafts/"))).toBe(false);
    expect(without).toContain("docs/index.md");
  });
});

describe("table rendering helpers", () => {
  it("reads column alignment", () => {
    expect(parseAlign("| :-- | :-: | --: | --- |")).toEqual(["left", "center", "right", null]);
  });
  it("finds cell text offsets with and without outer pipes", () => {
    expect(cellOffsets("| a | bb |")).toEqual([2, 6]);
    expect(cellOffsets("a | b")).toEqual([0, 4]);
    expect(cellOffsets("| `x|y` | z |")).toEqual([2, 10]);
  });
  it("parses inline markdown in cells", () => {
    expect(parseInline("**bold** and `co\\|de` [x](a.md) \\|")).toEqual([
      { kind: "strong", children: [{ kind: "text", text: "bold" }] },
      { kind: "text", text: " and " },
      { kind: "code", text: "co|de" },
      { kind: "text", text: " " },
      { kind: "link", href: "a.md", children: [{ kind: "text", text: "x" }] },
      { kind: "text", text: " |" },
    ]);
    expect(parseInline("*it* ~~gone~~ snake_case_name")).toEqual([
      { kind: "em", children: [{ kind: "text", text: "it" }] },
      { kind: "text", text: " " },
      { kind: "strike", children: [{ kind: "text", text: "gone" }] },
      { kind: "text", text: " snake_case_name" },
    ]);
  });
});
