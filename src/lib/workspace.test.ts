import { describe, expect, it } from "vitest";
import type { TreeNode } from "./okf";
import * as T from "./tabs";
import { isWorkspaceRoot, mountsFor, mountsOf, prefixTree, remapPath, resolveVaultLink, rootsOf, splitPath, vaultTree, workspaceRoot } from "./workspace";

describe("workspace", () => {
  const ws = workspaceRoot(["/a/notes", "/b/wiki"]);

  it("keeps a single vault as a plain root", () => {
    expect(workspaceRoot(["/a/notes"])).toBe("/a/notes");
    expect(isWorkspaceRoot("/a/notes")).toBe(false);
    expect(mountsOf("/a/notes")).toEqual([{ name: "", root: "/a/notes" }]);
    expect(splitPath("/a/notes", "x/y.md")).toEqual({ mount: { name: "", root: "/a/notes" }, rel: "x/y.md", prefix: "" });
  });

  it("names mounts after their folders, unique", () => {
    expect(mountsFor(["/a/notes", "/b/notes/", "/c/Notes"]).map((m) => m.name)).toEqual(["notes", "notes 2", "Notes 3"]);
  });

  it("splits workspace paths into vault and path", () => {
    expect(isWorkspaceRoot(ws)).toBe(true);
    expect(rootsOf(ws)).toEqual(["/a/notes", "/b/wiki"]);
    expect(splitPath(ws, "wiki/x/y.md")).toMatchObject({ mount: { root: "/b/wiki" }, rel: "x/y.md", prefix: "wiki/" });
    expect(splitPath(ws, "notes")).toMatchObject({ mount: { root: "/a/notes" }, rel: "" });
    expect(splitPath(ws, "other/y.md")).toBeNull();
    expect(splitPath(ws, "")).toBeNull();
  });

  it("resolves absolute links from the note's own vault", () => {
    expect(resolveVaultLink(ws, "wiki/a/b.md", "/c.md")).toBe("wiki/c.md");
    expect(resolveVaultLink(ws, "wiki/a/b.md", "../c.md")).toBe("wiki/c.md");
    expect(resolveVaultLink("/x", "a/b.md", "/c.md")).toBe("c.md");
  });

  it("prefixes and strips trees", () => {
    const tree: TreeNode[] = [{ name: "d", path: "d", is_dir: true, children: [{ name: "a.md", path: "d/a.md", is_dir: false, children: [] }] }];
    const pre = prefixTree(tree, "wiki/");
    expect(pre[0].children[0].path).toBe("wiki/d/a.md");
    expect(vaultTree([{ name: "wiki", path: "wiki", is_dir: true, children: pre }], "wiki/")).toEqual(tree);
  });

  it("maps tab paths when vaults are added or removed", () => {
    expect(remapPath("/a/notes", ws)("x.md")).toBe("notes/x.md");
    expect(remapPath(ws, "/b/wiki")("wiki/x.md")).toBe("x.md");
    expect(remapPath(ws, "/b/wiki")("notes/x.md")).toBeNull();
    let l = T.open(T.emptyLayout(), { kind: "note", path: "wiki/x.md" }, { pin: true });
    l = T.open(l, { kind: "note", path: "notes/y.md" }, { pin: true, newTab: true });
    const next = T.mapPaths(l, remapPath(ws, "/b/wiki"));
    expect(next.groups[0].tabs.map((t) => t.path)).toEqual(["x.md"]);
  });
});
