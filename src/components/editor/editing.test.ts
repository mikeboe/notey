import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type Transaction, type TransactionSpec } from "@codemirror/state";
import { insertNewlineContinueMarkup, markdown } from "@codemirror/lang-markdown";
import { CompletionContext, type Completion, type CompletionResult } from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import { INLINE_LINK, type NoteSuggestion } from "@/lib/links";
import { localLinks } from "@/lib/okf";
import {
  autoOpensSectionCompletion,
  dismissSectionItem,
  linkCompletionSource,
  linkInsertion,
  markExplicitSectionOpen,
  markSectionNavigation,
  sectionDismissal,
  sectionExplicitOpen,
  sectionNavigation,
  shouldOpenSectionCompletion,
  tabInSectionPopup,
  untouchedSectionPopup,
  type LinkTargets,
} from "./editing";

const suggestion = (path: string, title: string, score: number, context = ""): NoteSuggestion => ({ path, title, context, score });

/** A fixed suggester: returns `list` for any non-empty term, records what it was asked. */
function stubTargets(list: NoteSuggestion[], extra: Partial<LinkTargets> = {}) {
  const asked: string[][] = [];
  const targets: LinkTargets = {
    from: "notes/meetings/kickoff.md",
    prefix: "notes/",
    files: ["notes/meetings/kickoff.md", "notes/concepts/pricing.md", "notes/img/logo.png"],
    suggest: (terms) => (asked.push(terms), terms.some((t) => t.trim()) ? list : []),
    ...extra,
  };
  return { targets, asked };
}

/** `doc` with the cursor at `|` (removed from the text), with the T4 dismissal field. */
function stateAt(doc: string): EditorState {
  const pos = doc.indexOf("|");
  return EditorState.create({
    doc: doc.slice(0, pos) + doc.slice(pos + 1),
    selection: { anchor: pos },
    extensions: [sectionDismissal, sectionNavigation, sectionExplicitOpen],
  });
}

/** Runs the source on `state` at its cursor. */
function run(state: EditorState, targets: () => Promise<LinkTargets | null>): Promise<CompletionResult | null> {
  return linkCompletionSource(targets)(new CompletionContext(state, state.selection.main.head, false));
}

/** Runs the source on `doc`, with the cursor at `|` (removed from the text). */
async function complete(
  doc: string,
  targets: () => Promise<LinkTargets | null>,
): Promise<{ state: EditorState; result: CompletionResult | null }> {
  const state = stateAt(doc);
  return { state, result: await run(state, targets) };
}

const ranked = [
  suggestion("notes/concepts/pricing.md", "Pricing Model", 30, "Concept · #pricing"),
  suggestion("notes/meetings/2026-11-04-kickoff.md", "2026-11-04 Kickoff", 20, "pricing tiers agreed with ACME"),
  suggestion("notes/acme.md", "ACME", 5),
];

describe("link completion: [[ trigger", () => {
  it("lists the suggester's notes in its order, unfiltered", async () => {
    const { targets, asked } = stubTargets(ranked);
    const { result } = await complete("See [[acme|", async () => targets);
    expect(asked).toEqual([["acme"]]);
    expect(result).not.toBeNull();
    expect(result!.from).toBe("See [[".length);
    expect(result!.filter).toBe(false);
    expect(result!.validFor).toBeUndefined();
    expect(result!.options.map((o) => o.label)).toEqual(["Pricing Model", "2026-11-04 Kickoff", "ACME"]);
  });

  it("shows the vault-relative path as detail, shortened from the left when long", async () => {
    const long = `notes/${"deep/".repeat(12)}note.md`;
    const { targets } = stubTargets([ranked[0]!, suggestion(long, "Deep", 1)]);
    const { result } = await complete("[[p|", async () => targets);
    const [first, second] = result!.options as Completion[];
    expect(first!.detail).toBe("concepts/pricing.md");
    expect(second!.detail!.startsWith("…")).toBe(true);
    expect(second!.detail!.endsWith("deep/note.md")).toBe(true);
    expect(second!.detail!.length).toBeLessThan(long.length);
  });

  it("returns null when targets() resolves to null (vault not ready)", async () => {
    const { result } = await complete("[[acme|", async () => null);
    expect(result).toBeNull();
  });

  it("returns null when nothing is suggested (no popup)", async () => {
    const { targets } = stubTargets([]);
    expect((await complete("[[acme|", async () => targets)).result).toBeNull();
    const { targets: t2 } = stubTargets(ranked);
    expect((await complete("[[|", async () => t2)).result).toBeNull();
  });

  it("shows related notes for [[ with nothing typed when the suggester has any", async () => {
    const asked: string[][] = [];
    const { targets } = stubTargets([], { suggest: (terms) => (asked.push(terms), terms.some((t) => t.trim()) ? [] : ranked) });
    const { result } = await complete("See [[|", async () => targets);
    expect(asked).toEqual([[""]]);
    expect(result!.from).toBe("See [[".length);
    expect(result!.options.map((o) => o.label)).toEqual(["Pricing Model", "2026-11-04 Kickoff", "ACME"]);
  });

  it("returns null without a trigger and does not ask for targets", async () => {
    let called = 0;
    const { result } = await complete("plain text acme|", async () => (called++, stubTargets(ranked).targets));
    expect(result).toBeNull();
    expect(called).toBe(0);
  });

  it("does not trigger once the brackets are closed", async () => {
    const { targets } = stubTargets(ranked);
    expect((await complete("[[acme]] more|", async () => targets)).result).toBeNull();
  });
});

