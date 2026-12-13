import { parseDocument, stringify } from "yaml";

export type FrontmatterData = Record<string, unknown>;

export interface SplitDoc {
  /** Raw YAML between the `---` fences, or null when the note has no frontmatter. */
  raw: string | null;
  data: FrontmatterData;
  body: string;
  error?: string;
}

/** The leading `---` YAML block, closing fence and its line break included. */
export const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n?---[ \t]*(?:\r?\n|$)/;

export function splitFrontmatter(text: string): SplitDoc {
  const m = FRONTMATTER.exec(text);
  if (!m) return { raw: null, data: {}, body: text };
  const raw = m[1];
  const body = text.slice(m[0].length);
  try {
    const doc = parseDocument(raw);
    if (doc.errors.length) return { raw, data: {}, body, error: doc.errors[0].message };
    const data = doc.toJS() ?? {};
    if (typeof data !== "object" || Array.isArray(data)) {
      return { raw, data: {}, body, error: "frontmatter is not a mapping" };
    }
    return { raw, data: data as FrontmatterData, body };
  } catch (e) {
    return { raw, data: {}, body, error: String(e) };
  }
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
}

/**
 * Applies a patch to the note's frontmatter, keeping key order, comments and
 * unknown (producer-defined) keys intact. `undefined`/empty values delete the key.
 */
export function updateFrontmatter(text: string, patch: FrontmatterData): string {
  const split = splitFrontmatter(text);
  if (split.error) throw new Error(`Cannot edit invalid frontmatter: ${split.error}`);
  const doc = parseDocument(split.raw ?? "");
  if (doc.contents === null) doc.contents = doc.createNode({}) as never;
  for (const [key, value] of Object.entries(patch)) {
    if (isEmpty(value)) doc.delete(key);
    else doc.set(key, doc.createNode(value));
  }
  const yamlText = doc.contents && Object.keys(doc.toJS() ?? {}).length ? doc.toString() : "";
  if (!yamlText.trim()) return split.body;
  return `---\n${yamlText.trimEnd()}\n---\n${split.raw === null && split.body && !split.body.startsWith("\n") ? "\n" : ""}${split.body}`;
}

export function withFrontmatter(data: FrontmatterData, body: string): string {
  return `---\n${stringify(data).trimEnd()}\n---\n\n${body}`;
}
