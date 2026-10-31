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
