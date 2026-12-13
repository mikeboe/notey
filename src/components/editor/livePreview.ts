/**
 * Obsidian-style live preview for CodeMirror: Markdown is rendered in place while you
 * type. Syntax characters (`##`, `**`, `` ` ``, `>`, link targets, …) are hidden on every
 * line the cursor is not on, so the line you edit always shows the raw Markdown.
 * Tables render as a table until the cursor enters them; frontmatter is hidden (the
 * properties panel edits it).
 */
import { EditorSelection, EditorState, Facet, StateField, type Extension, type Range, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { FRONTMATTER } from "@/lib/frontmatter";
import { splitRow } from "@/lib/table";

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

const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
/** Width of one list nesting level, marker included. */
const LIST_INDENT_EM = 1.5;

/**
 * The frontmatter block: `to` is the end of the closing `---` line, `body` the start of the
 * line after it. Null without frontmatter, or when nothing follows it (there would be no
 * place left for the cursor).
 */
export function frontmatterRange(doc: Text): { to: number; body: number } | null {
  if (doc.sliceString(0, 3) !== "---") return null;
  const m = FRONTMATTER.exec(doc.sliceString(0, Math.min(doc.length, 65536)));
  if (!m) return null;
  const end = m[0].length;
  if (!/\n$/.test(m[0]) || end > doc.length) return null;
  return { to: doc.lineAt(end - 1).to, body: end };
}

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
      wrap.textContent = `${this.alt || this.src} (image not found)`;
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

type ListMarker = { kind: "bullet" } | { kind: "ordered"; label: string } | { kind: "task"; checked: boolean; pos: number };

/**
 * Indentation plus list marker as one fixed-width box, so wrapped lines of the item hang
 * under its text (the line gets the same width as padding and negative text indent).
 */
class ListMarkerWidget extends WidgetType {
  constructor(
    readonly marker: ListMarker,
    readonly depth: number,
  ) {
    super();
  }
  eq(o: ListMarkerWidget) {
    return o.depth === this.depth && JSON.stringify(o.marker) === JSON.stringify(this.marker);
  }
  toDOM(view: EditorView) {
    const outer = document.createElement("span");
    outer.className = "cm-lp-li";
    outer.style.width = `${this.depth * LIST_INDENT_EM}em`;
    outer.style.paddingLeft = `${(this.depth - 1) * LIST_INDENT_EM}em`;
    const m = this.marker;
    const inner = document.createElement("span");
    inner.className = `cm-lp-li-mark cm-lp-li-${m.kind}`;
    if (m.kind === "bullet") inner.textContent = "•";
    else if (m.kind === "ordered") inner.textContent = m.label;
    else {
      const box = document.createElement("input");
      box.type = "checkbox";
      box.className = "cm-lp-task";
      box.checked = m.checked;
      box.onmousedown = (e) => {
        e.preventDefault();
        view.dispatch({ changes: { from: m.pos + 1, to: m.pos + 2, insert: m.checked ? " " : "x" } });
      };
      inner.appendChild(box);
    }
    outer.appendChild(inner);
    return outer;
  }
  ignoreEvent(e: Event) {
    return (e.target as HTMLElement).tagName === "INPUT";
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

/** Plain text in place of source, e.g. a decoded `&amp;`. */
class TextWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  eq(o: TextWidget) {
    return o.text === this.text;
  }
  toDOM() {
    const s = document.createElement("span");
    s.textContent = this.text;
    return s;
  }
}

const INLINE = /(`+)([^`]+?)\1|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\*(.+?)\*|_(.+?)_|\[([^\]]+)\]\(([^)\s]+)[^)]*\)|\\(.)/g;

/** Minimal inline Markdown for table cells: code, strong, emphasis, strike, links, escapes. */
function renderInline(text: string, into: HTMLElement) {
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) into.append(text.slice(last, m.index));
    last = m.index + m[0].length;
    const el = (tag: string, cls?: string) => {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      into.appendChild(e);
      return e;
    };
    if (m[2] !== undefined) el("code", "cm-lp-code").textContent = m[2];
    else if (m[3] ?? m[4]) renderInline(m[3] ?? m[4], el("strong"));
    else if (m[5]) renderInline(m[5], el("s"));
    else if (m[6] ?? m[7]) renderInline(m[6] ?? m[7], el("em"));
    else if (m[8]) {
      const a = el("span", "cm-lp-link");
      a.dataset.href = m[9];
      renderInline(m[8], a);
    } else into.append(m[10]);
  }
  if (last < text.length) into.append(text.slice(last));
}

