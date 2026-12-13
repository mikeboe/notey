/**
 * Meeting transcription in the editor, without side effects: the shapes of the backend's
 * commands and `transcription://*` events (parsed at the boundary, see `backend.transcription`),
 * transcript naming and the link back to the source note, and the store slice as a reducer
 * plus the view model of the transcription bar.
 *
 * Discretion (D18): the window chrome never shows transcription state; it lives only in the
 * transcription bar of the source note and of the transcript (see `barFor`). User-visible text
 * says "transcription"/"transcribe", never "recording".
 */
import { splitFrontmatter } from "./frontmatter";
import { relativePath, walkPath } from "./links";
import { uniqueName } from "./okf";
import { join } from "./workspace";
import { TRANSCRIPTION_TEXT as TEXT } from "./transcriptionStrings";

// ---------------------------------------------------------------- backend contract (SDD Internal API Changes)

export type TranscriptionModel = "cohere-transcribe-2.0" | "cohere-transcribe-2.0-nano";
export type TranscriptionPhase = "starting" | "downloading" | "transcribing" | "finishing";
export type NoticeCode =
  | "MIC_DENIED"
  | "SYSTEM_AUDIO_SILENT"
  | "SYSTEM_AUDIO_UNAVAILABLE"
  | "DOWNLOAD_FAILED"
  | "AUTO_STOPPED"
  | "SLEEP_STOPPED"
  | "ENGINE_FAILED"
  | "INTERRUPTED"
  /** Non-fatal sidecar errors the backend forwards (with `sessionId`); the session goes on. */
  | "WRITE_FAILED"
  | "CAPTURE_FAILED";

/** `transcription_start` request. */
export interface StartRequest {
  /** Absolute path; its parent folder must be `transcripts/`. */
  transcriptPath: string;
  /** Link from the transcript to the source note, written to its frontmatter. */
  source?: string;
  model: TranscriptionModel;
  echoCancellation: boolean;
}

/** `transcription_status` and the `transcription://state` payload. */
export interface TranscriptionStatus {
  sessionId: string;
  /** Absolute path. */
  transcriptPath: string;
  /** RFC 3339. */
  startedAt: string;
  phase: TranscriptionPhase;
  backlogSeconds: number;
  streams: { me: boolean; them: boolean };
  /** The model the session transcribes with (Settings does not delete it meanwhile). */
  model: string;
}

/** A command error: `{code, detail?, transcriptPath?}` (`transcriptPath` with ALREADY_RUNNING). */
export interface TranscriptionError {
  code: string;
  detail?: string;
  transcriptPath?: string;
}

export type TranscriptionEvent =
  | { kind: "state"; status: TranscriptionStatus | null }
  | { kind: "level"; me: number; them: number }
  | { kind: "notice"; code: NoticeCode; detail?: string; /** The session it concerns (sent with INTERRUPTED, WRITE_FAILED, CAPTURE_FAILED). */ sessionId?: string }
  | { kind: "download"; modelId: string; received: number; total: number }
  | { kind: "finished"; sessionId: string; transcriptPath: string; status: "done" | "recovered" }
  | { kind: "error"; code: string; detail?: string; sessionId: string; transcriptPath: string }
  /** A kept session's audio was discarded (from any window). */
  | { kind: "discarded"; sessionId: string }
  /** A model's state changed: Settings download progress, its end, a failure, a delete (from any window). */
  | { kind: "model"; state: ModelState };

export const TRANSCRIPTION_EVENTS = [
  "transcription://state",
  "transcription://level",
  "transcription://notice",
  "transcription://download",
  "transcription://finished",
  "transcription://error",
  "transcription://discarded",
  "transcription://model",
] as const;

/** Bytes of a running download; `total` is 0 until the size is known. */
export interface DownloadProgress {
  received: number;
  total: number;
}

/** Why the last Settings download failed: `DOWNLOAD_FAILED`, `IO_FAILED`, `INTERRUPTED`, …; `detail` is technical. */
export interface ModelFailure {
  code: string;
  detail?: string;
}

/** A model's state in the backend (`transcription://model`); the listing entry without name and size. */
export interface ModelState {
  id: string;
  downloaded: boolean;
  /** A Settings download runs (it goes on while Settings is closed). */
  download?: DownloadProgress;
  /** The last Settings download failed. */
  error?: ModelFailure;
}

/** A `transcription_models` entry. */
export interface ModelInfo extends ModelState {
  name: string;
  bytes: number;
}

// ---------------------------------------------------------------- settings (SDD Settings entity)

/** The models Settings → Transcription offers, in display order; the first is the default. */
export const TRANSCRIPTION_MODELS: readonly { id: TranscriptionModel; name: string }[] = [
  { id: "cohere-transcribe-2.0", name: "Cohere Transcribe 2" },
  { id: "cohere-transcribe-2.0-nano", name: "Cohere Transcribe 2 Nano" },
];

/** The transcription keys of the app's Settings (localStorage), with their defaults. */
export interface TranscriptionSettings {
  transcriptionModel: TranscriptionModel;
  transcriptionEchoCancellation: boolean;
}

export const TRANSCRIPTION_DEFAULTS: TranscriptionSettings = {
  transcriptionModel: "cohere-transcribe-2.0",
  transcriptionEchoCancellation: true,
};

export const isTranscriptionModel = (v: unknown): v is TranscriptionModel => TRANSCRIPTION_MODELS.some((m) => m.id === v);

/**
 * Model and echo cancellation for the next session, from the stored settings. They come from
 * localStorage unchecked, so each invalid value falls back to its default.
 */
