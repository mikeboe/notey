import { describe, expect, it, vi } from "vitest";
import * as frontmatter from "./frontmatter";
import { suggestNotes } from "./links";

// Counts record builds: every uncached note parses its frontmatter once.
vi.mock("./frontmatter", async (importOriginal) => {
  const actual = await importOriginal<typeof frontmatter>();
  return { ...actual, splitFrontmatter: vi.fn(actual.splitFrontmatter) };
});
const parses = vi.mocked(frontmatter.splitFrontmatter);

const vault = (n: number, word: string) =>
  new Map(Array.from({ length: n }, (_, i) => [`notes/n${i}.md`, `---\ntitle: ${word} ${i}\n---\n\nBody about ${word}.\n`] as const));

describe("suggestNotes record cache", () => {
  it("keeps a large vault's records while a small vault with the same paths is ranked", () => {
    const big = vault(300, "pricing");
    const small = vault(2, "acme");
    suggestNotes(big, { from: "x.md", terms: ["pricing"], scope: "big/" });
    for (let i = 0; i < 3; i++) suggestNotes(small, { from: "x.md", terms: ["acme"], scope: "small/" });
    parses.mockClear();
    expect(suggestNotes(big, { from: "x.md", terms: ["pricing"], scope: "big/" })).toHaveLength(20);
    expect(parses).not.toHaveBeenCalled();
  });

  it("does not share records between scopes even for equal paths", () => {
    const a = new Map([["n.md", "# Alpha\n"]]);
    const b = new Map([["n.md", "# Beta\n"]]);
    expect(suggestNotes(a, { from: "x.md", terms: ["alpha"], scope: "a/" }).map((s) => s.title)).toEqual(["Alpha"]);
    expect(suggestNotes(b, { from: "x.md", terms: ["beta"], scope: "b/" }).map((s) => s.title)).toEqual(["Beta"]);
    parses.mockClear();
    suggestNotes(a, { from: "x.md", terms: ["alpha"], scope: "a/" });
    expect(parses).not.toHaveBeenCalled();
  });
});
