/**
 * Markdown editing helpers for CodeMirror: formatting shortcuts, table navigation,
 * link completion and URL paste. Kept free of React and app state.
 */
import {
  EditorSelection,
  Prec,
  StateEffect,
  StateField,
  type ChangeSet,
  type EditorState,
  type Extension,
  type Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import { EditorView, keymap, type KeyBinding } from "@codemirror/view";
import {
  acceptCompletion,
  autocompletion,
  closeCompletion,
  completionStatus,
  selectedCompletionIndex,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { encodeLink, escapeLinkText, isMarkdown } from "@/lib/okf";
import { relativePath, type NoteSuggestion } from "@/lib/links";
import type { NoteSuggester } from "@/lib/vault";
import { cellAt, cellStart, emptyRow, formatTable, isTableRow, NEW_TABLE, splitRow } from "@/lib/table";

// ---------------------------------------------------------------- formatting

/** Wraps each selection in `mark` (or unwraps it when it is already wrapped). */
export function toggleWrap(view: EditorView, mark: string): boolean {
  const { state } = view;
  const n = mark.length;
  view.dispatch(
    state.changeByRange((r) => {
      const before = state.sliceDoc(r.from - n, r.from);
      const after = state.sliceDoc(r.to, r.to + n);
      const inner = state.sliceDoc(r.from, r.to);
      if (before === mark && after === mark)
        return {
          changes: [
            { from: r.from - n, to: r.from },
            { from: r.to, to: r.to + n },
          ],
          range: EditorSelection.range(r.from - n, r.to - n),
        };
      if (inner.length > 2 * n && inner.startsWith(mark) && inner.endsWith(mark))
        return { changes: { from: r.from, to: r.to, insert: inner.slice(n, -n) }, range: EditorSelection.range(r.from, r.to - 2 * n) };
      return {
        changes: [
          { from: r.from, insert: mark },
          { from: r.to, insert: mark },
        ],
        range: EditorSelection.range(r.from + n, r.to + n),
      };
    }),
  );
  return true;
}

/** `[selection](|)`, or `[|]()` without a selection. */
export function insertLink(view: EditorView): boolean {
  const { state } = view;
  view.dispatch(
    state.changeByRange((r) => {
      const text = state.sliceDoc(r.from, r.to);
      const insert = `[${text}]()`;
      const cursor = text ? r.from + text.length + 3 : r.from + 1;
      return { changes: { from: r.from, to: r.to, insert }, range: EditorSelection.cursor(cursor) };
    }),
  );
  return true;
}

export const formattingKeymap: KeyBinding[] = [
  { key: "Mod-b", run: (v) => toggleWrap(v, "**") },
  { key: "Mod-i", run: (v) => toggleWrap(v, "*") },
  { key: "Mod-Shift-x", run: (v) => toggleWrap(v, "~~") },
  { key: "Mod-Shift-c", run: (v) => toggleWrap(v, "`") },
  { key: "Mod-Shift-k", run: insertLink },
];

/** Pasting a URL over selected text makes it a link. */
export function pasteUrlAsLink(view: EditorView, text: string): boolean {
  const url = text.trim();
  if (!/^(https?:\/\/|mailto:)\S+$/i.test(url)) return false;
  const r = view.state.selection.main;
  const selected = view.state.sliceDoc(r.from, r.to);
  if (r.empty || selected.includes("\n") || /^(https?:\/\/|mailto:)/i.test(selected.trim())) return false;
  const insert = `[${selected}](${url})`;
  view.dispatch({ changes: { from: r.from, to: r.to, insert }, selection: { anchor: r.from + insert.length } });
  return true;
}

// ---------------------------------------------------------------- tables

/** Line numbers (1-based, inclusive) of the table around `lineNo`. */
function tableBounds(view: EditorView, lineNo: number): [number, number] {
  const doc = view.state.doc;
  let a = lineNo;
  let b = lineNo;
  while (a > 1 && isTableRow(doc.line(a - 1).text)) a--;
  while (b < doc.lines && isTableRow(doc.line(b + 1).text)) b++;
  return [a, b];
}

/**
 * Formats the table at the cursor and moves to the next (`dir` 1) or previous (-1) cell.
 * Tab in the last cell adds a row. Returns false outside tables.
 */
export function moveCell(view: EditorView, dir: 1 | -1): boolean {
  const { state } = view;
  const sel = state.selection.main;
  const line = state.doc.lineAt(sel.head);
  // Tab selects the cell text, so a selection within the row is fine.
  if (state.doc.lineAt(sel.from).number !== line.number || !isTableRow(line.text)) return false;
  const [a, b] = tableBounds(view, line.number);
  if (b - a < 1) return false;
  const rows: string[] = [];
  for (let n = a; n <= b; n++) rows.push(state.doc.line(n).text);
  const cols = Math.max(...rows.map((r) => splitRow(r).length));
  let row = line.number - a;
  let cell = cellAt(line.text, sel.head - line.from) + dir;
  const formatted = formatTable(rows);
  if (cell >= cols) {
    cell = 0;
    row++;
    if (row === 1) row = 2; // skip the delimiter row
    if (row >= formatted.length) formatted.push(emptyRow(cols));
  } else if (cell < 0) {
    cell = cols - 1;
    row--;
    if (row === 1) row = 0;
    if (row < 0) return true;
  }
  const from = state.doc.line(a).from;
  const text = formatTable(formatted).join("\n");
  const lines = text.split("\n");
  const rowStart = from + lines.slice(0, row).reduce((n, l) => n + l.length + 1, 0);
  const start = rowStart + cellStart(lines[row], cell);
  const content = splitRow(lines[row])[cell] ?? "";
  view.dispatch({
    changes: { from, to: state.doc.line(b).to, insert: text },
    selection: EditorSelection.range(start, start + content.length),
    scrollIntoView: true,
  });
  return true;
}

export const tableKeymap: KeyBinding[] = [
  { key: "Tab", run: (v) => moveCell(v, 1) },
  { key: "Shift-Tab", run: (v) => moveCell(v, -1) },
];

export function insertTable(view: EditorView) {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const prefix = line.text.trim() ? "\n\n" : line.number > 1 && state.doc.line(line.number - 1).text.trim() ? "\n" : "";
  const at = line.text.trim() ? line.to : line.from;
  const insert = `${prefix}${NEW_TABLE.join("\n")}\n`;
  const first = at + prefix.length + 2;
  view.dispatch({ changes: { from: at, insert }, selection: EditorSelection.range(first, first + 6), scrollIntoView: true });
  view.focus();
}

// ---------------------------------------------------------------- link completion

/** What link completion may offer for the open note (built per completion request). */
export type LinkTargets = NoteSuggester;

/** A recognised link trigger and the document range a pick replaces. */
export interface LinkTrigger {
  /**
   * - `wiki`: `[[query`, becomes a standard Markdown link;
   * - `inline-target`: `[text](p` (or `![alt](p`), only `p` is replaced;
   * - `bare-target`: `](p` without a recoverable `[text`, only `p` is replaced;
   * - `section-item`: a list item under a reference heading (see `sectionItemAt`), its content becomes a link.
   */
  kind: "wiki" | "inline-target" | "bare-target" | "section-item";
  /** Start of `[[`, of the typed target `p`, or of the item content after the bullet. */
  from: number;
  /**
   * End of the typed query or target (for `wiki` a following `]]` is swallowed as well;
   * for `section-item` the rest of the line is always replaced).
   */
  to: number;
}

/** `[text](p` before the cursor; `text` follows the bracket rule of `INLINE_LINK` in `links.ts`. */
const INLINE_TARGET = /!?\[((?:[^\]\\]|\\.)*)\]\(([^)\s]*)$/;
/** `](p` before the cursor, not an escaped `\](`. */
const BARE_TARGET = /(?:^|[^\\])\]\(([^)\s]*)$/;
const FILES_MAX = 20;

