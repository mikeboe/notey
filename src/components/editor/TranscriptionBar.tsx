import { useEffect, useState } from "react";
import { Square, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useApp } from "@/lib/store";
import { barFor, formatElapsed } from "@/lib/transcription";

/** Elapsed time since `startedAt` (RFC 3339), ticking every second. */
function Elapsed({ startedAt }: { startedAt: string }) {
  const start = Date.parse(startedAt);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <span className="tabular-nums">{Number.isNaN(start) ? "" : formatElapsed(now - start)}</span>;
}

/**
 * The slim strip above a note's editor: the only place that shows transcription state (D18), in
 * the source note and in the transcript. UI only, never part of the file. Muted, no red, no motion.
 */
export function TranscriptionBar({ path }: { path: string }) {
  const view = barFor(
    useApp((s) => s.transcription),
    path,
  );
  if (!view) return null;
  const st = useApp.getState;
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-b bg-muted/40 px-3 text-xs text-muted-foreground">
      {view.kind === "running" ? (
        <>
          <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/60" aria-hidden />
          <span aria-live="polite">{view.phaseLabel}</span>
          {view.progress && <span className="tabular-nums">{view.progress}</span>}
          <Elapsed startedAt={view.startedAt} />
          <Button
            variant="ghost"
            size="xs"
            className="ml-auto text-muted-foreground"
            aria-label="Stop transcription"
            title="Stop transcription"
            disabled={view.phase === "finishing"}
            onClick={() => void st().stopTranscription()}
          >
            <Square className="fill-current" /> Stop
          </Button>
        </>
      ) : (
        <>
          <span className="min-w-0 truncate" title={view.message}>
            {view.message}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            className="ml-auto text-muted-foreground"
            aria-label="Dismiss"
            title="Dismiss"
            onClick={() => st().dismissTranscriptionEnded()}
          >
            <X />
          </Button>
        </>
      )}
    </div>
  );
}