class TableWidget extends WidgetType {
  constructor(readonly source: string) {
    super();
  }
  eq(o: TableWidget) {
    return o.source === this.source;
  }
  toDOM() {
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-table-wrap";
    const table = document.createElement("table");
    table.className = "cm-lp-table";
    wrap.appendChild(table);
    const lines = this.source.split("\n");
    const align = (splitRow(lines[1] ?? "") ?? []).map((c) =>
      c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : "left",
    );
    const cols = splitRow(lines[0]).length;
    lines.forEach((line, i) => {
      if (i === 1) return;
      const section = i === 0 ? table.createTHead() : (table.tBodies[0] ?? table.createTBody());
      const tr = section.insertRow();
      const cells = splitRow(line);
      for (let c = 0; c < cols; c++) {
        const cell = document.createElement(i === 0 ? "th" : "td");
        cell.style.textAlign = align[c] ?? "left";
        renderInline((cells[c] ?? "").replace(/\\\|/g, "|"), cell);
        tr.appendChild(cell);
      }
    });
    return wrap;
  }
  get estimatedHeight() {
    return this.source.split("\n").length * 34;
  }
  ignoreEvent() {
    return false;
  }
}

const hide = Decoration.replace({});
const hr = Decoration.replace({ widget: new HrWidget() });
const inlineCode = Decoration.mark({ class: "cm-lp-code" });
const strike = Decoration.mark({ class: "cm-lp-strike" });
const codeInfo = Decoration.mark({ class: "cm-lp-codeinfo" });

function activeLines(state: EditorState): Set<number> {
  const lines = new Set<number>();
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = state.doc.lineAt(r.to).number;
    for (let n = a; n <= b; n++) lines.add(n);
  }
  return lines;
}

