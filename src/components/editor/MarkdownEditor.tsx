import { useEffect, useRef } from "react";
import { EditorSelection, EditorState, Text } from "@codemirror/state";
import { EditorView, keymap, drawSelection, placeholder } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { HighlightStyle, syntaxHighlighting, bracketMatching } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { isTauri } from "@/lib/backend";
import { frontmatterRange, hideMarkup, imageResolver, linkHandler, livePreview } from "./livePreview";
import { formattingKeymap, linkCompletion, pasteUrlAsLink, tableKeymap, type LinkTargets } from "./editing";

/** The editor that had focus last, for commands run from the palette (insert table, formatting). */
export let lastEditor: EditorView | null = null;
let revealed = 0;

/** Inline styling; heading sizes and code boxes come from the live-preview classes. */
const mdHighlight = HighlightStyle.define([
  { tag: [t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6], fontWeight: "700", color: "var(--syntax-heading)" },
  { tag: t.strong, fontWeight: "700", color: "var(--syntax-strong)" },
  { tag: t.emphasis, fontStyle: "italic", color: "var(--syntax-emphasis)" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, color: "var(--color-link)", textDecoration: "underline" },
  { tag: t.url, color: "var(--syntax-url)" },
  { tag: t.monospace, fontFamily: "var(--font-mono, ui-monospace, monospace)", color: "var(--syntax-code)" },
  { tag: [t.processingInstruction, t.meta], color: "var(--color-muted-foreground)" },
  { tag: t.quote, color: "var(--syntax-quote)" },
  { tag: t.keyword, color: "var(--syntax-keyword)" },
  { tag: t.string, color: "var(--syntax-string)" },
  { tag: t.comment, color: "var(--syntax-comment)" },
  { tag: [t.atom, t.number, t.bool, t.null], color: "var(--syntax-number)" },
  { tag: [t.propertyName, t.definition(t.propertyName)], color: "var(--syntax-property)" },
  // Fenced code in other languages.
  { tag: [t.typeName, t.className, t.namespace, t.tagName], color: "var(--syntax-keyword)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.attributeName], color: "var(--syntax-property)" },
  { tag: [t.regexp, t.special(t.string)], color: "var(--syntax-string)" },
  { tag: t.invalid, color: "var(--color-destructive)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "15px", backgroundColor: "transparent" },
  ".cm-scroller": { fontFamily: "var(--font-sans)", lineHeight: "1.7", padding: "24px 0" },
  ".cm-content": {
    maxWidth: "780px",
    margin: "0 auto",
    padding: "0 32px",
    caretColor: "var(--color-foreground)",
    // Inter (calt) draws `->`, `=>` … as one glyph; the caret then lands inside it.
    fontVariantLigatures: "none",
    fontFeatureSettings: '"liga" 0, "calt" 0',
  },
  ".cm-line": { padding: "0" },
  "&.cm-focused": { outline: "none" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    backgroundColor: "var(--selection) !important",
  },
  ".cm-cursor": { borderLeftColor: "var(--color-foreground)" },
  ".cm-tooltip.cm-tooltip-autocomplete": {
    border: "1px solid var(--color-border)",
    borderRadius: "8px",
    backgroundColor: "var(--color-popover)",
    color: "var(--color-popover-foreground)",
    overflow: "hidden",
    boxShadow: "0 8px 24px rgb(0 0 0 / 0.12)",
  },
  ".cm-tooltip-autocomplete > ul": { fontFamily: "var(--font-sans)", fontSize: "13px", maxHeight: "16em" },
  ".cm-tooltip-autocomplete > ul > li": { padding: "3px 10px !important" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--color-accent)",
    color: "var(--color-accent-foreground)",
  },
  ".cm-completionDetail": { marginLeft: "12px", fontStyle: "normal", fontSize: "11px", opacity: "0.6" },
  ".cm-completionContext": {
    fontSize: "11px",
    opacity: "0.6",
    maxWidth: "36em",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  ".cm-completionMatchedText": { textDecoration: "none", fontWeight: "600" },
});

interface Props {
  docKey: string;
  value: string;
  onChange(v: string): void;
  onSave?(): void;
  readOnly?: boolean;
  /** Hide Markdown syntax outside the cursor line (Obsidian "live preview"). */
  hideSyntax?: boolean;
  resolveImage?(src: string): Promise<string | null>;
  openLink?(href: string): void;
  /** Stores pasted / dropped files and returns the Markdown to insert for each. */
  attachFiles?(files: File[]): Promise<string[]>;
  /** Same for absolute paths (Tauri drag & drop from Finder). */
  attachPaths?(paths: string[]): Promise<string[]>;
  /** Notes and files offered by link completion (`[[` and `](`). */
  linkTargets?(): Promise<LinkTargets | null>;
  /** Puts the cursor on this 1-based line whenever `seq` changes. */
  reveal?: { line: number; seq: number } | null;
}

function insertAt(view: EditorView, pos: number, snippets: string[]) {
  if (!snippets.length) return;
  const line = view.state.doc.lineAt(pos);
  // Images go on their own line; inline links stay inline.
  const block = snippets.some((s) => s.startsWith("!"));
  const before = block && pos > line.from ? "\n" : "";
  const after = block && pos < line.to ? "\n" : "";
  const text = before + snippets.join(block ? "\n" : " ") + after;
  view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length } });
  view.focus();
}

