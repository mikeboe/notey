import { describe, expect, it } from "vitest";
import * as T from "./tabs";

const note = (path: string): T.OpenSpec => ({ kind: "note", path });
const titles = (l: T.Layout) =>
  l.groups.map((g) => g.tabs.map((t) => `${t.preview ? "~" : ""}${t.path}${t.id === g.active ? "*" : ""}`).join(" "));

describe("tabs (VS Code semantics)", () => {
  it("single clicks reuse the preview tab, pinned tabs stay", () => {
    let l = T.emptyLayout();
    l = T.open(l, note("a.md"));
    expect(titles(l)).toEqual(["~a.md*"]);
    l = T.open(l, note("b.md"));
    expect(titles(l)).toEqual(["~b.md*"]); // replaced
    l = T.open(l, note("b.md"), { pin: true }); // double click pins
    l = T.open(l, note("c.md"));
    expect(titles(l)).toEqual(["b.md ~c.md*"]);
    l = T.open(l, note("d.md"));
    expect(titles(l)).toEqual(["b.md ~d.md*"]);
    l = T.open(l, note("b.md"));
    expect(titles(l)).toEqual(["b.md* ~d.md"]); // existing tab is focused
  });

  it("new tabs never replace the preview tab and editing pins", () => {
    let l = T.open(T.emptyLayout(), note("a.md"));
    l = T.open(l, note("new.md"), { pin: true, newTab: true });
    expect(titles(l)).toEqual(["~a.md new.md*"]);
    l = T.pinPath(l, "a.md");
    expect(titles(l)).toEqual(["a.md new.md*"]);
  });

  it("closing focuses the neighbour and removes empty extra groups", () => {
    let l = T.emptyLayout();
    for (const p of ["a.md", "b.md", "c.md"]) l = T.open(l, note(p), { pin: true });
    const g = l.groups[0];
    l = T.activate(l, g.id, g.tabs[1].id);
    l = T.close(l, g.id, g.tabs[1].id);
    expect(titles(l)).toEqual(["a.md c.md*"]);
    l = T.splitRight(l, g.id, l.groups[0].active!);
    expect(titles(l)).toEqual(["a.md c.md*", "c.md*"]);
    expect(l.activeGroup).toBe(l.groups[1].id);
    l = T.close(l, l.groups[1].id, l.groups[1].tabs[0].id);
    expect(l.groups).toHaveLength(1);
    expect(l.activeGroup).toBe(g.id);
  });

  it("moves tabs between groups, reorders and creates groups", () => {
    let l = T.emptyLayout();
    for (const p of ["a.md", "b.md"]) l = T.open(l, note(p), { pin: true });
    const g1 = l.groups[0].id;
    const b = l.groups[0].tabs[1].id;
    l = T.move(l, g1, b, "new");
    expect(titles(l)).toEqual(["a.md*", "b.md*"]);
    const g2 = l.groups[1].id;
    l = T.move(l, g2, l.groups[1].tabs[0].id, g1, 0);
    expect(titles(l)).toEqual(["b.md* a.md"]); // second group closed, inserted at 0
    l = T.move(l, g1, l.groups[0].tabs[0].id, g1, 2); // drop after the last tab
    expect(titles(l)).toEqual(["a.md b.md*"]);
  });

  it("reorders by drop position as seen before the move", () => {
    let l = T.emptyLayout();
    for (const p of ["a.md", "b.md", "c.md", "d.md"]) l = T.open(l, note(p), { pin: true });
    const g = l.groups[0].id;
    const id = (p: string) => l.groups[0].tabs.find((t) => t.path === p)!.id;
    l = T.move(l, g, id("a.md"), g, 2); // before c
    expect(titles(l)).toEqual(["b.md a.md* c.md d.md"]);
    l = T.move(l, g, id("d.md"), g, 0);
    expect(titles(l)).toEqual(["d.md* b.md a.md c.md"]);
    l = T.move(l, g, id("b.md"), g, 1); // dropping onto its own position is a no-op
    expect(titles(l)).toEqual(["d.md b.md* a.md c.md"]);
  });

  it("splits a dragged tab to either side of a group", () => {
    let l = T.emptyLayout();
    for (const p of ["a.md", "b.md", "c.md"]) l = T.open(l, note(p), { pin: true });
    const g1 = l.groups[0].id;
    const tabOf = (p: string) => l.groups.flatMap((g) => g.tabs).find((t) => t.path === p)!.id;
    l = T.split(l, g1, tabOf("c.md"), g1, "left");
    expect(titles(l)).toEqual(["c.md*", "a.md b.md*"]);
    expect(l.activeGroup).toBe(l.groups[0].id);
    l = T.split(l, g1, tabOf("a.md"), g1, "right");
    expect(titles(l)).toEqual(["c.md*", "b.md*", "a.md*"]);
    // A group's only tab can't split off itself, but can move next to another group (source vanishes).
    const gc = l.groups[0].id;
    expect(T.canSplit(l, gc, gc)).toBe(false);
    expect(T.split(l, gc, tabOf("c.md"), gc, "right")).toBe(l);
    l = T.split(l, gc, tabOf("c.md"), l.groups[2].id, "right");
    expect(titles(l)).toEqual(["b.md*", "a.md*", "c.md*"]);
  });

  it("respects the group limit when splitting", () => {
    let l = T.emptyLayout();
    for (const p of ["a.md", "b.md", "c.md", "d.md", "e.md"]) l = T.open(l, note(p), { pin: true });
    const g1 = l.groups[0].id;
    for (const p of ["b.md", "c.md", "d.md"]) l = T.split(l, g1, l.groups[0].tabs.find((t) => t.path === p)!.id, g1, "right");
    expect(l.groups).toHaveLength(T.MAX_GROUPS);
    const e = l.groups[0].tabs.find((t) => t.path === "e.md")!.id;
    expect(T.canSplit(l, g1, g1)).toBe(false);
    expect(T.split(l, g1, e, g1, "left")).toBe(l);
    // Moving a lone tab elsewhere keeps the count, so it's allowed at the limit.
    const last = l.groups[3];
    expect(T.canSplit(l, last.id, g1)).toBe(true);
  });

  it("follows renames and deletions", () => {
    let l = T.emptyLayout();
    for (const p of ["d/a.md", "d/b.md", "c.md"]) l = T.open(l, note(p), { pin: true });
    l = T.renamePaths(l, "d", "e");
    expect(titles(l)).toEqual(["e/a.md e/b.md c.md*"]);
    l = T.removePaths(l, "e");
    expect(titles(l)).toEqual(["c.md*"]);
    expect([...T.openNotePaths(l)]).toEqual(["c.md"]);
  });

  it("opens to the side: the group right of the source, created if needed", () => {
    let l = T.open(T.emptyLayout(), note("weekly.md"), { pin: true });
    const g1 = l.groups[0].id;
    l = T.openToSide(l, "transcripts/t.md", g1);
    expect(titles(l)).toEqual(["weekly.md*", "transcripts/t.md*"]);
    // Focus stays on the source note, which the user keeps typing in.
    expect(l.activeGroup).toBe(g1);
    // An existing right neighbour is reused, not another group added.
    l = T.openToSide(l, "transcripts/u.md", g1);
    expect(titles(l)).toEqual(["weekly.md*", "transcripts/t.md transcripts/u.md*"]);
    // Opening it again only focuses it.
    l = T.openToSide(l, "transcripts/t.md", g1);
    expect(titles(l)).toEqual(["weekly.md*", "transcripts/t.md* transcripts/u.md"]);
  });

  it("opens to the side of the active group when the given group is gone", () => {
    let l = T.emptyLayout();
    for (const p of ["a.md", "b.md"]) l = T.open(l, note(p), { pin: true });
    l = T.move(l, l.groups[0].id, l.groups[0].tabs[1].id, "new");
    const active = l.groups[1].id;
    l = T.openToSide(l, "t.md", "gone");
    expect(titles(l)).toEqual(["a.md*", "b.md*", "t.md*"]);
    expect(l.activeGroup).toBe(active);
  });

  it("opens to the side in the middle of several groups", () => {
    let l = T.emptyLayout();
    for (const p of ["a.md", "b.md"]) l = T.open(l, note(p), { pin: true });
    const g1 = l.groups[0].id;
    l = T.move(l, g1, l.groups[0].tabs[1].id, "new");
    expect(titles(l)).toEqual(["a.md*", "b.md*"]);
    l = T.openToSide(l, "t.md", l.groups[1].id);
    expect(titles(l)).toEqual(["a.md*", "b.md*", "t.md*"]);
    expect(l.activeGroup).toBe(l.groups[1].id);
  });

  it("at MAX_GROUPS opens to the side in the right neighbour, or the left one from the rightmost group", () => {
    let l = T.emptyLayout();
    for (const p of ["a.md", "b.md", "c.md", "d.md"]) l = T.open(l, note(p), { pin: true });
    const g1 = l.groups[0].id;
    for (const p of ["b.md", "c.md", "d.md"]) l = T.split(l, g1, l.groups[0].tabs.find((t) => t.path === p)!.id, g1, "right");
    expect(titles(l)).toEqual(["a.md*", "d.md*", "c.md*", "b.md*"]);
    l = T.openToSide(l, "t.md", g1);
    expect(titles(l)).toEqual(["a.md*", "d.md t.md*", "c.md*", "b.md*"]);
    expect(l.groups[1].tabs[1].preview).toBe(false);
    expect(l.activeGroup).toBe(g1);
    // From the rightmost group the transcript never hides the source: it goes to the left neighbour.
    const last = l.groups[3].id;
    l = T.openToSide(T.activate(l, last), "u.md", last);
    expect(titles(l)).toEqual(["a.md*", "d.md t.md*", "c.md u.md*", "b.md*"]);
    expect(l.activeGroup).toBe(last);
  });

  it("serialises without diff tabs", () => {
    let l = T.open(T.emptyLayout(), note("a.md"), { pin: true });
    l = T.open(l, { kind: "diff", path: "a.md", diff: { path: "a.md", left: { label: "HEAD", text: "x" }, right: { label: "W", text: "y" } } });
    const s = T.serialize(l);
    expect(s.groups[0].tabs.map((t) => t.kind)).toEqual(["note"]);
    expect(s.groups[0].active).toBe(s.groups[0].tabs[0].id);
  });
});