export function transcriptionOptions(stored: { [K in keyof TranscriptionSettings]?: unknown }): Pick<StartRequest, "model" | "echoCancellation"> {
  const { transcriptionModel: model, transcriptionEchoCancellation: echo } = stored;
  return {
    model: isTranscriptionModel(model) ? model : TRANSCRIPTION_DEFAULTS.transcriptionModel,
    echoCancellation: typeof echo === "boolean" ? echo : TRANSCRIPTION_DEFAULTS.transcriptionEchoCancellation,
  };
}

export interface ModelChoice {
  id: TranscriptionModel;
  name: string;
  /** Download size (`2.4 GB`); null when the listing failed or lacks the model. */
  size: string | null;
  /** null when unknown (listing failed or lacks the model). */
  downloaded: boolean | null;
}

/** The model choice with what `transcription_models` reported; `listing` null when it failed. */
export function modelChoices(listing: readonly ModelInfo[] | null): ModelChoice[] {
  return TRANSCRIPTION_MODELS.map(({ id, name }) => {
    const info = listing?.find((m) => m.id === id);
    return { id, name, size: info ? formatBytes(info.bytes) : null, downloaded: info ? info.downloaded : null };
  });
}

// ---------------------------------------------------------------- model management (Settings → Transcription)

const ST = TEXT.settings;

/** The running session as far as Settings cares: its model, and whether it is downloading it. */
export interface SessionModel {
  model: string;
  phase: TranscriptionPhase;
}

/**
 * The one action button of a model row; it is always there (one element across states, so focus
 * stays on it). `none`: nothing to do now (loading, state unknown, the session downloads it); disabled.
 */
export interface ModelAction {
  kind: "download" | "retry" | "cancel" | "delete" | "none";
  label: string;
  ariaLabel: string;
  disabled: boolean;
}

export interface ModelRow {
  id: TranscriptionModel;
  name: string;
  /** `2.4 GB`; null while unknown. */
  size: string | null;
  /** The state in words, under the name. */
  status: string;
  /** While downloading; `percent` null while the size is not known yet. */
  progress: { percent: number | null; text: string; label: string } | null;
  /** A failed download, in user words. */
  error: string | null;
  action: ModelAction;
}

/** A download failure code in user words (the technical detail goes to the log). */
export function modelErrorText(code: string): string {
  switch (code) {
    case "DOWNLOAD_FAILED":
    case "IO_FAILED":
    case "UNKNOWN_MODEL":
      return ST.modelError[code];
    default:
      return ST.modelError.other;
  }
}

/** Why a download did not start (the command was refused), in user words; the detail goes to the log. */
export function downloadStartErrorText(code: string): string {
  return code === "UNKNOWN_MODEL" ? ST.modelError.UNKNOWN_MODEL : ST.downloadNotStartedHint;
}

/** The delete confirmation of a model row. */
export function deleteConfirmText(row: Pick<ModelRow, "name" | "size">): { title: string; body: string; ok: string; cancel: string } {
  const size = row.size ? ` (${row.size})` : "";
  return {
    title: `${ST.confirmDeleteTitle} ${row.name}?`,
    body: `${ST.confirmDeleteBodyStart}${size} ${ST.confirmDeleteBodyEnd}`,
    ok: ST.confirmDeleteOk,
    cancel: ST.confirmDeleteCancel,
  };
}

/** Why a delete was refused, in user words. */
export function deleteErrorText(code: string): string {
  return `${ST.deleteFailed}: ${code === "MODEL_IN_USE" || code === "MODEL_BUSY" ? ST.deleteError[code] : ST.deleteError.other}`;
}

const mb = (bytes: number) => Math.round(bytes / 1e6);

function progressOf(name: string, d: DownloadProgress | null): NonNullable<ModelRow["progress"]> {
  const label = `${ST.progressOf} ${name}`;
  if (!d || d.total <= 0) return { percent: null, text: ST.downloadPreparing, label };
  const percent = Math.min(100, Math.floor((d.received / d.total) * 100));
  return { percent, text: `${mb(d.received)} ${ST.progressOfWord} ${mb(d.total)} MB · ${percent} %`, label };
}

/**
 * The rows of Settings → Transcription's model list: from the backend's listing (undefined while
 * loading, null when it failed), the running session and its download progress.
 */
export function modelRows(listing: readonly ModelInfo[] | null | undefined, session: SessionModel | null, sessionDownload: DownloadProgress | null): ModelRow[] {
  return TRANSCRIPTION_MODELS.map(({ id, name }): ModelRow => {
    const none: ModelAction = { kind: "none", label: ST.download, ariaLabel: `${ST.downloadOf} ${name}`, disabled: true };
    const base = { id, name, size: null, progress: null, error: null, action: none };
    if (listing === undefined) return { ...base, status: ST.checkingDownloads };
    const m = listing?.find((x) => x.id === id);
    if (!m) return { ...base, status: ST.stateUnknown };
    const row = { ...base, size: formatBytes(m.bytes) };
    const action = (kind: ModelAction["kind"], disabled = false): ModelAction => {
      const [label, prefix] = {
        none: [ST.download, ST.downloadOf],
        download: [ST.download, ST.downloadOf],
        retry: [ST.retry, ST.retryDownloadOf],
        cancel: [ST.cancel, ST.cancelDownloadOf],
        delete: [ST.delete, ST.deleteOf],
      }[kind];
      return { kind, label, ariaLabel: `${prefix} ${name}`, disabled };
    };
    if (m.download) return { ...row, status: ST.downloading, progress: progressOf(name, m.download), action: action("cancel") };
    const inUse = session?.model === id;
    if (m.downloaded) return { ...row, status: inUse ? `${ST.downloaded} · ${ST.inUse}` : ST.downloaded, action: action("delete", inUse) };
    // The session downloads it itself: no second download from here, no cancel of the session's.
    if (inUse && session.phase === "downloading") return { ...row, status: ST.downloadingForSession, progress: progressOf(name, sessionDownload) };
    if (m.error) return { ...row, status: ST.downloadFailed, error: modelErrorText(m.error.code), action: action("retry") };
    return { ...row, status: ST.notDownloaded, action: action("download") };
  });
}

