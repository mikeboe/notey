/**
 * Editor tabs and groups with VS Code semantics, as pure functions over a `Layout`:
 * - a single click opens a *preview* tab (italic) that the next single click replaces;
 * - double-click, editing, or an explicit pin turns it into a normal tab that stays;
 * - groups sit side by side; tabs can be moved between them or split into a new group.
 */

export type NoteMode = "edit" | "preview" | "split" | "history" | "conflict";
export type TabKind = "note" | "attachment" | "diff" | "repo-history";

export interface DiffTarget {
  path: string;
  left: { label: string; text: string };
  right: { label: string; text: string };
}

export interface Tab {
  id: string;
  kind: TabKind;
  /** Vault path (null for repository history). */
  path: string | null;
  preview: boolean;
  mode: NoteMode;
  diff?: DiffTarget;
}

export interface Group {
  id: string;
  tabs: Tab[];
  active: string | null;
}

export interface Layout {
  groups: Group[];
  activeGroup: string;
}

export interface OpenSpec {
  kind: TabKind;
  path: string | null;
  mode?: NoteMode;
  diff?: DiffTarget;
}

export interface OpenOptions {
  /** Open as a normal (non-preview) tab. */
  pin?: boolean;
  /** Always add a tab, never reuse the preview tab. */
  newTab?: boolean;
  groupId?: string;
}

export const MAX_GROUPS = 4;