const DETAIL_MAX = 40;

/** Keeps the end of a long path, where the file name is. */
function shortenLeft(path: string): string {
  return path.length <= DETAIL_MAX ? path : `…${path.slice(path.length - DETAIL_MAX + 1)}`;
}

/**
 * The single change a pick dispatches, cursor after the inserted text:
 * - `wiki`: `[Title](relative/path.md)` over `[[q` and a following `]]` (the title escaped by `escapeLinkText`);
 * - `inline-target` / `bare-target`: the encoded relative path over `p`, plus a closing `)` unless one
 *   already follows (the editor does not auto-close brackets); the cursor goes after the `)`;
 * - `section-item`: `[Title](relative/path.md)` over the item content up to the end of the line.
 */
export function linkInsertion(trigger: LinkTrigger, note: Pick<NoteSuggestion, "path" | "title">, from: string, state: EditorState): TransactionSpec {
  const target = encodeLink(relativePath(from, note.path));
  const link = `[${escapeLinkText(note.title)}](${target})`;
  const replace = (to: number, insert: string, cursor = trigger.from + insert.length): TransactionSpec => ({
    changes: { from: trigger.from, to, insert },
    selection: { anchor: cursor },
  });
  switch (trigger.kind) {
    case "wiki":
      return replace(state.sliceDoc(trigger.to, trigger.to + 2) === "]]" ? trigger.to + 2 : trigger.to, link);
    case "inline-target":
    case "bare-target":
      return state.sliceDoc(trigger.to, trigger.to + 1) === ")"
        ? replace(trigger.to, target, trigger.from + target.length + 1)
        : replace(trigger.to, `${target})`);
    case "section-item":
      return replace(state.doc.lineAt(trigger.from).to, link);
  }
}