/** `models` with one model's new state (the same array when the model is not listed). */
export function withModelState(models: readonly ModelInfo[], state: ModelState): ModelInfo[] {
  if (!models.some((m) => m.id === state.id)) return models as ModelInfo[];
  return models.map((m) => (m.id === state.id ? { name: m.name, bytes: m.bytes, ...state } : m));
}

/** Decimal units, as macOS shows file sizes. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

// ---------------------------------------------------------------- boundary parsing

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const optStr = (v: unknown): v is string | undefined => v === undefined || v === null || isStr(v);
/** `detail` only when present (the backend omits it rather than sending null). */
const withDetail = (v: unknown): { detail?: string } => (isStr(v) ? { detail: v } : {});

const PHASES: readonly string[] = ["starting", "downloading", "transcribing", "finishing"] satisfies TranscriptionPhase[];
/** Every notice code, in no particular order. */
export const NOTICE_CODES: readonly NoticeCode[] = [
  "MIC_DENIED",
  "SYSTEM_AUDIO_SILENT",
  "SYSTEM_AUDIO_UNAVAILABLE",
  "DOWNLOAD_FAILED",
  "AUTO_STOPPED",
  "SLEEP_STOPPED",
  "ENGINE_FAILED",
  "INTERRUPTED",
  "WRITE_FAILED",
  "CAPTURE_FAILED",
];
const isPhase = (v: unknown): v is TranscriptionPhase => isStr(v) && PHASES.includes(v);
const isNotice = (v: unknown): v is NoticeCode => NOTICE_CODES.some((c) => c === v);

/** A running session, `null` for none, `undefined` when the payload is malformed. */
export function parseTranscriptionStatus(v: unknown): TranscriptionStatus | null | undefined {
  if (v === null) return null;
  if (!isRec(v) || !isRec(v.streams)) return undefined;
  const { sessionId, transcriptPath, startedAt, phase, backlogSeconds, streams, model } = v;
  if (!isStr(sessionId) || !isStr(transcriptPath) || !isStr(startedAt) || !isPhase(phase) || !isNum(backlogSeconds) || !isStr(model)) return undefined;
  if (typeof streams.me !== "boolean" || typeof streams.them !== "boolean") return undefined;
  return { sessionId, transcriptPath, startedAt, phase, backlogSeconds, streams: { me: streams.me, them: streams.them }, model };
}

/** A `transcription://*` event, or null for unknown events and malformed payloads. */
export function parseTranscriptionEvent({ event, payload: p }: { event: string; payload: unknown }): TranscriptionEvent | null {
  switch (event) {
    case "transcription://state": {
      const status = parseTranscriptionStatus(p);
      return status === undefined ? null : { kind: "state", status };
    }
    case "transcription://level":
      return isRec(p) && isNum(p.me) && isNum(p.them) ? { kind: "level", me: p.me, them: p.them } : null;
    case "transcription://notice":
      return isRec(p) && isNotice(p.code) && optStr(p.detail) && optStr(p.sessionId)
        ? { kind: "notice", code: p.code, ...withDetail(p.detail), ...(isStr(p.sessionId) ? { sessionId: p.sessionId } : {}) }
        : null;
    case "transcription://download":
      return isRec(p) && isStr(p.modelId) && isNum(p.received) && isNum(p.total)
        ? { kind: "download", modelId: p.modelId, received: p.received, total: p.total }
        : null;
    case "transcription://finished":
      return isRec(p) && isStr(p.sessionId) && isStr(p.transcriptPath) && (p.status === "done" || p.status === "recovered")
        ? { kind: "finished", sessionId: p.sessionId, transcriptPath: p.transcriptPath, status: p.status }
        : null;
    case "transcription://error":
      return isRec(p) && isStr(p.code) && optStr(p.detail) && isStr(p.sessionId) && isStr(p.transcriptPath)
        ? { kind: "error", code: p.code, ...withDetail(p.detail), sessionId: p.sessionId, transcriptPath: p.transcriptPath }
        : null;
    case "transcription://discarded":
      return isRec(p) && isStr(p.sessionId) ? { kind: "discarded", sessionId: p.sessionId } : null;
    case "transcription://model": {
      const state = parseModelState(p);
      return state ? { kind: "model", state } : null;
    }
    default:
      return null;
  }
}

/** What a rejected transcription command carries; anything else becomes `UNKNOWN`. */
export function parseTranscriptionError(e: unknown): TranscriptionError {
  if (isRec(e) && isStr(e.code)) {
    return { code: e.code, ...withDetail(e.detail), ...(isStr(e.transcriptPath) ? { transcriptPath: e.transcriptPath } : {}) };
  }
  return { code: "UNKNOWN", detail: e instanceof Error ? e.message : String(e) };
}

