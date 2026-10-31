/**
 * Markdown editing helpers for CodeMirror: formatting shortcuts, table navigation,
 * link completion and URL paste. Kept free of React and app state.
 */
import { EditorSelection, type Extension } from "@codemirror/state";
import { EditorView, type KeyBinding } from "@codemirror/view";
import { autocompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { encodeLink } from "@/lib/okf";
import { relativePath } from "@/lib/links";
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

export interface LinkTargets {
  /** Path of the note being edited. */
  from: string;
  notes: { path: string; title: string }[];
  /** All vault files (notes and attachments). */
  files: string[];
}

/**
 * Completes note links in two places:
 * - `[[query` becomes a standard Markdown link `[Title](relative/path.md)` (OKF uses no wikilinks);
 * - inside `](…` the relative path of any vault file is offered.
 */
export function linkCompletion(targets: () => Promise<LinkTargets | null>): Extension {
  async function source(ctx: CompletionContext): Promise<CompletionResult | null> {
    const wiki = ctx.matchBefore(/\[\[[^\]\n]*$/);
    const path = wiki ? null : ctx.matchBefore(/\]\([^)\s]*$/);
    if (!wiki && !path) return null;
    const t = await targets();
    if (!t || ctx.aborted) return null;
    if (wiki) {
      const start = wiki.from;
      return {
        from: start + 2,
        filter: true,
        options: t.notes
          .filter((n) => n.path !== t.from)
          .map(
            (n): Completion => ({
              label: n.title,
              detail: n.path,
              type: "text",
              apply: (view, _c, _from, to) => {
                const end = view.state.sliceDoc(to, to + 2) === "]]" ? to + 2 : to;
                const insert = `[${n.title}](${encodeLink(relativePath(t.from, n.path))})`;
                view.dispatch({ changes: { from: start, to: end, insert }, selection: { anchor: start + insert.length } });
              },
            }),
          ),
      };
    }
    const titles = new Map(t.notes.map((n) => [n.path, n.title]));
    return {
      from: path!.from + 2,
      filter: true,
      options: t.files
        .filter((p) => p !== t.from)
        .map((p) => {
          const rel = relativePath(t.from, p);
          return { label: rel, detail: titles.get(p), type: titles.has(p) ? "text" : "variable", apply: encodeLink(rel) };
        }),
    };
  }
  return autocompletion({ override: [source], icons: false, activateOnTyping: true });
}
