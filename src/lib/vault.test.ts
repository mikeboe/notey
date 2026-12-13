import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeNode } from "./okf";
import { invalidateVault, noteSuggester } from "./vault";
import { workspaceRoot } from "./workspace";

// The vault reads saved notes through `fs.readOrNull`; serve them from `disk`.
const disk = new Map<string, string>();
vi.mock("./backend", () => ({
  fs: { readOrNull: vi.fn(async (_root: string, path: string) => disk.get(path) ?? null) },
}));

const file = (path: string): TreeNode => ({ name: path.slice(path.lastIndexOf("/") + 1), path, is_dir: false, children: [] });
const dir = (path: string, children: TreeNode[]): TreeNode => ({ name: path, path, is_dir: true, children });

const root = workspaceRoot(["/x/a", "/y/b"]);
const tree = [
  dir("a", [file("a/from.md"), file("a/pricing.md"), file("a/draft.md"), file("a/logo.png")]),
  dir("b", [file("b/rates.md"), file("b/chart.png")]),
];

beforeEach(() => {
  invalidateVault();
  disk.clear();
  disk.set("a/from.md", "# From\n\nPricing notes start here.\n");
  disk.set("a/pricing.md", "# Pricing\n\nPricing model.\n");
  disk.set("a/draft.md", "# Draft\n\nNothing yet.\n");
  disk.set("b/rates.md", "# Pricing\n\nThe other vault's pricing.\n");
});

describe("noteSuggester: vault scoping", () => {
  it("suggests only notes of the note's own vault, never the note itself", async () => {
    const s = await noteSuggester(root, tree, {}, "a/from.md");
    expect(s).not.toBeNull();
    expect(s!.prefix).toBe("a/");
    // Exact: a note of vault b would come back as `a/rates.md`, the from-note as `a/from.md`.
    expect(s!.suggest(["pricing"]).map((n) => n.path)).toEqual(["a/pricing.md"]);
  });

  it("ranks the text of an unsaved buffer, not the saved one", async () => {
    const docs = { "a/draft.md": { content: "# Draft\n\nQuokka migration plan.\n" } };
    const s = await noteSuggester(root, tree, docs, "a/from.md");
    expect(s!.suggest(["quokka"]).map((n) => n.path)).toEqual(["a/draft.md"]);
    const saved = await noteSuggester(root, tree, {}, "a/from.md");
    expect(saved!.suggest(["quokka"])).toEqual([]);
  });

  it("lists only the files of the note's own vault", async () => {
    const s = await noteSuggester(root, tree, {}, "a/from.md");
    expect(s!.files).toEqual(["a/from.md", "a/pricing.md", "a/draft.md", "a/logo.png"]);
  });

  it("returns null for a path outside every vault", async () => {
    expect(await noteSuggester(root, tree, {}, "c/elsewhere.md")).toBeNull();
  });
});