export function parseStartResponse(v: unknown): { sessionId: string } {
  if (isRec(v) && isStr(v.sessionId)) return { sessionId: v.sessionId };
  throw { code: "UNKNOWN", detail: "malformed transcription_start response" } satisfies TranscriptionError;
}

/** A model's state (event payload or the state part of a listing entry); null when malformed. */
function parseModelState(m: unknown): ModelState | null {
  if (!isRec(m) || !isStr(m.id) || typeof m.downloaded !== "boolean") return null;
  const { download: d, error: e } = m;
  const absent = (x: unknown) => x === undefined || x === null;
  const download = isRec(d) && isNum(d.received) && isNum(d.total) ? { received: d.received, total: d.total } : undefined;
  const error = isRec(e) && isStr(e.code) && optStr(e.detail) ? { code: e.code, ...withDetail(e.detail) } : undefined;
  if ((!absent(d) && !download) || (!absent(e) && !error)) return null;
  return { id: m.id, downloaded: m.downloaded, ...(download ? { download } : {}), ...(error ? { error } : {}) };
}

export function parseModels(v: unknown): ModelInfo[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((m: unknown): ModelInfo[] => {
    const state = parseModelState(m);
    return state && isRec(m) && isStr(m.name) && isNum(m.bytes) ? [{ ...state, name: m.name, bytes: m.bytes }] : [];
  });
}

/** `transcription_pending_sessions` entry: an interrupted session whose audio is kept. */
export interface PendingSession {
  sessionId: string;
  /** Absolute path; null when the session record is unreadable (discard-only). */
  transcriptPath: string | null;
  /** RFC 3339; null when unknown. */
  startedAt: string | null;
  untranscribedSeconds: number;
  /** No readable session record: can only be discarded. */
  discardOnly: boolean;
  audioBytes?: number;
}

/** Well-formed pending sessions, in the backend's order (recoverable first). */
export function parsePendingSessions(v: unknown): PendingSession[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((p: unknown): PendingSession[] => {
    if (!isRec(p) || !isStr(p.sessionId) || !optStr(p.transcriptPath) || !optStr(p.startedAt)) return [];
    if (!isNum(p.untranscribedSeconds) || typeof p.discardOnly !== "boolean") return [];
    if (p.audioBytes !== undefined && p.audioBytes !== null && !isNum(p.audioBytes)) return [];
    return [
      {
        sessionId: p.sessionId,
        transcriptPath: isStr(p.transcriptPath) ? p.transcriptPath : null,
        startedAt: isStr(p.startedAt) ? p.startedAt : null,
        untranscribedSeconds: p.untranscribedSeconds,
        discardOnly: p.discardOnly,
        ...(isNum(p.audioBytes) ? { audioBytes: p.audioBytes } : {}),
      },
    ];
  });
}

// ---------------------------------------------------------------- transcript file

/** Folder of a vault that holds transcripts (gitignored and outside the OKF bundle). */
export const TRANSCRIPTS_DIR = "transcripts";
/**
 * Start error raised by the frontend itself: the vault already has a `transcripts/` folder with
 * files in git that Notey did not set up. Taking it over would gitignore and untrack them.
 */
export const TRANSCRIPTS_TRACKED = "TRANSCRIPTS_TRACKED";
const FALLBACK_TITLE = "Transcription";
const MAX_TITLE = 80;

const pad = (n: number) => String(n).padStart(2, "0");

/** A note title as part of a file name: no path or reserved characters, no leading dots. */
function fileTitle(title: string): string {
  const clean = title
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .trim();
  return clean.slice(0, MAX_TITLE).trim();
}

/**
 * `YYYY-MM-DD HHmm <title>.md` (local time), made unique with ` 2`, ` 3` … where `exists` says the
 * name is taken. Without a usable title the name ends in `Transcription`.
 */
export function transcriptName(date: Date, title: string, exists: (name: string) => boolean | Promise<boolean>): Promise<string> {
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}${pad(date.getMinutes())}`;
  return uniqueName(`${stamp} ${fileTitle(title) || FALLBACK_TITLE}.md`, exists, 2);
}

/** The transcript's `source` link: relative from the transcript to the note (both in one vault). */
export function relativeSource(transcriptPath: string, notePath: string): string {
  return relativePath(transcriptPath, notePath);
}

/**
 * The source note a transcript links to (window path), from its frontmatter. `source` is a literal
 * relative path (see `relativeSource`): not decoded, `#` and `%` are part of the name.
 */
export function sourceFromTranscript(transcriptPath: string, text: string): string | null {
  const { data } = splitFrontmatter(text);
  if (!isStr(data.source) || !data.source.trim()) return null;
  return walkPath(transcriptPath, data.source.trim());
}

/** Window path of an absolute path inside one of the window's vaults, else null. */
export function windowPathOf(vaults: readonly { root: string; prefix: string }[], absolute: string): string | null {
  for (const v of vaults) {
    const root = v.root.replace(/\/+$/, "");
    if (absolute.startsWith(`${root}/`)) return join(v.prefix, absolute.slice(root.length + 1));
  }
  return null;
}

/** `hh:mm:ss` of a duration in milliseconds. */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

// ---------------------------------------------------------------- store slice

/** How the last session (or start attempt) ended; shown until dismissed or the tab closes. */
export type EndOutcome = "done" | "recovered" | "failed" | "interrupted" | "not-started" | "running-elsewhere";

