/**
 * The golden wire contract, frontend side: every payload in the backend's fixture
 * (src-tauri/src/transcription/fixtures/wire.json, written and checked by
 * src-tauri/src/transcription/wire_tests.rs) goes through the real parsers and reducer, and the
 * args `backend.transcription` sends have the fixture's keys. A backend change to the wire shows
 * up here as a failing test instead of a silently dropped event.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_TRANSCRIPTION,
  NOTICE_CODES,
  TRANSCRIPTION_DEFAULTS,
  TRANSCRIPTION_EVENTS,
  parseModels,
  parseStartResponse,
  parseTranscriptionError,
  parseTranscriptionEvent,
  parseTranscriptionStatus,
  reduceTranscription,
  transcriptionOptions,
  type StartRequest,
  type TranscriptionEvent,
  type TranscriptionState,
  type TranscriptionStatus,
} from "./transcription";

const invoke = vi.hoisted(() => vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const listen = vi.hoisted(() => vi.fn<(event: string, cb: unknown) => Promise<() => void>>());
vi.mock("@tauri-apps/api/event", () => ({ listen }));
const windowListen = vi.hoisted(() => vi.fn<(event: string, cb: unknown) => Promise<() => void>>());
vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: () => ({ listen: windowListen }) }));

afterEach(() => {
  invoke.mockReset();
  listen.mockReset();
  windowListen.mockReset();
  vi.unstubAllGlobals();
  vi.resetModules();
});

// ---------------------------------------------------------------- the fixture, narrowed

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
function rec(v: unknown, what: string): Rec {
  if (!isRec(v)) throw new Error(`wire.json: ${what} is not an object`);
  return v;
}
function arr(v: unknown, what: string): unknown[] {
  if (!Array.isArray(v) || v.length === 0) throw new Error(`wire.json: ${what} is not a non-empty array`);
  return v;
}
function strs(v: unknown, what: string): string[] {
  return arr(v, what).map((x) => {
    if (typeof x !== "string") throw new Error(`wire.json: ${what} holds a non-string`);
    return x;
  });
}

const FIXTURE = path.resolve(import.meta.dirname, "../../src-tauri/src/transcription/fixtures/wire.json");
const wire = rec(JSON.parse(readFileSync(FIXTURE, "utf8")), "root");
const events = rec(wire.events, "events");
const commands = rec(wire.commands, "commands");
const enums = rec(wire.enums, "enums");
const start = rec(commands.transcription_start, "transcription_start");
const status = rec(commands.transcription_status, "transcription_status");
const confirmQuit = rec(commands.transcription_confirm_quit, "transcription_confirm_quit");
const modelsCmd = rec(commands.transcription_models, "transcription_models");
const modelCommands = ["transcription_model_download", "transcription_model_cancel", "transcription_model_delete"] as const;

const payloads = (event: string) => arr(events[event], event);
const keys = (v: unknown) => Object.keys(rec(v, "args")).sort();

/** The fixture's transcripts live in `/Users/me/vault`; this window shows that vault at its root. */
const VAULT = "/Users/me/vault/";
const locate = (absolute: string) => (absolute.startsWith(VAULT) ? absolute.slice(VAULT.length) : null);

function parsed(event: string, payload: unknown): TranscriptionEvent {
  const e = parseTranscriptionEvent({ event, payload });
  if (!e) throw new Error(`${event} payload not understood: ${JSON.stringify(payload)}`);
  return e;
}

function runningStatus(): TranscriptionStatus {
  const s = parseTranscriptionStatus(payloads("transcription://state").find(isRec));
  if (!s) throw new Error("no running state payload in wire.json");
  return s;
}
const running = (): TranscriptionState => {
  const session = runningStatus();
  return { ...EMPTY_TRANSCRIPTION, available: true, session, transcriptPath: locate(session.transcriptPath) };
};

// ---------------------------------------------------------------- events