// ---------------------------------------------------------------- section items (T4)

/** List item before the cursor: indentation, bullet, spaces, then the typed content `q`. */
const LIST_ITEM = /^(\s*[-*+]\s+)(.*)$/;
/** ATX heading (up to 3 spaces indent); group 1 is the raw text, closing `#`s included. */
const ATX_HEADING = /^ {0,3}#{1,6}(?:\s+(.*))?$/;
/** Opening code fence; group 1 is the fence run. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
/** Heading texts of reference sections. */
const REFERENCE_HEADING = /^(links|related( terms)?|references|sources)$/i;

/**
 * Text of the nearest ATX heading above line `lineNo` outside fenced code and frontmatter, or `null` when
 * there is none or the line itself is inside a fence. Scans forward from the top, the only way to know
 * the fence state of a line.
 */
function headingAbove(state: EditorState, lineNo: number): string | null {
  const doc = state.doc;
  let heading: string | null = null;
  let fence: string | null = null;
  let n = 1;
  if (doc.lines > 1 && doc.line(1).text.trimEnd() === "---") {
    for (n = 2; n < lineNo && !/^(---|\.\.\.)\s*$/.test(doc.line(n).text); n++);
    n++;
  }
  for (; n < lineNo; n++) {
    const text = doc.line(n).text;
    if (fence) {
      const close = FENCE_OPEN.exec(text);
      if (close?.[1] && close[1][0] === fence[0] && close[1].length >= fence.length && !text.trim().slice(close[1].length).trim())
        fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(text);
    if (open?.[1]) {
      // A backtick fence's info string cannot contain backticks; such a line is inline code, not a fence.
      if (!(open[1][0] === "`" && text.trim().slice(open[1].length).includes("`"))) fence = open[1];
      continue;
    }
    const h = ATX_HEADING.exec(text);
    if (h) heading = (h[1] ?? "").replace(/(^|\s+)#+\s*$/, "").trim();
  }
  return fence ? null : heading;
}

/**
 * The T4 trigger at `pos`: the line is a list item (`-`, `*` or `+`) under a Links, Related, Related terms,
 * References or Sources heading, `pos` is at or after the bullet, and the whole item content (also after
 * `pos`) has no `[` or `(`: T1–T3 never overlap it, and a pick, which replaces to the end of the line, never
 * swallows an existing link. `from` is the content start, `typed` the content up to `pos`.
 */
function sectionItemAt(state: EditorState, pos: number): ListItem | null {
  const item = listItemAt(state, pos);
  return item && underReferenceHeading(state, item) ? item : null;
}

/** A list item at `pos` whose content has no `[` or `(`: the cheap part of the T4 check. */
interface ListItem {
  /** Start of the content after the bullet. */
  from: number;
  /** Content up to `pos`. */
  typed: string;
  /** Start and end of the item's line. */
  lineFrom: number;
  lineTo: number;
  /** 1-based line number. */
  lineNo: number;
}

function listItemAt(state: EditorState, pos: number): ListItem | null {
  const line = state.doc.lineAt(pos);
  const m = LIST_ITEM.exec(line.text.slice(0, pos - line.from));
  if (!m) return null;
  const [, marker = "", typed = ""] = m;
  if (/[[(]/.test(line.text.slice(marker.length))) return null;
  return { from: line.from + marker.length, typed, lineFrom: line.from, lineTo: line.to, lineNo: line.number };
}

/** The expensive part of the T4 check: scans the document above the item. */
function underReferenceHeading(state: EditorState, item: ListItem): boolean {
  const heading = headingAbove(state, item.lineNo);
  return heading !== null && REFERENCE_HEADING.test(heading);
}

/** Line start of the cursor after `tr`. */
function cursorLine(tr: Transaction): number {
  return tr.newDoc.lineAt(tr.newSelection.main.head).from;
}

/**
 * Records the line start of a T4 item whose popup was dismissed with Escape.
 *
 * @internal exported for tests
 */
export const dismissSectionItem = StateEffect.define<number>();

/**
 * Line start of the last T4 item dismissed with Escape, or `null`. Cleared when the cursor leaves that line
 * or the document changes on another line; mapped through changes on the line itself.
 *
 * @internal exported for tests
 */
export const sectionDismissal = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(dismissSectionItem)) return e.value;
    return mapItemLine(value, tr);
  },
});

