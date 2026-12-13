import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { confirmDiscard } from "@/components/confirmDiscard";
import { useApp } from "@/lib/store";
import { actionErrorText, recoveryOffer, recoveryText, type PendingOffer, type TranscriptionError } from "@/lib/transcription";
import { TRANSCRIPTION_TEXT as TEXT } from "@/lib/transcriptionStrings";

/** A failed answer to the offer, as a toast only while no session runs (D18). */
function reportFailure(action: "finish" | "discard", err: TranscriptionError | null) {
  if (!err) return;
  if (useApp.getState().transcription.session) console.warn(`notey: transcription ${action} failed:`, err);
  else toast.error(actionErrorText(action, err));
}

/**
 * The offer to finish or discard transcriptions whose audio is kept (T3.5), the launch toast of
 * the feature (the others are failed actions, only when no session runs): the sessions found at
 * launch, and those that ended interrupted or failed in this run while their transcript was not
 * open here. Only the launch window offers them (`offersRecovery`). One session at a time,
 * recoverable ones first, never while a session runs (it is hidden when one starts and offered
 * again after it). Closing the toast skips the session until the next launch; discarding asks first.
 */
export function TranscriptionRecovery() {
  const offer = useApp((s) => recoveryOffer(s.transcription));
  // Shows the offer again after a cancelled discard confirmation.
  const [again, setAgain] = useState(0);
  const shown = useRef<{ sessionId: string; toastId: string | number } | null>(null);

  useEffect(() => {
    const current = shown.current;
    if (current && current.sessionId === offer?.sessionId) return;
    if (current) {
      shown.current = null; // before dismissing, so onDismiss does not count it as declined
      toast.dismiss(current.toastId);
    }
    if (!offer) return;

    const p: PendingOffer = offer;
    const answered = () => {
      if (shown.current?.sessionId === p.sessionId) shown.current = null;
    };
    const finish = async () => {
      answered();
      reportFailure("finish", await useApp.getState().finishTranscription(p.sessionId, { reveal: p.transcriptPath }));
    };
    const discard = async () => {
      answered();
      if (!(await confirmDiscard(p.audioBytes))) return setAgain((n) => n + 1);
      reportFailure("discard", await useApp.getState().discardTranscription(p.sessionId));
    };
    const { title, description } = recoveryText(p);
    const discardOnly = p.discardOnly || !p.transcriptPath;
    const toastId = toast(title, {
      description,
      duration: Infinity,
      closeButton: true,
      ...(discardOnly
        ? { action: { label: TEXT.discard, onClick: () => void discard() } }
        : {
            action: { label: TEXT.finish, onClick: () => void finish() },
            cancel: { label: TEXT.discard, onClick: () => void discard() },
          }),
      onDismiss: (t) => {
        if (shown.current?.toastId !== t.id) return;
        shown.current = null;
        useApp.getState().dismissPendingTranscription(p.sessionId);
      },
    });
    shown.current = { sessionId: p.sessionId, toastId };
  }, [offer, again]);

  // Leaving (window closing, vault closed): take the toast along.
  useEffect(
    () => () => {
      const current = shown.current;
      shown.current = null;
      if (current) toast.dismiss(current.toastId);
    },
    [],
  );
  return null;
}