let seq = 0;
export const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`;

export function emptyLayout(): Layout {
  const id = newId("g");
  return { groups: [{ id, tabs: [], active: null }], activeGroup: id };
}

export function activeGroup(l: Layout): Group {
  return l.groups.find((g) => g.id === l.activeGroup) ?? l.groups[0];
}

export function activeTab(l: Layout): Tab | null {
  const g = activeGroup(l);
  return g.tabs.find((t) => t.id === g.active) ?? null;
}

const sameTarget = (t: Tab, s: OpenSpec) =>
  t.kind === s.kind &&
  t.path === s.path &&
  (s.kind !== "diff" || (t.diff?.left.label === s.diff?.left.label && t.diff?.right.label === s.diff?.right.label));

function mapGroup(l: Layout, id: string, fn: (g: Group) => Group): Layout {
  return { ...l, groups: l.groups.map((g) => (g.id === id ? fn(g) : g)) };
}

export function open(l: Layout, spec: OpenSpec, opts: OpenOptions = {}): Layout {
  const gid = opts.groupId ?? l.activeGroup;
  const group = l.groups.find((g) => g.id === gid) ?? activeGroup(l);
  const existing = group.tabs.find((t) => sameTarget(t, spec));
  if (existing) {
    const updated: Tab = {
      ...existing,
      preview: existing.preview && !opts.pin,
      mode: spec.mode ?? existing.mode,
      diff: spec.diff ?? existing.diff,
    };
    return {
      ...mapGroup(l, group.id, (g) => ({ ...g, active: existing.id, tabs: g.tabs.map((t) => (t.id === existing.id ? updated : t)) })),
      activeGroup: group.id,
    };
  }
  const tab: Tab = { id: newId("t"), kind: spec.kind, path: spec.path, preview: !opts.pin, mode: spec.mode ?? "edit", diff: spec.diff };
  const previewIdx = opts.newTab ? -1 : group.tabs.findIndex((t) => t.preview);
  let tabs: Tab[];
  if (previewIdx >= 0) {
    tabs = group.tabs.map((t, i) => (i === previewIdx ? tab : t));
  } else {
    const at = group.tabs.findIndex((t) => t.id === group.active);
    tabs = [...group.tabs.slice(0, at + 1), tab, ...group.tabs.slice(at + 1)];
  }
  return { ...mapGroup(l, group.id, (g) => ({ ...g, tabs, active: tab.id })), activeGroup: group.id };
}

export function activate(l: Layout, groupId: string, tabId?: string): Layout {
  const next = tabId ? mapGroup(l, groupId, (g) => ({ ...g, active: tabId })) : l;
  return { ...next, activeGroup: groupId };
}

export function pin(l: Layout, groupId: string, tabId: string): Layout {
  return mapGroup(l, groupId, (g) => ({ ...g, tabs: g.tabs.map((t) => (t.id === tabId ? { ...t, preview: false } : t)) }));
}

/** Editing a note keeps every preview tab showing it. */
export function pinPath(l: Layout, path: string): Layout {
  if (!l.groups.some((g) => g.tabs.some((t) => t.preview && t.path === path))) return l;
  return {
    ...l,
    groups: l.groups.map((g) => ({ ...g, tabs: g.tabs.map((t) => (t.preview && t.path === path ? { ...t, preview: false } : t)) })),
  };
}

export function setMode(l: Layout, groupId: string, tabId: string, mode: NoteMode): Layout {
  return mapGroup(l, groupId, (g) => ({ ...g, tabs: g.tabs.map((t) => (t.id === tabId ? { ...t, mode } : t)) }));
}

/** Removes a group, keeping at least one; focus moves to its left neighbour. */
function dropGroup(l: Layout, groupId: string): Layout {
  if (l.groups.length === 1) return l;
  const idx = l.groups.findIndex((g) => g.id === groupId);
  const groups = l.groups.filter((g) => g.id !== groupId);
  const activeGroup = l.activeGroup === groupId ? groups[Math.max(0, idx - 1)].id : l.activeGroup;
  return { groups, activeGroup };
}

export function close(l: Layout, groupId: string, tabId: string): Layout {
  const group = l.groups.find((g) => g.id === groupId);
  if (!group) return l;
  const idx = group.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return l;
  const tabs = group.tabs.filter((t) => t.id !== tabId);
  if (!tabs.length && l.groups.length > 1) return dropGroup(l, groupId);
  const active = group.active === tabId ? (tabs[idx] ?? tabs[idx - 1] ?? null)?.id ?? null : group.active;
  return mapGroup(l, groupId, (g) => ({ ...g, tabs, active }));
}

export function closeOthers(l: Layout, groupId: string, tabId: string): Layout {
  return mapGroup(l, groupId, (g) => ({ ...g, tabs: g.tabs.filter((t) => t.id === tabId), active: tabId }));
}

export type Side = "left" | "right";

/**
 * Moves a tab to another group, inserted before the tab currently at `index` (end when omitted), so the
 * index is the drop position as seen before the move. `toGroupId: "new"` creates a group right of the
 * source group. If the target already shows the same file, that tab is focused instead.
 */
export function move(l: Layout, fromGroupId: string, tabId: string, toGroupId: string | "new", index?: number): Layout {
  if (toGroupId === "new") return split(l, fromGroupId, tabId, fromGroupId, "right");
  const from = l.groups.find((g) => g.id === fromGroupId);
  const tab = from?.tabs.find((t) => t.id === tabId);
  if (!from || !tab || !l.groups.some((g) => g.id === toGroupId)) return l;
  if (toGroupId === fromGroupId) {
    // Reorder within the group.
    const fromIdx = from.tabs.indexOf(tab);
    const without = from.tabs.filter((t) => t.id !== tabId);
    const want = index ?? from.tabs.length;
    const at = Math.max(0, Math.min(want > fromIdx ? want - 1 : want, without.length));
    return activate(mapGroup(l, fromGroupId, (g) => ({ ...g, tabs: [...without.slice(0, at), tab, ...without.slice(at)] })), fromGroupId, tabId);
  }
  const dest = l.groups.find((g) => g.id === toGroupId)!;
  const dup = dest.tabs.find((t) => t.kind === tab.kind && t.path === tab.path && tab.kind !== "diff");
  let layout = close(l, fromGroupId, tabId);
  if (dup) return activate(layout, toGroupId, dup.id);
  const moved = { ...tab, preview: false };
  layout = mapGroup(layout, toGroupId, (g) => {
    const at = Math.min(index ?? g.tabs.length, g.tabs.length);
    return { ...g, tabs: [...g.tabs.slice(0, at), moved, ...g.tabs.slice(at)], active: moved.id };
  });
  return { ...layout, activeGroup: toGroupId };
}

/** Whether `split` would do anything (group limit, or splitting a group off its only tab). */
export function canSplit(l: Layout, fromGroupId: string, toGroupId: string): boolean {
  const from = l.groups.find((g) => g.id === fromGroupId);
  if (!from) return false;
  if (from.tabs.length === 1) return fromGroupId !== toGroupId;
  return l.groups.length < MAX_GROUPS;
}

/**
 * Moves a tab into a new group placed on `side` of `targetGroupId` (dragging a tab onto an editor's edge).
 * The source group disappears if that leaves it empty.
 */
export function split(l: Layout, fromGroupId: string, tabId: string, targetGroupId: string, side: Side): Layout {
  const from = l.groups.find((g) => g.id === fromGroupId);
  const tab = from?.tabs.find((t) => t.id === tabId);
  if (!from || !tab || !canSplit(l, fromGroupId, targetGroupId)) return l;
  const g: Group = { id: newId("g"), tabs: [{ ...tab, preview: false }], active: tab.id };
  const groups = close(l, fromGroupId, tabId).groups;
  const at = groups.findIndex((x) => x.id === targetGroupId);
  if (at < 0) return l;
  const pos = side === "right" ? at + 1 : at;
  return { groups: [...groups.slice(0, pos), g, ...groups.slice(pos)], activeGroup: g.id };
}

/** VS Code "Split Editor Right": the tab is duplicated into a new group to the right. */
export function splitRight(l: Layout, groupId: string, tabId: string): Layout {
  const group = l.groups.find((g) => g.id === groupId);
  const tab = group?.tabs.find((t) => t.id === tabId);
  if (!group || !tab || l.groups.length >= MAX_GROUPS) return l;
  const copy: Tab = { ...tab, id: newId("t"), preview: false };
  const g: Group = { id: newId("g"), tabs: [copy], active: copy.id };
  const at = l.groups.findIndex((x) => x.id === groupId);
  return { groups: [...pin(l, groupId, tabId).groups.slice(0, at + 1), g, ...l.groups.slice(at + 1)], activeGroup: g.id };
}

/**
 * Opens a note (pinned) beside the group `fromGroupId` without ever covering it: in its right
 * neighbour, else in a new group to its right (below MAX_GROUPS), else in its left neighbour.
 * Focus stays on `fromGroupId`.
 */
export function openToSide(l: Layout, path: string, fromGroupId: string = l.activeGroup): Layout {
  const i = l.groups.findIndex((g) => g.id === fromGroupId);
  const from = Math.max(0, i >= 0 ? i : l.groups.findIndex((g) => g.id === l.activeGroup));
  const source = l.groups[from].id;
  let layout = l;
  let target: string;
  if (from + 1 < l.groups.length) target = l.groups[from + 1].id;
  else if (l.groups.length < MAX_GROUPS) {
    const g: Group = { id: newId("g"), tabs: [], active: null };
    layout = { ...l, groups: [...l.groups, g] };
    target = g.id;
  } else target = l.groups[from - 1].id; // the rightmost of MAX_GROUPS (> 1) groups
  return { ...open(layout, { kind: "note", path }, { groupId: target, pin: true }), activeGroup: source };
}

/** Follows a rename of a file or folder (`from` → `to`). */
export function renamePaths(l: Layout, from: string, to: string): Layout {
  const re = (p: string | null) => (p && (p === from || p.startsWith(`${from}/`)) ? to + p.slice(from.length) : p);
  return { ...l, groups: l.groups.map((g) => ({ ...g, tabs: g.tabs.map((t) => ({ ...t, path: re(t.path) })) })) };
}

/** Maps every tab path through `fn`; tabs it maps to null are closed (repository history tabs are kept). */
export function mapPaths(l: Layout, fn: (p: string) => string | null): Layout {
  let next: Layout = { ...l, groups: l.groups.map((g) => ({ ...g, tabs: g.tabs.map((t) => (t.path ? { ...t, path: fn(t.path) ?? t.path } : t)) })) };
  for (const g of l.groups) for (const t of g.tabs) if (t.path && fn(t.path) === null) next = close(next, g.id, t.id);
  return next;
}

/** Closes every tab showing `path` or a file below it. */
export function removePaths(l: Layout, path: string): Layout {
  let next = l;
  for (const g of l.groups)
    for (const t of g.tabs)
      if (t.path && (t.path === path || t.path.startsWith(`${path}/`))) next = close(next, g.id, t.id);
  return next;
}

/** Paths of all note tabs (to know which buffers are still needed). */
export function openNotePaths(l: Layout): Set<string> {
  return new Set(l.groups.flatMap((g) => g.tabs.filter((t) => t.kind === "note" && t.path).map((t) => t.path!)));
}

export function adjacentTab(l: Layout, delta: 1 | -1): Tab | null {
  const g = activeGroup(l);
  if (!g.tabs.length) return null;
  const i = g.tabs.findIndex((t) => t.id === g.active);
  return g.tabs[(i + delta + g.tabs.length) % g.tabs.length];
}

/** Persistable form (diff tabs carry file contents and are dropped). */
export function serialize(l: Layout): Layout {
  const groups = l.groups.map((g) => {
    const tabs = g.tabs.filter((t) => t.kind !== "diff").map(({ diff: _d, ...t }) => t);
    return { ...g, tabs, active: tabs.some((t) => t.id === g.active) ? g.active : (tabs[0]?.id ?? null) };
  });
  return { groups, activeGroup: l.activeGroup };
}