function decodeEntity(entity: string): string {
  const el = document.createElement("textarea");
  el.innerHTML = entity;
  return el.value;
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
  /** Code block lines; the first and last get rounded corners. */
  const blockLines = (from: number, to: number, cls: string) => {
    const a = doc.lineAt(from).number;
    const b = doc.lineAt(to).number;
    for (let n = a; n <= b; n++) {
      const c = `cm-lp-codeblock ${cls}${n === a ? " cm-lp-codeblock-first" : ""}${n === b ? " cm-lp-codeblock-last" : ""}`;
      decos.push(Decoration.line({ class: c }).range(doc.line(n).from));
    }
  };
  /** Hides a mark plus one following space (`## `, `> `, `- `). */
  const hideWithSpace = (from: number, to: number) => {
    const end = doc.sliceString(to, to + 1) === " " ? to + 1 : to;
    if (end > from) decos.push(hide.range(from, end));
  };
  const link = (from: number, to: number, href: string | null) => {
    if (to > from)
      decos.push(Decoration.mark({ class: "cm-lp-link", attributes: href ? { "data-href": href } : {} }).range(from, to));
  };

  let start = 0;
  if (hiding) {
    const fm = frontmatterRange(doc);
    if (fm) {
      decos.push(Decoration.replace({ block: true }).range(0, fm.to));
      start = fm.body;
    }
  }

  // Reference definitions, so `[text][label]` links can be followed.
  const refs = new Map<string, string>();
  tree.iterate({
    from: start,
    enter: (ref) => {
      if (ref.name !== "LinkReference") return;
      const label = ref.node.getChild("LinkLabel");
      const url = ref.node.getChild("URL");
      if (label && url) refs.set(text(label).slice(1, -1).trim().toLowerCase(), text(url));
      return false;
    },
  });

  tree.iterate({
    from: start,
    enter: (ref) => {
      const node = ref.node;
      const name = ref.name;
      const heading = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
      if (heading) {
        const setext = name.startsWith("Setext");
        const marks = node.getChildren("HeaderMark");
        // Setext: the text lines are the heading, the `===` / `---` line below is its mark.
        const textTo = setext && marks.length ? doc.lineAt(marks[0].from).from - 1 : node.to;
        lineClass(node.from, Math.max(node.from, textTo), `cm-lp-h cm-lp-h${heading[1]}`);
        if (!isActive(node.from, node.to)) {
          if (setext) {
            if (marks.length && textTo > node.from) decos.push(hide.range(textTo, marks[0].to));
          } else {
            if (marks[0] && marks[0].from === node.from) hideWithSpace(marks[0].from, marks[0].to);
            // Closing `##` marks of `## Title ##`
            if (marks.length > 1) decos.push(hide.range(marks[marks.length - 1].from - 1, marks[marks.length - 1].to));
          }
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
          if (marks.length < 2) return;
          const label = node.getChild("LinkLabel");
          const textFrom = marks[0].to;
          const textTo = marks[1].from;
          const key = (label ? text(label).slice(1, -1) : doc.sliceString(textFrom, textTo)).trim().toLowerCase();
          // `[text](url)`, `[text][label]`, `[label][]` or `[label]` (only when defined).
          const href = url ? text(url) : (refs.get(key || doc.sliceString(textFrom, textTo).trim().toLowerCase()) ?? null);
          if (!url && !href && !label) return;
          link(textFrom, textTo, href);
          if (!isActive(node.from, node.to)) {
            decos.push(hide.range(marks[0].from, marks[0].to));
            decos.push(hide.range(marks[1].from, node.to)); // `](url "title")` or `][label]`
          }
          return false;
        }
        case "Autolink": {
          const url = node.getChild("URL");
          if (!url) return false;
          const href = text(url);
          link(url.from, url.to, !href.includes(":") && href.includes("@") ? `mailto:${href}` : href);
          if (!isActive(node.from, node.to)) {
            decos.push(hide.range(node.from, url.from));
            decos.push(hide.range(url.to, node.to));
          }
          return false;
        }
        case "URL": // bare GFM autolink (`https://…` in text)
          link(node.from, node.to, text(node));
          return false;
        case "LinkReference":
          return false;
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
        case "Escape":
          if (!isActive(node.from, node.to)) decos.push(hide.range(node.from, node.from + 1));
          return false;
        case "Entity":
          if (!isActive(node.from, node.to)) {
            const decoded = decodeEntity(text(node));
            if (decoded !== text(node)) decos.push(Decoration.replace({ widget: new TextWidget(decoded) }).range(node.from, node.to));
          }
          return false;
        case "Blockquote": {
          let depth = 1;
          for (let p = node.parent; p; p = p.parent) if (p.name === "Blockquote") depth++;
          lineClass(node.from, node.to, `cm-lp-quote cm-lp-quote-${Math.min(depth, 3)}`);
          return;
        }
        case "QuoteMark":
          if (!isActive(node.from, node.to)) hideWithSpace(node.from, node.to);
          return;
        case "ListItem": {
          const mark = node.getChild("ListMark");
          if (!mark) return;
          const line = doc.lineAt(mark.from);
          if (isActive(line.from, line.to)) return;
          const taskMark = node.getChild("Task")?.getChild("TaskMarker");
          // Leading indentation goes into the marker box; inside a quote the `> ` is hidden separately.
          const indent = /^[ \t]*$/.test(doc.sliceString(line.from, mark.from)) ? line.from : mark.from;
          let end = taskMark && taskMark.from >= mark.to ? taskMark.to : mark.to;
          if (doc.sliceString(end, end + 1) === " ") end++;
          let depth = 0;
          for (let p: SyntaxNode | null = node; p; p = p.parent) if (p.name === "BulletList" || p.name === "OrderedList") depth++;
          const marker: ListMarker = taskMark
            ? { kind: "task", checked: /x/i.test(text(taskMark)), pos: taskMark.from }
            : node.parent?.name === "OrderedList"
              ? { kind: "ordered", label: text(mark) }
              : { kind: "bullet" };
          decos.push(Decoration.replace({ widget: new ListMarkerWidget(marker, Math.max(1, depth)) }).range(indent, end));
          // Hanging indent: wrapped lines line up with the item text (not inside quotes, which pad themselves).
          if (indent === line.from) {
            const w = `${Math.max(1, depth) * LIST_INDENT_EM}em`;
            decos.push(Decoration.line({ attributes: { style: `padding-left:${w};text-indent:-${w}` } }).range(line.from));
          }
          return;
        }
        case "HorizontalRule":
          if (!isActive(node.from, node.to)) decos.push(hr.range(node.from, node.to));
          return;
        case "FencedCode": {
          blockLines(node.from, node.to, "cm-lp-fenced");
          const marks = node.getChildren("CodeMark");
          const info = node.getChild("CodeInfo");
          const open = doc.lineAt(node.from);
          decos.push(Decoration.line({ class: "cm-lp-fence" }).range(open.from));
          if (info) decos.push(codeInfo.range(info.from, info.to));
          if (marks[0] && !isActive(open.from, open.to)) decos.push(hide.range(marks[0].from, marks[0].to));
          const close = marks[1] ? doc.lineAt(marks[1].from) : null;
          if (close && close.number !== open.number) {
            decos.push(Decoration.line({ class: "cm-lp-fence" }).range(close.from));
            if (!isActive(close.from, close.to)) decos.push(hide.range(marks[1].from, marks[1].to));
          }
          return false;
        }
        case "CodeBlock":
          blockLines(node.from, node.to, "cm-lp-indented");
          return false;
        case "Table": {
          const from = doc.lineAt(node.from).from;
          const to = doc.lineAt(node.to).to;
          if (isActive(from, to)) lineClass(from, to, "cm-lp-table-src");
          else decos.push(Decoration.replace({ widget: new TableWidget(doc.sliceString(from, to)), block: true }).range(from, to));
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

/**
 * While frontmatter is hidden the cursor stays below it, and typing or deleting cannot reach
 * into it (a Backspace at the start of the body would otherwise merge the body into `---`).
 * Programmatic changes (the properties panel, reloads) and undo are not affected.
 */
const guardFrontmatter = [
  EditorState.transactionFilter.of((tr) => {
    if (!tr.startState.facet(hideMarkup)) return tr;
    const fm = frontmatterRange(tr.newDoc);
    const sel = tr.newSelection;
    if (!fm || sel.ranges.every((r) => r.from >= fm.body)) return tr;
    const clamped = EditorSelection.create(
      sel.ranges.map((r) => EditorSelection.range(Math.max(r.anchor, fm.body), Math.max(r.head, fm.body))),
      sel.mainIndex,
    );
    return [tr, { selection: clamped, sequential: true }];
  }),
  EditorState.changeFilter.of((tr) => {
    if (!tr.startState.facet(hideMarkup) || !(tr.isUserEvent("input") || tr.isUserEvent("delete") || tr.isUserEvent("move"))) return true;
    const fm = frontmatterRange(tr.startState.doc);
    return fm ? [0, fm.body] : true;
  }),
];

const clicks = EditorView.domEventHandlers({
  mousedown(e, view) {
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

const codeBg = "color-mix(in oklch, var(--color-muted) 70%, transparent)";
const quoteBar = "var(--color-border)";

const theme = EditorView.baseTheme({
  ".cm-lp-h": { fontWeight: "700", lineHeight: "1.35" },
  ".cm-lp-h1": { fontSize: "1.75em", paddingTop: "0.5em" },
  ".cm-lp-h2": { fontSize: "1.45em", paddingTop: "0.4em" },
  ".cm-lp-h3": { fontSize: "1.2em", paddingTop: "0.3em" },
  ".cm-lp-h4, .cm-lp-h5, .cm-lp-h6": { fontSize: "1.05em" },
  ".cm-lp-h6": { color: "var(--color-muted-foreground)" },
  ".cm-lp-code": {
    fontFamily: MONO,
    fontSize: "0.88em",
    color: "oklch(0.55 0.15 30)",
    backgroundColor: codeBg,
    borderRadius: "4px",
    padding: "0.1em 0.2em",
  },
  "&dark .cm-lp-code": { color: "oklch(0.78 0.12 40)" },
  ".cm-lp-strike": { textDecoration: "line-through" },
  ".cm-lp-link *": { color: "inherit" },
  ".cm-lp-link": { color: "var(--color-primary)", textDecoration: "underline", textUnderlineOffset: "2px", cursor: "pointer" },

  // Blockquotes: one bar per nesting level, drawn as inset shadows so text needs no extra markup.
  ".cm-line.cm-lp-quote": { color: "var(--color-muted-foreground)" },
  ".cm-line.cm-lp-quote-1": { paddingLeft: "16px", boxShadow: `inset 3px 0 0 ${quoteBar}` },
  ".cm-line.cm-lp-quote-2": {
    paddingLeft: "30px",
    boxShadow: `inset 3px 0 0 ${quoteBar}, inset 14px 0 0 var(--color-background), inset 17px 0 0 ${quoteBar}`,
  },
  ".cm-line.cm-lp-quote-3": {
    paddingLeft: "44px",
    boxShadow: `inset 3px 0 0 ${quoteBar}, inset 14px 0 0 var(--color-background), inset 17px 0 0 ${quoteBar}, inset 28px 0 0 var(--color-background), inset 31px 0 0 ${quoteBar}`,
  },

  // Code blocks: one padded, rounded box; fence lines are slim and show only the language.
  ".cm-line.cm-lp-codeblock": {
    fontFamily: MONO,
    fontSize: "0.88em",
    lineHeight: "1.6",
    backgroundColor: codeBg,
    padding: "0 16px",
  },
  ".cm-line.cm-lp-codeblock-first": { borderTopLeftRadius: "8px", borderTopRightRadius: "8px", paddingTop: "8px" },
  ".cm-line.cm-lp-codeblock-last": { borderBottomLeftRadius: "8px", borderBottomRightRadius: "8px", paddingBottom: "8px" },
  ".cm-line.cm-lp-fence": { fontSize: "0.75em", color: "var(--color-muted-foreground)" },
  ".cm-line.cm-lp-fence.cm-lp-codeblock-first": { paddingTop: "6px" },
  ".cm-line.cm-lp-fence.cm-lp-codeblock-last": { paddingBottom: "4px" },
  ".cm-lp-codeinfo": { color: "var(--color-muted-foreground)", letterSpacing: "0.02em" },

  // Lists: marker box of fixed width; the line's negative text indent makes wrapped lines hang.
  ".cm-lp-li": { display: "inline-block", boxSizing: "border-box", textIndent: "0", whiteSpace: "nowrap" },
  ".cm-lp-li-mark": { display: "inline-block", width: "100%", color: "var(--color-muted-foreground)" },
  ".cm-lp-li-bullet": { textAlign: "center", fontWeight: "700" },
  ".cm-lp-li-ordered": { textAlign: "right", paddingRight: "0.45em", boxSizing: "border-box", fontVariantNumeric: "tabular-nums" },
  ".cm-lp-li-task": { textAlign: "center" },
  ".cm-lp-task": { margin: "0", verticalAlign: "-0.1em", cursor: "pointer", accentColor: "var(--color-primary)" },

  ".cm-lp-hr": { display: "inline-block", width: "100%", borderTop: "1px solid var(--color-border)", verticalAlign: "middle" },
  ".cm-lp-img": { display: "block", padding: "4px 0" },
  ".cm-lp-img img": { maxWidth: "100%", maxHeight: "480px", borderRadius: "6px" },
  ".cm-lp-img-missing": { color: "var(--color-muted-foreground)", fontStyle: "italic", fontSize: "0.9em" },

  // Tables: rendered while the cursor is outside; monospace source (aligned by the formatter) inside.
  ".cm-lp-table-wrap": { overflowX: "auto", padding: "4px 0" },
  ".cm-lp-table": { borderCollapse: "collapse", fontSize: "0.95em", lineHeight: "1.5" },
  ".cm-lp-table th, .cm-lp-table td": { border: "1px solid var(--color-border)", padding: "4px 12px" },
  ".cm-lp-table th": { fontWeight: "600", backgroundColor: codeBg },
  ".cm-line.cm-lp-table-src": { fontFamily: MONO, fontSize: "0.88em" },
});

export function livePreview(): Extension {
  return [field, guardFrontmatter, clicks, theme];
}
