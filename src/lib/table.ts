/** GitHub-flavoured Markdown tables: parsing and column alignment (pure, tested). */

export const isTableRow = (line: string) => /^\s*\|/.test(line);

const isDelimiterCell = (c: string) => /^:?-+:?$/.test(c);

/** Cells of a row, split on unescaped pipes (outer pipes optional). */
export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let code = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && s[i + 1] === "|") {
      cur += "\\|";
      i++;
    } else if (ch === "`") {
      code = !code;
      cur += ch;
    } else if (ch === "|" && !code) {
      cells.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/** Re-renders table rows with padded, aligned columns. The second row is treated as the delimiter row. */
export function formatTable(rows: string[]): string[] {
  const cells = rows.map(splitRow);
  const cols = Math.max(...cells.map((r) => r.length));
  for (const r of cells) while (r.length < cols) r.push("");
  const delim = cells.length > 1 && cells[1].every((c) => !c || isDelimiterCell(c)) ? 1 : -1;
  const width = Array.from({ length: cols }, (_, c) =>
    Math.max(3, ...cells.map((r, i) => (i === delim ? 3 : [...r[c]].length))),
  );
  return cells.map((r, i) =>
    i === delim
      ? `| ${r
          .map((c, j) => {
            const left = c.startsWith(":");
            const right = c.endsWith(":") && c.length > 1;
            const dashes = "-".repeat(width[j] - Number(left) - Number(right));
            return `${left ? ":" : ""}${dashes}${right ? ":" : ""}`;
          })
          .join(" | ")} |`
      : `| ${r.map((c, j) => c + " ".repeat(width[j] - [...c].length)).join(" | ")} |`,
  );
}

/** Index of the cell `col` (0-based character offset within `line`) is in. */
export function cellAt(line: string, col: number): number {
  let n = -1;
  let code = false;
  const start = line.indexOf("|");
  for (let i = start; i < col && i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "`") code = !code;
    else if (line[i] === "|" && !code) n++;
  }
  return Math.max(0, n);
}

/** Character offset where the text of cell `index` starts in a formatted row (`| a | b |`). */
export function cellStart(line: string, index: number): number {
  let n = -1;
  let code = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "`") code = !code;
    else if (line[i] === "|" && !code && ++n === index) return Math.min(i + 2, line.length);
  }
  return line.length;
}

export function emptyRow(cols: number): string {
  return `| ${Array(cols).fill("   ").join(" | ")} |`;
}

export const NEW_TABLE = ["| Column | Column |", "| ------ | ------ |", "|        |        |"];

export type Align = "left" | "center" | "right" | null;

/** Column alignments from a delimiter row (`| :-- | :-: | --: |`). */
export function parseAlign(line: string): Align[] {
  return splitRow(line).map((c) => {
    const left = c.startsWith(":");
    const right = c.endsWith(":") && c.length > 1;
    return left && right ? "center" : right ? "right" : left ? "left" : null;
  });
}

/** Character offsets in `line` where each cell's text starts (outer pipes optional). */
export function cellOffsets(line: string): number[] {
  const offsets: number[] = [];
  const skipSpace = (i: number) => {
    while (i < line.length && line[i] === " ") i++;
    return i;
  };
  let i = skipSpace(0);
  if (line[i] === "|") i++;
  offsets.push(skipSpace(i));
  let code = false;
  for (; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "`") code = !code;
    else if (line[i] === "|" && !code && line.slice(i + 1).trim()) offsets.push(skipSpace(i + 1));
  }
  return offsets;
}

export type InlineSpan =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong" | "em" | "strike"; children: InlineSpan[] }
  | { kind: "link"; href: string; children: InlineSpan[] };

const INLINE =
  /(`+)(.+?)\1|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\*([^*\s](?:.*?[^*\s])?)\*|\b_([^_\s](?:.*?[^_\s])?)_\b|!?\[([^\]]*)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)|\\([\\`*_{}[\]()#+\-.!|~])/;

/** Minimal inline Markdown (code, bold, italic, strike, links, escapes) for table cells. */
export function parseInline(text: string): InlineSpan[] {
  const out: InlineSpan[] = [];
  const pushText = (t: string) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last?.kind === "text") last.text += t;
    else out.push({ kind: "text", text: t });
  };
  let rest = text;
  for (let m = INLINE.exec(rest); m; m = INLINE.exec(rest)) {
    pushText(rest.slice(0, m.index));
    if (m[1]) out.push({ kind: "code", text: m[2].replace(/\\\|/g, "|") });
    else if (m[3] ?? m[4]) out.push({ kind: "strong", children: parseInline(m[3] ?? m[4]) });
    else if (m[5]) out.push({ kind: "strike", children: parseInline(m[5]) });
    else if (m[6] ?? m[7]) out.push({ kind: "em", children: parseInline(m[6] ?? m[7]) });
    else if (m[9]) out.push({ kind: "link", href: m[9], children: parseInline(m[8] || m[9]) });
    else if (m[10]) pushText(m[10]);
    else pushText(m[0]);
    rest = rest.slice(m.index + m[0].length);
  }
  pushText(rest);
  return out;
}
