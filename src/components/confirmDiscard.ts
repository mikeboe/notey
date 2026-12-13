import { confirmAction } from "@/components/PromptDialog";
import { discardDescription } from "@/lib/transcription";
import { TRANSCRIPTION_TEXT as TEXT } from "@/lib/transcriptionStrings";

/** Asks before deleting a kept transcription's audio (the transcript stays); with the size when known. */
export function confirmDiscard(audioBytes?: number): Promise<boolean> {
  return confirmAction({
    title: TEXT.confirmDiscardTitle,
    description: discardDescription(audioBytes),
    destructive: true,
    okLabel: TEXT.confirmDiscardOk,
  });
}