/**
 * A line start recorded for one T4 item, carried through `tr`: kept (and mapped) while changes stay on that
 * line and the cursor stays on it, else `null`.
 */
function mapItemLine(value: number | null, tr: Transaction): number | null {
  if (value === null) return null;
  if (tr.docChanged) {
    const line = tr.startState.doc.lineAt(value);
    let elsewhere = false;
    tr.changes.iterChangedRanges((fromA, toA) => {
      if (fromA < line.from || toA > line.to) elsewhere = true;
    });
    if (elsewhere) return null;
    // Map to the line, not the position: an insertion at the line start (Enter's list continuation
    // inserts `\n` there on a tight list) moves the item down a line.
    value = tr.newDoc.lineAt(tr.changes.mapPos(value, 1)).from;
  }
  return cursorLine(tr) === value ? value : null;
}

function isDismissed(state: EditorState, pos: number): boolean {
  const line = state.field(sectionDismissal, false);
  return line !== undefined && line !== null && state.doc.lineAt(pos).from === line;
}

/**
 * Records (line start) or clears (`null`) that the user moved through an open T4 popup.
 *
 * @internal exported for tests
 */
export const markSectionNavigation = StateEffect.define<number | null>();

/**
 * Records (line start) or clears (`null`) that the user requested the T4 popup with Ctrl-Space.
 *
 * @internal exported for tests
 */
export const markSectionExplicitOpen = StateEffect.define<number | null>();

/**
 * Line start of the T4 item whose popup the user opened with Ctrl-Space, or `null`. Unlike
 * `sectionNavigation` it survives typing on that item (the user chose the popup, not a row), mapped like
 * `sectionDismissal`; cleared when the cursor leaves the line, the document changes on another line, or the
 * popup closes (`clearExplicitOpenOnClose`).
 *
 * @internal exported for tests
 */
export const sectionExplicitOpen = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(markSectionExplicitOpen)) return e.value;
    return mapItemLine(value, tr);
  },
});

/**
 * Line start of the T4 item whose popup the user navigated with the arrow or page keys, or `null`.
 * Cleared by any document change (new results start at the first option again), when the cursor leaves
 * the line, or by `markSectionNavigation.of(null)` when the popup is opened anew.
 *
 * @internal exported for tests
 */
export const sectionNavigation = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(markSectionNavigation)) return e.value;
    if (value === null || tr.docChanged) return null;
    return cursorLine(tr) === value ? value : null;
  },
});

/**
 * The T4 item at a single empty cursor when it is not dismissed, else `null`; with `empty`, only an item
 * with no content at all. Cheap checks first; the heading scan runs last.
 */
function cursorSectionItem(state: EditorState, empty = false): ListItem | null {
  const sel = state.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return null;
  const pos = sel.main.head;
  const item = listItemAt(state, pos);
  if (!item || (empty && state.sliceDoc(item.from, item.lineTo).trim()) || isDismissed(state, pos)) return null;
  return underReferenceHeading(state, item) ? item : null;
}

/**
 * Whether the T4 popup may open on `state`: a single cursor on an empty T4 item (nothing after the bullet),
 * not dismissed, no completion already active or pending.
 *
 * @internal exported for tests
 */
