/**
 * Tab drag and drop on pointer events rather than HTML5 drag and drop: Tauri's native file-drop handler
 * (used for attaching files from Finder) swallows in-page HTML5 drags in the webview.
 *
 * Drop targets are found under the pointer by data attributes:
 * - `data-tab-id` / `data-group-id` / `data-index` on a tab: insert before or after it;
 * - `data-drop-bar={groupId}` on a tab bar: append;
 * - `data-drop-pane={groupId}` on an editor: outer quarters split to that side, the middle moves the tab there.
 */
import { create } from "zustand";
import { useApp } from "@/lib/store";
import { canSplit, type Side } from "@/lib/tabs";

export interface DraggedTab {
  groupId: string;
  tabId: string;
  title: string;
}

export type DropTarget =
  | { kind: "tab"; groupId: string; tabId: string; index: number; half: "before" | "after" }
  | { kind: "bar"; groupId: string }
  | { kind: "pane"; groupId: string; zone: Side | "center" };

interface DragState {
  drag: DraggedTab | null;
  target: DropTarget | null;
  x: number;
  y: number;
}

export const useTabDrag = create<DragState>(() => ({ drag: null, target: null, x: 0, y: 0 }));

/** Pointer travel before a press becomes a drag, so clicks and double-clicks still work. */
const THRESHOLD = 5;

function targetAt(drag: DraggedTab, x: number, y: number): DropTarget | null {
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  const tab = el.closest<HTMLElement>("[data-tab-id]");
  if (tab) {
    const r = tab.getBoundingClientRect();
    return {
      kind: "tab",
      groupId: tab.dataset.groupId!,
      tabId: tab.dataset.tabId!,
      index: Number(tab.dataset.index),
      half: x < r.left + r.width / 2 ? "before" : "after",
    };
  }
  const bar = el.closest<HTMLElement>("[data-drop-bar]");
  if (bar) return { kind: "bar", groupId: bar.dataset.dropBar! };
  const pane = el.closest<HTMLElement>("[data-drop-pane]");
  if (!pane) return null;
  const groupId = pane.dataset.dropPane!;
  const r = pane.getBoundingClientRect();
  const fx = (x - r.left) / r.width;
  const side: Side | null = fx < 0.25 ? "left" : fx > 0.75 ? "right" : null;
  if (side && canSplit(useApp.getState().layout, drag.groupId, groupId)) return { kind: "pane", groupId, zone: side };
  return drag.groupId === groupId ? null : { kind: "pane", groupId, zone: "center" };
}

function drop({ groupId, tabId }: DraggedTab, t: DropTarget) {
  const st = useApp.getState();
  if (t.kind === "tab") st.moveTab(groupId, tabId, t.groupId, t.half === "before" ? t.index : t.index + 1);
  else if (t.kind === "bar") st.moveTab(groupId, tabId, t.groupId);
  else if (t.zone === "center") st.moveTab(groupId, tabId, t.groupId);
  else st.splitTab(groupId, tabId, t.groupId, t.zone);
}

/** Call from a tab's `onPointerDown`; the drag only starts once the pointer has moved a few pixels. */
export function startTabDrag(e: React.PointerEvent, tab: DraggedTab) {
  if (e.button !== 0 || (e.target as Element).closest("button")) return;
  const sx = e.clientX;
  const sy = e.clientY;
  let dragging = false;

  const cleanup = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", onKey, true);
    document.documentElement.classList.remove("tab-dragging");
    useTabDrag.setState({ drag: null, target: null });
  };
  const cancel = () => cleanup();
  const onKey = (k: KeyboardEvent) => {
    if (k.key !== "Escape") return;
    k.preventDefault();
    k.stopPropagation();
    cleanup();
  };
  const onMove = (m: PointerEvent) => {
    if (!dragging) {
      if (Math.hypot(m.clientX - sx, m.clientY - sy) < THRESHOLD) return;
      dragging = true;
      window.getSelection()?.removeAllRanges();
      document.documentElement.classList.add("tab-dragging");
    }
    m.preventDefault();
    useTabDrag.setState({ drag: tab, x: m.clientX, y: m.clientY, target: targetAt(tab, m.clientX, m.clientY) });
  };
  const onUp = (u: PointerEvent) => {
    const target = dragging ? targetAt(tab, u.clientX, u.clientY) : null;
    cleanup();
    if (!dragging) return;
    // The release would otherwise click whatever is under the pointer.
    const swallow = (c: MouseEvent) => (c.stopPropagation(), c.preventDefault());
    window.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
    if (target) drop(tab, target);
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("keydown", onKey, true);
}