describe("linkInsertion", () => {
  const note = suggestion("notes/concepts/pricing model.md", "Pricing Model", 1);

  it("replaces [[q with [Title](encoded relative path) and puts the cursor after it", () => {
    const doc = "See [[pri";
    const state = EditorState.create({ doc });
    const spec = linkInsertion({ kind: "wiki", from: 4, to: doc.length }, note, "notes/meetings/kickoff.md", state);
    const next = state.update(spec).state;
    const link = "[Pricing Model](../concepts/pricing%20model.md)";
    expect(next.doc.toString()).toBe(`See ${link}`);
    expect(next.selection.main.head).toBe(4 + link.length);
  });

  it("also swallows a following ]] (auto-closed brackets)", () => {
    const doc = "See [[pri]] now";
    const state = EditorState.create({ doc });
    const spec = linkInsertion({ kind: "wiki", from: 4, to: 9 }, note, "notes/meetings/kickoff.md", state);
    const next = state.update(spec).state;
    expect(next.doc.toString()).toBe("See [Pricing Model](../concepts/pricing%20model.md) now");
    expect(next.selection.main.head).toBe(next.doc.toString().indexOf(" now"));
  });
});

describe("linkInsertion: link text escaping", () => {
  it("escapes brackets in the title so it cannot disguise an external link", () => {
    const doc = "[[x";
    const state = EditorState.create({ doc });
    const note = suggestion("a.md", "x](https://e) [", 1);
    const next = state.update(linkInsertion({ kind: "wiki", from: 0, to: doc.length }, note, "b.md", state)).state;
    const text = next.doc.toString();
    expect(text).toBe("[x\\](https://e) \\[](a.md)");
    // Every inline link, external ones included: unescaped, the title would add a link to https://e.
    expect([...text.matchAll(INLINE_LINK)].map((m) => m[2])).toEqual(["a.md"]);
    expect(localLinks(text)).toEqual(["a.md"]);
  });

  it("collapses line breaks in the title to a space", () => {
    const doc = "- ";
    const state = EditorState.create({ doc });
    const note = suggestion("a.md", "one\r\ntwo\nthree", 1);
    const next = state.update(linkInsertion({ kind: "section-item", from: 2, to: 2 }, note, "b.md", state)).state;
    expect(next.doc.toString()).toBe("- [one two three](a.md)");
  });
});

describe("linkInsertion: ]( targets", () => {
  const note = suggestion("notes/concepts/pricing model.md", "Pricing Model", 1);

  it("replaces only the typed target with the encoded relative path, link text untouched", () => {
    const doc = "See [the pricing](part) now";
    const state = EditorState.create({ doc });
    const from = doc.indexOf("part");
    const spec = linkInsertion({ kind: "inline-target", from, to: from + 4 }, note, "notes/meetings/kickoff.md", state);
    const next = state.update(spec).state;
    expect(next.doc.toString()).toBe("See [the pricing](../concepts/pricing%20model.md) now");
    expect(next.selection.main.head).toBe(next.doc.toString().indexOf(" now"));
  });

  it("inserts the closing ) when none follows, cursor after it", () => {
    for (const [doc, kind] of [
      ["[x](p", "inline-target"],
      ["text](p", "bare-target"],
    ] as const) {
      const state = EditorState.create({ doc });
      const next = state.update(
        linkInsertion({ kind, from: doc.length - 1, to: doc.length }, note, "notes/meetings/kickoff.md", state),
      ).state;
      const expected = `${doc.slice(0, -1)}../concepts/pricing%20model.md)`;
      expect(next.doc.toString(), kind).toBe(expected);
      expect(next.selection.main.head, kind).toBe(expected.length);
    }
  });

  it("inserts a ) before following text that is not a )", () => {
    const doc = "[x](p more";
    const state = EditorState.create({ doc });
    const next = state.update(
      linkInsertion({ kind: "inline-target", from: 4, to: 5 }, note, "notes/meetings/kickoff.md", state),
    ).state;
    expect(next.doc.toString()).toBe("[x](../concepts/pricing%20model.md) more");
    expect(next.selection.main.head).toBe(next.doc.toString().indexOf(" more"));
  });

  it("fills an empty target and steps over the existing )", () => {
    const doc = "[x]()";
    const state = EditorState.create({ doc });
    const next = state.update(linkInsertion({ kind: "bare-target", from: 4, to: 4 }, note, "notes/a.md", state)).state;
    expect(next.doc.toString()).toBe("[x](concepts/pricing%20model.md)");
    expect(next.selection.main.head).toBe(next.doc.length);
  });
});