export function shouldOpenSectionCompletion(state: EditorState): boolean {
  return completionStatus(state) === null && cursorSectionItem(state, true) !== null;
}

/** The part of a `ViewUpdate` (or `Transaction`) that `autoOpensSectionCompletion` reads. */
export interface SectionUpdate {
  readonly state: EditorState;
  readonly docChanged: boolean;
  readonly changes: ChangeSet;
}

/**
 * Whether an update opens the T4 popup by itself: the document changed on the cursor line (the bullet was
 * just created or cleared) and `shouldOpenSectionCompletion` holds. Moving the caret onto an empty item does
 * not open it, so the arrow keys keep moving the caret; Ctrl-Space still opens it explicitly.
 *
 * @internal exported for tests
 */
export function autoOpensSectionCompletion(u: SectionUpdate): boolean {
  if (!u.docChanged) return false;
  const line = u.state.doc.lineAt(u.state.selection.main.head);
  let touched = false;
  u.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
    if (fromB <= line.to && toB >= line.from) touched = true;
  });
  return touched && shouldOpenSectionCompletion(u.state);
}

/**
 * What `untouchedSectionPopup` needs to know about the completion popup.
 *
 * @internal exported for tests
 */
export interface PopupState {
  active: boolean;
  /** Index of the highlighted option, `null` without a popup. */
  selected: number | null;
}

/**
 * Whether the popup is an untouched T4 popup: open on a T4 item (empty or typed), its first option
 * highlighted, neither navigated by the user (`sectionNavigation`) nor requested with Ctrl-Space
 * (`sectionExplicitOpen`, kept while the user types on the item).
 * Then Enter and Tab close it and fall through to the Markdown keymap (Enter continues or ends the list,
 * Tab indents) instead of accepting, so a typed reference is never silently replaced by a link. Otherwise
 * both accept the highlighted option as usual.
 *
 * @internal exported for tests
 */
export function untouchedSectionPopup(
  state: EditorState,
  popup: PopupState = { active: completionStatus(state) === "active", selected: selectedCompletionIndex(state) },
): boolean {
  if (!popup.active || popup.selected !== 0) return false;
  const item = cursorSectionItem(state);
  return (
    item !== null &&
    state.field(sectionNavigation, false) !== item.lineFrom &&
    state.field(sectionExplicitOpen, false) !== item.lineFrom
  );
}

/** The T4 item at the cursor while a completion popup is open, else `null`. */
function activeSectionItem(state: EditorState): ListItem | null {
  return completionStatus(state) === "active" ? sectionItemAt(state, state.selection.main.head) : null;
}

/** Escape while a T4 popup is open: remember the item; returns false so `closeCompletion` still runs. */
function recordSectionDismissal(view: EditorView): boolean {
  const item = activeSectionItem(view.state);
  if (item) view.dispatch({ effects: dismissSectionItem.of(item.lineFrom) });
  return false;
}

/** Arrow or page keys in a T4 popup: remember the navigation; returns false so the selection still moves. */
function recordSectionNavigation(view: EditorView): boolean {
  const item = activeSectionItem(view.state);
  if (item && view.state.field(sectionNavigation, false) !== item.lineFrom)
    view.dispatch({ effects: markSectionNavigation.of(item.lineFrom) });
  return false;
}

/**
 * Enter on an untouched T4 popup (empty or typed item): dismiss and close it, then return false so the
 * Markdown keymap's Enter continues or ends the list.
 */
function endSectionList(view: EditorView): boolean {
  if (!untouchedSectionPopup(view.state)) return false;
  view.dispatch({ effects: dismissSectionItem.of(view.state.doc.lineAt(view.state.selection.main.head).from) });
  closeCompletion(view);
  return false;
}

/**
 * The slice of an `EditorView` the T4 key handlers use; `EditorView` satisfies it.
 *
 * @internal exported for tests
 */
export interface CommandView {
  readonly state: EditorState;
  dispatch(spec: TransactionSpec): void;
}

/**
 * Tab: on an untouched T4 popup (empty or typed item) `close` it and return false so `indentWithTab` nests the bullet; otherwise
 * `accept` the highlighted option (without a popup `acceptCompletion` returns false and Tab indents as before).
 * `accept` and `close` are `acceptCompletion` and `closeCompletion` in the keymap.
 *
 * @internal exported for tests
 */
