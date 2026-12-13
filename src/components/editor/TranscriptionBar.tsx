import { useEffect, useRef, useState } from "react";
import { Square, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { confirmDiscard } from "@/components/confirmDiscard";
import { useApp } from "@/lib/store";
import { barAnnouncement, barFor, barViewKey, formatElapsed, type BarNoticeView, type TranscriptionBarView } from "@/lib/transcription";
import { TRANSCRIPTION_TEXT as TEXT } from "@/lib/transcriptionStrings";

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
 * One stream's level as a small muted meter. Peaks (0..1) on a square-root scale so speech is
 * visible; no transition (the bar has no motion besides the level itself).
 */
function Level({ label, stream }: { label: string; stream: "me" | "them" }) {
  // Only the meters follow the level events; the rest of the bar does not re-render for them.
  const value = useApp((s) => s.transcription.levels?.[stream] ?? 0);
  return (
    <span className="flex items-center gap-1">
      <span>{label}</span>
      <span className="relative h-1.5 w-6 overflow-hidden rounded-full bg-muted-foreground/20">
        <span className="absolute inset-y-0 left-0 bg-muted-foreground/60" style={{ width: `${Math.round(Math.sqrt(value) * 100)}%` }} />
      </span>
    </span>
  );
}

const dismissButton = (onClick: () => void) => (
  <Button variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label={TEXT.dismiss} title={TEXT.dismiss} onClick={onClick}>
    <X />
  </Button>
);

function NoticeRow({ notice }: { notice: BarNoticeView }) {
  const st = useApp.getState;
  return (
    <div className="flex min-h-7 items-center gap-2 border-t border-border/60 px-3 py-0.5">
      <span className="min-w-0 flex-1 break-words">{notice.message}</span>
      {notice.retry && (
        <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => void st().retryTranscriptionDownload()}>
          {TEXT.retryDownload}
        </Button>
      )}
      {notice.dismissible && dismissButton(() => st().dismissTranscriptionNotice(notice.code))}
    </div>
  );
}

async function discardFlow(sessionId: string) {
  if (await confirmDiscard()) await useApp.getState().discardTranscription(sessionId);
}

/** The bar view of `path`, as a stable object while what it shows stays the same (see `barViewKey`). */
function useBarView(path: string): TranscriptionBarView | null {
  const last = useRef<{ key: string; view: TranscriptionBarView | null }>({ key: "null", view: null });
  return useApp((s) => {
    const view = barFor(s.transcription, path);
    const key = barViewKey(view);
    if (key !== last.current.key) last.current = { key, view };
    return last.current.view;
  });
}

/**
 * The slim strip above a note's editor: the only place that shows transcription state (D18), in
 * the source note and in the transcript. UI only, never part of the file. Muted, no red, no
 * animation. Notices of the session and their actions sit in rows below the main row.
 */
export function TranscriptionBar({ path }: { path: string }) {
  const view = useBarView(path);
  // The running transcript is the active tab of a group: its bar speaks, the source note's does not.
  const transcriptShown = useApp((s) => {
    const tp = s.transcription.transcriptPath;
    return !!tp && s.layout.groups.some((g) => g.tabs.some((t) => t.id === g.active && t.path === tp));
  });
  const st = useApp.getState;
  const announcement = barAnnouncement(view, transcriptShown);
  // The polite region is mounted with every note pane, empty while there is no bar: screen
  // readers often skip text that is already there when a live region mounts.
  const status = (
    <div role="status" aria-live="polite" className="sr-only">
      {announcement.map((text, i) => (
        <p key={i}>{text}</p>
      ))}
    </div>
  );
  if (!view) return status;
  return (
    <div className="shrink-0 border-b bg-muted/40 text-xs text-muted-foreground">
      {status}
      {view.kind === "running" ? (
        <>
          <div className="flex h-8 items-center gap-2 px-3">
            <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/60" aria-hidden />
            <span>{view.phaseLabel}</span>
            {view.progress && <span className="tabular-nums">{view.progress}</span>}
            <Elapsed startedAt={view.startedAt} />
            <span className="flex items-center gap-2" role="group" aria-label={TEXT.levels}>
              {view.levels.me !== null && <Level label={TEXT.me} stream="me" />}
              {view.levels.them !== null && <Level label={TEXT.them} stream="them" />}
            </span>
            <Button
              variant="ghost"
              size="xs"
              className="ml-auto text-muted-foreground"
              aria-label={TEXT.stop}
              title={TEXT.stop}
              disabled={view.phase === "finishing"}
              onClick={() => void st().stopTranscription()}
            >
              <Square className="fill-current" /> {TEXT.stopShort}
            </Button>
          </div>
          {view.notices.map((n) => (
            <NoticeRow key={n.code} notice={n} />
          ))}
        </>
      ) : (
        <div className="flex min-h-8 items-center gap-2 px-3 py-0.5">
          <span className="min-w-0 flex-1 break-words">
            {view.message}
            {view.error && <span className="ml-2">{view.error}</span>}
          </span>
          {view.sessionId && (
            <>
              <Button
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                disabled={view.busy}
                onClick={() => {
                  if (view.sessionId) void st().finishTranscription(view.sessionId);
                }}
              >
                {TEXT.finish}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                disabled={view.busy}
                onClick={() => {
                  if (view.sessionId) void discardFlow(view.sessionId);
                }}
              >
                {TEXT.discard}
              </Button>
            </>
          )}
          {dismissButton(() => st().dismissTranscriptionEnded())}
        </div>
      )}
    </div>
  );
}