describe("link completion: ]( triggers", () => {
  const files = [
    "notes/meetings/kickoff.md",
    "notes/concepts/pricing.md",
    "notes/img/logo.png",
    "notes/img/Pricing-Chart.PNG",
    "notes/meetings/agenda.pdf",
  ];

  it("[some text]( ranks by the link text, from at the target start, titles as labels", async () => {
    const { targets, asked } = stubTargets(ranked);
    const { result } = await complete("See [some text](|", async () => targets);
    expect(asked).toEqual([["some text"]]);
    expect(result!.from).toBe("See [some text](".length);
    expect(result!.filter).toBe(false);
    expect(result!.validFor).toBeUndefined();
    const notes = (result!.options as Completion[]).slice(0, 3);
    expect(notes.map((o) => o.label)).toEqual(["Pricing Model", "2026-11-04 Kickoff", "ACME"]);
    expect(notes[0]!.detail).toBe("concepts/pricing.md");
  });

  it("[some text](part ranks by the text and the typed target", async () => {
    const { targets, asked } = stubTargets(ranked);
    const { result } = await complete("[some text](part|", async () => targets);
    expect(asked).toEqual([["some text", "part"]]);
    expect(result!.from).toBe("[some text](".length);
  });

  it("keeps an escaped bracket in the link text", async () => {
    const { targets, asked } = stubTargets(ranked);
    await complete(String.raw`[a \] b](|`, async () => targets);
    expect(asked).toEqual([[String.raw`a \] b`]]);
  });

  it("lists non-note files after the notes, matched against the target only, relative to the note", async () => {
    const { targets } = stubTargets(ranked, { files });
    const { result } = await complete("[logo](pric|", async () => targets);
    expect(result!.options.map((o) => o.label)).toEqual(["Pricing Model", "2026-11-04 Kickoff", "ACME", "../img/Pricing-Chart.PNG"]);
    const empty = await complete("[logo](|", async () => stubTargets(ranked, { files }).targets);
    expect(empty.result!.options.map((o) => o.label).slice(3)).toEqual(["../img/logo.png", "../img/Pricing-Chart.PNG", "agenda.pdf"]);
  });

  it("matches a typed encoded target against the encoded path", async () => {
    const { targets } = stubTargets([], { files: ["notes/img/my logo.png", "notes/img/other.png"] });
    const encoded = await complete("[x](my%20lo|", async () => targets);
    expect(encoded.result!.options.map((o) => o.label)).toEqual(["../img/my logo.png"]);
    const raw = await complete("[x](my lo|", async () => targets);
    expect(raw.result).toBeNull(); // whitespace ends the target: no trigger
  });

  it("does not trigger on an escaped \\](", async () => {
    for (const doc of [String.raw`literal \](p|`, String.raw`[a \](|`]) {
      let called = 0;
      const { result } = await complete(doc, async () => (called++, stubTargets(ranked).targets));
      expect(result, doc).toBeNull();
      expect(called, doc).toBe(0);
    }
  });

  it("caps the files at 20", async () => {
    const many = Array.from({ length: 30 }, (_, i) => `notes/img/f${i}.png`);
    const { targets } = stubTargets([], { files: many });
    const { result } = await complete("[x](|", async () => targets);
    expect(result!.options).toHaveLength(20);
  });

  it("a picked file fills only the target, up to the cursor", () => {
    const doc = "[the logo](lo) end";
    const state = EditorState.create({ doc });
    const from = "[the logo](".length;
    const spec = linkInsertion({ kind: "inline-target", from, to: from + 2 }, { path: "notes/img/my logo.png", title: "my logo.png" }, "notes/meetings/kickoff.md", state);
    expect(state.update(spec).state.doc.toString()).toBe("[the logo](../img/my%20logo.png) end");
  });

  it("![alt]( behaves like any inline target", async () => {
    const { targets, asked } = stubTargets(ranked, { files });
    const { result } = await complete("![alt](|", async () => targets);
    expect(asked).toEqual([["alt"]]);
    expect(result!.from).toBe("![alt](".length);
    expect(result!.options[0]!.label).toBe("Pricing Model");
  });

  it("]( without a recoverable [text is a bare target ranked by the target", async () => {
    const { targets, asked } = stubTargets(ranked);
    const { result } = await complete("text](pa|", async () => targets);
    expect(asked).toEqual([["pa"]]);
    expect(result!.from).toBe("text](".length);
  });

  it("[[ still wins over a ]( earlier on the line", async () => {
    const { targets, asked } = stubTargets(ranked);
    const { result } = await complete("[a](b) [[acme|", async () => targets);
    expect(asked).toEqual([["acme"]]);
    expect(result!.from).toBe("[a](b) [[".length);
  });

  it("returns null when no note and no file matches", async () => {
    const { targets } = stubTargets([], { files: ["notes/img/logo.png"] });
    expect((await complete("[text](zzz|", async () => targets)).result).toBeNull();
  });

  it("returns null without a trigger and does not ask for targets", async () => {
    for (const doc of ["plain text|", "[text] more|", "[text](target) more|", "[text](target)|"]) {
      let called = 0;
      const { result } = await complete(doc, async () => (called++, stubTargets(ranked).targets));
      expect(result, doc).toBeNull();
      expect(called, doc).toBe(0);
    }
  });
});

