import { useEffect, useRef } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { markdown } from "@codemirror/lang-markdown";

const base = [
  EditorView.lineWrapping,
  EditorView.editable.of(false),
  EditorState.readOnly.of(true),
  markdown(),
  EditorView.theme({
    "&": { fontSize: "13px", height: "100%" },
    ".cm-scroller": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", lineHeight: "1.55" },
    // Follow the app theme (the merge package's collapsed-lines bar is light-only by default).
    ".cm-collapsedLines": {
      background: "var(--color-muted)",
      color: "var(--color-muted-foreground)",
    },
  }),
];

interface Props {
  left: string;
  right: string;
  mode: "split" | "unified";
}

/** Read-only diff of two texts using @codemirror/merge. */
export function DiffViewer({ left, right, mode }: Props) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!host.current) return;
    if (mode === "split") {
      const mv = new MergeView({
        parent: host.current,
        a: { doc: left, extensions: base },
        b: { doc: right, extensions: base },
        collapseUnchanged: { margin: 3, minSize: 6 },
        gutter: true,
      });
      return () => mv.destroy();
    }
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: right,
        extensions: [
          ...base,
          unifiedMergeView({ original: left, mergeControls: false, collapseUnchanged: { margin: 3, minSize: 6 } }),
        ],
      }),
    });
    return () => v.destroy();
  }, [left, right, mode]);

  return <div ref={host} className="h-full overflow-auto [&_.cm-mergeView]:h-full" />;
}
