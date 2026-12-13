/**
 * Settings → Transcription model management: the listing and `transcription://model` at the
 * boundary, the store's model list (live backend state, events merged in), and the rows the
 * Settings section shows (state, progress, the one action button per row).
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { transcription } from "./backend";
import { useApp } from "./store";
import {
  EMPTY_TRANSCRIPTION,
  deleteConfirmText,
  downloadStartErrorText,
  modelErrorText,
  modelRows,
  parseModels,
  parseTranscriptionEvent,
  reduceTranscription,
  type ModelInfo,
  type TranscriptionEvent,
  type TranscriptionState,
} from "./transcription";
import { TRANSCRIPTION_TEXT } from "./transcriptionStrings";
import { ModelRowView, runModelAction } from "@/components/TranscriptionModels";

const TT = TRANSCRIPTION_TEXT.settings;
const COHERE = "cohere-transcribe-2.0";
const NANO = "cohere-transcribe-2.0-nano";

const info = (over: Partial<ModelInfo> & { id: string }): ModelInfo => ({ name: over.id, bytes: 527_797_280, downloaded: false, ...over });
const listing = (...over: Partial<ModelInfo>[]): ModelInfo[] => [
  info({ id: COHERE, bytes: 2_352_361_856, ...over[0] }),
  info({ id: NANO, ...over[1] }),
];
const locate = () => null;

describe("parseModels", () => {
  it("reads a download in progress and a failure", () => {
    expect(
      parseModels([
        { id: COHERE, name: "C", bytes: 10, downloaded: false, download: { received: 1, total: 10 } },
        { id: NANO, name: "N", bytes: 5, downloaded: false, error: { code: "DOWNLOAD_FAILED", detail: "HTTP 503" } },
      ]),
    ).toEqual([
      { id: COHERE, name: "C", bytes: 10, downloaded: false, download: { received: 1, total: 10 } },
      { id: NANO, name: "N", bytes: 5, downloaded: false, error: { code: "DOWNLOAD_FAILED", detail: "HTTP 503" } },
    ]);
  });

  it("drops entries with a malformed download or error", () => {
    expect(
      parseModels([
        { id: COHERE, name: "C", bytes: 10, downloaded: false, download: { received: "1", total: 10 } },
        { id: NANO, name: "N", bytes: 5, downloaded: false, error: { detail: "x" } },
      ]),
    ).toEqual([]);
  });
});

describe("transcription://model", () => {
  const event = (payload: unknown) => parseTranscriptionEvent({ event: "transcription://model", payload });

  it("parses each state and rejects malformed payloads", () => {
    expect(event({ id: NANO, downloaded: false, download: { received: 1, total: 2 } })).toEqual({
      kind: "model",
      state: { id: NANO, downloaded: false, download: { received: 1, total: 2 } },
    });
    expect(event({ id: NANO, downloaded: true })).toEqual({ kind: "model", state: { id: NANO, downloaded: true } });
    expect(event({ id: NANO })).toBeNull();
    expect(event({ id: NANO, downloaded: false, download: { received: 1 } })).toBeNull();
  });

  it("replaces the model's state in a loaded listing", () => {
    const loaded: TranscriptionState = { ...EMPTY_TRANSCRIPTION, models: listing({}, { error: { code: "DOWNLOAD_FAILED" } }) };
    const e = event({ id: NANO, downloaded: false, download: { received: 5, total: 10 } }) as TranscriptionEvent;
    const next = reduceTranscription(loaded, e, locate);
    expect(next.models?.[1]).toEqual(info({ id: NANO, download: { received: 5, total: 10 } }));
    expect(next.models?.[0]).toBe(loaded.models?.[0]);
    const done = reduceTranscription(next, event({ id: NANO, downloaded: true }) as TranscriptionEvent, locate);
    expect(done.models?.[1]).toEqual(info({ id: NANO, downloaded: true }));
  });

  it("is ignored while no listing is loaded", () => {
    const e = event({ id: NANO, downloaded: true }) as TranscriptionEvent;
    expect(reduceTranscription(EMPTY_TRANSCRIPTION, e, locate)).toBe(EMPTY_TRANSCRIPTION);
  });
});

describe("modelRows", () => {
  const row = (models: ModelInfo[] | null | undefined, id: string, session: Parameters<typeof modelRows>[1] = null, download: Parameters<typeof modelRows>[2] = null) => {
    const r = modelRows(models, session, download).find((x) => x.id === id);
    if (!r) throw new Error(`no row ${id}`);
    return r;
  };

  it("lists both models in catalog order with their sizes", () => {
    expect(modelRows(listing(), null, null).map((r) => [r.id, r.name, r.size])).toEqual([
      [COHERE, "Cohere Transcribe 2", "2.4 GB"],
      [NANO, "Cohere Transcribe 2 Nano", "528 MB"],
    ]);
  });

  it("not downloaded: a Download button", () => {
    const r = row(listing(), NANO);
    expect(r.status).toBe(TT.notDownloaded);
    expect(r.action).toEqual({ kind: "download", label: TT.download, ariaLabel: "Download Cohere Transcribe 2 Nano", disabled: false });
    expect(r.progress).toBeNull();
  });

  it("downloading: progress with MB and percent, and Cancel", () => {
    const r = row(listing({}, { download: { received: 105_000_000, total: 527_797_280 } }), NANO);
    expect(r.status).toBe(TT.downloading);
    expect(r.progress).toEqual({ percent: 19, text: "105 of 528 MB · 19 %", label: "Download progress of Cohere Transcribe 2 Nano" });
    expect(r.action).toMatchObject({ kind: "cancel", label: TT.cancel, ariaLabel: "Cancel download of Cohere Transcribe 2 Nano", disabled: false });
  });

  it("downloading before the size is known: indeterminate", () => {
    const r = row(listing({}, { download: { received: 0, total: 0 } }), NANO);
    expect(r.progress).toMatchObject({ percent: null, text: TT.downloadPreparing });
  });

  it("downloaded: Delete, disabled for the running session's model", () => {
    const models = listing({ downloaded: true }, { downloaded: true });
    expect(row(models, NANO).action).toEqual({ kind: "delete", label: TT.delete, ariaLabel: "Delete Cohere Transcribe 2 Nano", disabled: false });
    expect(row(models, NANO).status).toBe(TT.downloaded);
    const inUse = row(models, COHERE, { model: COHERE, phase: "transcribing" });
    expect(inUse.action).toMatchObject({ kind: "delete", disabled: true });
    expect(inUse.status).toBe(`${TT.downloaded} · ${TT.inUse}`);
  });

  it("a session downloading the model shows its progress without a button", () => {
    const r = row(listing(), NANO, { model: NANO, phase: "downloading" }, { received: 264_000_000, total: 527_797_280 });
    expect(r.status).toBe(TT.downloadingForSession);
    expect(r.progress).toMatchObject({ percent: 50 });
    // The button stays (focus is not lost), but does nothing.
    expect(r.action).toEqual({ kind: "none", label: TT.download, ariaLabel: "Download Cohere Transcribe 2 Nano", disabled: true });
  });

  it("failed: the error in user words and Retry", () => {
    const r = row(listing({}, { error: { code: "DOWNLOAD_FAILED", detail: "HTTP 503" } }), NANO);
    expect(r.status).toBe(TT.downloadFailed);
    expect(r.error).toBe(TT.modelError.DOWNLOAD_FAILED);
    expect(r.error).not.toContain("503");
    expect(r.action).toEqual({ kind: "retry", label: TT.retry, ariaLabel: "Retry download of Cohere Transcribe 2 Nano", disabled: false });
  });

  it("while loading or after a failed listing: a disabled button, nothing to do", () => {
    expect(row(undefined, NANO)).toMatchObject({ status: TT.checkingDownloads, action: { kind: "none", disabled: true }, size: null });
    expect(row(null, NANO)).toMatchObject({ status: TT.stateUnknown, action: { kind: "none", disabled: true }, size: null });
  });

  it("every row always has its one button", () => {
    const states: (ModelInfo[] | null | undefined)[] = [undefined, null, listing(), listing({}, { download: { received: 1, total: 2 } }), listing({}, { downloaded: true }), listing({}, { error: { code: "X" } })];
    for (const models of states) for (const r of modelRows(models, { model: NANO, phase: "downloading" }, null)) expect(r.action).not.toBeNull();
  });
});

describe("downloadStartErrorText", () => {
  it("says it in user words; technical codes get the generic hint", () => {
    expect(downloadStartErrorText("UNKNOWN_MODEL")).toBe(TT.modelError.UNKNOWN_MODEL);
    expect(downloadStartErrorText("SPAWN_FAILED")).toBe(TT.downloadNotStartedHint);
    expect(downloadStartErrorText("UNKNOWN")).toBe(TT.downloadNotStartedHint);
    expect(downloadStartErrorText("SPAWN_FAILED")).not.toMatch(/os error|record/i);
  });
});

describe("delete confirmation", () => {
  const downloaded = () => modelRows(listing({ downloaded: true }, { downloaded: true }), null, null);

  it("names the model and its size", () => {
    const [cohere, nano] = downloaded();
    expect(deleteConfirmText(cohere!)).toEqual({
      title: "Delete Cohere Transcribe 2?",
      body: "The model (2.4 GB) is removed from this Mac. It is downloaded again the next time you transcribe with it.",
      ok: TT.confirmDeleteOk,
      cancel: TT.confirmDeleteCancel,
    });
    expect(deleteConfirmText(nano!).body).toContain("(528 MB)");
    for (const r of downloaded()) expect(Object.values(deleteConfirmText(r)).join(" ")).not.toMatch(/record/i);
  });

  it("Delete asks first: Cancel deletes nothing, confirming deletes", async () => {
    const nano = downloaded()[1]!;
    const deps = { delete: vi.fn(async () => null), download: vi.fn(async () => null), cancel: vi.fn(async () => null), confirmDelete: vi.fn(async () => false), notify: vi.fn() };
    await runModelAction(nano, deps);
    expect(deps.confirmDelete).toHaveBeenCalledWith(nano);
    expect(deps.delete).not.toHaveBeenCalled();
    deps.confirmDelete.mockResolvedValue(true);
    await runModelAction(nano, deps);
    expect(deps.delete).toHaveBeenCalledWith(NANO);
  });

  it("a refused delete is told in user words", async () => {
    const nano = downloaded()[1]!;
    const deps = { delete: vi.fn(async () => ({ code: "MODEL_IN_USE" })), download: vi.fn(async () => null), cancel: vi.fn(async () => null), confirmDelete: vi.fn(async () => true), notify: vi.fn() };
    await runModelAction(nano, deps);
    expect(deps.notify).toHaveBeenCalledWith(`${TT.deleteFailed}: ${TT.deleteError.MODEL_IN_USE}`, undefined);
  });

  it("Download and Retry never ask; a failed start is told without technical detail", async () => {
    const [, nano] = modelRows(listing(), null, null);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const deps = { delete: vi.fn(async () => null), download: vi.fn(async () => ({ code: "SPAWN_FAILED", detail: "No such file or directory (os error 2)" })), cancel: vi.fn(async () => null), confirmDelete: vi.fn(async () => true), notify: vi.fn() };
    await runModelAction(nano!, deps);
    expect(deps.confirmDelete).not.toHaveBeenCalled();
    expect(deps.download).toHaveBeenCalledWith(NANO);
    expect(deps.notify).toHaveBeenCalledWith(TT.downloadNotStarted, TT.downloadNotStartedHint);
    expect(JSON.stringify(deps.notify.mock.calls)).not.toContain("os error");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("a disabled (none) action does nothing", async () => {
    const r = modelRows(undefined, null, null)[0]!;
    const deps = { delete: vi.fn(async () => null), download: vi.fn(async () => null), cancel: vi.fn(async () => null), confirmDelete: vi.fn(async () => true), notify: vi.fn() };
    await runModelAction(r, deps);
    expect([deps.delete, deps.download, deps.cancel, deps.confirmDelete].every((f) => f.mock.calls.length === 0)).toBe(true);
  });
});

describe("modelErrorText", () => {
  it("says what happened in user words, with a fallback", () => {
    expect(modelErrorText("DOWNLOAD_FAILED")).toBe(TT.modelError.DOWNLOAD_FAILED);
    expect(modelErrorText("IO_FAILED")).toBe(TT.modelError.IO_FAILED);
    expect(modelErrorText("INTERRUPTED")).toBe(TT.modelError.other);
    expect(modelErrorText("SPAWN_FAILED")).toBe(TT.modelError.other);
  });

  it("never says record", () => {
    for (const code of ["DOWNLOAD_FAILED", "IO_FAILED", "UNKNOWN_MODEL", "x"]) expect(modelErrorText(code)).not.toMatch(/record/i);
    for (const r of modelRows(listing(), null, null)) expect(`${r.status} ${r.action?.ariaLabel}`).not.toMatch(/record/i);
  });
});

describe("the store's model list", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useApp.setState({ transcription: { ...EMPTY_TRANSCRIPTION } });
  });

  it("loads the listing from the backend", async () => {
    vi.spyOn(transcription, "models").mockResolvedValue(listing());
    await useApp.getState().loadTranscriptionModels();
    expect(useApp.getState().transcription.models).toEqual(listing());
  });

  it("a failed listing is null (state unknown), not an error", async () => {
    vi.spyOn(transcription, "models").mockRejectedValue({ code: "MODELS_FAILED" });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await useApp.getState().loadTranscriptionModels();
    expect(useApp.getState().transcription.models).toBeNull();
  });

  it("an older listing that resolves last does not overwrite the newer one", async () => {
    const answers: ((m: ModelInfo[]) => void)[] = [];
    vi.spyOn(transcription, "models").mockImplementation(() => new Promise((r) => answers.push(r)));
    const first = useApp.getState().loadTranscriptionModels();
    const second = useApp.getState().loadTranscriptionModels();
    // An event while both are in flight.
    useApp.getState().transcriptionEvent({ kind: "model", state: { id: COHERE, downloaded: false, download: { received: 7, total: 9 } } });
    answers[1]!(listing({}, { downloaded: true }));
    await second;
    answers[0]!(listing());
    await first;
    const models = useApp.getState().transcription.models;
    expect(models?.[1]).toMatchObject({ id: NANO, downloaded: true });
    expect(models?.[0]).toMatchObject({ id: COHERE, download: { received: 7, total: 9 } });
  });

  it("an event during an older load that lost still reaches the newer one", async () => {
    const answers: ((m: ModelInfo[]) => void)[] = [];
    vi.spyOn(transcription, "models").mockImplementation(() => new Promise((r) => answers.push(r)));
    const first = useApp.getState().loadTranscriptionModels();
    const second = useApp.getState().loadTranscriptionModels();
    answers[0]!(listing());
    await first;
    useApp.getState().transcriptionEvent({ kind: "model", state: { id: NANO, downloaded: true } });
    answers[1]!(listing());
    await second;
    expect(useApp.getState().transcription.models?.[1]).toMatchObject({ id: NANO, downloaded: true });
  });

  it("model events that arrive during the listing are applied on top of it", async () => {
    let answer: (m: ModelInfo[]) => void = () => undefined;
    vi.spyOn(transcription, "models").mockReturnValue(new Promise((r) => (answer = r)));
    const loading = useApp.getState().loadTranscriptionModels();
    // The listing was computed before the download ended; the event is newer.
    useApp.getState().transcriptionEvent({ kind: "model", state: { id: NANO, downloaded: true } });
    answer(listing({}, { download: { received: 5, total: 10 } }));
    await loading;
    expect(useApp.getState().transcription.models?.[1]).toEqual(info({ id: NANO, downloaded: true }));
  });

  it("Download, Cancel and Delete go to the backend with the model id", async () => {
    const download = vi.spyOn(transcription, "downloadModel").mockResolvedValue();
    const cancel = vi.spyOn(transcription, "cancelModelDownload").mockResolvedValue();
    const del = vi.spyOn(transcription, "deleteModel").mockResolvedValue();
    expect(await useApp.getState().downloadTranscriptionModel(NANO)).toBeNull();
    expect(await useApp.getState().cancelTranscriptionModelDownload(NANO)).toBeNull();
    expect(await useApp.getState().deleteTranscriptionModel(NANO)).toBeNull();
    expect(download).toHaveBeenCalledWith(NANO);
    expect(cancel).toHaveBeenCalledWith(NANO);
    expect(del).toHaveBeenCalledWith(NANO);
  });

  it("a refused delete resolves with the error", async () => {
    vi.spyOn(transcription, "deleteModel").mockRejectedValue({ code: "MODEL_IN_USE" });
    expect(await useApp.getState().deleteTranscriptionModel(COHERE)).toEqual({ code: "MODEL_IN_USE" });
  });
});

describe("ModelRowView (rendered)", () => {
  const render = (models: ModelInfo[], id: string) => {
    const r = modelRows(models, null, null).find((x) => x.id === id);
    if (!r) throw new Error("no row");
    return renderToStaticMarkup(createElement(ModelRowView, { row: r, onAction: () => undefined }));
  };

  it("a download in progress is an accessible progress bar with a named Cancel button", () => {
    const html = render(listing({}, { download: { received: 105_000_000, total: 527_797_280 } }), NANO);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="19"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="100"');
    expect(html).toContain('aria-valuetext="105 of 528 MB · 19 %"');
    expect(html).toContain('aria-label="Download progress of Cohere Transcribe 2 Nano"');
    expect(html).toContain('aria-label="Cancel download of Cohere Transcribe 2 Nano"');
  });

  it("an indeterminate progress bar has no value", () => {
    const html = render(listing({}, { download: { received: 0, total: 0 } }), NANO);
    expect(html).toContain('role="progressbar"');
    expect(html).not.toContain("aria-valuenow");
  });

  it("renders one button in every state; disabled stays focusable (aria-disabled, no disabled attribute)", () => {
    const buttons = (html: string) => html.match(/<button[^>]*>/g) ?? [];
    const session = { model: NANO, phase: "downloading" as const };
    for (const models of [undefined, listing(), listing({}, { download: { received: 1, total: 2 } }), listing({}, { downloaded: true })]) {
      const r = modelRows(models, session, null).find((x) => x.id === NANO)!;
      const tags = buttons(renderToStaticMarkup(createElement(ModelRowView, { row: r, onAction: () => undefined })));
      expect(tags).toHaveLength(1);
      expect(tags[0]).toContain(`data-model-action="${NANO}"`);
      if (r.action.disabled) {
        expect(tags[0]).toContain('aria-disabled="true"');
        expect(tags[0]).not.toMatch(/\sdisabled(=|\s|>)/);
      }
    }
  });

  it("a failure shows its text in an alert region", () => {
    const html = render(listing({}, { error: { code: "IO_FAILED" } }), NANO);
    expect(html).toContain(TT.modelError.IO_FAILED);
    expect(html).toContain('role="alert"');
  });
});