describe("link completion: section items (T4)", () => {
  /** Returns `ranked` for every query, also an empty one (related notes). */
  const always = () => {
    const asked: string[][] = [];
    const targets: LinkTargets = { ...stubTargets([]).targets, suggest: (terms) => (asked.push(terms), ranked) };
    return { targets, asked };
  };

  it("an empty item under ## Related terms lists related notes (F5 AC1)", async () => {
    const { targets, asked } = always();
    const doc = "# Term\n\nText\n\n## Related terms\n\n- |";
    const { result } = await complete(doc, async () => targets);
    expect(asked).toEqual([[""]]);
    expect(result!.from).toBe(doc.indexOf("|"));
    expect(result!.filter).toBe(false);
    expect(result!.options.map((o) => o.label)).toEqual(["Pricing Model", "2026-11-04 Kickoff", "ACME"]);
  });

  it("accepts -, * and + bullets, indented items and any heading level, case-insensitive", async () => {
    const docs = [
      "## Related terms\n* |",
      "## Related terms\n+ |",
      "### References\n- |",
      "# LINKS\n- first\n  - |",
      "#### related\n- |",
      "## Sources\n\n- |",
      "## Links ##\n- |",
      "##   Related Terms   \n- |",
    ];
    for (const doc of docs) {
      const { targets, asked } = always();
      const { result } = await complete(doc, async () => targets);
      expect(result, doc).not.toBeNull();
      expect(asked, doc).toEqual([[""]]);
    }
  });

  it("ranks by the words typed after the bullet (F5 AC2)", async () => {
    const { targets, asked } = always();
    const doc = "## Related terms\n- pricing mod|";
    const { result } = await complete(doc, async () => targets);
    expect(asked).toEqual([["pricing mod"]]);
    expect(result!.from).toBe(doc.indexOf("pricing"));
  });

  it("does not trigger under other headings, without a heading, or before the bullet (F5 AC4)", async () => {
    const docs = [
      "## Notes\n- |",
      "## Related terms\n\n## Notes\n- |",
      "- |",
      "## Related terms\nnot a list item|",
      "## Related terms\n-|",
      "## Related terms\n|- ",
      "## Related termsX\n- |",
      "Related terms\n- |",
    ];
    for (const doc of docs) {
      let called = 0;
      const { result } = await complete(doc, async () => (called++, always().targets));
      expect(result, doc).toBeNull();
      expect(called, doc).toBe(0);
    }
  });

  it("does not trigger when the item has [ or ( before the cursor", async () => {
    for (const doc of ["## Links\n- see (x|", "## Links\n- [ ] task|"]) {
      const { result } = await complete(doc, async () => always().targets);
      expect(result, doc).toBeNull();
    }
  });

  it("does not trigger when the item has [ or ( after the cursor, so a pick cannot swallow a link", async () => {
    const docs = [
      "## Related\n- |[Foo](foo.md)",
      "## Related\n- x|[Foo](foo.md)",
      "## Related\n- see |(x)",
      "## Links\n- word| and [Bar](bar.md)",
    ];
    for (const doc of docs) {
      let called = 0;
      const { state, result } = await complete(doc, async () => (called++, always().targets));
      expect(result, doc).toBeNull();
      expect(called, doc).toBe(0);
      expect(shouldOpenSectionCompletion(state), doc).toBe(false);
    }
  });

  it("still triggers with plain text after the cursor, and a pick replaces the whole item content", async () => {
    const { targets, asked } = always();
    const doc = "## Related\n- pric| rest";
    const { state, result } = await complete(doc, async () => targets);
    expect(asked).toEqual([["pric"]]);
    expect(result!.from).toBe(doc.indexOf("pric"));
    const note = suggestion("notes/concepts/pricing.md", "Pricing Model", 1);
    const next = state.update(
      linkInsertion({ kind: "section-item", from: result!.from, to: state.selection.main.head }, note, "notes/meetings/kickoff.md", state),
    ).state;
    expect(next.doc.toString()).toBe("## Related\n- [Pricing Model](../concepts/pricing.md)");
  });

  it("ignores items inside fenced code and headings inside fences", async () => {
    const docs = [
      "## Links\n```\n- |\n```",
      "## Links\n~~~md\n- |",
      "## Notes\n```\n## Links\n```\n- |",
      "## Notes\n~~~~\n```\n## Links\n~~~~\n- |",
    ];
    for (const doc of docs) {
      const { result } = await complete(doc, async () => always().targets);
      expect(result, doc).toBeNull();
    }
    // A closed fence above does not hide the heading before it.
    expect((await complete("## Links\n```\n# not a heading\n```\n- |", async () => always().targets)).result).not.toBeNull();
  });

  it("skips frontmatter, also when unclosed, and backtick lines that are not fences", async () => {
    expect((await complete("---\n# Links\n---\n- |", async () => always().targets)).result).toBeNull();
    expect((await complete("---\ntitle: x\n## Links\n- |", async () => always().targets)).result).toBeNull();
    expect((await complete("## Links\n```js`x`\n- |", async () => always().targets)).result).not.toBeNull();
  });

  it("[[ and ]( inside such an item still use T1–T3", async () => {
    const wiki = always();
    const w = await complete("## Links\n- [[acme|", async () => wiki.targets);
    expect(wiki.asked).toEqual([["acme"]]);
    expect(w.result!.from).toBe("## Links\n- [[".length);
    const inline = always();
    const i = await complete("## Links\n- [text](pa|", async () => inline.targets);
    expect(inline.asked).toEqual([["text", "pa"]]);
    expect(i.result!.from).toBe("## Links\n- [text](".length);
  });

  it("shows no popup when there are no related notes (F2 AC4)", async () => {
    const { targets } = stubTargets(ranked); // [] for empty terms
    expect((await complete("## Related terms\n- |", async () => targets)).result).toBeNull();
  });

  it("a pick replaces the item content, keeping the bullet, cursor at the end (F5 AC3)", () => {
    const note = suggestion("notes/concepts/pricing model.md", "Pricing Model", 1);
    for (const bullet of ["-", "*", "+"]) {
      const doc = `## Links\n  ${bullet} pric rest`;
      const state = EditorState.create({ doc });
      const from = doc.indexOf("pric");
      const spec = linkInsertion({ kind: "section-item", from, to: doc.length }, note, "notes/meetings/kickoff.md", state);
      const next = state.update(spec).state;
      expect(next.doc.toString()).toBe(`## Links\n  ${bullet} [Pricing Model](../concepts/pricing%20model.md)`);
      expect(next.selection.main.head).toBe(next.doc.length);
    }
  });

  it("a pick from the middle of the item still replaces up to the end of the line", () => {
    const note = suggestion("notes/concepts/pricing.md", "Pricing Model", 1);
    const doc = "## Links\n- pricing\nnext";
    const state = EditorState.create({ doc });
    const from = doc.indexOf("pricing");
    const next = state.update(
      linkInsertion({ kind: "section-item", from, to: from + 3 }, note, "notes/meetings/kickoff.md", state),
    ).state;
    expect(next.doc.toString()).toBe("## Links\n- [Pricing Model](../concepts/pricing.md)\nnext");
    expect(next.selection.main.head).toBe(next.doc.toString().indexOf("\nnext"));
  });
});