/** Why a session stopped on its own (F8); the finished bar names it. */
export type StopReason = "AUTO_STOPPED" | "SLEEP_STOPPED";
const isStopReason = (c: NoticeCode): c is StopReason => c === "AUTO_STOPPED" || c === "SLEEP_STOPPED";

export interface TranscriptionEnded {
  /** Window path of the note whose bar shows it: the transcript, or the source note if the start failed. */
  path: string;
  outcome: EndOutcome;
  code?: string;
  detail?: string;
  /** The session to finish or discard (`failed`, `interrupted`, a `not-started` one that kept audio). */
  sessionId?: string;
  /** A `done` session that stopped on its own. */
  reason?: StopReason;
  /** Finish or discard is in flight. */
  busy?: boolean;
  /** Why the last finish or discard did not work. */
  error?: string;
  /** Window path of the session's transcript when the bar is on another note (a failed start's source note). */
  transcript?: string;
}

/** A notice of the running session, shown in its bars until it no longer applies or is dismissed. */
export interface BarNotice {
  code: NoticeCode;
  detail?: string;
}

export interface TranscriptionState {
  /** The feature exists here (macOS arm64 with the sidecar, or a debug build with NOTEY_RECORDER_PATH). */
  available: boolean;
  /** The app's running session as the backend reports it (one per app, all windows). */
  session: TranscriptionStatus | null;
  /** Window path of the running transcript; null without a session or outside this window's vaults. Read-only while set. */
  transcriptPath: string | null;
  /** The source note of the running transcript, known in the window that started it (or from its frontmatter). */
  source: { transcript: string; note: string } | null;
  download: { received: number; total: number } | null;
  ended: TranscriptionEnded | null;
  /** Latest stream levels (0..1) of the running session, throttled by the store. */
  levels: { me: number; them: number } | null;
  /** Notices of the running session, one per code, in arrival order. */
  notices: BarNotice[];
  /** The running session stops on its own (AUTO_STOPPED, SLEEP_STOPPED). */
  stopReason: StopReason | null;
  /**
   * A start this window sent (window path of its transcript). While set, an INTERRUPTED notice
   * for that transcript belongs to the start, whose rejection reports it in the source note; after
   * a failed start it stays (`failed`) until the backend clears the session, because the notice
   * and the rejection travel on different channels and may arrive in either order.
   */
  starting: { transcript: string; failed: boolean } | null;
  /**
   * Sessions with kept audio offered by the recovery toast, once each (recoverable first): found at
   * launch, or ended in this run while their transcript was not open here (see `endedElsewhere`).
   */
  pending: PendingOffer[];
  /**
   * This window offers kept audio as a toast: the launch window, which loads the pending list
   * (`loadPendingTranscriptions`). No other window does, so one session is never offered twice.
   */
  offersRecovery: boolean;
  /** A finish or discard is in flight for this session: no launch offer meanwhile. */
  answering: string | null;
  /**
   * The models with their backend state (Settings → Transcription): undefined until listed, null
   * when the listing failed. `transcription://model` events keep a loaded list live.
   */
  models: ModelInfo[] | null | undefined;
}

export const EMPTY_TRANSCRIPTION: TranscriptionState = {
  available: false,
  session: null,
  transcriptPath: null,
  source: null,
  download: null,
  ended: null,
  levels: null,
  notices: [],
  stopReason: null,
  starting: null,
  pending: [],
  offersRecovery: false,
  answering: null,
  models: undefined,
};

/** Session-scoped fields reset when the session ends or another one begins. */
const NO_SESSION_EXTRAS = { download: null, levels: null, notices: [], stopReason: null } satisfies Partial<TranscriptionState>;

/** Applies a backend event. `locate` maps an absolute path to this window's path (null outside its vaults). */
export function reduceTranscription(s: TranscriptionState, e: TranscriptionEvent, locate: (absolute: string) => string | null): TranscriptionState {
  switch (e.kind) {
    case "state": {
      if (!e.status) {
        return {
          ...s,
          ...NO_SESSION_EXTRAS,
          session: null,
          transcriptPath: null,
          source: null,
          starting: s.starting?.failed ? null : s.starting,
          ended: s.ended?.outcome === "running-elsewhere" ? null : s.ended,
        };
      }
      const transcriptPath = locate(e.status.transcriptPath);
      const same = s.session?.sessionId === e.status.sessionId;
      const base = same ? s : { ...s, ...NO_SESSION_EXTRAS };
      return {
        ...base,
        // Finished from another window or its bar: no longer to offer.
        pending: withoutPending(s.pending, e.status.sessionId),
        session: e.status,
        transcriptPath,
        source: s.source && s.source.transcript === transcriptPath ? s.source : null,
        download: same && e.status.phase === "downloading" ? s.download : null,
        // A download failure no longer applies once the phase moved on.
        notices: e.status.phase === "downloading" ? base.notices : base.notices.filter((n) => n.code !== "DOWNLOAD_FAILED"),
        starting: s.starting?.failed && s.starting.transcript !== transcriptPath ? null : s.starting,
        ended: !same && s.ended && (s.ended.path === transcriptPath || s.ended.path === s.source?.note) ? null : s.ended,
      };
    }
    case "download":
      return s.session ? { ...s, download: { received: e.received, total: e.total } } : s;
    case "level":
      return s.session ? { ...s, levels: { me: clamp01(e.me), them: clamp01(e.them) } } : s;
    case "finished": {
      const pending = withoutPending(s.pending, e.sessionId);
      const path = locate(e.transcriptPath);
      if (!path) return pending === s.pending ? s : { ...s, pending };
      const reason = s.session?.sessionId === e.sessionId ? s.stopReason : null;
      return { ...s, pending, ended: { path, outcome: e.status, sessionId: e.sessionId, ...(reason ? { reason } : {}) } };
    }
    case "error": {
      const path = locate(e.transcriptPath);
      return path
        ? { ...s, ended: { path, outcome: "failed", code: e.code, sessionId: e.sessionId, ...(e.detail ? { detail: e.detail } : {}) } }
        : s;
    }
    case "notice":
      return reduceNotice(s, e.code, e.detail, e.sessionId);
    case "model":
      return s.models ? { ...s, models: withModelState(s.models, e.state) } : s;
    case "discarded": {
      // Gone for good: no bar or toast may offer it any more (another window may have discarded it).
      const pending = withoutPending(s.pending, e.sessionId);
      const ended = s.ended?.sessionId === e.sessionId ? null : s.ended;
      return pending === s.pending && ended === s.ended ? s : { ...s, pending, ended };
    }
  }
}

