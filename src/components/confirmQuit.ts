import { confirmAction } from "@/components/PromptDialog";
import { TRANSCRIPTION_TEXT as TEXT } from "@/lib/transcriptionStrings";

/**
 * Asks whether to quit during a transcription: true for Stop & finish, false for Cancel (also
 * when another dialog displaces it, or `signal` aborts it).
 */
export function confirmQuit(signal?: AbortSignal): Promise<boolean> {
  return confirmAction(
    {
      title: TEXT.confirmQuitTitle,
      description: TEXT.confirmQuit,
      okLabel: TEXT.confirmQuitOk,
    },
    signal,
  );
}
