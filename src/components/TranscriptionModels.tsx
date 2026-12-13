/**
 * Settings → Transcription: the models with their download state, one action per row (Download,
 * Cancel, Delete, Retry). The state lives in the backend (`transcription.models` in the store, kept
 * live by `transcription://model`), so a download goes on while Settings is closed and every
 * window shows the same. Delete asks first.
 */
import { useEffect, useRef, useState, type RefObject } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useApp } from "@/lib/store";
import { deleteConfirmText, deleteErrorText, downloadStartErrorText, modelRows, type ModelRow, type TranscriptionError } from "@/lib/transcription";
import { TRANSCRIPTION_TEXT } from "@/lib/transcriptionStrings";

const TT = TRANSCRIPTION_TEXT.settings;

/**
 * One model. The action button is always rendered (the row's second child) and stays focusable
 * when disabled (`aria-disabled`), so keyboard focus stays on it when Download turns into Cancel,
 * then Delete, or into a disabled button while the running transcription downloads the model.
 */
export function ModelRowView({ row, onAction, buttonRef }: { row: ModelRow; onAction(row: ModelRow): void; buttonRef?: (el: HTMLButtonElement | null) => void }) {
  return (
    <div className="flex items-start gap-3 px-3 py-2.5">
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-sm">{row.name}</span>
          {row.size && <span className="shrink-0 text-xs text-muted-foreground">{row.size}</span>}
        </div>
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {row.status}
        </p>
        {row.progress && (
          <div className="space-y-1">
            <Progress value={row.progress.percent} label={row.progress.label} valueText={row.progress.text} />
            <p className="text-xs tabular-nums text-muted-foreground" aria-hidden="true">
              {row.progress.text}
            </p>
          </div>
        )}
        {row.error && (
          <p role="alert" className="text-xs text-destructive">
            {row.error}
          </p>
        )}
      </div>
      <Button
        ref={buttonRef}
        size="sm"
        variant="outline"
        className="min-w-20"
        data-model-action={row.id}
        aria-label={row.action.ariaLabel}
        disabled={row.action.disabled}
        focusableWhenDisabled
        onClick={() => onAction(row)}
      >
        {row.action.label}
      </Button>
    </div>
  );
}

/** What a row's action needs; injected so the flow is testable without a webview. */
export interface ModelActionDeps {
  download(modelId: string): Promise<TranscriptionError | null>;
  cancel(modelId: string): Promise<TranscriptionError | null>;
  delete(modelId: string): Promise<TranscriptionError | null>;
  /** Resolves true when the user confirmed the delete. */
  confirmDelete(row: ModelRow): Promise<boolean>;
  /** A refusal for the user (a toast in the app). */
  notify(title: string, description: string | undefined): void;
}

/**
 * Carries out a row's action. Delete asks first; a refusal is told in user words (the technical
 * detail goes to the console and transcription.log); a failed download shows in its row.
 */
export async function runModelAction(row: ModelRow, deps: ModelActionDeps): Promise<void> {
  switch (row.action.kind) {
    case "download":
    case "retry": {
      const e = await deps.download(row.id);
      if (e) {
        console.warn("notey: the model download did not start:", e);
        deps.notify(TT.downloadNotStarted, downloadStartErrorText(e.code));
      }
      return;
    }
    case "cancel": {
      const e = await deps.cancel(row.id);
      if (e) console.warn("notey: cannot cancel the model download:", e);
      return;
    }
    case "delete": {
      if (!(await deps.confirmDelete(row))) return;
      const e = await deps.delete(row.id);
      if (e) {
        console.warn("notey: the model was not deleted:", e);
        deps.notify(deleteErrorText(e.code), undefined);
      }
      return;
    }
    case "none":
      return;
  }
}

/** The delete question: its row and the answer. */
interface Confirming {
  row: ModelRow;
  answer(ok: boolean): void;
}

/**
 * Asks before deleting a model; Cancel has the initial focus, focus returns to `returnFocus` (the
 * row's button: the dialog has no trigger, and WKWebView does not focus a clicked button). The
 * question stays set until the close animation ends (`onClosed`), so the dialog never fades out empty.
 */
function DeleteModelDialog({
  confirming,
  open,
  returnFocus,
  onClose,
  onClosed,
}: {
  confirming: Confirming | null;
  open: boolean;
  returnFocus: RefObject<HTMLElement | null>;
  onClose(ok: boolean): void;
  onClosed(): void;
}) {
  const cancel = useRef<HTMLButtonElement | null>(null);
  const text = confirming ? deleteConfirmText(confirming.row) : null;
  return (
    <AlertDialog open={open} onOpenChange={(o) => !o && onClose(false)} onOpenChangeComplete={(o) => !o && onClosed()}>
      <AlertDialogContent initialFocus={cancel} finalFocus={returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{text?.title}</AlertDialogTitle>
          <AlertDialogDescription>{text?.body}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancel}>{text?.cancel}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => onClose(true)}>
            {text?.ok}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function TranscriptionModels() {
  const models = useApp((s) => s.transcription.models);
  const session = useApp((s) => s.transcription.session);
  const download = useApp((s) => s.transcription.download);
  const phase = session?.phase ?? null;
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Stable: base-ui reads finalFocus when the dialog closes, after `confirmOpen` already changed.
  const returnFocus = useRef<HTMLElement | null>(null);
  // On open, and when a session changes phase: a session's own download may have finished.
  useEffect(() => {
    void useApp.getState().loadTranscriptionModels();
  }, [phase]);
  const rows = modelRows(models, session ? { model: session.model, phase: session.phase } : null, download);

  const deps: ModelActionDeps = {
    download: (id) => useApp.getState().downloadTranscriptionModel(id),
    cancel: (id) => useApp.getState().cancelTranscriptionModelDownload(id),
    delete: (id) => useApp.getState().deleteTranscriptionModel(id),
    confirmDelete: (row) =>
      new Promise<boolean>((answer) => {
        returnFocus.current = buttons.current.get(row.id) ?? null;
        setConfirming({ row, answer });
        setConfirmOpen(true);
      }),
    notify: (title, description) => void toast.error(title, description ? { description } : undefined),
  };
  // Answers once (a second call resolves nothing); the text stays until the close animation ends.
  const close = (ok: boolean) => {
    confirming?.answer(ok);
    setConfirmOpen(false);
  };

  return (
    <>
      <div className="divide-y rounded-lg border bg-card">
        {rows.map((row) => (
          <ModelRowView
            key={row.id}
            row={row}
            onAction={(r) => void runModelAction(r, deps)}
            buttonRef={(el) => {
              if (el) buttons.current.set(row.id, el);
              else buttons.current.delete(row.id);
            }}
          />
        ))}
      </div>
      <DeleteModelDialog confirming={confirming} open={confirmOpen} returnFocus={returnFocus} onClose={close} onClosed={() => setConfirming(null)} />
    </>
  );
}
