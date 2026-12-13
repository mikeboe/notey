/**
 * Quitting during a transcription (F8), frontend side: the `quit-requested` handler, the dialog
 * it opens and the `transcription_confirm_quit` call. The decisions (session or not, repeated ⌘Q,
 * timeout) are the backend's, tested in src-tauri/src/transcription/quit.rs.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { actionErrorText, endedMessage, errorText, quitRequestHandler, type QuitChoice } from "./transcription";
import { TRANSCRIPTION_TEXT as TEXT } from "./transcriptionStrings";

const confirmAction = vi.hoisted(() => vi.fn<(opts: unknown) => Promise<boolean>>());
vi.mock("@/components/PromptDialog", () => ({ confirmAction }));

const invoke = vi.hoisted(() => vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

afterEach(() => {
  vi.restoreAllMocks();
  confirmAction.mockReset();
  invoke.mockReset();
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** An `ask` the test answers later. */
function deferredAsk() {
  const answers: ((stop: boolean) => void)[] = [];
  const ask = vi.fn(
    (signal: AbortSignal) =>
      new Promise<boolean>((resolve) => {
        answers.push(resolve);
        signal.addEventListener("abort", () => resolve(false));
      }),
  );
  return { ask, answer: (stop: boolean) => answers.shift()?.(stop) };
}

describe("quit-requested handler", () => {
  it("asks and sends stop_and_finish for Stop & finish", async () => {
    const answer = vi.fn(async (_: QuitChoice) => {});
    await quitRequestHandler(async () => true, answer).request();
    expect(answer).toHaveBeenCalledExactlyOnceWith("stop_and_finish");
  });

  it("sends cancel for Cancel", async () => {
    const answer = vi.fn(async (_: QuitChoice) => {});
    await quitRequestHandler(async () => false, answer).request();
    expect(answer).toHaveBeenCalledExactlyOnceWith("cancel");
  });

  it("opens no second dialog while the first is open, and asks again after the answer", async () => {
    const { ask, answer: reply } = deferredAsk();
    const answer = vi.fn(async (_: QuitChoice) => {});
    const quit = quitRequestHandler(ask, answer);
    const handle = () => quit.request();

    const first = handle();
    await handle(); // repeated ⌘Q: ignored
    await handle();
    expect(ask).toHaveBeenCalledTimes(1);
    reply(true);
    await first;
    expect(answer).toHaveBeenCalledExactlyOnceWith("stop_and_finish");

    const second = handle();
    expect(ask).toHaveBeenCalledTimes(2);
    reply(false);
    await second;
    expect(answer).toHaveBeenLastCalledWith("cancel");
  });

  it("treats a failing dialog as Cancel", async () => {
    const answer = vi.fn(async (_: QuitChoice) => {});
    await quitRequestHandler(() => Promise.reject(new Error("no dialog")), answer).request();
    expect(answer).toHaveBeenCalledExactlyOnceWith("cancel");
  });

  it("survives a failing answer and can ask again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const answer = vi.fn(async (_: QuitChoice) => {
      throw new Error("ipc down");
    });
    const ask = vi.fn(async () => true);
    const quit = quitRequestHandler(ask, answer);
    const handle = () => quit.request();
    await handle();
    expect(warn).toHaveBeenCalled();
    await handle();
    expect(ask).toHaveBeenCalledTimes(2);
  });
});

describe("quit-requested handler when the session ends meanwhile", () => {
  it("dismisses the open question as Cancel, even if the user picks Stop & finish afterwards", async () => {
    const { ask, answer: reply } = deferredAsk();
    const answer = vi.fn(async (_: QuitChoice) => {});
    const quit = quitRequestHandler(ask, answer);
    const open = quit.request();
    quit.sessionEnded();
    reply(true); // too late: already dismissed
    await open;
    expect(ask.mock.calls[0][0].aborted).toBe(true);
    expect(answer).toHaveBeenCalledExactlyOnceWith("cancel");
  });

  it("does nothing without an open question", async () => {
    const answer = vi.fn(async (_: QuitChoice) => {});
    const quit = quitRequestHandler(async () => true, answer);
    quit.sessionEnded();
    await quit.request();
    expect(answer).toHaveBeenCalledExactlyOnceWith("stop_and_finish");
  });
});

describe("QUITTING (start or finish while Notey quits)", () => {
  it("is said in words", () => {
    expect(errorText({ code: "QUITTING" })).toBe(TEXT.quitting);
    expect(endedMessage({ path: "a", outcome: "not-started", code: "QUITTING" })).toBe(`${TEXT.ended.notStarted} (${TEXT.quitting})`);
    expect(actionErrorText("finish", { code: "QUITTING" })).toBe(`${TEXT.finishFailed} (${TEXT.quitting})`);
    expect(TEXT.quitting).not.toMatch(/record/i);
  });
});

describe("quit dialog", () => {
  it("asks 'Transcription in progress' with Stop & finish (Cancel is the dialog's own button)", async () => {
    const { confirmQuit } = await import("@/components/confirmQuit");
    confirmAction.mockResolvedValue(true);
    await expect(confirmQuit()).resolves.toBe(true);
    expect(confirmAction).toHaveBeenCalledExactlyOnceWith(
      {
        title: TEXT.confirmQuitTitle,
        description: TEXT.confirmQuit,
        okLabel: TEXT.confirmQuitOk,
      },
      undefined,
    );
    expect(TEXT.confirmQuitTitle).toBe("Transcription in progress");
    expect(TEXT.confirmQuitOk).toBe("Stop & finish");
    confirmAction.mockResolvedValue(false);
    await expect(confirmQuit()).resolves.toBe(false);
  });
});

describe("backend wrapper", () => {
  it("sends the choice to transcription_confirm_quit", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const { transcription } = await import("./backend");
    invoke.mockResolvedValue(null);
    await transcription.confirmQuit("stop_and_finish");
    await transcription.confirmQuit("cancel");
    expect(invoke.mock.calls).toEqual([
      ["transcription_confirm_quit", { choice: "stop_and_finish" }],
      ["transcription_confirm_quit", { choice: "cancel" }],
    ]);
  });
});
