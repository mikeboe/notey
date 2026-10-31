/** Parsing and resolving git conflict markers (`merge` and `diff3` styles). */

export type Segment =
  | { kind: "text"; text: string }
  | { kind: "conflict"; ours: string; base: string | null; theirs: string; oursLabel: string; theirsLabel: string };

export type Choice = "ours" | "theirs" | "both" | "theirs-ours" | "base" | { custom: string };

export function hasConflictMarkers(text: string): boolean {
  return /^<{7}( |$)/m.test(text) && /^>{7}( |$)/m.test(text);
}

export function parseConflicts(text: string): Segment[] {
  const lines = text.split(/(?<=\n)/);
  const segs: Segment[] = [];
  let buf = "";
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^<{7}( |\r?\n|$)/.test(line)) {
      const oursLabel = line.slice(7).trim();
      let ours = "";
      let base: string | null = null;
      let theirs = "";
      let mode: "ours" | "base" | "theirs" = "ours";
      let j = i + 1;
      let closed = false;
      for (; j < lines.length; j++) {
        const l = lines[j];
        if (mode === "ours" && /^\|{7}( |\r?\n|$)/.test(l)) {
          mode = "base";
          base = "";
        } else if (mode !== "theirs" && /^={7}\r?\n?$/.test(l)) mode = "theirs";
        else if (mode === "theirs" && /^>{7}( |\r?\n|$)/.test(l)) {
          closed = true;
          if (buf) segs.push({ kind: "text", text: buf });
          buf = "";
          segs.push({ kind: "conflict", ours, base, theirs, oursLabel, theirsLabel: l.slice(7).trim() });
          break;
        } else if (mode === "ours") ours += l;
        else if (mode === "base") base += l;
        else theirs += l;
      }
      if (!closed) {
        buf += line; // unmatched marker: keep as plain text
        i++;
        continue;
      }
      i = j + 1;
      continue;
    }
    buf += line;
    i++;
  }
  if (buf) segs.push({ kind: "text", text: buf });
  return segs;
}

export function resolveSegments(segs: Segment[], choices: Map<number, Choice>): string {
  return segs
    .map((s, idx) => {
      if (s.kind === "text") return s.text;
      const c = choices.get(idx);
      if (!c) throw new Error("unresolved conflict");
      if (typeof c === "object") return c.custom;
      switch (c) {
        case "ours":
          return s.ours;
        case "theirs":
          return s.theirs;
        case "both":
          return s.ours + s.theirs;
        case "theirs-ours":
          return s.theirs + s.ours;
        case "base":
          return s.base ?? "";
      }
    })
    .join("");
}
