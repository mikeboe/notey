import { HighlightStyle } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import type { MarkdownConfig } from "@lezer/markdown";

/**
 * The editor's Markdown without `:shortcode:` emoji, which Notey never renders: the rule also
 * matched digits, so a transcript's `[10:00:12]` read `:00:` as an emoji.
 */
export const withoutEmoji: MarkdownConfig = { remove: ["Emoji"] };

/**
 * Inline styling; heading sizes and code boxes come from the live-preview classes. Links are
 * styled there too (`cm-lp-link`), only where a target resolves: Lezer tags every bracketed span
 * as a link, also an undefined `[label]` such as a transcript's `[10:00:12]`.
 */
export const mdHighlight = HighlightStyle.define([
  { tag: [t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6], fontWeight: "700", color: "var(--syntax-heading)" },
  { tag: t.strong, fontWeight: "700", color: "var(--syntax-strong)" },
  { tag: t.emphasis, fontStyle: "italic", color: "var(--syntax-emphasis)" },
  { tag: t.strikethrough, textDecoration: "line-through" },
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
