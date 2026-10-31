/**
 * Obsidian-style live preview for CodeMirror: Markdown is rendered in place while you
 * type. Syntax characters (`##`, `**`, `` ` ``, `>`, link targets, …) are hidden on every
 * line the cursor is not on, so the line you edit always shows the raw Markdown.
 */
import { EditorState, Facet, StateField, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { cellOffsets, parseAlign, parseInline, splitRow, type InlineSpan } from "@/lib/table";

/** Resolves an image `src` (relative to the note) to a displayable URL. */
export const imageResolver = Facet.define<(src: string) => Promise<string | null>, ((src: string) => Promise<string | null>) | null>({
  combine: (v) => v[0] ?? null,
});

/** false = show all Markdown syntax (styling and images stay). */
export const hideMarkup = Facet.define<boolean, boolean>({ combine: (v) => v[0] ?? true });

/** Called when a rendered link is clicked (or Mod-clicked while editing). */
export const linkHandler = Facet.define<(href: string) => void, ((href: string) => void) | null>({
  combine: (v) => v[0] ?? null,
});

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
  ) {
    super();
  }
  eq(o: ImageWidget) {
    return o.src === this.src && o.alt === this.alt;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = "cm-lp-img";
    const img = document.createElement("img");
    img.alt = this.alt;
    img.title = this.alt;
    wrap.appendChild(img);
    const resolve = view.state.facet(imageResolver);
    const fail = () => {
      wrap.classList.add("cm-lp-img-missing");
      wrap.textContent = `🖼 ${this.alt || this.src} (not found)`;
    };
    if (!resolve) img.src = this.src;
    else
      void resolve(this.src).then((url) => {
        if (url) {
          img.onload = () => view.requestMeasure();
          img.src = url;
        } else fail();
      });
    return wrap;
  }
  ignoreEvent() {
    return false;
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-lp-bullet";
    s.textContent = "•";
    return s;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly pos: number,
  ) {
    super();
  }
  eq(o: CheckboxWidget) {
    return o.checked === this.checked && o.pos === this.pos;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-lp-task";
    box.checked = this.checked;
    box.onmousedown = (e) => {
      e.preventDefault();
      view.dispatch({ changes: { from: this.pos + 1, to: this.pos + 2, insert: this.checked ? " " : "x" } });
    };
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

class HrWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-lp-hr";
    return s;
  }
}

function renderInline(parent: HTMLElement, spans: InlineSpan[]) {
  for (const s of spans) {
    if (s.kind === "text") parent.append(s.text);
    else if (s.kind === "code") {
      const el = parent.appendChild(document.createElement("code"));
      el.className = "cm-lp-code";
      el.textContent = s.text;
    } else {
      const tag = { strong: "strong", em: "em", strike: "s", link: "span" }[s.kind];
      const el = parent.appendChild(document.createElement(tag));
      if (s.kind === "link") {
        el.className = "cm-lp-link";
        el.dataset.href = s.href;
      }
      renderInline(el, s.children);
    }
  }
}

/** A GFM table rendered as HTML. Clicking a cell puts the cursor into that cell's source. */
class TableWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly from: number,
  ) {
    super();
  }
  eq(o: TableWidget) {
    return o.source === this.source && o.from === this.from;
  }
  toDOM() {
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-table";
    const table = wrap.appendChild(document.createElement("table"));
    const lines = this.source.split("\n");
    const align = lines.length > 1 ? parseAlign(lines[1]) : [];
    let pos = this.from;
    let body: HTMLElement | null = null;
    lines.forEach((line, i) => {
      const lineFrom = pos;
      pos += line.length + 1;
      if (i === 1) return; // delimiter row
      const section = i === 0 ? table.appendChild(document.createElement("thead")) : (body ??= table.appendChild(document.createElement("tbody")));
      const tr = section.appendChild(document.createElement("tr"));
      const cells = splitRow(line);
      const offsets = cellOffsets(line);
      // Rows are padded or cut to the header's column count, as GFM does.
      const cols = Math.max(1, align.length || cells.length);
      for (let c = 0; c < cols; c++) {
        const td = tr.appendChild(document.createElement(i === 0 ? "th" : "td"));
        if (align[c]) td.style.textAlign = align[c]!;
        td.dataset.pos = String(lineFrom + (offsets[c] ?? line.length));
        renderInline(td, parseInline(cells[c] ?? ""));
      }
    });
    return wrap;
  }
  ignoreEvent() {
    return false;
  }
}

const hide = Decoration.replace({});
const bullet = Decoration.replace({ widget: new BulletWidget() });
const hr = Decoration.replace({ widget: new HrWidget() });
const inlineCode = Decoration.mark({ class: "cm-lp-code" });
const strike = Decoration.mark({ class: "cm-lp-strike" });