function reduceNotice(s: TranscriptionState, code: NoticeCode, detail: string | undefined, sessionId: string | undefined): TranscriptionState {
  const d = detail ? { detail } : {};
  if (code === "INTERRUPTED") {
    // The sidecar died; the state event clearing the session follows. During this window's own
    // start the start's rejection reports it (in the source note), see `starting`.
    const st = s.starting;
    if (st && (s.transcriptPath === null || s.transcriptPath === st.transcript)) return s;
    if (!s.session || !s.transcriptPath) return s;
    // The notice names its session; the running one is the fallback (sent before `state: null`).
    return { ...s, ended: { path: s.transcriptPath, outcome: "interrupted", sessionId: sessionId ?? s.session.sessionId, ...d } };
  }
  if (!s.session || (sessionId !== undefined && sessionId !== s.session.sessionId)) return s;
  const notices = [...s.notices.filter((n) => n.code !== code), { code, ...d }];
  return { ...s, notices, ...(isStopReason(code) ? { stopReason: code } : {}) };
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** `pending` without `sessionId` (the same array when it is not there). */
function withoutPending(pending: PendingOffer[], sessionId: string): PendingOffer[] {
  return pending.some((p) => p.sessionId === sessionId) ? pending.filter((p) => p.sessionId !== sessionId) : pending;
}

/** How a session offered in this run ended (`PendingOffer.ended`). */
export type KeptOutcome = "interrupted" | "failed";

/**
 * Where an ended state goes when its note is not open in this window (it arrived for a closed
 * transcript, or its tab was closed). `source`: the open-or-not source note of the transcript,
 * when known.
 *
 * - Its note is open: it stays.
 * - Kept audio (interrupted, failed, a failed start that kept it), no finish or discard in flight:
 *   dropped here and offered by the recovery toast (`offer`; no session runs, so a toast is allowed).
 * - Finished on its own (AUTO_STOPPED, SLEEP_STOPPED) with the source note open: shown there.
 * - Anything else is dropped: the transcript's frontmatter carries the status.
 */
export function endedElsewhere(
  e: TranscriptionEnded,
  source: string | null,
  isOpen: (path: string) => boolean,
): { ended: TranscriptionEnded | null; offer: { sessionId: string; ended: KeptOutcome | null } | null } {
  if (isOpen(e.path)) return { ended: e, offer: null };
  if (e.outcome === "failed" || e.outcome === "interrupted" || e.outcome === "not-started") {
    if (!e.sessionId || e.busy) return { ended: null, offer: null };
    // A failed start that kept audio gets the plain recovery title.
    const how = e.outcome === "failed" ? "failed" : e.outcome === "interrupted" ? "interrupted" : null;
    return { ended: null, offer: { sessionId: e.sessionId, ended: how } };
  }
  if (e.outcome === "done" && e.reason && source && source !== e.path && isOpen(source)) {
    return { ended: { ...e, path: source, transcript: e.path }, offer: null };
  }
  return { ended: null, offer: null };
}

/** Removes a notice (dismissed, or a retried download). */
export function withoutNotice(s: TranscriptionState, code: NoticeCode): TranscriptionState {
  return s.notices.some((n) => n.code === code) ? { ...s, notices: s.notices.filter((n) => n.code !== code) } : s;
}

/** The transcript in a tab cannot be edited while the sidecar writes it (derived, not stored on tabs). */
export function isReadOnly(s: TranscriptionState, path: string | null): boolean {
  return !!path && s.transcriptPath !== null && s.transcriptPath === path;
}

export interface BarNoticeView {
  code: NoticeCode;
  message: string;
  /** Retry offers `transcription_retry_download` (DOWNLOAD_FAILED only). */
  retry: boolean;
  dismissible: boolean;
}

export type TranscriptionBarView =
  | {
      kind: "running";
      role: "transcript" | "source";
      phase: TranscriptionPhase;
      /** Changes only with the phase (the bar's live region). */
      phaseLabel: string;
      /** Model download progress (`43 %`), shown outside the live region. */
      progress: string | null;
      startedAt: string;
      /** Level per captured stream (0..1, 0 before the first level event); null for a stream not captured. */
      levels: { me: number | null; them: number | null };
      notices: BarNoticeView[];
    }
  | {
      kind: "ended";
      outcome: EndOutcome;
      message: string;
      /** Finish transcription / Discard for a session whose audio is kept. */
      sessionId: string | null;
      busy: boolean;
      error: string | null;
    };

/** What the transcription bar of the note at `path` shows, if anything. */
export function barFor(s: TranscriptionState, path: string): TranscriptionBarView | null {
  if (s.session && s.transcriptPath) {
    const role = path === s.transcriptPath ? "transcript" : s.source && s.source.transcript === s.transcriptPath && s.source.note === path ? "source" : null;
    if (role) {
      const { phase, startedAt, streams } = s.session;
      const d = phase === "downloading" ? s.download : null;
      const progress = d && d.total > 0 ? `${Math.floor((d.received / d.total) * 100)} %` : null;
      const levels = { me: streams.me ? (s.levels?.me ?? 0) : null, them: streams.them ? (s.levels?.them ?? 0) : null };
      const notices = s.notices.map((n) => ({
        code: n.code,
        message: noticeMessage(n.code, streams),
        retry: n.code === "DOWNLOAD_FAILED",
        dismissible: !isStopReason(n.code) && n.code !== "DOWNLOAD_FAILED",
      }));
      return { kind: "running", role, phase, phaseLabel: phaseLabel(phase), progress, startedAt, levels, notices };
    }
  }
  if (s.ended && s.ended.path === path) {
    const e = s.ended;
    // Also a start that died before `started` but left its audio (found in the pending list).
    const keptAudio = (e.outcome === "failed" || e.outcome === "interrupted" || e.outcome === "not-started") && e.sessionId ? e.sessionId : null;
    return { kind: "ended", outcome: e.outcome, message: endedMessage(e), sessionId: keptAudio, busy: !!e.busy, error: e.error ?? null };
  }
  return null;
}

/**
 * What the bar's polite status region holds, one entry per item so a screen reader announces
 * only what changed: the phase and the notices while running, the message and an action's error
 * after the end. Only one bar speaks: the source note's bar is silent while the transcript is
 * shown (`transcriptShown`: the active tab of a group), else both would announce the same.
 */
export function barAnnouncement(view: TranscriptionBarView | null, transcriptShown: boolean): string[] {
  if (!view) return [];
  if (view.kind === "ended") return view.error ? [view.message, view.error] : [view.message];
  if (view.role === "source" && transcriptShown) return [];
  return [view.phaseLabel, ...view.notices.map((n) => n.message)];
}

/**
 * Identity of a bar view for re-rendering: everything it shows except the level values, which
 * change up to ~7 times a second and are read by the meters themselves.
 */
export function barViewKey(v: TranscriptionBarView | null): string {
  if (v?.kind !== "running") return JSON.stringify(v);
  return JSON.stringify({ ...v, levels: { me: v.levels.me !== null, them: v.levels.them !== null } });
}

/**
 * A level meter of the bar. `fill` is the drawn width in percent (square-root scale of the
 * 0..1 peak, so speech is visible); `now` is the same rounded to steps of 10 for `aria-valuenow`,
 * and `text` says only whether the stream picks anything up (the meters are not live regions):
 * "speech" from a fill of 15 % (a peak of about -33 dBFS, above room noise).
 */
export function levelMeter(level: number): { fill: number; now: number; text: string } {
  const fill = Math.round(Math.sqrt(Math.min(Math.max(Number.isFinite(level) ? level : 0, 0), 1)) * 100);
  const now = Math.round(fill / 10) * 10;
  return { fill, now, text: fill >= 15 ? TEXT.levelSpeech : TEXT.levelSilent };
}

/**
 * Name of the ⌘K start entry. While a session runs the entry shows the running transcript
 * instead of starting one, so it is not called "Start transcription" then.
 */
export function startCommandLabel(sessionRunning: boolean): string {
  return sessionRunning ? TEXT.transcribe : TEXT.start;
}

export function phaseLabel(phase: TranscriptionPhase): string {
  return TEXT.phase[phase];
}

const NOTICE_TEXT: Record<NoticeCode, string> = TEXT.notice;

/** The bar text of a notice; CAPTURE_FAILED depends on how many sources the session captures. */
export function noticeMessage(code: NoticeCode, streams?: { me: boolean; them: boolean }): string {
  if (code === "CAPTURE_FAILED" && streams && !(streams.me && streams.them)) return TEXT.captureFailedOneSource;
  return NOTICE_TEXT[code];
}

export function endedMessage(e: TranscriptionEnded): string {
  switch (e.outcome) {
    case "done":
      return e.reason === "AUTO_STOPPED" ? TEXT.ended.doneAutoStopped : e.reason === "SLEEP_STOPPED" ? TEXT.ended.doneSleepStopped : TEXT.ended.done;
    case "recovered":
      return TEXT.ended.recovered;
    case "failed":
      return TEXT.ended.failed;
    case "interrupted":
      return TEXT.ended.interrupted;
    case "running-elsewhere":
      return TEXT.ended.runningElsewhere;
    case "not-started": {
      if (e.code === "MIC_DENIED") return TEXT.ended.micDenied;
      if (e.code === TRANSCRIPTS_TRACKED) return TEXT.ended.transcriptsTracked;
      const code = e.code ?? "UNKNOWN";
      const text = `${TEXT.ended.notStarted} (${errorText({ code, ...(e.detail ? { detail: e.detail } : {}) })})`;
      return RETRYABLE_START_CODES.has(code) ? `${text} — ${TEXT.ended.tryAgain}` : text;
    }
  }
}

/** Start failures with no cause the user can fix in Notey: the next step is another try, then the log. */
const RETRYABLE_START_CODES: ReadonlySet<string> = new Set(["SPAWN_FAILED", "START_FAILED", "PROTOCOL_MISMATCH", "INTERNAL", "UNKNOWN"]);

/** `CODE: detail` of a command error; INTERRUPTED and QUITTING in words. */
export function errorText(err: TranscriptionError): string {
  const head = err.code === "INTERRUPTED" ? TEXT.notice.INTERRUPTED : err.code === "QUITTING" ? TEXT.quitting : err.code;
  return err.detail ? `${head}: ${err.detail}` : head;
}

/** The bar's message when Finish transcription or Discard did not work. */
export function actionErrorText(action: "finish" | "discard", err: TranscriptionError): string {
  if (action === "finish" && err.code === "ALREADY_RUNNING") return TEXT.finishBusy;
  return `${action === "finish" ? TEXT.finishFailed : TEXT.discardFailed} (${errorText(err)})`;
}

// ---------------------------------------------------------------- levels

/** Level events arrive at ≤ 10 Hz; the bar renders at most this often (≈ 6.7 Hz, above the 5 Hz floor). */
export const LEVEL_INTERVAL_MS = 150;

/**
 * Calls `fn` at most once per `ms` with the latest value: the first value at once, later ones at
 * the end of the interval (trailing), so a steady input rate renders at `1000 / ms` Hz and the last
 * value is never lost. `cancel` drops a pending value.
 */
export function throttleLatest<T>(fn: (v: T) => void, ms: number, now: () => number = Date.now): { push(v: T): void; cancel(): void } {
  let last = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let latest: { v: T } | null = null;
  const flush = () => {
    timer = null;
    if (!latest) return;
    const { v } = latest;
    latest = null;
    last = now();
    fn(v);
  };
  return {
    push(v) {
      latest = { v };
      if (timer) return;
      const wait = last + ms - now();
      if (wait <= 0) flush();
      else timer = setTimeout(flush, wait);
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
      latest = null;
    },
  };
}

// ---------------------------------------------------------------- recovery offer (launch, and kept audio ended elsewhere)

/** An entry of the recovery toast: a pending session, and how it ended when that was in this run. */
export interface PendingOffer extends PendingSession {
  /** Ended in this run while its transcript was not open here; absent for sessions found at launch. */
  ended?: KeptOutcome;
}

/** The pending session to offer now: no toast while a session runs or a start is in flight (D18). */
export function recoveryOffer(s: TranscriptionState): PendingOffer | null {
  if (!s.available || s.session || s.answering || (s.starting && !s.starting.failed)) return null;
  return s.pending[0] ?? null;
}

/** ` (12.4 MB)` for kept audio of a known size, else empty. */
export function sizeSuffix(audioBytes?: number): string {
  return audioBytes !== undefined ? ` (${formatBytes(audioBytes)})` : "";
}

/** Title and description of the recovery toast for `p`. */
export function recoveryText(p: PendingOffer): { title: string; description: string } {
  if (p.discardOnly || !p.transcriptPath) {
    return { title: TEXT.discardOnlyTitle, description: `${TEXT.discardOnly}${sizeSuffix(p.audioBytes)}` };
  }
  const name = p.transcriptPath.split("/").pop() ?? p.transcriptPath;
  const left = p.untranscribedSeconds >= 1 ? ` · ${formatDuration(p.untranscribedSeconds)} ${TEXT.recoveryUntranscribed}` : "";
  const title = p.ended === "failed" ? TEXT.ended.failed : p.ended === "interrupted" ? TEXT.ended.interrupted : TEXT.recoveryTitle;
  return { title, description: `${name.replace(/\.md$/, "")}${left}` };
}

/** The discard confirmation's description, with the audio size when known. */
export function discardDescription(audioBytes?: number): string {
  return `${TEXT.confirmDiscard}${sizeSuffix(audioBytes)}`;
}

/** `45 s`, `12 min`, `1 h 5 min`. */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

// ---------------------------------------------------------------- quit (F8)

/** `transcription_confirm_quit` choice. */
export type QuitChoice = "stop_and_finish" | "cancel";

/** Answers `transcription://quit-requested` in this window; see `quitRequestHandler`. */
export interface QuitRequestHandler {
  /** A quit request from the backend. */
  request(): Promise<void>;
  /** `transcription://state` null: the session is over. */
  sessionEnded(): void;
}

/**
 * The handler of `transcription://quit-requested` in this window: asks once (`ask` resolves true
 * for Stop & finish) and sends the answer.
 *
 * - A request while the question is open is ignored — the backend sends it again on a repeated
 *   ⌘Q, which must not open a second dialog.
 * - A failing `ask` counts as Cancel: Notey and the transcription keep running.
 * - The session ending while the question is open dismisses it as Cancel (through `ask`'s
 *   signal). That returns the backend's quit gate to idle, consistent with a session that is gone:
 *   the next ⌘Q quits at once. Answering Stop & finish instead would quit the app although the
 *   user never chose to.
 */
export function quitRequestHandler(ask: (signal: AbortSignal) => Promise<boolean>, answer: (choice: QuitChoice) => Promise<void>): QuitRequestHandler {
  let open: AbortController | null = null;
  return {
    async request() {
      if (open) return;
      const current = new AbortController();
      open = current;
      try {
        const stop = await ask(current.signal).catch(() => false);
        await answer(stop && !current.signal.aborted ? "stop_and_finish" : "cancel").catch((e: unknown) =>
          console.warn("notey: cannot answer the quit question:", e),
        );
      } finally {
        open = null;
      }
    },
    sessionEnded() {
      open?.abort();
    },
  };
}
