import { cn } from "@/lib/utils";

const isMac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);

export function Kbd({ keys, className }: { keys: string[]; className?: string }) {
  return (
    <span className={cn("inline-flex gap-0.5 text-[10px] text-muted-foreground", className)}>
      {keys.map((k, i) => (
        <kbd key={i} className="rounded border bg-muted px-1 font-sans">
          {!isMac && k === "⌘" ? "Ctrl" : !isMac && k === "⇧" ? "Shift" : k}
        </kbd>
      ))}
    </span>
  );
}