export function tabInSectionPopup<V extends CommandView>(
  view: V,
  accept: (view: V) => boolean,
  close: (view: V) => boolean,
  popup?: PopupState,
): boolean {
  if (!untouchedSectionPopup(view.state, popup)) return accept(view);
  close(view);
  return false;
}

/**
 * Ctrl-Space (and Alt-` / Alt-i on macOS, as in `completionKeymap`) on a T4 item, empty or typed: mark the
 * item as explicitly opened (`sectionExplicitOpen`), because a requested popup is not untouched, so Enter and
 * Tab pick from it, also after typing more. Returns false so `startCompletion` still runs.
 *
 * @internal exported for tests
 */
export function markExplicitSectionOpen(view: CommandView): boolean {
  const item = cursorSectionItem(view.state);
  if (item && view.state.field(sectionExplicitOpen, false) !== item.lineFrom)
    view.dispatch({ effects: markSectionExplicitOpen.of(item.lineFrom) });
  return false;
}

/** Drops the Ctrl-Space mark once completion closes (Escape, a pick, no matches), after the update completes. */
const clearExplicitOpenOnClose = EditorView.updateListener.of((u) => {
  if (u.state.field(sectionExplicitOpen, false) == null) return;
  if (completionStatus(u.startState) === null || completionStatus(u.state) !== null) return;
  queueMicrotask(() => {
    const { view } = u;
    if (view.dom.isConnected && view.state.field(sectionExplicitOpen, false) != null && completionStatus(view.state) === null)
      view.dispatch({ effects: markSectionExplicitOpen.of(null) });
  });
});

/** Opens the T4 popup when an empty reference-section item was just created or cleared (after the update completes). */
const openSectionCompletion = EditorView.updateListener.of((u) => {
  if (!autoOpensSectionCompletion(u)) return;
  queueMicrotask(() => {
    const { view } = u;
    if (!view.dom.isConnected || !shouldOpenSectionCompletion(view.state)) return;
    if (view.state.field(sectionNavigation, false)) view.dispatch({ effects: markSectionNavigation.of(null) });
    startCompletion(view);
  });
});

/** Context lines of the options on screen, for the second row line (`addToOptions`). */
const contexts = new WeakMap<Completion, string>();

function renderContext(completion: Completion): Node | null {
  const text = contexts.get(completion);
  if (!text) return null;
  const line = document.createElement("div");
  line.className = "cm-completionContext";
  line.textContent = text;
  return line;
}

/** One row per note: title, shortened vault-relative path, context line below. */
function noteOptions(notes: NoteSuggestion[], t: LinkTargets, kind: LinkTrigger["kind"], start: number): Completion[] {
  return notes.map((n): Completion => {
    const option: Completion = {
      label: n.title,
      detail: shortenLeft(n.path.startsWith(t.prefix) ? n.path.slice(t.prefix.length) : n.path),
      type: "text",
      apply: (view, _c, _from, to) => view.dispatch(linkInsertion({ kind, from: start, to }, n, t.from, view.state)),
    };
    if (n.context) contexts.set(option, n.context);
    return option;
  });
}

/**
 * Non-note files of the vault whose path relative to the note contains `typed` (case-insensitive),
 * either as encoded for the link (`my%20lo`) or as is, at most 20.
 */
function fileOptions(t: LinkTargets, typed: string, kind: LinkTrigger["kind"], start: number): Completion[] {
  const needle = typed.toLocaleLowerCase();
  const options: Completion[] = [];
  for (const path of t.files) {
    if (options.length >= FILES_MAX) break;
    if (path === t.from || isMarkdown(path)) continue;
    const rel = relativePath(t.from, path);
    if (!encodeLink(rel).toLocaleLowerCase().includes(needle) && !rel.toLocaleLowerCase().includes(needle)) continue;
    options.push({
      label: rel,
      type: "variable",
      apply: (view, _c, _from, to) => view.dispatch(linkInsertion({ kind, from: start, to }, { path, title: rel }, t.from, view.state)),
    });
  }
  return options;
}

