import { Badge } from "@/components/ui/badge";
import type { FrontmatterData } from "@/lib/frontmatter";
import { trustTier } from "@/components/properties/okfFields";

const STATUS_COLORS: Record<string, string> = {
  draft: "bg-warning/15 text-warning",
  stable: "bg-success/15 text-success",
  deprecated: "bg-destructive/15 text-destructive",
};

/** Read-only rendering of OKF frontmatter at the top of the preview. */
export function FrontmatterCard({ data }: { data: FrontmatterData }) {
  const status = typeof data.status === "string" ? data.status : "stable";
  const tags = Array.isArray(data.tags) ? data.tags.map(String) : [];
  const tier = trustTier(data.verified);
  return (
    <div className="not-prose mb-6 rounded-xl border bg-muted/30 p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {data.type != null && <Badge variant="secondary">{String(data.type)}</Badge>}
        <span className={`rounded-md px-1.5 py-0.5 font-medium ${STATUS_COLORS[status] ?? ""}`}>{status}</span>
        <span className="rounded-md bg-muted px-1.5 py-0.5 text-muted-foreground">{tier}</span>
        {tags.map((t) => (
          <span key={t} className="text-muted-foreground">
            #{t}
          </span>
        ))}
      </div>
      {data.title != null && <div className="mt-2 text-lg font-semibold">{String(data.title)}</div>}
      {data.description != null && <div className="text-sm text-muted-foreground">{String(data.description)}</div>}
      {typeof data.resource === "string" && (
        <div className="mt-1 truncate text-xs text-muted-foreground">↗ {data.resource}</div>
      )}
    </div>
  );
}
