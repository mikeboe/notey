import { describe, expect, it } from "vitest";
import {
  backlinks,
  walkPath,
  headings,
  linkUpdatesForRename,
  noteTags,
  relativePath,
  rewriteLinks,
  searchVault,
  suggestNotes,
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

describe("walkPath", () => {
  it("resolves a literal relative path without decoding or cutting at #", () => {
    expect(walkPath("transcripts/t.md", "../meetings/a%20b #1.md")).toBe("meetings/a%20b #1.md");
    expect(walkPath("a/b/c.md", "./../d.md")).toBe("a/d.md");
    expect(walkPath("a/b.md", "/x/y.md")).toBe("x/y.md");
    expect(walkPath("a/b.md", "../../x.md")).toBeNull();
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

describe("suggestNotes", () => {
  const paths = (files: Map<string, string>, terms: string[], from = "x.md") =>
    suggestNotes(files, { from, terms }).map((s) => s.path);

  const walkthrough = () =>
    new Map([
      [
        "meetings/2026-11-04-kickoff.md",
        "---\ntitle: 2026-11-04 Kickoff\ndescription: Kickoff with ACME\ntags: [acme, meeting]\n---\npricing tiers agreed with ACME at the kickoff\n",
      ],
      ["customers/acme.md", "---\ntitle: ACME\ndescription: Customer profile\ntags: [acme, customer]\n---\nmain contact is Jane\n"],
      ["concepts/pricing.md", "---\ntags: [pricing]\n---\n# Pricing Model\n\ntiers for ACME and others\n"],
      ["daily/2026-12-01.md", "call acme about invoice\n"],
      ["assets/acme-pricing.png", "binary"],
    ]);

  it("ranks the walkthrough vault: every word must match, best field per word", () => {
    const out = suggestNotes(walkthrough(), { from: "x.md", terms: ["acme pricing"] });
    expect(out.map((s) => [s.path, s.score])).toEqual([
      ["concepts/pricing.md", 9],
      ["meetings/2026-11-04-kickoff.md", 5],
    ]);
    expect(out[1].title).toBe("2026-11-04 Kickoff");
    expect(out[1].context).toBe("pricing tiers agreed with ACME at the kickoff");
  });

  it("sums alternative terms, so a note matching both ranks first", () => {
    const out = suggestNotes(walkthrough(), { from: "x.md", terms: ["the kickoff with ACME", "tiers"] });
    expect(out.map((s) => s.path)).toEqual(["meetings/2026-11-04-kickoff.md", "concepts/pricing.md"]);
    // the 1 + kickoff 8 + with 4 + acme 4 + tiers 1
    expect(out[0].score).toBe(18);
  });

  it("ranks notes matching more terms first, even against a title prefix bonus", () => {
    const out = suggestNotes(walkthrough(), { from: "x.md", terms: ["the kickoff with ACME", "pric"] });
    expect(out.map((s) => s.path)).toEqual(["meetings/2026-11-04-kickoff.md", "concepts/pricing.md"]);
    expect(out.map((s) => s.score)).toEqual([18, 108]);
  });

  it("ranks a title match above a body-only match", () => {
    const v = new Map([
      ["a.md", "body mentions budget once\n"],
      ["b.md", "# Annual Budget\n"],
    ]);
    expect(paths(v, ["budget"])).toEqual(["b.md", "a.md"]);
  });

  it("ranks a title starting with a term above all other matches", () => {
    const v = new Map([
      ["annual.md", "---\ntitle: Annual Budget\ndescription: budget budget\ntags: [budget]\n---\nbudget\n"],
      ["budget-notes.md", "---\ntitle: Notes\ndescription: the budget\n---\n"],
      ["z/long/path/b.md", "# Budget 2026\n"],
    ]);
    const out = suggestNotes(v, { from: "x.md", terms: ["budget"] });
    expect(out.map((s) => s.path)).toEqual(["z/long/path/b.md", "annual.md", "budget-notes.md"]);
    expect(out[0].score).toBe(108);
    expect(out[2].score).toBe(6);
  });

  it("applies the title prefix bonus for any term, once", () => {
    const v = new Map([["k.md", "# Kickoff ACME\n"]]);
    expect(suggestNotes(v, { from: "x.md", terms: ["kickoff acme", "kick"] })[0].score).toBe(8 + 8 + 8 + 100);
  });

  it("compares the title prefix with punctuation stripped like the query", () => {
    const v = new Map([["p.md", "# Notes: Pricing\n"]]);
    expect(suggestNotes(v, { from: "x.md", terms: ["notes: pricing"] })[0].score).toBe(8 + 8 + 100);
    expect(suggestNotes(v, { from: "x.md", terms: ["notes pricing"] })[0].score).toBe(8 + 8 + 100);
  });

  it("matches the file name without folder and extension", () => {
    const v = new Map([
      ["notes/roadmap-2027.md", "---\ntitle: Plans\n---\n"],
      ["notes/other.mdx", "---\ntitle: Other\n---\nnothing here\n"],
    ]);
    const out = suggestNotes(v, { from: "x.md", terms: ["roadmap"] });
    expect(out.map((s) => [s.path, s.score])).toEqual([["notes/roadmap-2027.md", 6]]);
    expect(paths(v, ["md"])).toEqual([]);
    expect(paths(v, ["notes"])).toEqual([]);
    expect(paths(v, ["other"])).toEqual(["notes/other.mdx"]);
  });

  it("never returns the current note and ranks only Markdown notes", () => {
    expect(paths(walkthrough(), ["acme"], "customers/acme.md")).not.toContain("customers/acme.md");
    expect(paths(walkthrough(), ["acme"])).toContain("customers/acme.md");
    expect(paths(walkthrough(), ["acme"]).some((p) => p.endsWith(".png"))).toBe(false);
  });

  it("returns at most 20 notes, or the given limit", () => {
    const v = new Map(Array.from({ length: 25 }, (_, i) => [`n${String(i).padStart(2, "0")}.md`, "foo\n"] as const));
    expect(suggestNotes(v, { from: "x.md", terms: ["foo"] })).toHaveLength(20);
    expect(suggestNotes(v, { from: "x.md", terms: ["foo"], limit: 5 })).toHaveLength(5);
  });

  it("strips punctuation around words and ignores terms without words", () => {
    expect(paths(walkthrough(), ["acme,"])[0]).toBe("customers/acme.md");
    expect(paths(walkthrough(), ["„acme!“  (pricing)"])).toEqual(["concepts/pricing.md", "meetings/2026-11-04-kickoff.md"]);
    expect(paths(walkthrough(), ["..., !", "  "])).toEqual([]);
    expect(paths(walkthrough(), [])).toEqual([]);
  });

  it("breaks ties by shorter path, then alphabetically", () => {
    const v = new Map([
      ["zz.md", "word\n"],
      ["aa/b.md", "word\n"],
      ["ab.md", "word\n"],
    ]);
    expect(paths(v, ["word"])).toEqual(["ab.md", "zz.md", "aa/b.md"]);
  });

  it("treats regex characters as plain text", () => {
    const v = new Map([
      ["a.md", "formula (a+b)*[c]\n"],
      ["b.md", "plain\n"],
      ["c.md", "cost x$y, choice c|d, anchor ^z\n"],
      ["d.md", "aab\n"],
    ]);
    expect(() => suggestNotes(v, { from: "x.md", terms: ["(a+", "[c", "a+b", "x$y", "c|d", "^z"] })).not.toThrow();
    expect(paths(v, ["(a+"])).toEqual(["a.md"]);
    expect(paths(v, ["x$y"])).toEqual(["c.md"]);
    expect(paths(v, ["c|d"])).toEqual(["c.md"]);
    expect(paths(v, ["^z"])).toEqual(["c.md"]);
    expect(paths(v, ["a+b"])).toEqual(["a.md"]);
    expect(paths(v, ["a+b"])).not.toContain("d.md");
  });

  it("ranks a note with broken frontmatter on its path and body", () => {
    const v = new Map([["broken-acme.md", "---\ntitle: [unclosed\n---\nsome acme text\n"]]);
    expect(() => paths(v, ["acme"])).not.toThrow();
    // Title falls back to the file name ("Broken acme"), so acme scores as a title match.
    expect(suggestNotes(v, { from: "x.md", terms: ["acme"] })[0].score).toBe(8);
  });

  describe("context line", () => {
    const ctx = (text: string, terms: string[]) => suggestNotes(new Map([["n/note.md", text]]), { from: "x.md", terms })[0].context;

    it("is the first trimmed body line containing a query word", () => {
      expect(ctx("---\ntitle: Note\n---\nintro\n   see ACME here  \nacme again\n", ["acme", "zzz"])).toBe("see ACME here");
      expect(ctx("---\ntitle: Note\n---\nfirst\nsecond pricing\n", ["note pricing"])).toBe("second pricing");
    });

    it("falls back to type and tags, then description, then empty", () => {
      const meta = "title: Acme\ndescription: The customer";
      expect(ctx(`---\n${meta}\ntype: Customer\ntags: [a, b]\n---\nbody\n`, ["acme"])).toBe("Customer · #a #b");
      expect(ctx(`---\n${meta}\ntags: [a]\n---\nbody\n`, ["acme"])).toBe("#a");
      expect(ctx(`---\n${meta}\ntype: Customer\n---\nbody\n`, ["acme"])).toBe("Customer");
      expect(ctx(`---\n${meta}\n---\nbody\n`, ["acme"])).toBe("The customer");
      expect(ctx("---\ntitle: Acme\n---\nbody\n", ["acme"])).toBe("");
    });

    it("trims a long line to 30 characters before the match and 120 in total", () => {
      const line = `${"x".repeat(50)} target ${"y".repeat(200)}`;
      const c = ctx(`${line}\n`, ["target"]);
      expect(c.length).toBeLessThanOrEqual(120);
      expect(c.startsWith("…")).toBe(true);
      expect(c.indexOf("target")).toBe(1 + 30);
      expect(c.endsWith("…")).toBe(true);
      expect(ctx("short target line\n", ["target"])).toBe("short target line");
    });

    it("keeps the excerpt aligned when lowercasing changes the length", () => {
      const c = ctx(`${"İ".repeat(40)} target ${"y".repeat(10)}\n`, ["target"]);
      expect(c).toBe(`…${"İ".repeat(29)} target ${"y".repeat(10)}`);
      expect(ctx(`İİ target\n`, ["target"])).toBe("İİ target");
    });

    it("builds context only for the kept notes, without changing order or text", () => {
      // 300 notes whose first line lowercases to a different length ("İ"), the slow context path.
      const id = (i: number) => String(i).padStart(3, "0");
      const v = new Map<string, string>();
      for (let i = 0; i < 300; i++) {
        const head = i % 50 === 0 ? `---\ntitle: Kahve ${id(i)}\n---\n` : "";
        v.set(`n${id(i)}.md`, `${head}İstanbul notları\nbir kahve daha ${id(i)}\n`);
      }
      const got = suggestNotes(v, { from: "x.md", terms: ["kahve"] });
      const titled = [0, 50, 100, 150, 200, 250];
      const rest = Array.from({ length: 14 }, (_, k) => k + 1);
      expect(got).toEqual([
        ...titled.map((i) => ({ path: `n${id(i)}.md`, title: `Kahve ${id(i)}`, context: `bir kahve daha ${id(i)}`, score: 108 })),
        ...rest.map((i) => ({ path: `n${id(i)}.md`, title: `N${id(i)}`, context: `bir kahve daha ${id(i)}`, score: 1 })),
      ]);
    });
  });

  describe("ranking test set", () => {
    const vault = new Map([
      ["index.md", '---\nokf_version: "0.2"\n---\n# Knowledge base\n\nEntry point.\n'],
      ["customers/acme.md", "---\ntype: Customer\ntitle: ACME Corp\ndescription: Industrial customer in Munich\ntags: [customer, manufacturing]\n---\nMain contact is Jane Doe, head of procurement.\n"],
      ["customers/globex.md", "---\ntype: Customer\ntitle: Globex\ndescription: Logistics customer\ntags: [customer, logistics]\n---\nContract renewal due in March.\n"],
      ["meetings/2026-11-04-kickoff.md", "---\ntitle: 2026-11-04 Kickoff\ndescription: Kickoff with ACME\ntags: [acme, meeting]\n---\nPricing tiers agreed with ACME.\nNext step: security review.\n"],
      ["meetings/2026-12-02-retro.md", "---\ntitle: 2026-12-02 Sprint Retro\ntags: [meeting, team]\n---\nDeploys were slow; we will try canary releases.\n"],
      ["concepts/pricing.md", "---\ntype: Concept\ntags: [pricing]\n---\n# Pricing Model\n\nTiers for ACME and others: basic, pro, enterprise.\n"],
      ["concepts/canary-release.md", "---\ntype: Concept\ntitle: Canary Release\ndescription: Shift a small share of traffic to a new version first\ntags: [deployment]\n---\nRoll back automatically when error rates rise.\n"],
      ["concepts/zero-trust.md", "---\ntype: Concept\ntitle: Zero Trust\ndescription: Never trust the network, verify every request\ntags: [security]\n---\nIdentity-aware proxies replace the VPN.\n"],
      ["runbooks/database-failover.md", "---\ntype: Runbook\ntitle: Database Failover\ndescription: Promote the replica when the primary is down\ntags: [postgres, operations]\n---\n1. Check replication lag.\n2. Promote the replica.\n"],
      ["runbooks/certificate-rotation.md", "---\ntype: Runbook\ntitle: Certificate Rotation\ntags: [security, operations]\n---\nRotate TLS certificates before they expire.\n"],
      ["projects/onboarding-revamp.md", "---\ntype: Project\ntitle: Onboarding Revamp\ndescription: New signup flow for trial users\ntags: [product]\n---\nGoal: raise trial conversion by 20 %.\n"],
      ["projects/data-platform.md", "---\ntype: Project\ntitle: Data Platform\ndescription: Central warehouse on Postgres and dbt\ntags: [data, postgres]\n---\nIngest events from all products.\n"],
      ["people/jane-doe.md", "---\ntype: Person\ntitle: Jane Doe\ntags: [contact]\n---\nHead of procurement at ACME.\n"],
      ["daily/2026-12-01.md", "Call acme about the invoice. Read about zero trust networking.\n"],
      ["reading/postgres-internals.md", "# Notes on Postgres internals\n\nMVCC, vacuum and WAL replication.\n"],
      ["attachments/acme-logo.png", "binary"],
    ]);
    const cases: [string[], string][] = [
      [["acme"], "customers/acme.md"],
      [["acme pricing"], "concepts/pricing.md"],
      [["kickoff"], "meetings/2026-11-04-kickoff.md"],
      [["canary"], "concepts/canary-release.md"],
      [["zero trust"], "concepts/zero-trust.md"],
      [["failover"], "runbooks/database-failover.md"],
      [["replica postgres"], "runbooks/database-failover.md"],
      [["tls"], "runbooks/certificate-rotation.md"],
      [["signup"], "projects/onboarding-revamp.md"],
      [["warehouse"], "projects/data-platform.md"],
      [["jane"], "people/jane-doe.md"],
      [["procurement acme"], "people/jane-doe.md"],
      [["retro"], "meetings/2026-12-02-retro.md"],
      [["wal replication"], "reading/postgres-internals.md"],
      [["the kickoff with ACME", "pric"], "meetings/2026-11-04-kickoff.md"],
    ];
    it.each(cases)("%j puts %s in the top 3", (terms, expected) => {
      expect(suggestNotes(vault, { from: "index.md", terms }).slice(0, 3).map((s) => s.path)).toContain(expected);
    });
  });

  describe("related notes (empty terms)", () => {
    const from = "meetings/kickoff.md";
    const related = () =>
      new Map([
        [
          from,
          "---\ntype: Meeting Note\ntags: [acme, Meeting, q4]\n---\nSee [ACME](../customers/acme.md), [Roadmap](/plans/roadmap.md#goals) and [L](linked.md).\n",
        ],
        ["customers/acme.md", "---\ntags: [acme]\n---\nalready linked, relative\n"],
        ["plans/roadmap.md", "---\ntags: [acme, meeting, q4]\n---\nalready linked, absolute\n"],
        ["meetings/linked.md", "---\ntags: [acme]\n---\nalready linked, sibling\n"],
        ["concepts/two.md", "---\ntype: Concept\ntags: [acme, meeting]\n---\ntwo shared tags\n"],
        ["concepts/one.md", "---\ntags: [q4]\n---\none shared tag\n"],
        ["daily/both.md", "---\ntags: [ACME]\n---\nshares a tag and links [k](../meetings/kickoff.md)\n"],
        ["meetings/shared.md", "---\ntags: [q4]\n---\nsibling sharing a tag\n"],
        ["daily/d.md", "links [k](../meetings/kickoff.md)\n"],
        ["daily/abs.md", "links [k](/meetings/kickoff.md)\n"],
        ["meetings/other.md", "---\ndescription: A sibling\n---\nplain sibling\n"],
        ["meetings/photo.png", "binary"],
        ["unrelated/x.md", "---\ntags: [other]\n---\nnothing in common, links [n](../meetings/other.md)\n"],
      ]);

    it("lists notes sharing tags first, more shared tags first (F2 AC1)", () => {
      const out = paths(related(), [], from);
      expect(out[0]).toBe("concepts/two.md");
      // One shared tag each (case-insensitive): shorter path first, then alphabetical.
      expect(out.slice(1, 4)).toEqual(["daily/both.md", "concepts/one.md", "meetings/shared.md"]);
    });

    it("follows with backlinks, then same-folder notes, each note once (F2 AC2)", () => {
      const out = paths(related(), [], from);
      expect(out).toEqual([
        "concepts/two.md",
        "daily/both.md",
        "concepts/one.md",
        "meetings/shared.md",
        "daily/d.md",
        "daily/abs.md",
        "meetings/other.md",
      ]);
      expect(new Set(out).size).toBe(out.length);
      const scores = suggestNotes(related(), { from, terms: [] }).map((s) => s.score);
      expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    });

    it("excludes notes the current note already links to, relative and absolute (F2 AC3)", () => {
      const out = paths(related(), [], from);
      expect(out).not.toContain("customers/acme.md");
      expect(out).not.toContain("plans/roadmap.md");
      expect(out).not.toContain("meetings/linked.md");
      expect(out).not.toContain(from);
      expect(out).not.toContain("meetings/photo.png");
      expect(out).not.toContain("unrelated/x.md");
    });

    it("excludes a percent-encoded link target and ignores a malformed one", () => {
      const v = new Map([
        [from, "See [n](my%20note.md) and [b](bad%zz.md).\n"],
        ["meetings/my note.md", "linked, encoded\n"],
        ["meetings/bad%zz.md", "malformed link target\n"],
        ["meetings/other.md", "plain sibling\n"],
      ]);
      const out = paths(v, [], from);
      expect(out).not.toContain("meetings/my note.md");
      expect(out).toContain("meetings/other.md");
    });

    it("lists same-folder notes of a note at the vault root, not notes in subfolders", () => {
      const v = new Map([
        ["k.md", "# K\n"],
        ["r.md", "# R\n"],
        ["d/x.md", "# X\n"],
      ]);
      expect(paths(v, [], "k.md")).toEqual(["r.md"]);
    });

    it("returns [] for a note without tags, backlinks or siblings (F2 AC4)", () => {
      const v = new Map([
        ["alone/note.md", "# Alone\n"],
        ["other/a.md", "---\ntags: [x]\n---\nlinks [b](b.md)\n"],
        ["other/b.md", "# B\n"],
      ]);
      expect(suggestNotes(v, { from: "alone/note.md", terms: [] })).toEqual([]);
    });

    it("still lists siblings when the current note is not in files", () => {
      expect(paths(related(), [], "meetings/new.md")).toEqual(["meetings/other.md", "meetings/linked.md", "meetings/shared.md", "meetings/kickoff.md"]);
    });

    it("shows type and tags as the context line, else the description", () => {
      const out = suggestNotes(related(), { from, terms: [] });
      expect(out.find((s) => s.path === "concepts/two.md")?.context).toBe("Concept · #acme #meeting");
      expect(out.find((s) => s.path === "meetings/other.md")?.context).toBe("A sibling");
      expect(out.find((s) => s.path === "daily/d.md")?.context).toBe("");
    });

    it("treats terms with only punctuation or brackets as empty", () => {
      expect(paths(related(), ["", "  ", "[[", "…!"], from)).toEqual(paths(related(), [], from));
    });

    it("returns at most 20 related notes, or the given limit", () => {
      const v = new Map(Array.from({ length: 25 }, (_, i) => [`f/n${String(i).padStart(2, "0")}.md`, "x\n"] as const));
      expect(suggestNotes(v, { from: "f/n00.md", terms: [] })).toHaveLength(20);
      expect(suggestNotes(v, { from: "f/n00.md", terms: [], limit: 5 }).map((s) => s.path)).toEqual([
        "f/n01.md",
        "f/n02.md",
        "f/n03.md",
        "f/n04.md",
        "f/n05.md",
      ]);
    });

    it("sees edits of the current note's tags and links (cached records follow the text)", () => {
      const v = related();
      paths(v, [], from);
      v.set(from, "---\ntags: [other]\n---\nno links now\n");
      const out = paths(v, [], from);
      expect(out[0]).toBe("unrelated/x.md");
      // The sibling was excluded as a link target before the edit; now it is a plain sibling.
      expect(out).toContain("meetings/linked.md");
      expect(out).not.toContain("customers/acme.md");
    });
  });

  it("ranks 2,000 notes of 500 words within the latency budget", () => {
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const vocab = Array.from({ length: 3000 }, (_, i) => `w${i.toString(36)}${"abcdefgh"[i % 8]}`);
    const pick = () => vocab[Math.floor(rand() * vocab.length)];
    const vault = () => {
      const files = new Map<string, string>();
      for (let i = 0; i < 2000; i++) {
        const body = Array.from({ length: 50 }, () => Array.from({ length: 10 }, pick).join(" ")).join("\n");
        const text = `---\ntitle: Note ${pick()} ${i}\ndescription: ${pick()} ${pick()}\ntags: [${pick()}, ${pick()}]\n---\n${body}\n`;
        // Flat strings like file reads produce, so the timing does not include V8 rope flattening.
        text.indexOf("\0");
        files.set(`folder${i % 20}/note-${i}.md`, text);
      }
      return files;
    };
    const files = vault();
    const changed = vault();
    // First call in the process: the YAML parser and this code are not JIT-compiled yet.
    let t0 = performance.now();
    suggestNotes(changed, { from: "x.md", terms: [pick()] });
    const cold = performance.now() - t0;
    // First call after a vault change: every text differs, so every record is rebuilt.
    t0 = performance.now();
    suggestNotes(files, { from: "x.md", terms: [pick()] });
    const rebuild = performance.now() - t0;
    const times: number[] = [];
    for (let i = 0; i < 30; i++) {
      const terms = i % 2 ? [`${pick()} ${pick()}`] : [pick()];
      const t = performance.now();
      suggestNotes(files, { from: "x.md", terms });
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    const median = times[15];
    const p95 = times[Math.ceil(times.length * 0.95) - 1];
    console.info(`suggestNotes 2,000 notes: cold ${cold.toFixed(1)} ms, rebuild ${rebuild.toFixed(1)} ms, median ${median.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms`);
    expect(median).toBeLessThanOrEqual(20);
    expect(p95).toBeLessThanOrEqual(50);
    // Empty terms (related notes): the first call also collects every note's outgoing links.
    t0 = performance.now();
    suggestNotes(files, { from: "folder0/note-0.md", terms: [] });
    const relatedFirst = performance.now() - t0;
    const related: number[] = [];
    for (let i = 0; i < 30; i++) {
      const t = performance.now();
      suggestNotes(files, { from: `folder${i % 20}/note-${i}.md`, terms: [] });
      related.push(performance.now() - t);
    }
    related.sort((a, b) => a - b);
    const relatedMedian = related[15];
    console.info(`suggestNotes 2,000 notes, empty terms: first ${relatedFirst.toFixed(1)} ms, median ${relatedMedian.toFixed(2)} ms`);
    expect(relatedMedian).toBeLessThanOrEqual(20);
    expect(relatedFirst).toBeLessThanOrEqual(300);
    // Empty terms on a fresh cache scope: records and outgoing links are all built in this call.
    t0 = performance.now();
    suggestNotes(files, { from: "folder0/note-0.md", terms: [], scope: "fresh-related-scope" });
    const relatedCold = performance.now() - t0;
    expect(relatedCold).toBeLessThanOrEqual(500);
    // SDD cold-build target is 300 ms; the 500 ms cold bound also covers JIT and YAML warm-up on a fresh process.
    expect(rebuild).toBeLessThanOrEqual(300);
    expect(cold).toBeLessThanOrEqual(500);
  });
});