/** The `](` trigger before the cursor: where the target starts, what was typed, and the ranking terms. */
function targetTrigger(ctx: CompletionContext): { kind: "inline-target" | "bare-target"; from: number; typed: string; terms: string[] } | null {
  const inline = ctx.matchBefore(INLINE_TARGET);
  const m = inline && INLINE_TARGET.exec(inline.text);
  if (m) {
    const [, text = "", typed = ""] = m;
    const terms = [text, typed].filter((term) => term.trim());
    return { kind: "inline-target", from: ctx.pos - typed.length, typed, terms };
  }
  const bare = ctx.matchBefore(BARE_TARGET);
  const b = bare && BARE_TARGET.exec(bare.text);
  if (!b) return null;
  const typed = b[1] ?? "";
  return { kind: "bare-target", from: ctx.pos - typed.length, typed, terms: [typed] };
}

/**
 * The completion source behind `linkCompletion`, exported for tests. Checked in this order:
 * - `[[query` lists the ranked notes of the current vault and inserts `[Title](relative/path.md)`
 *   (OKF uses no wikilinks);
 * - `[text](p` (also `![alt](p`) lists notes ranked by the link text and `p`, then the vault's other
 *   files matching `p`; a pick fills only the target;
 * - a bare `](p` does the same, ranked by `p` alone;
 * - a list item under a reference heading (T4, see `sectionItemAt`) lists notes ranked by the item text,
 *   related notes when it is empty, unless dismissed with Escape on that line; a pick fills the item.
 * Options keep the array order (`filter: false`); no `validFor`, so every keystroke re-ranks.
 */
export function linkCompletionSource(targets: () => Promise<LinkTargets | null>) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const wiki = ctx.matchBefore(/\[\[[^\]\n]*$/);
    const target = wiki ? null : targetTrigger(ctx);
    const section = wiki || target ? null : sectionItemAt(ctx.state, ctx.pos);
    if (!wiki && !target && (!section || isDismissed(ctx.state, ctx.pos))) return null;
    const t = await targets();
    if (!t || ctx.aborted) return null;
    if (wiki) {
      const notes = t.suggest([wiki.text.slice(2)]);
      if (!notes.length) return null;
      return { from: wiki.from + 2, filter: false, options: noteOptions(notes, t, "wiki", wiki.from) };
    }
    if (section) {
      const notes = t.suggest([section.typed]);
      if (!notes.length) return null;
      return { from: section.from, filter: false, options: noteOptions(notes, t, "section-item", section.from) };
    }
    if (!target) return null;
    const options = [...noteOptions(t.suggest(target.terms), t, target.kind, target.from), ...fileOptions(t, target.typed, target.kind, target.from)];
    if (!options.length) return null;
    return { from: target.from, filter: false, options };
  };
}

/**
 * Link completion for `[[`, `](` and reference-section items (see `linkCompletionSource`), with the explicit
 * opening of empty T4 items and their Escape dismissal.
 */
export function linkCompletion(targets: () => Promise<LinkTargets | null>): Extension {
  return [
    sectionDismissal,
    sectionNavigation,
    sectionExplicitOpen,
    openSectionCompletion,
    clearExplicitOpenOnClose,
    // Before the completion keymap (same precedence, earlier wins), so the popup is still open here. Every
    // binding but an accepting Tab returns false, so the completion keymap (or, once Enter or Tab closed the
    // popup, the Markdown list continuation or indentWithTab) still runs.
    Prec.highest(
      keymap.of([
        { key: "Escape", run: recordSectionDismissal },
        { key: "Enter", run: endSectionList },
        // Tab picks the highlighted link, except on an untouched T4 popup, where it indents (like Enter's rule).
        { key: "Tab", run: (view) => tabInSectionPopup(view, acceptCompletion, closeCompletion) },
        { key: "Ctrl-Space", run: markExplicitSectionOpen },
        { mac: "Alt-`", run: markExplicitSectionOpen },
        { mac: "Alt-i", run: markExplicitSectionOpen },
        ...["ArrowUp", "ArrowDown", "PageUp", "PageDown"].map((key): KeyBinding => ({ key, run: recordSectionNavigation })),
      ]),
    ),
    autocompletion({
      override: [linkCompletionSource(targets)],
      icons: false,
      activateOnTyping: true,
      activateOnTypingDelay: 50,
      addToOptions: [{ render: renderContext, position: 90 }],
    }),
  ];
}