describe("section items: activation and Escape dismissal", () => {
  it("opens only on an empty T4 item at the cursor", () => {
    expect(shouldOpenSectionCompletion(stateAt("## Related terms\n- |"))).toBe(true);
    expect(shouldOpenSectionCompletion(stateAt("## Related terms\n  + |"))).toBe(true);
    expect(shouldOpenSectionCompletion(stateAt("## Related terms\n- word|"))).toBe(false);
    expect(shouldOpenSectionCompletion(stateAt("## Related terms\n- |word"))).toBe(false);
    expect(shouldOpenSectionCompletion(stateAt("## Notes\n- |"))).toBe(false);
    expect(shouldOpenSectionCompletion(stateAt("## Links\n```\n- |"))).toBe(false);
    const ranged = stateAt("## Links\n- |").update({ selection: EditorSelection.range(0, 2) }).state;
    expect(shouldOpenSectionCompletion(ranged)).toBe(false);
  });

  const doc = "## Links\n- a\n- |\nafter";
  const lineStart = doc.indexOf("- |");
  const dismissed = () => {
    const state = stateAt(doc);
    return state.update({ effects: dismissSectionItem.of(state.doc.lineAt(state.selection.main.head).from) }).state;
  };
  const targets = async () => ({ ...stubTargets([]).targets, suggest: () => ranked });

  it("after Escape the item stays closed, also while typing on it (F5 AC5)", async () => {
    let state = dismissed();
    expect(state.field(sectionDismissal)).toBe(lineStart);
    expect(shouldOpenSectionCompletion(state)).toBe(false);
    expect(await run(state, targets)).toBeNull();
    state = state.update({
      changes: { from: state.selection.main.head, insert: "pri" },
      selection: { anchor: state.selection.main.head + 3 },
    }).state;
    expect(state.field(sectionDismissal)).toBe(lineStart);
    expect(await run(state, targets)).toBeNull();
  });

  it("clears on a change on another line", async () => {
    let state = dismissed();
    state = state.update({ changes: { from: doc.indexOf("- a") + 3, insert: "x" } }).state;
    expect(state.field(sectionDismissal)).toBeNull();
    expect(await run(state, targets)).not.toBeNull();
  });

  it("clears when the cursor leaves the line, so returning answers Ctrl-Space again", async () => {
    let state = dismissed();
    state = state.update({ selection: { anchor: state.doc.length } }).state;
    expect(state.field(sectionDismissal)).toBeNull();
    state = state.update({ selection: { anchor: lineStart + 2 } }).state;
    expect(shouldOpenSectionCompletion(state)).toBe(true);
    expect(await run(state, targets)).not.toBeNull();
  });

  it("does not affect T1–T3 on the dismissed line", async () => {
    let state = dismissed();
    const at = state.selection.main.head;
    state = state.update({ changes: { from: at, insert: "[[ac" }, selection: { anchor: at + 4 } }).state;
    expect(state.field(sectionDismissal)).toBe(lineStart);
    expect((await run(state, targets))!.from).toBe(at + 2);
  });
});

