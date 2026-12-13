/**
 * Markdown editing helpers for CodeMirror: formatting shortcuts, table navigation,
 * link completion and URL paste. Kept free of React and app state.
 */
import { EditorSelection, type EditorState, type Extension, type TransactionSpec } from "@codemirror/state";
import { EditorView, type KeyBinding } from "@codemirror/view";
import { autocompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { encodeLink, isMarkdown } from "@/lib/okf";
import { relativePath, type NoteSuggestion } from "@/lib/links";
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
export interface LinkTargets {
  /** Workspace path of the note being edited. */
  from: string;
  /** Workspace path prefix of the note's vault (`""` in a single-vault window); shown paths drop it. */
  prefix: string;
  /** Notes of the note's vault ranked for `terms`, as workspace paths; never `from`. */
  suggest(terms: string[]): NoteSuggestion[];
  /** All files (notes and attachments) of the note's vault, as workspace paths. */
  files: string[];
}

/** A recognised link trigger and the document range a pick replaces. */
export interface LinkTrigger {
  /**
   * - `wiki`: `[[query`, becomes a standard Markdown link;
   * - `inline-target`: `[text](p` (or `![alt](p`), only `p` is replaced;
   * - `bare-target`: `](p` without a recoverable `[text`, only `p` is replaced.
   */
  kind: "wiki" | "inline-target" | "bare-target";
  /** Start of `[[`, or start of the typed target `p`. */
  from: number;
  /** End of the typed query or target (for `wiki` a following `]]` is swallowed as well). */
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
 * The single change a pick dispatches, cursor after the inserted text (and after a `)` that follows a target):
 * `[Title](relative/path.md)` over a `wiki` trigger, or just the encoded relative path over a typed target.
 */
export function linkInsertion(trigger: LinkTrigger, note: Pick<NoteSuggestion, "path" | "title">, from: string, state: EditorState): TransactionSpec {
  const target = encodeLink(relativePath(from, note.path));
  if (trigger.kind !== "wiki") {
    // Step over a closing `)` (typed or auto-closed) so writing continues after the link.
    const close = state.sliceDoc(trigger.to, trigger.to + 1) === ")" ? 1 : 0;
    return { changes: { from: trigger.from, to: trigger.to, insert: target }, selection: { anchor: trigger.from + target.length + close } };
  }
  const end = state.sliceDoc(trigger.to, trigger.to + 2) === "]]" ? trigger.to + 2 : trigger.to;
  const insert = `[${note.title}](${target})`;
  return { changes: { from: trigger.from, to: end, insert }, selection: { anchor: trigger.from + insert.length } };
}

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
    return { kind: "inline-target", from: ctx.pos - typed.length, typed, terms: terms.length ? terms : [typed] };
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
 * - a bare `](p` does the same, ranked by `p` alone.
 * Options keep the array order (`filter: false`); no `validFor`, so every keystroke re-ranks.
 */
export function linkCompletionSource(targets: () => Promise<LinkTargets | null>) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const wiki = ctx.matchBefore(/\[\[[^\]\n]*$/);
    const target = wiki ? null : targetTrigger(ctx);
    if (!wiki && !target) return null;
    const t = await targets();
    if (!t || ctx.aborted) return null;
    if (wiki) {
      const notes = t.suggest([wiki.text.slice(2)]);
      if (!notes.length) return null;
      return { from: wiki.from + 2, filter: false, options: noteOptions(notes, t, "wiki", wiki.from) };
    }
    if (!target) return null;
    const options = [...noteOptions(t.suggest(target.terms), t, target.kind, target.from), ...fileOptions(t, target.typed, target.kind, target.from)];
    if (!options.length) return null;
    return { from: target.from, filter: false, options };
  };
}

/** Link completion for `[[` and `](` (see `linkCompletionSource`). */
export function linkCompletion(targets: () => Promise<LinkTargets | null>): Extension {
  return autocompletion({
    override: [linkCompletionSource(targets)],
    icons: false,
    activateOnTyping: true,
    activateOnTypingDelay: 50,
    addToOptions: [{ render: renderContext, position: 90 }],
  });
}