export function MarkdownEditor({ docKey, value, onChange, onSave, readOnly, hideSyntax = true, reveal, ...rest }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const cb = useRef({ onChange, onSave, ...rest });
  cb.current = { onChange, onSave, ...rest };

  // (Re)create the editor per document so undo history doesn't leak between files.
  useEffect(() => {
    if (!host.current) return;
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        // Hidden frontmatter: start in the body.
        selection: { anchor: hideSyntax ? (frontmatterRange(Text.of(value.split(/\r?\n/)))?.body ?? 0) : 0 },
        extensions: [
          history(),
          drawSelection(),
          bracketMatching(),
          highlightSelectionMatches(),
          EditorView.lineWrapping,
          // Frontmatter is parsed as YAML, otherwise the closing `---` reads as a setext heading.
          yamlFrontmatter({ content: markdown({ base: markdownLanguage, codeLanguages: languages }) }),
          syntaxHighlighting(mdHighlight),
          livePreview(),
          hideMarkup.of(hideSyntax),
          imageResolver.of((src) => cb.current.resolveImage?.(src) ?? Promise.resolve(src)),
          linkHandler.of((href) => cb.current.openLink?.(href)),
          linkCompletion(() => cb.current.linkTargets?.() ?? Promise.resolve(null)),
          EditorView.domEventHandlers({
            focus(_e, v) {
              lastEditor = v;
            },
            paste(e, v) {
              const files = [...(e.clipboardData?.files ?? [])];
              if (!files.length) {
                const text = e.clipboardData?.getData("text/plain");
                if (text && pasteUrlAsLink(v, text)) return e.preventDefault(), true;
                return false;
              }
              if (!cb.current.attachFiles) return false;
              e.preventDefault();
              const pos = v.state.selection.main.head;
              void cb.current.attachFiles(files).then((md) => insertAt(v, pos, md));
              return true;
            },
            drop(e, v) {
              const files = [...(e.dataTransfer?.files ?? [])];
              if (!files.length || !cb.current.attachFiles) return false;
              e.preventDefault();
              const pos = v.posAtCoords({ x: e.clientX, y: e.clientY }) ?? v.state.selection.main.head;
              void cb.current.attachFiles(files).then((md) => insertAt(v, pos, md));
              return true;
            },
          }),
          theme,
          placeholder("Start writing…"),
          EditorState.readOnly.of(!!readOnly),
          keymap.of([
            { key: "Mod-s", preventDefault: true, run: () => (cb.current.onSave?.(), true) },
            ...formattingKeymap,
            ...tableKeymap,
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
            indentWithTab,
          ]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) cb.current.onChange(u.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = v;
    return () => {
      if (lastEditor === v) lastEditor = null;
      v.destroy();
      view.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey, readOnly, hideSyntax]);

  // Tauri intercepts OS file drops (DOM drop events carry no files there) and hands us paths.
  useEffect(() => {
    if (!isTauri) return;
    const un = getCurrentWebview().onDragDropEvent((e) => {
      const v = view.current;
      if (e.payload.type !== "drop" || !v || !cb.current.attachPaths || !e.payload.paths.length) return;
      const ratio = window.devicePixelRatio || 1;
      const { x, y } = e.payload.position;
      const rect = v.dom.getBoundingClientRect();
      const cx = x / ratio;
      const cy = y / ratio;
      if (cx < rect.left || cx > rect.right || cy < rect.top || cy > rect.bottom) return;
      const pos = v.posAtCoords({ x: cx, y: cy }) ?? v.state.selection.main.head;
      void cb.current.attachPaths(e.payload.paths).then((md) => insertAt(v, pos, md));
    });
    return () => void un.then((f) => f());
  }, []);

  useEffect(() => {
    const v = view.current;
    // Sequence numbers only grow: a remounted editor must not jump back to an old request.
    if (!v || !reveal || reveal.seq <= revealed) return;
    revealed = reveal.seq;
    const line = v.state.doc.line(Math.min(Math.max(1, reveal.line), v.state.doc.lines));
    v.dispatch({ selection: EditorSelection.cursor(line.from), effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
    v.focus();
  }, [reveal?.seq, docKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // External updates (frontmatter form, chat insert, reload) are applied as a transaction.
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) {
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
    }
  }, [value]);

  return <div ref={host} className="h-full min-h-0 overflow-hidden" />;
}
