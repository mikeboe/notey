/** Known OKF concept keys rendered as dedicated form fields; anything else is "custom". */
export const KNOWN_KEYS = new Set([
  "type",
  "title",
  "description",
  "resource",
  "tags",
  "status",
  "stale_after",
  "generated",
  "verified",
  "sources",
]);

export interface Actor {
  by?: string;
  at?: string;
}

/** One entry of a concept's `sources` list; unknown keys are kept as written. */
export interface Source {
  id?: string;
  resource?: string;
  title?: string;
  [key: string]: unknown;
}

/**
 * What picking a note in a Sources row writes (ADR-4): `resource` becomes `/` + the note's
 * vault-relative path, unencoded; `title` is filled only when empty; everything else is kept.
 * `note.path` is a workspace path, `prefix` the workspace prefix of its vault (`""` with one vault).
 */
export function pickSource(source: Source, note: { path: string; title: string }, prefix: string): Source {
  const rel = prefix && note.path.startsWith(prefix) ? note.path.slice(prefix.length) : note.path;
  return { ...source, resource: `/${rel.replace(/^\/+/, "")}`, title: source.title || note.title };
}

/** True when a Sources resource is a URL (`scheme://…`, `mailto:`, `doi:`, `urn:`) rather than a note query. */
export function looksLikeUrl(text: string): boolean {
  return /^\s*([a-z][a-z0-9+.-]*:\/\/|(mailto|doi|urn):)/i.test(text);
}

export function asList<T>(v: unknown): T[] {
  if (Array.isArray(v)) return v as T[];
  if (v && typeof v === "object") return [v as T];
  return [];
}

export function trustTier(verified: unknown): "unverified" | "machine-confirmed" | "human-reviewed" {
  const list = asList<Actor>(verified);
  if (!list.length) return "unverified";
  return list.some((v) => String(v?.by ?? "").startsWith("human:")) ? "human-reviewed" : "machine-confirmed";
}

/** `2026-10-30T12:00:00Z` → `2026-10-30T12:00` for datetime-local inputs. */
export function toLocalInput(v: unknown): string {
  if (!v) return "";
  const d = new Date(String(v));
  if (isNaN(+d)) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** datetime-local value → ISO 8601 with explicit offset (OKF requires one). */
export function fromLocalInput(v: string): string | undefined {
  if (!v) return undefined;
  const d = new Date(v);
  if (isNaN(+d)) return undefined;
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return `${v.length === 16 ? `${v}:00` : v}${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

export function nowIso(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return fromLocalInput(
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`,
  )!;
}