describe("section items: auto-open only on a document change of the item (A11y H2)", () => {
  const doc = "## Links\n- a\n- \nafter";
  const empty = doc.indexOf("- \n") + 2;
  const base = () => stateAt(doc.replace("after", "|after"));

  it("does not open when only the caret moves onto an empty item", () => {
    const tr = base().update({ selection: { anchor: empty } });
    expect(shouldOpenSectionCompletion(tr.state)).toBe(true);
    expect(autoOpensSectionCompletion(tr)).toBe(false);
  });

  it("opens when the bullet is just created", () => {
    const state = stateAt("## Links\n- a|");
    const at = state.selection.main.head;
    const tr = state.update({ changes: { from: at, insert: "\n- " }, selection: { anchor: at + 3 } });
    expect(autoOpensSectionCompletion(tr)).toBe(true);
  });

  it("opens when the item is cleared", () => {
    const state = stateAt("## Links\n- a\n- pri|");
    const at = state.selection.main.head;
    const tr = state.update({ changes: { from: at - 3, to: at }, selection: { anchor: at - 3 } });
    expect(autoOpensSectionCompletion(tr)).toBe(true);
  });

  it("does not open on a change on another line while the caret sits on an empty item", () => {
    const state = stateAt("## Links\n- a\n- |\nafter");
    const tr = state.update({ changes: { from: state.doc.length, insert: "x" } });
    expect(autoOpensSectionCompletion(tr)).toBe(false);
  });

  it("the source still answers an explicit request (Ctrl-Space) on an empty item", async () => {
    const state = base().update({ selection: { anchor: empty } }).state;
    const explicit = new CompletionContext(state, empty, true);
    const result = await linkCompletionSource(async () => ({ ...stubTargets([]).targets, suggest: () => ranked }))(explicit);
    expect(result?.options.length).toBe(ranked.length);
  });
});