function activeLines(state: EditorState): Set<number> {
  const lines = new Set<number>();
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = state.doc.lineAt(r.to).number;
    for (let n = a; n <= b; n++) lines.add(n);
  }
  return lines;
}

function build(state: EditorState): DecorationSet {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const active = activeLines(state);
  const hiding = state.facet(hideMarkup);
  const doc = state.doc;
  const isActive = (from: number, to: number) => {
    if (!hiding) return true;
    const a = doc.lineAt(from).number;
    const b = doc.lineAt(to).number;
    for (let n = a; n <= b; n++) if (active.has(n)) return true;
    return false;
  };
  const text = (n: SyntaxNode) => doc.sliceString(n.from, n.to);
  const decos: Range<Decoration>[] = [];
  const lineClass = (from: number, to: number, cls: string) => {
    for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) {
      decos.push(Decoration.line({ class: cls }).range(doc.line(n).from));
    }
  };
  /** Hides a mark plus one following space (`## `, `> `, `- `). */
  const hideWithSpace = (from: number, to: number) => {
    const end = doc.sliceString(to, to + 1) === " " ? to + 1 : to;
    if (end > from) decos.push(hide.range(from, end));
  };

  tree.iterate({
    enter: (ref) => {
      const node = ref.node;
      const name = ref.name;
      const heading = /^ATXHeading(\d)$/.exec(name);
      if (heading) {
        lineClass(node.from, node.to, `cm-lp-h cm-lp-h${heading[1]}`);
        if (!isActive(node.from, node.to)) {
          const mark = node.getChild("HeaderMark");
          if (mark && mark.from === node.from) hideWithSpace(mark.from, mark.to);
          // Closing `##` marks of `## Title ##`
          const marks = node.getChildren("HeaderMark");
          if (marks.length > 1) decos.push(hide.range(marks[marks.length - 1].from - 1, marks[marks.length - 1].to));
        }
        return;
      }
      switch (name) {
        case "Emphasis":
        case "StrongEmphasis":
        case "Strikethrough": {
          if (name === "Strikethrough") decos.push(strike.range(node.from, node.to));
          if (!isActive(node.from, node.to)) {
            for (const m of node.getChildren(name === "Strikethrough" ? "StrikethroughMark" : "EmphasisMark"))
              decos.push(hide.range(m.from, m.to));
          }
          return;
        }
        case "InlineCode": {
          decos.push(inlineCode.range(node.from, node.to));
          if (!isActive(node.from, node.to)) for (const m of node.getChildren("CodeMark")) decos.push(hide.range(m.from, m.to));
          return false;
        }
        case "Link": {
          const url = node.getChild("URL");
          const marks = node.getChildren("LinkMark");
          if (!url || marks.length < 2) return; // reference links etc.: leave as is
          const href = text(url);
          const textFrom = marks[0].to;
          const textTo = marks[1].from;
          if (textTo > textFrom)
            decos.push(Decoration.mark({ class: "cm-lp-link", attributes: { "data-href": href } }).range(textFrom, textTo));
          if (!isActive(node.from, node.to)) {
            decos.push(hide.range(marks[0].from, marks[0].to));
            decos.push(hide.range(marks[1].from, node.to)); // `](url "title")`
          }
          return false;
        }
        case "Image": {
          const url = node.getChild("URL");
          if (!url) return false;
          const marks = node.getChildren("LinkMark");
          const alt = marks.length >= 2 ? doc.sliceString(marks[0].to, marks[1].from) : "";
          const widget = new ImageWidget(text(url), alt);
          if (isActive(node.from, node.to)) decos.push(Decoration.widget({ widget, side: 1 }).range(node.to));
          else decos.push(Decoration.replace({ widget }).range(node.from, node.to));
          return false;
        }
        case "Blockquote":
          lineClass(node.from, node.to, "cm-lp-quote");
          return;
        case "QuoteMark":
          if (!isActive(node.from, node.to)) hideWithSpace(node.from, node.to);
          return;
        case "ListMark": {
          const item = node.parent;
          const task = item?.getChild("Task")?.getChild("TaskMarker");
          if (isActive(node.from, node.to)) return;
          if (task) {
            hideWithSpace(node.from, node.to);
            const checked = /x/i.test(text(task));
            decos.push(Decoration.replace({ widget: new CheckboxWidget(checked, task.from) }).range(task.from, task.to));
          } else if (item?.parent?.name === "BulletList") {
            decos.push(bullet.range(node.from, node.to));
          }
          return;
        }
        case "HorizontalRule":
          if (!isActive(node.from, node.to)) decos.push(hr.range(node.from, node.to));
          return;
        case "FencedCode":
          lineClass(node.from, node.to, "cm-lp-codeblock");
          return false;
        case "Table": {
          const from = doc.lineAt(node.from).from;
          const to = doc.lineAt(node.to).to;
          // Tables nested in quotes / lists carry prefixes on every line; those stay as source.
          const nested = doc.sliceString(from, node.from).trim() !== "";
          if (nested || isActive(from, to)) lineClass(from, to, "cm-lp-table-src");
          else
            decos.push(
              Decoration.replace({ widget: new TableWidget(doc.sliceString(from, to), from), block: true }).range(from, to),
            );
          return false;
        }
      }
    },
  });
  return Decoration.set(decos, true);
}