describe("wire.json events", () => {
  it("names exactly the events the frontend listens to (plus quit-requested, window-scoped)", () => {
    expect(Object.keys(events).sort()).toEqual([...TRANSCRIPTION_EVENTS, "transcription://quit-requested"].sort());
  });

  it("every payload of every event parses (none is dropped as malformed)", () => {
    for (const event of TRANSCRIPTION_EVENTS) {
      for (const payload of payloads(event)) expect(parseTranscriptionEvent({ event, payload }), `${event} ${JSON.stringify(payload)}`).not.toBeNull();
    }
  });

  it("state: maps every field of a running session, and null to no session", () => {
    for (const payload of payloads("transcription://state")) {
      const e = parsed("transcription://state", payload);
      expect(e).toEqual({ kind: "state", status: payload });
      const s = reduceTranscription(EMPTY_TRANSCRIPTION, e, locate);
      if (payload === null) {
        expect(s.session).toBeNull();
      } else {
        expect(s.session).toEqual(payload);
        expect(s.transcriptPath).toBe("transcripts/2026-12-12 1430 Weekly.md");
      }
    }
  });

  it("level: sets the stream levels", () => {
    for (const payload of payloads("transcription://level")) {
      const p = rec(payload, "level");
      const e = parsed("transcription://level", payload);
      expect(e).toEqual({ kind: "level", me: p.me, them: p.them });
      expect(reduceTranscription(running(), e, locate).levels).toEqual({ me: p.me, them: p.them });
    }
  });

  it("notice: maps code, detail and sessionId; the reducer shows or ends on it", () => {
    for (const payload of payloads("transcription://notice")) {
      const p = rec(payload, "notice");
      const e = parsed("transcription://notice", payload);
      expect(e).toEqual({ kind: "notice", ...p });
      const s = reduceTranscription(running(), e, locate);
      if (p.code === "INTERRUPTED") {
        expect(s.ended).toMatchObject({ outcome: "interrupted", sessionId: p.sessionId });
      } else {
        expect(s.notices).toEqual([{ code: p.code, ...(p.detail === undefined ? {} : { detail: p.detail }) }]);
      }
    }
  });

  it("download: maps model and byte counts into the running session", () => {
    for (const payload of payloads("transcription://download")) {
      const p = rec(payload, "download");
      const e = parsed("transcription://download", payload);
      expect(e).toEqual({ kind: "download", ...p });
      expect(reduceTranscription(running(), e, locate).download).toEqual({ received: p.received, total: p.total });
    }
  });

  it("finished: ends the session's bar with its status", () => {
    for (const payload of payloads("transcription://finished")) {
      const p = rec(payload, "finished");
      const e = parsed("transcription://finished", payload);
      expect(e).toEqual({ kind: "finished", ...p });
      expect(reduceTranscription(running(), e, locate).ended).toEqual({
        path: "transcripts/2026-12-12 1430 Weekly.md",
        outcome: p.status,
        sessionId: p.sessionId,
      });
    }
  });

  it("error: ends the session's bar as failed, with and without detail", () => {
    for (const payload of payloads("transcription://error")) {
      const p = rec(payload, "error");
      const e = parsed("transcription://error", payload);
      expect(e).toEqual({ kind: "error", ...p });
      expect(reduceTranscription(running(), e, locate).ended).toEqual({
        path: "transcripts/2026-12-12 1430 Weekly.md",
        outcome: "failed",
        code: p.code,
        sessionId: p.sessionId,
        ...(p.detail === undefined ? {} : { detail: p.detail }),
      });
    }
  });

  it("discarded: drops the session from the recovery offers", () => {
    for (const payload of payloads("transcription://discarded")) {
      const p = rec(payload, "discarded");
      const e = parsed("transcription://discarded", payload);
      expect(e).toEqual({ kind: "discarded", sessionId: p.sessionId });
      const offered: TranscriptionState = {
        ...EMPTY_TRANSCRIPTION,
        pending: [{ sessionId: String(p.sessionId), transcriptPath: "/Users/me/vault/transcripts/x.md", startedAt: null, untranscribedSeconds: 60, discardOnly: false }],
      };
      expect(reduceTranscription(offered, e, locate).pending).toEqual([]);
    }
  });

  it("model: every payload parses and replaces the model's state in a loaded listing", () => {
    const listing = parseModels(modelsCmd.ok);
    for (const payload of payloads("transcription://model")) {
      const p = rec(payload, "model");
      const e = parsed("transcription://model", payload);
      expect(e).toEqual({ kind: "model", state: p });
      const s = reduceTranscription({ ...EMPTY_TRANSCRIPTION, models: listing }, e, locate);
      const m = s.models?.find((x) => x.id === p.id);
      expect(m).toMatchObject(p);
      expect(Object.keys(m ?? {}).sort()).toEqual([...Object.keys(p), "name", "bytes"].sort());
    }
  });

  it("quit-requested: the frontend subscribes to it and ignores the (empty) payload", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    windowListen.mockResolvedValue(() => {});
    const { transcription } = await import("./backend");
    const cb = vi.fn();
    await transcription.onQuitRequested(cb);
    expect(windowListen).toHaveBeenCalledWith("transcription://quit-requested", expect.any(Function));
    const handler = windowListen.mock.calls[0]?.[1];
    if (typeof handler !== "function") throw new Error("no quit-requested handler");
    for (const payload of payloads("transcription://quit-requested")) handler({ payload });
    expect(cb).toHaveBeenCalledTimes(payloads("transcription://quit-requested").length);
  });

  it("onEvent: delivers every fixture payload and warns about none", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handlers = new Map<string, (e: { event: string; payload: unknown }) => void>();
    listen.mockImplementation(async (event, cb) => {
      if (typeof cb === "function") handlers.set(event, (e) => cb(e));
      return () => {};
    });
    const { transcription } = await import("./backend");
    const got: TranscriptionEvent[] = [];
    await transcription.onEvent((e) => got.push(e));
    let sent = 0;
    for (const event of TRANSCRIPTION_EVENTS) {
      const h = handlers.get(event);
      if (!h) throw new Error(`no listener for ${event}`);
      for (const payload of payloads(event)) {
        h({ event, payload });
        sent++;
      }
    }
    expect(got).toHaveLength(sent);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

// ---------------------------------------------------------------- enums

describe("wire.json enums", () => {
  it("phase: every value parses in a status", () => {
    for (const phase of strs(enums.phase, "enums.phase")) {
      expect(parseTranscriptionStatus({ ...runningStatus(), phase })?.phase).toBe(phase);
    }
  });

  it("noticeCode: the frontend knows exactly these codes", () => {
    expect([...NOTICE_CODES].sort()).toEqual(strs(enums.noticeCode, "enums.noticeCode").sort());
    for (const code of NOTICE_CODES) expect(parsed("transcription://notice", { code })).toEqual({ kind: "notice", code });
  });

  it("finishStatus: every value parses in a finished event", () => {
    const base = rec(payloads("transcription://finished")[0], "finished");
    for (const s of strs(enums.finishStatus, "enums.finishStatus")) {
      expect(parsed("transcription://finished", { ...base, status: s })).toMatchObject({ status: s });
    }
  });
});

// ---------------------------------------------------------------- commands

describe("wire.json commands", () => {
  it("transcription_start: sends the fixture's args and parses ok", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const { transcription } = await import("./backend");
    const okPayload = rec(start.ok, "transcription_start.ok");
    invoke.mockResolvedValue(okPayload);
    const fixtureArgs = rec(start.args, "transcription_start.args");
    const fixtureRequest = rec(fixtureArgs.request, "transcription_start.args.request");
    // Every field of the request, built the way the store builds it.
    const request = {
      transcriptPath: "/Users/me/vault/transcripts/2026-12-12 1430 Weekly.md",
      source: "../meetings/weekly.md",
      ...transcriptionOptions(TRANSCRIPTION_DEFAULTS),
    } satisfies Required<StartRequest>;
    await expect(transcription.start(request)).resolves.toEqual({ sessionId: okPayload.sessionId });
    const [cmd, args] = invoke.mock.calls[0] ?? [];
    expect(cmd).toBe("transcription_start");
    expect(keys(args)).toEqual(keys(fixtureArgs));
    expect(keys(rec(args, "args").request)).toEqual(keys(fixtureRequest));
    expect(parseStartResponse(okPayload)).toEqual({ sessionId: okPayload.sessionId });
  });

  it("transcription_start: every err parses with its code, detail and transcriptPath", () => {
    for (const err of arr(start.err, "transcription_start.err")) {
      const e = rec(err, "err");
      expect(e.code).not.toBe("UNKNOWN");
      expect(parseTranscriptionError(err)).toEqual(e);
    }
  });

  it("transcription_status: sends the fixture's args and maps every ok (object or null)", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const { transcription } = await import("./backend");
    for (const ok of arr(status.ok, "transcription_status.ok")) {
      expect(parseTranscriptionStatus(ok)).toEqual(ok);
      invoke.mockResolvedValueOnce(ok);
      await expect(transcription.status()).resolves.toEqual(ok);
    }
    for (const [cmd, args] of invoke.mock.calls) {
      expect(cmd).toBe("transcription_status");
      expect(keys(args)).toEqual(keys(status.args));
    }
  });

  it("transcription_models: every entry of ok parses (downloaded, downloading, failed)", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const { transcription } = await import("./backend");
    const ok = arr(modelsCmd.ok, "transcription_models.ok");
    invoke.mockResolvedValue(ok);
    await expect(transcription.models()).resolves.toEqual(ok);
    expect(invoke.mock.calls[0]?.[0]).toBe("transcription_models");
    expect(keys(invoke.mock.calls[0]?.[1] ?? {})).toEqual(keys(modelsCmd.args));
  });

  it("model commands: send the fixture's args; delete's errs parse", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const { transcription } = await import("./backend");
    invoke.mockResolvedValue(null);
    const send = { transcription_model_download: transcription.downloadModel, transcription_model_cancel: transcription.cancelModelDownload, transcription_model_delete: transcription.deleteModel };
    for (const cmd of modelCommands) {
      const fixtureArgs = rec(rec(commands[cmd], cmd).args, `${cmd}.args`);
      const modelId = fixtureArgs.modelId;
      if (typeof modelId !== "string") throw new Error(`${cmd}: no modelId`);
      invoke.mockClear();
      await send[cmd](modelId);
      expect(invoke.mock.calls).toEqual([[cmd, fixtureArgs]]);
    }
    for (const err of arr(rec(commands.transcription_model_delete, "delete").err, "transcription_model_delete.err")) {
      expect(parseTranscriptionError(err)).toEqual(rec(err, "err"));
    }
  });

  it("transcription_confirm_quit: sends each of the fixture's args", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const { transcription } = await import("./backend");
    invoke.mockResolvedValue(null);
    const fixtureArgs = arr(confirmQuit.args, "transcription_confirm_quit.args").map((a) => rec(a, "args"));
    for (const a of fixtureArgs) {
      const choice = a.choice;
      if (choice !== "stop_and_finish" && choice !== "cancel") throw new Error(`unknown quit choice ${String(choice)}`);
      await transcription.confirmQuit(choice);
    }
    expect(invoke.mock.calls).toEqual(fixtureArgs.map((a) => ["transcription_confirm_quit", a]));
  });
});