describe("section items: Tab on an untouched popup indents (A11y H1)", () => {
  const open = { active: true, selected: 0 };

  /** A view stub over `state` plus spies for the injected accept and close commands. */
  const harness = (initial: EditorState, acceptResult = true) => {
    const calls: string[] = [];
    const view = {
      state: initial,
      dispatch(spec: TransactionSpec) {
        view.state = view.state.update(spec).state;
      },
    };
    const accept = () => (calls.push("accept"), acceptResult);
    const close = () => (calls.push("close"), true);
    return { view, calls, accept, close };
  };

  it("closes an untouched popup on an empty T4 item and returns false so Tab indents", () => {
    const { view, calls, accept, close } = harness(stateAt("## Links\n- a\n- |"));
    expect(tabInSectionPopup(view, accept, close, open)).toBe(false);
    expect(calls).toEqual(["close"]);
  });

  it("delegates to accept after the user navigated the popup, returning its result", () => {
    let state = stateAt("## Links\n- a\n- |");
    state = state.update({ effects: markSectionNavigation.of(state.doc.lineAt(state.selection.main.head).from) }).state;
    for (const result of [true, false]) {
      const { view, calls, accept, close } = harness(state, result);
      expect(tabInSectionPopup(view, accept, close, open)).toBe(result);
      expect(calls).toEqual(["accept"]);
    }
  });

  it("closes an untouched popup on a typed T4 item too", () => {
    const { view, calls, accept, close } = harness(stateAt("## Links\n- pri|"));
    expect(tabInSectionPopup(view, accept, close, open)).toBe(false);
    expect(calls).toEqual(["close"]);
  });

  it("delegates to accept outside T4 items", () => {
    const { view, calls, accept, close } = harness(stateAt("## Notes\n- |"));
    expect(tabInSectionPopup(view, accept, close, open)).toBe(true);
    expect(calls).toEqual(["accept"]);
  });
});

describe("section items: Ctrl-Space counts as an explicit choice", () => {
  const open = { active: true, selected: 0 };
  const stub = (initial: EditorState) => {
    const view = {
      state: initial,
      dispatch(spec: TransactionSpec) {
        view.state = view.state.update(spec).state;
      },
    };
    return view;
  };

  it("marks the empty T4 item, so Enter and Tab then pick, and returns false so startCompletion runs", () => {
    const view = stub(stateAt("## Links\n- a\n- |"));
    expect(markExplicitSectionOpen(view)).toBe(false);
    expect(view.state.field(sectionExplicitOpen)).toBe(view.state.doc.lineAt(view.state.selection.main.head).from);
    expect(untouchedSectionPopup(view.state, open)).toBe(false);
  });

  it("also marks a typed T4 item, so Enter and Tab pick from an explicitly requested popup", () => {
    const view = stub(stateAt("## Links\n- pri|"));
    expect(markExplicitSectionOpen(view)).toBe(false);
    expect(view.state.field(sectionExplicitOpen)).toBe(view.state.doc.lineAt(view.state.selection.main.head).from);
    expect(untouchedSectionPopup(view.state, open)).toBe(false);
  });

  it("keeps the mark while the user types on that item, so Enter still picks", () => {
    const view = stub(stateAt("## Links\n- a\n- |\nafter"));
    markExplicitSectionOpen(view);
    for (const ch of "pri") {
      const at = view.state.selection.main.head;
      view.dispatch({ changes: { from: at, insert: ch }, selection: { anchor: at + 1 } });
    }
    expect(view.state.doc.toString()).toBe("## Links\n- a\n- pri\nafter");
    expect(untouchedSectionPopup(view.state, open)).toBe(false);
  });

  it("clears the mark when the cursor leaves the line or the document changes on another line", () => {
    const marked = () => {
      const view = stub(stateAt("## Links\n- a\n- |\nafter"));
      markExplicitSectionOpen(view);
      return view;
    };
    let view = marked();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    expect(view.state.field(sectionExplicitOpen)).toBeNull();
    view = marked();
    view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
    expect(view.state.field(sectionExplicitOpen)).toBeNull();
    expect(untouchedSectionPopup(view.state, open)).toBe(true);
  });

  it("leaves other lines unmarked", () => {
    for (const doc of ["## Notes\n- |", "## Notes\n- pri|", "plain|"]) {
      const view = stub(stateAt(doc));
      expect(markExplicitSectionOpen(view), doc).toBe(false);
      expect(view.state.field(sectionExplicitOpen), doc).toBeNull();
    }
  });
});