const field = StateField.define<DecorationSet>({
  create: build,
  update(value, tr) {
    if (
      tr.docChanged ||
      tr.selection ||
      syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
      tr.state.facet(hideMarkup) !== tr.startState.facet(hideMarkup)
    )
      return build(tr.state);
    return value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const clicks = EditorView.domEventHandlers({
  mousedown(e, view) {
    const cell = (e.target as HTMLElement).closest<HTMLElement>(".cm-lp-table [data-pos]");
    if (cell && !(e.target as HTMLElement).closest("[data-href]")) {
      e.preventDefault();
      view.dispatch({ selection: { anchor: Number(cell.dataset.pos) } });
      view.focus();
      return true;
    }
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-href]");
    if (!el) return false;
    const pos = view.posAtDOM(el);
    const lineRendered = !activeLines(view.state).has(view.state.doc.lineAt(pos).number);
    if (lineRendered || e.metaKey || e.ctrlKey) {
      const open = view.state.facet(linkHandler);
      if (open) {
        e.preventDefault();
        open(el.dataset.href!);
        return true;
      }
    }
    return false;
  },
});

const theme = EditorView.baseTheme({
  ".cm-lp-h": { fontWeight: "700", lineHeight: "1.35" },
  ".cm-lp-h1": { fontSize: "1.75em", paddingTop: "0.5em" },
  ".cm-lp-h2": { fontSize: "1.45em", paddingTop: "0.4em" },
  ".cm-lp-h3": { fontSize: "1.2em", paddingTop: "0.3em" },
  ".cm-lp-h4, .cm-lp-h5, .cm-lp-h6": { fontSize: "1.05em" },
  ".cm-lp-code": {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: "0.9em",
    backgroundColor: "color-mix(in oklch, var(--color-muted) 80%, transparent)",
    borderRadius: "4px",
    padding: "0.1em 0.25em",
  },
  ".cm-lp-strike": { textDecoration: "line-through" },
  ".cm-lp-link": { color: "var(--color-primary)", textDecoration: "underline", cursor: "pointer" },
  ".cm-lp-quote": {
    borderLeft: "3px solid var(--color-border)",
    paddingLeft: "12px !important",
    color: "var(--color-muted-foreground)",
  },
  ".cm-lp-codeblock": {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: "0.9em",
    backgroundColor: "color-mix(in oklch, var(--color-muted) 60%, transparent)",
  },
  ".cm-lp-bullet": { display: "inline-block", width: "1ch", color: "var(--color-muted-foreground)" },
  ".cm-lp-task": { margin: "0 0.4em 0 0", verticalAlign: "middle", cursor: "pointer" },
  ".cm-lp-hr": { display: "inline-block", width: "100%", borderTop: "1px solid var(--color-border)", verticalAlign: "middle" },
  // width 0 + min-width 100%: a wide table scrolls inside the widget instead of widening the editor.
  ".cm-lp-table": { padding: "4px 0", overflowX: "auto", width: "0", minWidth: "100%" },
  // The editor's line wrapping (`overflow-wrap: anywhere`) would let columns shrink to one letter.
  ".cm-lp-table table": {
    borderCollapse: "collapse",
    fontSize: "0.95em",
    lineHeight: "1.5",
    whiteSpace: "normal",
    overflowWrap: "normal",
    wordBreak: "normal",
    hyphens: "auto",
  },
  ".cm-lp-table th, .cm-lp-table td": {
    border: "1px solid var(--color-border)",
    padding: "4px 10px",
    textAlign: "left",
    verticalAlign: "top",
    cursor: "text",
  },
  ".cm-lp-table th": { fontWeight: "600", backgroundColor: "color-mix(in oklch, var(--color-muted) 60%, transparent)" },
  ".cm-lp-table-src": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "0.9em" },
  ".cm-lp-img": { display: "block", padding: "4px 0" },
  ".cm-lp-img img": { maxWidth: "100%", maxHeight: "480px", borderRadius: "6px" },
  ".cm-lp-img-missing": { color: "var(--color-muted-foreground)", fontStyle: "italic" },
});

export function livePreview(): Extension {
  return [field, clicks, theme];
}
