import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { CompletionContext, type Completion, type CompletionResult } from "@codemirror/autocomplete";
import type { NoteSuggestion } from "@/lib/links";
import { linkCompletionSource, linkInsertion, type LinkTargets } from "./editing";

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

/** Runs the source on `doc`, with the cursor at `|` (removed from the text). */
async function complete(doc: string, targets: () => Promise<LinkTargets | null>): Promise<{ state: EditorState; result: CompletionResult | null }> {
  const pos = doc.indexOf("|");
  const state = EditorState.create({ doc: doc.slice(0, pos) + doc.slice(pos + 1), selection: { anchor: pos } });
  const result = await linkCompletionSource(targets)(new CompletionContext(state, pos, false));
  return { state, result };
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

  it("puts the cursor right after the target when no ) follows", () => {
    const doc = "[x](p";
    const state = EditorState.create({ doc });
    const next = state.update(linkInsertion({ kind: "inline-target", from: 4, to: 5 }, note, "notes/meetings/kickoff.md", state)).state;
    expect(next.doc.toString()).toBe("[x](../concepts/pricing%20model.md");
    expect(next.selection.main.head).toBe(next.doc.length);
  });

  it("fills an empty target", () => {
    const doc = "[x]()";
    const state = EditorState.create({ doc });
    const next = state.update(linkInsertion({ kind: "bare-target", from: 4, to: 4 }, note, "notes/a.md", state)).state;
    expect(next.doc.toString()).toBe("[x](concepts/pricing%20model.md)");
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