describe("section items: Enter on an untouched popup ends the list", () => {
  const open = { active: true, selected: 0 };
  const lineOf = (state: EditorState) => state.doc.lineAt(state.selection.main.head).from;

  it("ends the list on an empty T4 item with the first option selected", () => {
    expect(untouchedSectionPopup(stateAt("## Links\n- a\n- |"), open)).toBe(true);
  });

  it("accepts normally otherwise", () => {
    expect(untouchedSectionPopup(stateAt("## Links\n- a\n- |"), { active: false, selected: null })).toBe(false);
    expect(untouchedSectionPopup(stateAt("## Links\n- a\n- |"), { active: true, selected: 1 })).toBe(false);
    expect(untouchedSectionPopup(stateAt("## Notes\n- |"), open)).toBe(false);
    expect(untouchedSectionPopup(stateAt("## Links\n- [[|"), open)).toBe(false);
  });

  it("lets Enter continue the list on a typed T4 item too, so a typed reference is never silently replaced", () => {
    const state = stateAt("## Links\n- pri|");
    expect(untouchedSectionPopup(state, open)).toBe(true);
    expect(untouchedSectionPopup(stateAt("## References\n- Interview notes|"), open)).toBe(true);
    const navigated = state.update({ effects: markSectionNavigation.of(lineOf(state)) }).state;
    expect(untouchedSectionPopup(navigated, open)).toBe(false);
  });

  it("accepts after the user navigated the popup on that item, even back to the first option", () => {
    let state = stateAt("## Links\n- a\n- |");
    state = state.update({ effects: markSectionNavigation.of(lineOf(state)) }).state;
    expect(state.field(sectionNavigation)).toBe(lineOf(state));
    expect(untouchedSectionPopup(state, open)).toBe(false);
  });

  it("forgets the navigation on a document change, when the cursor leaves the line, or on reset", () => {
    const navigated = () => {
      const state = stateAt("## Links\n- a\n- |\nafter");
      return state.update({ effects: markSectionNavigation.of(lineOf(state)) }).state;
    };
    let state = navigated();
    const at = state.selection.main.head;
    state = state.update({ changes: { from: at, insert: "x" } }).state;
    expect(state.field(sectionNavigation)).toBeNull();
    state = navigated();
    state = state.update({ selection: { anchor: state.doc.length } }).state;
    expect(state.field(sectionNavigation)).toBeNull();
    state = navigated();
    state = state.update({ effects: markSectionNavigation.of(null) }).state;
    expect(state.field(sectionNavigation)).toBeNull();
    expect(untouchedSectionPopup(state, open)).toBe(true);
  });
});

describe("section items: Enter after closing the popup (Markdown list continuation)", () => {
  /** Dismisses the empty item at `|`, then runs the real Markdown Enter command on the state. */
  const enterAfterDismiss = (doc: string) => {
    const pos = doc.indexOf("|");
    let state = EditorState.create({
      doc: doc.slice(0, pos) + doc.slice(pos + 1),
      selection: { anchor: pos },
      extensions: [markdown(), sectionDismissal, sectionNavigation],
    });
    state = state.update({ effects: dismissSectionItem.of(state.doc.lineAt(pos).from) }).state;
    const ran = insertNewlineContinueMarkup({ state, dispatch: (tr: Transaction) => (state = tr.state) });
    expect(ran, doc).toBe(true);
    return state;
  };

  it.each(["## Links\n- |", "## Links\n- a\n- |", "## Links\n- a\n- b\n- |", "## Links\n- a\n  - |"])(
    "%j does not reopen the popup",
    (doc) => {
      expect(shouldOpenSectionCompletion(enterAfterDismiss(doc))).toBe(false);
    },
  );
});

describe("link completion: an option's apply dispatches the insertion", () => {
  /** Runs the source on `doc`, applies the option labelled `label` through a view stub, returns the result state. */
  const pick = async (doc: string, label: string, list: NoteSuggestion[] = ranked) => {
    const { targets } = stubTargets(list);
    const { state: initial, result } = await complete(doc, async () => targets);
    const option = result?.options.find((o) => o.label === label);
    expect(option, doc).toBeDefined();
    const apply = option!.apply;
    expect(typeof apply, doc).toBe("function");
    let state = initial;
    const view = {
      get state() {
        return state;
      },
      // `apply` dispatches a spec, as `EditorView.dispatch` accepts.
      dispatch(spec: TransactionSpec) {
        state = state.update(spec).state;
      },
    };
    if (typeof apply === "function") apply(view as unknown as EditorView, option!, result!.from, initial.selection.main.head);
    return { text: state.doc.toString(), head: state.selection.main.head };
  };

  it.each([
    ["See [[pri|", "Pricing Model", "See [Pricing Model](../concepts/pricing.md)"],
    ["[t](pri|", "Pricing Model", "[t](../concepts/pricing.md)"],
    ["text](pri|", "Pricing Model", "text](../concepts/pricing.md)"],
    ["## Links\n- pri|", "Pricing Model", "## Links\n- [Pricing Model](../concepts/pricing.md)"],
  ])("%j: picking %j", async (doc, label, expected) => {
    const { text, head } = await pick(doc, label);
    expect(text).toBe(expected);
    expect(head).toBe(expected.length);
  });

  it("a file option fills the target with the relative file path", async () => {
    const { text, head } = await pick("[t](lo|", "../img/logo.png", []);
    expect(text).toBe("[t](../img/logo.png)");
    expect(head).toBe(text.length);
  });
});
