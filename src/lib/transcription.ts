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

// ---------------------------------------------------------------- backend contract (SDD Internal API Changes)

export type TranscriptionModel = "cohere-transcribe-2.0" | "cohere-transcribe-2.0-nano";
export type TranscriptionPhase = "starting" | "downloading" | "transcribing" | "finishing";
export type NoticeCode =
  | "MIC_DENIED"
  | "SYSTEM_AUDIO_SILENT"
  | "DOWNLOAD_FAILED"
  | "AUTO_STOPPED"
  | "SLEEP_STOPPED"
  | "ENGINE_FAILED"
  | "INTERRUPTED";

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
  | { kind: "notice"; code: NoticeCode; detail?: string }
  | { kind: "download"; modelId: string; received: number; total: number }
  | { kind: "finished"; sessionId: string; transcriptPath: string; status: "done" | "recovered" }
  | { kind: "error"; code: string; detail?: string; sessionId: string; transcriptPath: string };

export const TRANSCRIPTION_EVENTS = [
  "transcription://state",
  "transcription://level",
  "transcription://notice",
  "transcription://download",
  "transcription://finished",
  "transcription://error",
] as const;

export interface ModelInfo {
  id: string;
  name: string;
  bytes: number;
  downloaded: boolean;
}

/**
 * Model and echo cancellation for the next session. The one place Settings → Transcription
 * (T3.4) replaces; until then the defaults of the SDD Settings entity.
 */
