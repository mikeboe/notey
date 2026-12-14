import { describe, expect, it } from "vitest";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { tags as t } from "@lezer/highlight";
import type { MarkdownParser } from "@lezer/markdown";
import { mdHighlight, withoutEmoji } from "./syntax";

const nodes = (src: string) => {
  const names: string[] = [];
  (markdownLanguage.parser as MarkdownParser).configure(withoutEmoji).parse(src).iterate({ enter: (n) => void names.push(n.name) });
  return names;
};

describe("markdown syntax", () => {
  // Lezer tags every bracketed span as a link, also `[10:00:12]` in a transcript, which is no link
  // unless a reference defines it. Real links are styled by the live preview's `cm-lp-link`.
  it("leaves the link tag unstyled", () => {
    expect(mdHighlight.style([t.link])).toBeNull();
  });

  it("still styles URLs and emphasis", () => {
    expect(mdHighlight.style([t.url])).not.toBeNull();
    expect(mdHighlight.style([t.strong])).not.toBeNull();
  });

  it("reads a transcript timestamp as text, not as an :emoji:", () => {
    expect(nodes("**[10:00:12] Me:** Morning")).not.toContain("Emoji");
  });

  it("keeps GFM: links, tables, strikethrough, tasks", () => {
    const names = nodes("[a](b.md) ~~x~~\n\n- [ ] task\n\n| a |\n|---|\n| b |\n");
    for (const n of ["Link", "URL", "Strikethrough", "Task", "Table"]) expect(names).toContain(n);
  });
});
