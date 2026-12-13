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

describe("link completion: ]( trigger", () => {
  it("offers the vault-scoped files relative to the note, without the note itself", async () => {
    const { targets } = stubTargets(ranked);
    const { result } = await complete("[x](|", async () => targets);
    expect(result!.from).toBe("[x](".length);
    expect(result!.options.map((o) => o.label)).toEqual(["../concepts/pricing.md", "../img/logo.png"]);
  });
});