export function transcriptionOptions(): Pick<StartRequest, "model" | "echoCancellation"> {
  return { model: "cohere-transcribe-2.0", echoCancellation: true };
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
const NOTICES: readonly string[] = [
  "MIC_DENIED",
  "SYSTEM_AUDIO_SILENT",
  "DOWNLOAD_FAILED",
  "AUTO_STOPPED",
  "SLEEP_STOPPED",
  "ENGINE_FAILED",
  "INTERRUPTED",
] satisfies NoticeCode[];
const isPhase = (v: unknown): v is TranscriptionPhase => isStr(v) && PHASES.includes(v);
const isNotice = (v: unknown): v is NoticeCode => isStr(v) && NOTICES.includes(v);

/** A running session, `null` for none, `undefined` when the payload is malformed. */
export function parseTranscriptionStatus(v: unknown): TranscriptionStatus | null | undefined {
  if (v === null) return null;
  if (!isRec(v) || !isRec(v.streams)) return undefined;
  const { sessionId, transcriptPath, startedAt, phase, backlogSeconds, streams } = v;
  if (!isStr(sessionId) || !isStr(transcriptPath) || !isStr(startedAt) || !isPhase(phase) || !isNum(backlogSeconds)) return undefined;
  if (typeof streams.me !== "boolean" || typeof streams.them !== "boolean") return undefined;
  return { sessionId, transcriptPath, startedAt, phase, backlogSeconds, streams: { me: streams.me, them: streams.them } };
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
      return isRec(p) && isNotice(p.code) && optStr(p.detail) ? { kind: "notice", code: p.code, ...withDetail(p.detail) } : null;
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

export function parseModels(v: unknown): ModelInfo[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((m: unknown) =>
    isRec(m) && isStr(m.id) && isStr(m.name) && isNum(m.bytes) && typeof m.downloaded === "boolean"
      ? [{ id: m.id, name: m.name, bytes: m.bytes, downloaded: m.downloaded }]
      : [],
  );
}

// ---------------------------------------------------------------- transcript file

/** Folder of a vault that holds transcripts (gitignored and outside the OKF bundle). */
export const TRANSCRIPTS_DIR = "transcripts";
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
export type EndOutcome = "done" | "recovered" | "failed" | "interrupted" | "not-started";

export interface TranscriptionEnded {
  /** Window path of the note whose bar shows it: the transcript, or the source note if the start failed. */
  path: string;
  outcome: EndOutcome;
  code?: string;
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
}

export const EMPTY_TRANSCRIPTION: TranscriptionState = {
  available: false,
  session: null,
  transcriptPath: null,
  source: null,
  download: null,
  ended: null,
};

/** Applies a backend event. `locate` maps an absolute path to this window's path (null outside its vaults). */
export function reduceTranscription(s: TranscriptionState, e: TranscriptionEvent, locate: (absolute: string) => string | null): TranscriptionState {
  switch (e.kind) {
    case "state": {
      if (!e.status) return { ...s, session: null, transcriptPath: null, source: null, download: null };
      const transcriptPath = locate(e.status.transcriptPath);
      const same = s.session?.sessionId === e.status.sessionId;
      return {
        ...s,
        session: e.status,
        transcriptPath,
        source: s.source && s.source.transcript === transcriptPath ? s.source : null,
        download: same && e.status.phase === "downloading" ? s.download : null,
        ended: !same && s.ended && (s.ended.path === transcriptPath || s.ended.path === s.source?.note) ? null : s.ended,
      };
    }
    case "download":
      return s.session ? { ...s, download: { received: e.received, total: e.total } } : s;
    case "finished": {
      const path = locate(e.transcriptPath);
      return path ? { ...s, ended: { path, outcome: e.status } } : s;
    }
    case "error": {
      const path = locate(e.transcriptPath);
      return path ? { ...s, ended: { path, outcome: "failed", code: e.code, ...(e.detail ? { detail: e.detail } : {}) } } : s;
    }
    case "notice":
      // The sidecar died; the state event clearing the session follows. Other notices: T3.3.
      if (e.code === "INTERRUPTED" && s.transcriptPath) {
        return { ...s, ended: { path: s.transcriptPath, outcome: "interrupted", ...(e.detail ? { detail: e.detail } : {}) } };
      }
      return s;
    case "level":
      return s; // levels in the bar: T3.3
  }
}

/** The transcript in a tab cannot be edited while the sidecar writes it (derived, not stored on tabs). */
export function isReadOnly(s: TranscriptionState, path: string | null): boolean {
  return !!path && s.transcriptPath !== null && s.transcriptPath === path;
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
    }
  | { kind: "ended"; outcome: EndOutcome; message: string };

/** What the transcription bar of the note at `path` shows, if anything. */
export function barFor(s: TranscriptionState, path: string): TranscriptionBarView | null {
  if (s.session && s.transcriptPath) {
    const role = path === s.transcriptPath ? "transcript" : s.source && s.source.transcript === s.transcriptPath && s.source.note === path ? "source" : null;
    if (role) {
      const { phase, startedAt } = s.session;
      const d = phase === "downloading" ? s.download : null;
      const progress = d && d.total > 0 ? `${Math.floor((d.received / d.total) * 100)} %` : null;
      return { kind: "running", role, phase, phaseLabel: phaseLabel(phase), progress, startedAt };
    }
  }
  if (s.ended && s.ended.path === path) return { kind: "ended", outcome: s.ended.outcome, message: endedMessage(s.ended) };
  return null;
}

export function phaseLabel(phase: TranscriptionPhase): string {
  switch (phase) {
    case "starting":
      return "Starting transcription…";
    case "downloading":
      return "Downloading model";
    case "transcribing":
      return "Transcribing";
    case "finishing":
      return "Finishing…";
  }
}

export function endedMessage(e: TranscriptionEnded): string {
  switch (e.outcome) {
    case "done":
      return "Transcription finished";
    case "recovered":
      return "Transcription finished (recovered)";
    case "failed":
      return "Transcription ended before it could finish — audio kept";
    case "interrupted":
      return "Transcription was interrupted — audio kept";
    case "not-started":
      return e.code === "MIC_DENIED"
        ? "Transcription could not start: allow Notey under System Settings → Privacy & Security → Microphone"
        : `Transcription could not start (${e.code ?? "unknown error"}${e.detail ? `: ${e.detail}` : ""})`;
  }
}
