export interface FileStatus {
  path: string;
  /** Previous path for renames/copies. */
  from?: string;
  index: string;
  worktree: string;
  conflicted: boolean;
  untracked: boolean;
}

export interface BranchInfo {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
}

export interface StatusResult {
  branch: BranchInfo;
  files: FileStatus[];
}

const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/** Parses `git status --porcelain=v1 -b -z`. */
export function parseStatus(out: string): StatusResult {
  const parts = out.split("\0");
  const branch: BranchInfo = { branch: null, upstream: null, ahead: 0, behind: 0 };
  const files: FileStatus[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith("## ")) {
      const head = p.slice(3);
      const m = /^(?:No commits yet on |Initial commit on )?(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/.exec(head);
      if (m) {
        branch.branch = m[1] === "HEAD (no branch)" ? null : m[1];
        branch.upstream = m[2] ?? null;
        branch.ahead = Number(/ahead (\d+)/.exec(m[3] ?? "")?.[1] ?? 0);
        branch.behind = Number(/behind (\d+)/.exec(m[3] ?? "")?.[1] ?? 0);
      }
      continue;
    }
    const xy = p.slice(0, 2);
    const path = p.slice(3);
    const f: FileStatus = {
      path,
      index: xy[0],
      worktree: xy[1],
      conflicted: CONFLICT_CODES.has(xy),
      untracked: xy === "??",
    };
    if (xy[0] === "R" || xy[0] === "C") f.from = parts[++i];
    files.push(f);
  }
  return { branch, files };
}

export interface Commit {
  hash: string;
  short: string;
  author: string;
  date: string;
  subject: string;
  refs: string;
}

export const LOG_FORMAT = "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%D%x1e";

export function parseLog(out: string): Commit[] {
  return out
    .split("\x1e")
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const [hash, short, author, date, subject, refs] = r.split("\x1f");
      return { hash, short, author, date, subject, refs: refs ?? "" };
    });
}

export function statusLabel(f: FileStatus): string {
  if (f.conflicted) return "C";
  if (f.untracked) return "U";
  const c = f.worktree !== " " ? f.worktree : f.index;
  return c === "?" ? "U" : c;
}
