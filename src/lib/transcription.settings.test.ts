/**
 * Settings → Transcription (T3.4): the settings keys, how they become the options of the next
 * `transcription_start`, and the model choice shown from `transcription_models`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fs, transcription } from "./backend";
import { useApp, type Vault } from "./store";
import * as T from "./tabs";
import { modelChoices, TRANSCRIPTION_DEFAULTS, transcriptionOptions, type ModelInfo, type StartRequest } from "./transcription";

const NANO = "cohere-transcribe-2.0-nano";
const COHERE = "cohere-transcribe-2.0";

describe("transcriptionOptions", () => {
  it("defaults to Cohere Transcribe 2 with echo cancellation on", () => {
    expect(TRANSCRIPTION_DEFAULTS).toEqual({ transcriptionModel: COHERE, transcriptionEchoCancellation: true });
    expect(transcriptionOptions({})).toEqual({ model: COHERE, echoCancellation: true });
  });

  it("uses the chosen model and echo flag", () => {
    expect(transcriptionOptions({ transcriptionModel: NANO, transcriptionEchoCancellation: false })).toEqual({ model: NANO, echoCancellation: false });
  });

  it.each([
    [{ transcriptionModel: "whisper-large" }, { model: COHERE, echoCancellation: true }],
    [{ transcriptionModel: 42, transcriptionEchoCancellation: "no" }, { model: COHERE, echoCancellation: true }],
    [{ transcriptionModel: null, transcriptionEchoCancellation: null }, { model: COHERE, echoCancellation: true }],
    [{ transcriptionModel: NANO, transcriptionEchoCancellation: 0 }, { model: NANO, echoCancellation: true }],
  ])("falls back to the default per invalid stored value: %j", (stored, expected) => {
    expect(transcriptionOptions(stored)).toEqual(expected);
  });
});

describe("modelChoices", () => {
  const listing = [
    { id: NANO, name: "Nano (sidecar name)", bytes: 527_797_280, downloaded: true },
    { id: COHERE, name: "Cohere Transcribe 2", bytes: 2_352_361_856, downloaded: false },
  ] satisfies ModelInfo[];

  it("lists both models in catalog order with size and downloaded state", () => {
    expect(modelChoices(listing)).toEqual([
      { id: COHERE, name: "Cohere Transcribe 2", size: "2.4 GB", downloaded: false },
      { id: NANO, name: "Cohere Transcribe 2 Nano", size: "528 MB", downloaded: true },
    ]);
  });

  it("keeps the choice when the listing failed: state unknown", () => {
    expect(modelChoices(null)).toEqual([
      { id: COHERE, name: "Cohere Transcribe 2", size: null, downloaded: null },
      { id: NANO, name: "Cohere Transcribe 2 Nano", size: null, downloaded: null },
    ]);
  });

  it("ignores unknown models and marks missing ones unknown", () => {
    const choices = modelChoices([{ id: "other", name: "Other", bytes: 1, downloaded: true }, listing[0]]);
    expect(choices.map((c) => c.id)).toEqual([COHERE, NANO]);
    expect(choices[0]).toMatchObject({ size: null, downloaded: null });
    expect(choices[1]).toMatchObject({ downloaded: true });
  });
});

describe("the next transcription_start", () => {
  const ROOT = "/demo-vault";
  const NOTE = "meetings/settings.md";
  const NOW = new Date(2026, 11, 13, 9, 5);
  const vault: Vault = { name: "", root: ROOT, prefix: "", excluded: [], ignored: [], isRepo: false, status: null, merging: false };
  const initial = useApp.getState().settings;
  // localStorage exists only where the runtime provides it (Node's is experimental); updateSettings writes to it.
  const storage = (): Storage | undefined => (typeof localStorage === "undefined" ? undefined : localStorage);
  let storedBefore: string | null = null;

  beforeEach(async () => {
    storedBefore = storage()?.getItem("notey.settings") ?? null;
    await fs.remove(ROOT, "transcripts").catch(() => undefined);
    await fs.write(ROOT, NOTE, "# Settings\n");
    useApp.setState({ root: ROOT, vaults: [vault], layout: T.emptyLayout(), docs: {} });
    await useApp.getState().refreshTree();
    await useApp.getState().openFile(NOTE, "edit", { pin: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (storedBefore === null) storage()?.removeItem("notey.settings");
    else storage()?.setItem("notey.settings", storedBefore);
    useApp.setState({ settings: initial, transcription: { ...useApp.getState().transcription, session: null, transcriptPath: null, source: null, ended: null } });
    await fs.remove(ROOT, NOTE).catch(() => undefined);
    await fs.remove(ROOT, "transcripts").catch(() => undefined);
  });

  const startedWith = async (): Promise<StartRequest | undefined> => {
    const start = vi.spyOn(transcription, "start").mockResolvedValue({ sessionId: "s1" });
    await useApp.getState().startTranscription(NOTE, NOW);
    return start.mock.calls[0]?.[0];
  };

  it("has the defaults in the store's settings", () => {
    expect(initial).toMatchObject(TRANSCRIPTION_DEFAULTS);
  });

  it("carries the chosen model and echo flag", async () => {
    useApp.getState().updateSettings({ transcriptionModel: NANO, transcriptionEchoCancellation: false });
    expect(await startedWith()).toMatchObject({ model: NANO, echoCancellation: false });
  });

  it("carries the defaults when nothing was chosen", async () => {
    expect(await startedWith()).toMatchObject({ model: COHERE, echoCancellation: true });
  });
});
