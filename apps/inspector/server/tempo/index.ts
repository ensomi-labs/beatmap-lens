import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import {
  computeGridFit,
  DEFAULT_TRIGGER_POLICY,
  EDIT_OP_KINDS,
  type EditOp,
  EnsomiError,
  type GridFitItem,
  type LayerLifecycleState,
  type PatchOffer,
  projectRedLines,
  type Range,
  type RedLineProjection,
  rankInboxSpans,
  type SerializedSessionState,
  SessionController,
  type Span,
  serializeState,
  type TriggerLayer,
  type TriggerPolicy,
  type TriggerPolicyOverride,
} from "ensomi";
import type { Connect, Plugin } from "vite";
import { fullPath, localService, readBody, sendJson } from "../local-service.ts";
import {
  AUDITION_FILTERS,
  type AuditionFilter,
  TempoDaemonClient,
  TempoTimingProvider,
} from "./daemon-client.ts";
import {
  assertValidSongId,
  type ExpectedWorkspaceGuard,
  isSupportedAudioFileName,
  slugifySongStem,
  type TempoSongSummary,
  type TempoWorkspaceManifest,
  TempoWorkspaceStore,
  type TraceAppendOptions,
  type WorkspaceTarget,
} from "./workspace-store.ts";

export const TEMPO_API_PREFIX = "/api/tempo";
export const MAX_AUDITION_SPAN_SEC = 60;
export const MAX_AUDITION_CACHE_ENTRIES = 12;
export const DEFAULT_MAX_ACTIVE_HOSTS = 8;

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const EDIT_OP_SET = new Set<string>(EDIT_OP_KINDS);

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
};

const ENSOMI_ERROR_MESSAGES: Record<string, string> = {
  SESSION_CLOSED: "The song session was closed; reopen the song to continue.",
  ABORTED: "The timing request was cancelled.",
  SUPERSEDED: "The timing request was superseded by a newer action.",
  AUDIO_NOT_BOUND: "Open the song audio before running analysis.",
  INVALID_AUDIO: "Audio metadata is invalid for this recording.",
  INVALID_DURATION: "Track duration must be a valid non-negative duration.",
  INVALID_UNIT: "Value must stay between 0 and 1.",
  INVALID_RANGE: "Selected time range is outside valid section bounds.",
  INVALID_BEAT: "Beat timing must stay within the recording bounds.",
  INVALID_SEGMENT: "Segment boundaries must stay ordered inside the recording.",
  INVALID_SEGMENTS: "Segment boundaries must cover the recording without overlap.",
  INVALID_SEGMENT_EDIT: "Invalid section edit for the current song boundaries.",
  DUPLICATE_SEGMENT_ID: "Section identifier already exists.",
  INVALID_SPAN: "Selected time range is outside valid section bounds.",
  INVALID_SOUND: "Sound marker must stay within the recording bounds.",
  INVALID_UNBEAT: "Unbeat cue must stay within the recording bounds.",
  INVALID_UNBEAT_CUE: "Unbeat cue must stay within the recording bounds.",
  INVALID_SNAP_CANDIDATE: "Acoustic snap candidate is outside valid bounds.",
  INVALID_EDIT: "That edit could not be applied to the current timing state.",
  INVALID_RETRACT: "That undo or redo step is no longer available.",
  INVALID_RETRACTION: "That undo or redo step is no longer available.",
  INVALID_OFFER: "That timing suggestion is no longer applicable.",
  DUPLICATE_OFFER_ID: "Duplicate timing suggestion identifier rejected.",
  MISSING_OFFER: "That timing suggestion is no longer available.",
  OFFER_NOT_FOUND: "That timing suggestion is no longer available.",
  OFFER_NOT_REJECTABLE: "That timing suggestion can no longer be dismissed.",
  PROTECTED_KEEP: "A locked Keep section prevents modifying beats in that span.",
  INVALID_PAYLOAD: "Invalid session event payload.",
  INVALID_EVENT: "Invalid session trace event.",
  NON_MONOTONIC_SEQ: "Out-of-order session event sequence rejected.",
  DUPLICATE_EVENT_ID: "Duplicate session trace event rejected.",
  INVALID_TRACE: "Invalid session trace sequence.",
  INVALID_NDJSON: "Invalid session trace text.",
  CORRUPT_NDJSON: "The saved session trace could not be parsed cleanly.",
  INVALID_POLICY: "Invalid session trigger policy configuration.",
  INVALID_PROVIDER: "Invalid timing provider configuration.",
  INVALID_OPTIONS: "Invalid session configuration options.",
  INVALID_LAYER: "Unknown session trigger layer.",
  INVALID_REQUEST: "Invalid snap query parameters.",
  INVALID_SIGNAL: "Invalid recompute request scope.",
  INVALID_DIVISORS: "Invalid grid subdivision settings.",
  INVALID_TOLERANCE: "Invalid grid tolerance settings.",
  INVALID_METER: "Invalid timing meter settings.",
};

const INTERNAL_TOKEN_RE =
  /\b(?:sk:[A-Za-z0-9_-]+|\d+:(?:edit|draft_loaded|offer_accept|offer_reject|audio_bound|retract|ready)_[A-Za-z0-9_-]+|(?:offer_b|seg|span|beat|snd|sound|unbeat|offer|batch|evt|snap|ub|kb)[_-][A-Za-z0-9_-]+|b[_-][A-Za-z0-9_-]{2,}|(?:audio_bound|draft_loaded|offer_batch|offer_accept|offer_reject|listen_effort|retract|signal|edit|ready)_\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

export function sanitizeTempoErrorMessage(error: unknown): string {
  const maybeErr = error as
    | { name?: unknown; code?: unknown; message?: unknown }
    | null
    | undefined;
  const errCode = typeof maybeErr?.code === "string" ? maybeErr.code : "";
  if (
    error instanceof EnsomiError ||
    maybeErr?.name === "EnsomiError" ||
    (errCode.length > 0 && Object.hasOwn(ENSOMI_ERROR_MESSAGES, errCode))
  ) {
    return (
      ENSOMI_ERROR_MESSAGES[errCode] ??
      "That timing action could not be applied to the current song state."
    );
  }
  const raw =
    error instanceof Error
      ? error.message
      : typeof maybeErr?.message === "string"
        ? maybeErr.message
        : "Request failed.";
  const redacted = raw
    .replace(/"[^"]*"/g, (quoted) => {
      const inner = quoted.slice(1, -1);
      if (INTERNAL_TOKEN_RE.test(inner)) {
        INTERNAL_TOKEN_RE.lastIndex = 0;
        return "this item";
      }
      INTERNAL_TOKEN_RE.lastIndex = 0;
      return quoted;
    })
    .replace(INTERNAL_TOKEN_RE, "item")
    .replace(/\s{2,}/g, " ")
    .trim();
  return redacted || "Tempo request could not be completed.";
}

function sanitizeTempoHttpError(error: unknown): Error {
  if (error instanceof DOMException) {
    return new DOMException(sanitizeTempoErrorMessage(error), error.name);
  }
  const rawErr = error as (Error & { code?: string }) | undefined;
  const cleaned = new Error(sanitizeTempoErrorMessage(error));
  if (rawErr?.name && rawErr.name !== "EnsomiError") {
    cleaned.name = rawErr.name;
  }
  if (typeof rawErr?.code === "string" && (rawErr.code === "ENOENT" || rawErr.code === "ENOTDIR")) {
    (cleaned as Error & { code?: string }).code = rawErr.code;
  }
  return cleaned;
}

export interface TempoServiceOptions {
  /** Initial folder workspace to open automatically (`TEMPO_WORKSPACE_DIR`). */
  workspaceDir?: string;
  /** Optional custom state directory (`TEMPO_STATE_DIR`), defaulting to `<workspaceDir>/.ensomi-tempo/`. */
  stateDir?: string;
  /** Fallback workspace folder created automatically if user uploads/imports before opening a folder. */
  defaultImportWorkspaceDir?: string;
  /** Custom allowed bind host when CLI server runs with `--host`. */
  allowedHost?: string;
  /** Explicit opt-in required to accept non-loopback read connections (`--allow-remote`). */
  allowRemote?: boolean;
  /** Explicit opt-in required to accept non-loopback mutation requests (`POST`/`PUT`/`DELETE`). */
  allowRemoteMutations?: boolean;
  /** Optional `TriggerPolicy` overrides for `SessionController` instances. */
  triggerPolicy?: TriggerPolicyOverride;
  /** Environment overrides forwarded to `TempoDaemonClient`. */
  env?: NodeJS.ProcessEnv;
  maxCachedTracks?: number;
  /** Maximum retained `SongSessionHost` instances in memory before evicting oldest idle host. */
  maxActiveHosts?: number;
}

export interface TempoWorkspaceResponse extends TempoWorkspaceManifest {
  triggerPolicy: TriggerPolicy;
}

export interface TempoSongSessionPayload {
  song: TempoSongSummary;
  songSummary: TempoSongSummary;
  state: SerializedSessionState;
  gridFit: GridFitItem[];
  inboxSpans: Span[];
  redLineProjection: RedLineProjection;
  layerStates: Record<TriggerLayer, LayerLifecycleState>;
  holdingOffers: boolean;
  heldOffers: PatchOffer[];
  canUndo: boolean;
  canRedo: boolean;
}

interface AuditionRenderMeta {
  startSample: number;
  endSample: number;
  sampleRate: number;
}

export class SongSessionHost {
  readonly songId: string;
  readonly stateDir: string;
  readonly boundStateDir: string;
  readonly boundWorkspaceDir: string;
  readonly tracePath: string;
  readonly boundFingerprint: string;
  readonly boundAudioSha256: string;
  readonly traceEpoch: number;
  readonly boundTraceEpoch: number;
  readonly controller: SessionController;
  disposed = false;
  healedOnDisk: boolean;
  openingCount = 0;
  private persistedCount: number;
  private flushChain: Promise<void> = Promise.resolve();
  private readonly traceWriter: TempoWorkspaceStore["traceWriter"];
  private readonly store: TempoWorkspaceStore | undefined;

  constructor(options: {
    songId: string;
    stateDir?: string;
    boundStateDir?: string;
    boundWorkspaceDir?: string;
    tracePath: string;
    boundFingerprint?: string;
    boundAudioSha256?: string;
    traceEpoch?: number;
    boundTraceEpoch?: number;
    healedOnDisk?: boolean;
    store?: TempoWorkspaceStore;
    controller: SessionController;
    persistedCount: number;
    traceWriter: TempoWorkspaceStore["traceWriter"];
  }) {
    const resolvedStateDir = options.boundStateDir ?? options.stateDir ?? "";
    const resolvedSha = options.boundAudioSha256 ?? options.boundFingerprint ?? "";
    const resolvedEpoch = options.boundTraceEpoch ?? options.traceEpoch ?? 0;
    this.songId = options.songId;
    this.stateDir = resolvedStateDir;
    this.boundStateDir = resolvedStateDir;
    this.boundWorkspaceDir = options.boundWorkspaceDir ?? "";
    this.tracePath = options.tracePath;
    this.boundFingerprint = resolvedSha;
    this.boundAudioSha256 = resolvedSha;
    this.traceEpoch = resolvedEpoch;
    this.boundTraceEpoch = resolvedEpoch;
    this.healedOnDisk = options.healedOnDisk ?? true;
    this.store = options.store;
    this.controller = options.controller;
    this.persistedCount = options.persistedCount;
    this.traceWriter = options.traceWriter;
  }

  dispose(): void {
    this.disposed = true;
    this.controller.close();
  }

  isCurrent(): boolean {
    if (this.disposed || this.controller.isClosed()) return false;
    if (!this.store) return true;
    if (this.store.currentStateDir !== this.boundStateDir) return false;
    if (this.store.traceEpochFor(this.songId) !== this.boundTraceEpoch) {
      return false;
    }
    try {
      const liveSong = this.store.getSong(this.songId);
      if (liveSong.pendingTraceRotation && this.healedOnDisk) return false;
      if (this.boundAudioSha256.length > 0 && liveSong.audioSha256 !== this.boundAudioSha256) {
        return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  assertValidBeforeWrite(): void {
    if (this.disposed || this.controller.isClosed()) {
      throw makeWorkspaceConflictError("Song session was closed before trace write.");
    }
    if (!this.store) return;
    if (
      this.store.currentStateDir !== this.boundStateDir ||
      this.store.traceEpochFor(this.songId) !== this.boundTraceEpoch
    ) {
      throw makeWorkspaceConflictError("Song audio or active workspace changed — reopen song.");
    }
    let liveSong: TempoSongSummary;
    try {
      liveSong = this.store.getSong(this.songId);
    } catch {
      throw makeWorkspaceConflictError("Song audio or active workspace changed — reopen song.");
    }
    if (
      liveSong.pendingTraceRotation ||
      (this.boundAudioSha256.length > 0 && liveSong.audioSha256 !== this.boundAudioSha256)
    ) {
      throw makeWorkspaceConflictError("Song audio or active workspace changed — reopen song.");
    }
  }

  /**
   * Serializes `.jsonl` persistence across concurrent edits via `this.flushChain`.
   * Advances `this.persistedCount` ONLY after `traceWriter.append` resolves, keeping
   * `this.flushChain` alive on failure so subsequent flushes retry the full unsaved suffix.
   * Validates `assertValid` inside `TraceWriter`'s per-file mutex immediately before `appendFile`!
   */
  flushTrace(): Promise<void> {
    if (!this.isCurrent()) {
      return Promise.resolve();
    }
    const task = this.flushChain.then(async () => {
      const allEvents = this.controller.getState().events;
      if (allEvents.length <= this.persistedCount) return;
      const delta = allEvents.slice(this.persistedCount);
      if (delta.length === 0) return;
      this.assertValidBeforeWrite();
      const appendOptions: TraceAppendOptions = {
        ...(this.boundStateDir.length > 0 ? { expectedStateDir: this.boundStateDir } : {}),
        assertValid: () => this.assertValidBeforeWrite(),
      };
      await this.traceWriter.append(this.tracePath, delta, appendOptions);
      this.persistedCount = allEvents.length;
      this.healedOnDisk = true;
    });
    this.flushChain = task.catch(() => {});
    return task;
  }

  isIdle(): boolean {
    if (this.openingCount > 0) return false;
    const ls = this.layerStates();
    return !ls.song_open.inFlight && !ls.micro_assist.inFlight && !ls.heavy_recompute.inFlight;
  }

  layerStates(): Record<TriggerLayer, LayerLifecycleState> {
    return {
      song_open: this.controller.getLayerState("song_open"),
      micro_assist: this.controller.getLayerState("micro_assist"),
      heavy_recompute: this.controller.getLayerState("heavy_recompute"),
    };
  }
}

function disconnectSignal(
  request: IncomingMessage,
  response: ServerResponse,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onDisconnect = () => {
    if (!response.writableFinished) {
      controller.abort();
    }
  };
  if (request.destroyed) {
    controller.abort();
  }
  request.on("aborted", onDisconnect);
  response.on("close", onDisconnect);
  return {
    signal: controller.signal,
    cleanup: () => {
      request.off("aborted", onDisconnect);
      response.off("close", onDisconnect);
    },
  };
}

export function assertTempoLocalRequest(
  request: IncomingMessage,
  url: URL,
  options: {
    allowedHost?: string;
    allowRemote?: boolean;
    allowRemoteMutations?: boolean;
  } = {},
  requireLocalHeader = false,
): void {
  const method = (request.method ?? "GET").toUpperCase();
  const isReadMethod = method === "GET" || method === "HEAD";
  const isMutation = !isReadMethod || requireLocalHeader;
  const remote = request.socket.remoteAddress ?? "";
  let socketAllowed = LOOPBACK_ADDRESSES.has(remote);
  let hostAllowed =
    LOOPBACK_HOSTNAMES.has(url.hostname) ||
    (Boolean(options.allowedHost) &&
      options.allowedHost !== "0.0.0.0" &&
      options.allowedHost !== "::" &&
      url.hostname === options.allowedHost);

  if (options.allowRemote && (!isMutation || options.allowRemoteMutations)) {
    if (!options.allowedHost || options.allowedHost === "0.0.0.0" || options.allowedHost === "::") {
      socketAllowed = true;
      hostAllowed = true;
    } else {
      socketAllowed =
        socketAllowed ||
        remote === options.allowedHost ||
        remote === `::ffff:${options.allowedHost}`;
      hostAllowed = hostAllowed || url.hostname === options.allowedHost;
    }
  } else if (options.allowRemote && isMutation && socketAllowed) {
    // Loopback caller against a wildcard-bound local server is still allowed when Origin/headers pass.
    hostAllowed = true;
  }

  const fetchSite = request.headers["sec-fetch-site"];
  if (
    !socketAllowed ||
    !hostAllowed ||
    (request.headers.origin && request.headers.origin !== url.origin) ||
    fetchSite === "cross-site" ||
    fetchSite === "same-site"
  ) {
    throw new DOMException(
      "Inspector's Tempo service accepts only same-origin local requests.",
      "NotAllowedError",
    );
  }

  if (isMutation) {
    const contentType = (request.headers["content-type"] ?? "").toLowerCase();
    const isSimpleFormPost =
      contentType.startsWith("application/x-www-form-urlencoded") ||
      contentType.startsWith("text/plain");
    if (isSimpleFormPost || request.headers["x-beatmap-lens-local"] !== "1") {
      throw new DOMException(
        "Tempo mutations require same-origin local confirmation header.",
        "NotAllowedError",
      );
    }
  }
}

function parseHttpByteRange(
  rangeHeader: string,
  totalSize: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (!rangeHeader.startsWith("bytes=")) return null;
  const spec = rangeHeader.slice("bytes=".length).split(",")[0]?.trim() ?? "";
  const dashIdx = spec.indexOf("-");
  if (dashIdx < 0 || totalSize <= 0) return "unsatisfiable";

  const startPart = spec.slice(0, dashIdx).trim();
  const endPart = spec.slice(dashIdx + 1).trim();

  if (startPart === "") {
    const suffixLen = Number(endPart);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return "unsatisfiable";
    const start = Math.max(0, totalSize - suffixLen);
    return { start, end: totalSize - 1 };
  }

  const start = Number(startPart);
  const end = endPart === "" ? totalSize - 1 : Number(endPart);
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return "unsatisfiable";
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

async function streamFileWithRange(
  request: IncomingMessage,
  response: ServerResponse,
  filePath: string,
  contentType: string,
  extraHeaders?: Record<string, string>,
): Promise<void> {
  const info = await stat(filePath);
  if (!info.isFile()) {
    const err = new Error("Audio file not found.");
    err.name = "NotFoundError";
    throw err;
  }
  const totalSize = info.size;
  response.setHeader("Accept-Ranges", "bytes");
  response.setHeader("Content-Type", contentType);
  if (extraHeaders) {
    for (const [key, val] of Object.entries(extraHeaders)) {
      response.setHeader(key, val);
    }
  }

  const rangeHeader = request.headers.range;
  if (typeof rangeHeader === "string" && rangeHeader.length > 0) {
    const parsed = parseHttpByteRange(rangeHeader, totalSize);
    if (parsed === "unsatisfiable") {
      response.statusCode = 416;
      response.setHeader("Content-Range", `bytes */${totalSize}`);
      response.end();
      return;
    }
    if (parsed !== null) {
      const chunkLen = parsed.end - parsed.start + 1;
      response.statusCode = 206;
      response.setHeader("Content-Range", `bytes ${parsed.start}-${parsed.end}/${totalSize}`);
      response.setHeader("Content-Length", String(chunkLen));
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      const { signal, cleanup } = disconnectSignal(request, response);
      try {
        await pipeline(
          createReadStream(filePath, { start: parsed.start, end: parsed.end }),
          response,
          { signal },
        );
      } catch (error) {
        if (!signal.aborted && !response.destroyed) throw error;
      } finally {
        cleanup();
      }
      return;
    }
  }

  response.statusCode = 200;
  response.setHeader("Content-Length", String(totalSize));
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  const { signal, cleanup } = disconnectSignal(request, response);
  try {
    await pipeline(createReadStream(filePath), response, { signal });
  } catch (error) {
    if (!signal.aborted && !response.destroyed) throw error;
  } finally {
    cleanup();
  }
}

function sendBufferWithRange(
  request: IncomingMessage,
  response: ServerResponse,
  buffer: Buffer,
  contentType: string,
  extraHeaders?: Record<string, string>,
): void {
  const totalSize = buffer.byteLength;
  response.setHeader("Accept-Ranges", "bytes");
  response.setHeader("Content-Type", contentType);
  if (extraHeaders) {
    for (const [key, val] of Object.entries(extraHeaders)) {
      response.setHeader(key, val);
    }
  }

  const rangeHeader = request.headers.range;
  if (typeof rangeHeader === "string" && rangeHeader.length > 0) {
    const parsed = parseHttpByteRange(rangeHeader, totalSize);
    if (parsed === "unsatisfiable") {
      response.statusCode = 416;
      response.setHeader("Content-Range", `bytes */${totalSize}`);
      response.end();
      return;
    }
    if (parsed !== null) {
      const chunkLen = parsed.end - parsed.start + 1;
      response.statusCode = 206;
      response.setHeader("Content-Range", `bytes ${parsed.start}-${parsed.end}/${totalSize}`);
      response.setHeader("Content-Length", String(chunkLen));
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      response.end(buffer.subarray(parsed.start, parsed.end + 1));
      return;
    }
  }

  response.statusCode = 200;
  response.setHeader("Content-Length", String(totalSize));
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  response.end(buffer);
}

function parseFiniteNumber(value: unknown, label: string): number {
  const num = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof num !== "number" || !Number.isFinite(num)) {
    throw new Error(`${label} must be a finite number.`);
  }
  return num;
}

function validateAuditionFilter(value: unknown): AuditionFilter {
  const f = value === undefined || value === null || value === "" ? "mix" : String(value);
  if (!(AUDITION_FILTERS as readonly string[]).includes(f)) {
    throw new Error(`Invalid filter "${f}". Expected one of: ${AUDITION_FILTERS.join(", ")}.`);
  }
  return f as AuditionFilter;
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readBody(request)).toString("utf8").trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object request body.");
  }
  return parsed as Record<string, unknown>;
}

export interface TempoService {
  readonly daemon: TempoDaemonClient;
  readonly store: TempoWorkspaceStore;
  readonly activeHostCount: number;
  ensureInitialWorkspace(options?: { persist?: boolean }): Promise<TempoWorkspaceManifest | null>;
  openWorkspace(
    dir: string,
    stateDir?: string,
    options?: { persist?: boolean },
  ): Promise<TempoWorkspaceResponse>;
  handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void>;
  close(): Promise<void>;
}

interface CapturedWorkspaceGuard {
  expectedHeaderDir: string | null;
  targetWorkspaceDir: string | null;
  targetStateDir: string | null;
}

function makeWorkspaceConflictError(
  message = "Active workspace changed in another tab — reopen workspace.",
): Error {
  const err = new Error(message);
  err.name = "ConflictError";
  return err;
}

export function createTempoService(options: TempoServiceOptions = {}): TempoService {
  const env = options.env ?? process.env;
  const maxActiveHosts = Math.max(1, options.maxActiveHosts ?? DEFAULT_MAX_ACTIVE_HOSTS);
  const store = new TempoWorkspaceStore();
  const daemon = new TempoDaemonClient({
    env,
    ...(options.maxCachedTracks !== undefined ? { maxCachedTracks: options.maxCachedTracks } : {}),
  });

  const provider = new TempoTimingProvider({
    daemon,
    resolveAudioPath: (songId) => store.getSong(songId).audioPath,
    resolveAudioSha256: (songId) => store.getSong(songId).audioSha256 || undefined,
    initialKind: env.TEMPO_ANALYZER_BACKEND === "dsp" ? "rule" : "model",
  });

  interface CachedAuditionEntry extends AuditionRenderMeta {
    wavBytes: Buffer;
  }

  const hosts = new Map<string, SongSessionHost>();
  const hostInitLocks = new Map<string, Promise<SongSessionHost>>();
  const auditionCache = new Map<string, CachedAuditionEntry>();

  store.setOnTraceRotated((stateDir, songId) => {
    const key = `${stateDir}::${songId}`;
    const existing = hosts.get(key);
    if (existing) {
      hosts.delete(key);
      existing.dispose();
    }
  });

  const configuredDir = options.workspaceDir ?? env.TEMPO_WORKSPACE_DIR;
  const configuredStateDir = options.stateDir ?? env.TEMPO_STATE_DIR;
  const defaultImportDir =
    options.defaultImportWorkspaceDir ?? join(repoRoot, ".local", "tempo-workspace");

  let initPromise: Promise<TempoWorkspaceManifest | null> | null = null;

  function effectiveTriggerPolicy(): TriggerPolicy {
    const sample = hosts.values().next().value as SongSessionHost | undefined;
    if (sample) return sample.controller.getTriggerPolicy();
    return {
      song_open: { ...DEFAULT_TRIGGER_POLICY.song_open, ...options.triggerPolicy?.song_open },
      micro_assist: {
        ...DEFAULT_TRIGGER_POLICY.micro_assist,
        ...options.triggerPolicy?.micro_assist,
      },
      heavy_recompute: {
        ...DEFAULT_TRIGGER_POLICY.heavy_recompute,
        ...options.triggerPolicy?.heavy_recompute,
      },
    };
  }

  async function flushHostsForCurrentStateDir(): Promise<void> {
    const curStateDir = store.currentStateDir;
    if (!curStateDir) return;
    const toFlush: SongSessionHost[] = [];
    for (const [key, host] of hosts) {
      if (key.startsWith(`${curStateDir}::`) && host.isCurrent()) {
        toFlush.push(host);
      }
    }
    for (const host of toFlush) {
      await host.flushTrace().catch(() => {});
    }
  }

  async function closeHostsForOtherStateDir(nextStateDir: string | null): Promise<void> {
    const toClose: Array<[string, SongSessionHost]> = [];
    for (const [key, host] of hosts) {
      if (!nextStateDir || !key.startsWith(`${nextStateDir}::`)) {
        toClose.push([key, host]);
      }
    }
    for (const [key, host] of toClose) {
      hosts.delete(key);
      host.dispose();
    }
  }

  async function evictHostForSong(stateDir: string | null, songId: string): Promise<void> {
    if (!stateDir) return;
    const key = `${stateDir}::${songId}`;
    const existing = hosts.get(key);
    if (!existing) return;
    hosts.delete(key);
    existing.dispose();
  }

  async function evictIdleHostsIfNeeded(protectKey?: string, allowDiskFlush = true): Promise<void> {
    for (const [key, host] of hosts) {
      if (hosts.size <= maxActiveHosts) break;
      if (key === protectKey || !host.isIdle()) continue;
      if (allowDiskFlush && store.isPersistedToDisk && host.isCurrent()) {
        await host.flushTrace().catch((err) => {
          if ((err as { name?: string } | null)?.name !== "ConflictError") {
            throw err;
          }
        });
      }
      if (
        hosts.size > maxActiveHosts &&
        hosts.get(key) === host &&
        key !== protectKey &&
        host.isIdle()
      ) {
        hosts.delete(key);
        host.dispose();
      }
    }
  }

  async function openWorkspaceInternal(
    dir: string,
    stateDir?: string,
    createIfMissing = false,
    openOptions?: { persist?: boolean },
  ): Promise<TempoWorkspaceManifest> {
    const persist = openOptions?.persist !== false;
    if (persist && store.isOpen && store.isPersistedToDisk) {
      await flushHostsForCurrentStateDir();
    }
    const manifest = await store.openWorkspace(dir, {
      ...(stateDir ? { stateDir } : {}),
      createIfMissing,
      persist,
    });
    await closeHostsForOtherStateDir(store.currentStateDir);
    return manifest;
  }

  async function ensureInitialWorkspace(ensureOptions?: {
    persist?: boolean;
  }): Promise<TempoWorkspaceManifest | null> {
    const persist = ensureOptions?.persist !== false;
    if (store.isOpen) {
      if (persist && !store.isPersistedToDisk) {
        return await store.persistCurrentWorkspace();
      }
      return store.getSnapshot();
    }
    if (!configuredDir) {
      return null;
    }
    if (!initPromise) {
      initPromise = openWorkspaceInternal(configuredDir, configuredStateDir, false, {
        persist,
      }).catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    const opened = await initPromise;
    if (persist && store.isOpen && !store.isPersistedToDisk) {
      return await store.persistCurrentWorkspace();
    }
    return opened;
  }

  async function ensureWorkspaceForImport(
    explicitDir?: string,
    explicitStateDir?: string,
  ): Promise<{ manifest: TempoWorkspaceManifest; target: WorkspaceTarget }> {
    if (explicitDir) {
      const expanded = fullPath(explicitDir);
      const canonicalExplicit = await realpath(expanded).catch(() => expanded);
      if (store.isOpen && store.currentWorkspaceDir === canonicalExplicit && !explicitStateDir) {
        store.recordWorkspaceAlias(expanded);
        if (!store.isPersistedToDisk) {
          await store.persistCurrentWorkspace();
        }
        return {
          manifest: store.getSnapshot() as TempoWorkspaceManifest,
          target: store.captureTarget(),
        };
      }
      const nextStateDir =
        explicitStateDir ??
        (store.currentWorkspaceDir === canonicalExplicit
          ? (store.currentStateDir ?? configuredStateDir)
          : configuredStateDir);
      const manifest = await openWorkspaceInternal(explicitDir, nextStateDir);
      return { manifest, target: store.captureTarget() };
    }
    const current = await ensureInitialWorkspace();
    if (current) {
      return { manifest: current, target: store.captureTarget() };
    }
    const manifest = await openWorkspaceInternal(
      defaultImportDir,
      explicitStateDir ?? configuredStateDir,
      true,
    );
    return { manifest, target: store.captureTarget() };
  }

  function formatWorkspaceResponse(
    manifest: TempoWorkspaceManifest | null,
  ): TempoWorkspaceResponse {
    const triggerPolicy = effectiveTriggerPolicy();
    if (!manifest) {
      return {
        schemaVersion: 1,
        workspaceDir: "",
        activeSongId: null,
        songs: [],
        triggerPolicy,
      };
    }
    return {
      ...manifest,
      triggerPolicy,
    };
  }

  function parseExpectedWorkspaceHeader(
    request: IncomingMessage,
  ): { raw: string; expanded: string } | null {
    const rawExpected = request.headers["x-tempo-workspace-dir"];
    if (typeof rawExpected !== "string" || !rawExpected.trim()) {
      return null;
    }
    let decoded = rawExpected.trim();
    try {
      decoded = decodeURIComponent(decoded).trim();
    } catch {
      // Keep raw string if not URI-encoded.
    }
    if (!decoded) return null;

    let expanded = decoded;
    try {
      expanded = fullPath(decoded);
    } catch {
      // Keep decoded string so non-absolute header values trigger 409 workspace conflict.
    }
    return { raw: decoded, expanded };
  }

  function matchesExpectedWorkspaceHeader(expected: { raw: string; expanded: string }): boolean {
    return store.matchesWorkspaceDir(expected.expanded) || store.matchesWorkspaceDir(expected.raw);
  }

  async function captureAndVerifyRequestWorkspace(
    request: IncomingMessage,
    captureOptions?: { persist?: boolean },
  ): Promise<CapturedWorkspaceGuard> {
    const parsedHeader = parseExpectedWorkspaceHeader(request);
    await ensureInitialWorkspace({ persist: captureOptions?.persist ?? false });

    if (parsedHeader && !matchesExpectedWorkspaceHeader(parsedHeader)) {
      throw makeWorkspaceConflictError();
    }

    return {
      expectedHeaderDir: store.currentWorkspaceDir ?? parsedHeader?.expanded ?? null,
      targetWorkspaceDir: store.currentWorkspaceDir,
      targetStateDir: store.currentStateDir,
    };
  }

  function reassertRequestWorkspace(guard: CapturedWorkspaceGuard | undefined): void {
    if (!guard) return;
    if (guard.expectedHeaderDir) {
      if (!store.isOpen || store.currentWorkspaceDir !== guard.expectedHeaderDir) {
        throw makeWorkspaceConflictError();
      }
    }
    if (guard.targetWorkspaceDir !== null || guard.targetStateDir !== null) {
      if (
        !store.isOpen ||
        store.currentWorkspaceDir !== guard.targetWorkspaceDir ||
        store.currentStateDir !== guard.targetStateDir
      ) {
        throw makeWorkspaceConflictError();
      }
    }
  }

  function assertHostMatchesLiveWorkspace(
    host: SongSessionHost,
    guard?: CapturedWorkspaceGuard,
    conflictMessage?: string,
  ): void {
    reassertRequestWorkspace(guard);
    if (!host.isCurrent()) {
      throw makeWorkspaceConflictError(
        conflictMessage ?? "Song audio or active workspace changed — reopen song.",
      );
    }
  }

  async function getOrLoadHost(
    songId: string,
    loadOptions?:
      | AbortSignal
      | {
          signal?: AbortSignal | undefined;
          expectedStateDir?: string | null | undefined;
          expectedWorkspaceDir?: string | null | undefined;
          healOnDisk?: boolean | undefined;
          persistWorkspace?: boolean | undefined;
        },
  ): Promise<SongSessionHost> {
    const opts =
      loadOptions && "aborted" in loadOptions ? { signal: loadOptions } : (loadOptions ?? {});
    const signal = opts.signal;
    const healOnDisk = opts.healOnDisk ?? true;
    const persistWorkspace = opts.persistWorkspace ?? true;
    const guard: CapturedWorkspaceGuard | undefined =
      opts.expectedStateDir || opts.expectedWorkspaceDir
        ? {
            expectedHeaderDir: opts.expectedWorkspaceDir ?? null,
            targetWorkspaceDir: opts.expectedWorkspaceDir ?? store.currentWorkspaceDir,
            targetStateDir: opts.expectedStateDir ?? store.currentStateDir,
          }
        : undefined;

    assertValidSongId(songId);
    signal?.throwIfAborted?.();
    reassertRequestWorkspace(guard);
    await ensureInitialWorkspace({ persist: persistWorkspace });
    signal?.throwIfAborted?.();
    reassertRequestWorkspace(guard);

    const stateDir = store.currentStateDir;
    const workspaceDir = store.currentWorkspaceDir;
    if (!stateDir || !workspaceDir) {
      throw new Error("Open a Tempo workspace folder first.");
    }
    if (opts.expectedStateDir && stateDir !== opts.expectedStateDir) {
      throw makeWorkspaceConflictError();
    }
    if (opts.expectedWorkspaceDir && workspaceDir !== opts.expectedWorkspaceDir) {
      throw makeWorkspaceConflictError();
    }

    const activeGuard: CapturedWorkspaceGuard = guard ?? {
      expectedHeaderDir: null,
      targetWorkspaceDir: workspaceDir,
      targetStateDir: stateDir,
    };

    const song = store.getSong(songId);
    if (song.pendingTraceRotation) {
      const tempController = new SessionController({
        provider,
        ...(options.triggerPolicy ? { triggerPolicy: options.triggerPolicy } : {}),
      });
      return new SongSessionHost({
        songId,
        boundStateDir: stateDir,
        boundWorkspaceDir: workspaceDir,
        tracePath: await store.resolveContainedStatePath("traces", `${songId}.jsonl`),
        boundAudioSha256: song.audioSha256,
        boundTraceEpoch: store.traceEpochFor(songId, stateDir),
        healedOnDisk: false,
        store,
        controller: tempController,
        persistedCount: 0,
        traceWriter: store.traceWriter,
      });
    }

    const expectedEpoch = store.traceEpochFor(songId, stateDir);
    const key = `${stateDir}::${songId}`;
    const existing = hosts.get(key);
    if (existing) {
      const fingerprintChanged =
        existing.boundAudioSha256.length > 0 && existing.boundAudioSha256 !== song.audioSha256;
      const epochChanged = existing.boundTraceEpoch !== expectedEpoch;
      if (
        existing.disposed ||
        existing.controller.isClosed() ||
        fingerprintChanged ||
        epochChanged
      ) {
        hosts.delete(key);
        existing.dispose();
      } else {
        if (healOnDisk && !existing.healedOnDisk) {
          await store.traceWriter.read(existing.tracePath, {
            expectedStateDir: stateDir,
            healOnDisk: true,
          });
          reassertRequestWorkspace(activeGuard);
          existing.healedOnDisk = true;
        }
        hosts.delete(key);
        hosts.set(key, existing);
        return existing;
      }
    }

    const inflight = hostInitLocks.get(key);
    if (inflight) {
      const resolvedHost = await inflight;
      signal?.throwIfAborted?.();
      reassertRequestWorkspace(activeGuard);
      if (resolvedHost.isCurrent()) {
        if (healOnDisk && !resolvedHost.healedOnDisk) {
          await store.traceWriter.read(resolvedHost.tracePath, {
            expectedStateDir: stateDir,
            healOnDisk: true,
          });
          reassertRequestWorkspace(activeGuard);
          resolvedHost.healedOnDisk = true;
        }
        return resolvedHost;
      }
      hosts.delete(key);
      resolvedHost.dispose();
    }

    const loader = (async () => {
      try {
        reassertRequestWorkspace(activeGuard);
        const liveSong = store.getSong(songId);
        const liveEpoch = store.traceEpochFor(songId, stateDir);
        const tracePath = await store.resolveContainedStatePath("traces", `${songId}.jsonl`);
        const initialEvents = liveSong.pendingTraceRotation
          ? []
          : await store.traceWriter.read(tracePath, {
              expectedStateDir: stateDir,
              healOnDisk,
            });
        reassertRequestWorkspace(activeGuard);
        const refreshedSong = store.getSong(songId);
        if (
          store.traceEpochFor(songId, stateDir) !== liveEpoch ||
          refreshedSong.audioSha256 !== liveSong.audioSha256
        ) {
          throw makeWorkspaceConflictError("Song audio or workspace changed while loading trace.");
        }
        const controller = new SessionController({
          provider,
          ...(options.triggerPolicy ? { triggerPolicy: options.triggerPolicy } : {}),
          ...(initialEvents.length > 0 ? { initialEvents } : {}),
        });
        const host = new SongSessionHost({
          songId,
          boundStateDir: stateDir,
          boundWorkspaceDir: workspaceDir,
          tracePath,
          boundAudioSha256: liveSong.audioSha256,
          boundTraceEpoch: liveEpoch,
          healedOnDisk: healOnDisk,
          store,
          controller,
          persistedCount: initialEvents.length,
          traceWriter: store.traceWriter,
        });
        if (!refreshedSong.pendingTraceRotation) {
          hosts.set(key, host);
          await evictIdleHostsIfNeeded(key, persistWorkspace);
        }
        return host;
      } finally {
        hostInitLocks.delete(key);
      }
    })();

    hostInitLocks.set(key, loader);
    const created = await loader;
    signal?.throwIfAborted?.();
    assertHostMatchesLiveWorkspace(created, activeGuard);
    return created;
  }

  async function buildSongSessionPayload(
    host: SongSessionHost,
    payloadOptions?: { persist?: boolean } & ExpectedWorkspaceGuard,
  ): Promise<TempoSongSessionPayload> {
    const liveState = host.controller.getState();
    const serialized = serializeState(liveState);
    const gridFit = computeGridFit(liveState.sounds, liveState.beats, liveState.segments);
    const inboxSpans = rankInboxSpans(liveState);
    const redLineProjection = projectRedLines(liveState.beats, liveState.segments, {
      spans: liveState.spans,
    });
    const persist = payloadOptions?.persist !== false;
    const expectedStateDir =
      payloadOptions?.expectedStateDir ?? (host.boundStateDir || store.currentStateDir);
    const expectedWorkspaceDir =
      payloadOptions?.expectedWorkspaceDir ?? (host.boundWorkspaceDir || store.currentWorkspaceDir);
    const songSummary = persist
      ? await store.updateSongFromState(host.songId, liveState, inboxSpans, {
          expectedStateDir,
          expectedWorkspaceDir,
        })
      : store.projectSongSummary(host.songId, liveState, inboxSpans);
    return {
      song: songSummary,
      songSummary,
      state: serialized,
      gridFit,
      inboxSpans,
      redLineProjection,
      layerStates: host.layerStates(),
      holdingOffers: host.controller.isHoldingOffers(),
      heldOffers: host.controller.getHeldOffers(),
      canUndo: host.controller.canUndo(),
      canRedo: host.controller.canRedo(),
    };
  }

  async function openSongSession(
    songId: string,
    signal?: AbortSignal,
    guard?: CapturedWorkspaceGuard,
  ): Promise<TempoSongSessionPayload> {
    assertValidSongId(songId);
    signal?.throwIfAborted?.();
    reassertRequestWorkspace(guard);
    await ensureInitialWorkspace({ persist: true });
    signal?.throwIfAborted?.();

    const effectiveGuard: CapturedWorkspaceGuard = {
      expectedHeaderDir: guard?.expectedHeaderDir ?? null,
      targetWorkspaceDir: guard?.targetWorkspaceDir ?? store.currentWorkspaceDir,
      targetStateDir: guard?.targetStateDir ?? store.currentStateDir,
    };
    reassertRequestWorkspace(effectiveGuard);

    const freshness = await store.verifySongAudioFreshness(songId);
    reassertRequestWorkspace(effectiveGuard);
    if (freshness.rotated) {
      await evictHostForSong(store.currentStateDir, songId);
    }
    signal?.throwIfAborted?.();

    const song = await store.setActiveSong(songId);
    signal?.throwIfAborted?.();
    reassertRequestWorkspace(effectiveGuard);

    const host = await getOrLoadHost(songId, {
      signal,
      expectedStateDir: effectiveGuard.targetStateDir,
      expectedWorkspaceDir: effectiveGuard.targetWorkspaceDir,
      healOnDisk: true,
      persistWorkspace: true,
    });

    const hasDraftLoaded = (st: ReturnType<SessionController["getState"]>) =>
      st.events.some((ev) => !st.retractedEventIds.has(ev.id) && ev.type === "draft_loaded");
    const hasUserMutations = (st: ReturnType<SessionController["getState"]>) =>
      st.events.some(
        (ev) =>
          !st.retractedEventIds.has(ev.id) && (ev.type === "edit" || ev.type === "offer_accept"),
      );

    host.openingCount += 1;
    try {
      const stateBefore = host.controller.getState();
      const seqBeforePrepare = stateBefore.lastSeq;

      if (!stateBefore.audio) {
        const prepared = await daemon.prepare(
          song.audioPath,
          signal,
          song.audioSha256 ? { audioSha256: song.audioSha256 } : undefined,
        );
        signal?.throwIfAborted?.();
        assertHostMatchesLiveWorkspace(
          host,
          effectiveGuard,
          "Song audio or workspace changed during preparation — reopen song.",
        );
        const stateAfterPrepare = host.controller.getState();
        const audioDescriptor = {
          songId,
          durationSec: prepared.durationSec,
          sampleRate: prepared.sampleRate,
          clock: "source-audio-sec",
          decoder: "ffmpeg-f32le",
        };
        if (
          stateAfterPrepare.lastSeq > seqBeforePrepare ||
          hasUserMutations(stateAfterPrepare) ||
          hasDraftLoaded(stateAfterPrepare)
        ) {
          if (!stateAfterPrepare.audio) {
            await host.controller.bindAudio(audioDescriptor, signal);
          }
          assertHostMatchesLiveWorkspace(
            host,
            effectiveGuard,
            "Song audio or workspace changed during open — reopen song.",
          );
          await host.flushTrace();
        } else {
          await host.controller.openSong(audioDescriptor, signal);
          assertHostMatchesLiveWorkspace(
            host,
            effectiveGuard,
            "Song audio or workspace changed during open — reopen song.",
          );
          await host.flushTrace();
        }
      } else if (
        !hasDraftLoaded(stateBefore) &&
        !hasUserMutations(stateBefore) &&
        host.controller.getTriggerPolicy().song_open.mode === "auto"
      ) {
        await daemon.prepare(
          song.audioPath,
          signal,
          song.audioSha256 ? { audioSha256: song.audioSha256 } : undefined,
        );
        signal?.throwIfAborted?.();
        assertHostMatchesLiveWorkspace(
          host,
          effectiveGuard,
          "Song audio or workspace changed during preparation — reopen song.",
        );
        const stateAfterPrepare = host.controller.getState();
        if (
          stateAfterPrepare.lastSeq === seqBeforePrepare &&
          !hasUserMutations(stateAfterPrepare) &&
          !hasDraftLoaded(stateAfterPrepare)
        ) {
          await host.controller.analyze(signal, { basisSeq: seqBeforePrepare });
          assertHostMatchesLiveWorkspace(
            host,
            effectiveGuard,
            "Song audio or workspace changed during analysis — reopen song.",
          );
          await host.flushTrace();
        }
      } else {
        // Warm PCM cache in the background without blocking cached `.jsonl` reopen!
        void daemon
          .prepare(
            song.audioPath,
            undefined,
            song.audioSha256 ? { audioSha256: song.audioSha256 } : undefined,
          )
          .catch(() => {});
      }
    } finally {
      host.openingCount = Math.max(0, host.openingCount - 1);
    }

    signal?.throwIfAborted?.();
    assertHostMatchesLiveWorkspace(host, effectiveGuard);
    return await buildSongSessionPayload(host);
  }

  async function renderCachedAudition(
    song: TempoSongSummary,
    t0: number,
    t1: number,
    filter: AuditionFilter,
    signal?: AbortSignal,
  ): Promise<CachedAuditionEntry> {
    if (t0 < 0 || t1 <= t0 || t1 - t0 > MAX_AUDITION_SPAN_SEC + 1e-6) {
      throw new Error(`Choose an audition span between 0 and ${MAX_AUDITION_SPAN_SEC} seconds.`);
    }
    const canonicalAudio = await realpath(song.audioPath);
    if (!isSupportedAudioFileName(basename(canonicalAudio))) {
      throw new DOMException("Unsupported audio file.", "NotAllowedError");
    }

    const fileInfo = await stat(canonicalAudio);
    const cacheKey = createHash("sha1")
      .update(
        [
          canonicalAudio,
          song.audioSha256 || song.audioSha256Sample,
          String(fileInfo.mtimeMs),
          String(fileInfo.ctimeMs),
          String(fileInfo.ino),
          String(fileInfo.size),
          String(t0),
          String(t1),
          filter,
        ].join("\0"),
      )
      .digest("hex");

    const cached = auditionCache.get(cacheKey);
    if (cached) {
      auditionCache.delete(cacheKey);
      auditionCache.set(cacheKey, cached);
      return cached;
    }

    const rendered = await daemon.renderAudition(
      {
        audioPath: canonicalAudio,
        ...(song.audioSha256 ? { audioSha256: song.audioSha256 } : {}),
        startSec: t0,
        endSec: t1,
        filter,
      },
      signal,
    );
    const entry: CachedAuditionEntry = {
      wavBytes: Buffer.from(rendered.wavBase64, "base64"),
      startSample: rendered.startSample,
      endSample: rendered.endSample,
      sampleRate: rendered.sampleRate,
    };
    auditionCache.delete(cacheKey);
    auditionCache.set(cacheKey, entry);
    while (auditionCache.size > MAX_AUDITION_CACHE_ENTRIES) {
      const oldestKey = auditionCache.keys().next().value;
      if (oldestKey === undefined) break;
      auditionCache.delete(oldestKey);
    }
    return entry;
  }

  async function handleUploadRequest(
    request: IncomingMessage,
    url: URL,
    wsGuard?: CapturedWorkspaceGuard,
  ): Promise<Record<string, unknown>> {
    const { target } = await ensureWorkspaceForImport(
      url.searchParams.get("dir") ?? undefined,
      url.searchParams.get("stateDir") ?? undefined,
    );
    const expectedStateDir =
      !url.searchParams.has("dir") && wsGuard?.targetStateDir
        ? wsGuard.targetStateDir
        : target.stateDir;
    const expectedWorkspaceDir =
      !url.searchParams.has("dir") && wsGuard?.targetWorkspaceDir
        ? wsGuard.targetWorkspaceDir
        : target.workspaceDir;
    if (!url.searchParams.has("dir")) {
      reassertRequestWorkspace(wsGuard);
      if (
        store.currentStateDir !== expectedStateDir ||
        store.currentWorkspaceDir !== expectedWorkspaceDir
      ) {
        throw makeWorkspaceConflictError();
      }
    }
    const contentType = (request.headers["content-type"] ?? "").toLowerCase();

    if (contentType.startsWith("multipart/form-data")) {
      const rawBuffer = await readBody(request);
      if (!url.searchParams.has("dir")) {
        reassertRequestWorkspace(wsGuard);
        if (
          store.currentStateDir !== expectedStateDir ||
          store.currentWorkspaceDir !== expectedWorkspaceDir
        ) {
          throw makeWorkspaceConflictError();
        }
      }
      const webReq = new Request("http://127.0.0.1/upload", {
        method: "POST",
        headers: { "content-type": request.headers["content-type"] ?? "multipart/form-data" },
        body: new Uint8Array(rawBuffer),
      });
      const form = await webReq.formData();
      const importedSongIds: string[] = [];
      let lastSong: TempoSongSummary | null = null;
      let latestWorkspace: TempoWorkspaceManifest | null = null;

      for (const value of form.values()) {
        if (typeof value === "object" && value !== null && "arrayBuffer" in value) {
          const fileObj = value as File;
          if (!fileObj.name) continue;
          const bytes = new Uint8Array(await fileObj.arrayBuffer());
          const uploaded = await store.importUploadedBuffer(fileObj.name, bytes, {
            target,
            expectedStateDir,
            expectedWorkspaceDir,
          });
          importedSongIds.push(uploaded.song.songId);
          lastSong = uploaded.song;
          latestWorkspace = uploaded.workspace;
        }
      }

      if (importedSongIds.length === 0 || !latestWorkspace || !lastSong) {
        throw new Error("Multipart upload contained no supported audio files.");
      }

      const firstSongId = importedSongIds[0] ?? lastSong.songId;
      let refreshed = latestWorkspace;
      if (
        store.currentStateDir === expectedStateDir &&
        store.currentWorkspaceDir === expectedWorkspaceDir
      ) {
        await store.setActiveSong(firstSongId);
        refreshed = (store.getSnapshot() as TempoWorkspaceManifest) ?? latestWorkspace;
      }
      const firstSong = refreshed.songs.find((s) => s.songId === firstSongId) ?? lastSong;
      const formatted = formatWorkspaceResponse(refreshed);
      return {
        ...formatted,
        workspace: formatted,
        songId: firstSongId,
        importedSongIds,
        song: firstSong,
      };
    }

    const rawHeaderName = request.headers["x-file-name"];
    const nameParam =
      url.searchParams.get("name") ??
      (typeof rawHeaderName === "string" ? decodeURIComponent(rawHeaderName) : "");
    if (!nameParam) {
      throw new Error("Provide ?name=<filename> or multipart/form-data for audio upload.");
    }

    const { workspace, song } = await store.importUploadedStream(nameParam, request, {
      target,
      expectedStateDir,
      expectedWorkspaceDir,
    });
    const formatted = formatWorkspaceResponse(workspace);
    return {
      ...formatted,
      workspace: formatted,
      songId: song.songId,
      importedSongIds: [song.songId],
      song,
    };
  }

  async function handleEditRequest(
    host: SongSessionHost,
    body: Record<string, unknown>,
    guard?: CapturedWorkspaceGuard,
  ): Promise<Record<string, unknown>> {
    assertHostMatchesLiveWorkspace(host, guard);
    let committedEvent = null;

    if (body.action === "undo") {
      const res = host.controller.undo(typeof body.reason === "string" ? body.reason : undefined);
      if (!res.ok || !res.event) {
        throw new Error("Nothing to undo.");
      }
      committedEvent = res.event;
    } else if (body.action === "redo") {
      const explicitTarget =
        typeof body.targetEventId === "string"
          ? body.targetEventId
          : typeof body.targetSeq === "number"
            ? body.targetSeq
            : undefined;
      if (explicitTarget !== undefined) {
        const res = host.controller.retract(
          explicitTarget,
          typeof body.reason === "string" ? body.reason : "redo",
        );
        committedEvent = res.event;
      } else {
        const res = host.controller.redo(typeof body.reason === "string" ? body.reason : undefined);
        if (!res.ok || !res.event) {
          throw new Error("Nothing to redo.");
        }
        committedEvent = res.event;
      }
    } else if (
      body.action === "retract" ||
      body.retract !== undefined ||
      body.targetEventId !== undefined ||
      body.targetSeq !== undefined
    ) {
      const target =
        typeof body.retract === "string" || typeof body.retract === "number"
          ? body.retract
          : typeof body.targetEventId === "string"
            ? body.targetEventId
            : typeof body.targetSeq === "number"
              ? body.targetSeq
              : undefined;
      if (target === undefined) {
        throw new Error("Specify targetEventId or targetSeq to retract.");
      }
      const res = host.controller.retract(
        target,
        typeof body.reason === "string" ? body.reason : undefined,
      );
      committedEvent = res.event;
    } else if (body.action === "ready" || typeof body.ready === "boolean") {
      const wantReady = body.ready === undefined ? true : Boolean(body.ready);
      const currentState = host.controller.getState();
      if (wantReady) {
        const res = host.controller.markReady(
          typeof body.notes === "string" ? body.notes : undefined,
        );
        committedEvent = res.event;
      } else if (currentState.ready && currentState.readyAtSeq !== null) {
        const res = host.controller.retract(currentState.readyAtSeq, "Cleared ready status");
        committedEvent = res.event;
      }
    } else if (body.action === "listen_effort" || body.listenEffort !== undefined) {
      const src =
        body.listenEffort && typeof body.listenEffort === "object"
          ? (body.listenEffort as Record<string, unknown>)
          : body;
      const effortPayload: { listenSec?: number; waitSec?: number; range?: Range } = {};
      if (typeof src.listenSec === "number") effortPayload.listenSec = src.listenSec;
      if (typeof src.waitSec === "number") effortPayload.waitSec = src.waitSec;
      if (src.range && typeof src.range === "object") {
        effortPayload.range = src.range as Range;
      }
      const res = host.controller.recordListenEffort(effortPayload);
      committedEvent = res.event;
    } else {
      let opsInput: EditOp | EditOp[];
      if (Array.isArray(body.ops)) {
        opsInput = body.ops as EditOp[];
      } else if (body.op && typeof body.op === "object") {
        opsInput = body.op as EditOp;
      } else if (typeof body.op === "string" && EDIT_OP_SET.has(body.op)) {
        opsInput = body as unknown as EditOp;
      } else {
        throw new Error(
          "Provide EditOp(s) in { ops: [...] }, a single EditOp, or { action: 'retract' | 'undo' | 'redo' | 'ready' | 'listen_effort' }.",
        );
      }
      const res = host.controller.applyEdit(opsInput);
      committedEvent = res.event;
    }

    assertHostMatchesLiveWorkspace(host, guard);
    await host.flushTrace();
    assertHostMatchesLiveWorkspace(host, guard);
    const payload = await buildSongSessionPayload(host);
    return {
      ...payload,
      event: committedEvent,
    };
  }

  async function handleExportRequest(
    host: SongSessionHost,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    guard?: CapturedWorkspaceGuard,
  ): Promise<Record<string, unknown>> {
    assertHostMatchesLiveWorkspace(host, guard);
    const format = String(body.format ?? "osu");
    const song = store.getSong(host.songId);
    const state = host.controller.getState();

    if (format === "osu") {
      const projection = projectRedLines(state.beats, state.segments, {
        spans: state.spans,
      });
      const content = `[TimingPoints]\n${projection.osuTimingPoints}\n`;
      return {
        format: "osu",
        fileName: `${slugifySongStem(song.fileName)}.osu.timing.txt`,
        osuTimingPoints: projection.osuTimingPoints,
        content,
        redLineProjection: projection,
      };
    }

    if (format === "jsonl") {
      await ensureInitialWorkspace({ persist: true });
      assertHostMatchesLiveWorkspace(host, guard);
      await host.flushTrace();
      const content = host.controller.exportNdjson();
      return {
        format: "jsonl",
        fileName: `${song.songId}.jsonl`,
        tracePath: host.tracePath,
        content,
        eventCount: state.events.length,
      };
    }

    if (format === "clip") {
      await ensureInitialWorkspace({ persist: true });
      assertHostMatchesLiveWorkspace(host, guard);
      const filter = validateAuditionFilter(body.filter);
      const maxDur = state.durationSec > 0 ? state.durationSec : (song.durationSec ?? 30);
      const t0 = body.t0 !== undefined ? parseFiniteNumber(body.t0, "t0") : 0;
      const t1 =
        body.t1 !== undefined ? parseFiniteNumber(body.t1, "t1") : Math.min(maxDur, t0 + 15);
      if (t0 < 0 || t1 <= t0) {
        throw new Error("Clip export requires 0 <= t0 < t1.");
      }

      const canonicalClipSrc = await realpath(song.audioPath);
      if (!isSupportedAudioFileName(basename(canonicalClipSrc))) {
        throw new DOMException("Unsupported audio file.", "NotAllowedError");
      }
      const clipsDir = await store.resolveContainedStatePath("clips");
      await mkdir(clipsDir, { recursive: true });
      const clipFileName = `${song.songId}-${t0.toFixed(3)}-${t1.toFixed(3)}-${filter}-${randomUUID().slice(0, 6)}.wav`;
      const outputPath = await store.resolveContainedStatePath("clips", clipFileName);
      const rendered = await daemon.exportClip(
        {
          audioPath: canonicalClipSrc,
          ...(song.audioSha256 ? { audioSha256: song.audioSha256 } : {}),
          startSec: t0,
          endSec: t1,
          filter,
          outputPath,
        },
        signal,
      );
      return {
        format: "clip",
        fileName: clipFileName,
        clipPath: rendered.outputPath,
        downloadUrl: `${TEMPO_API_PREFIX}/songs/${encodeURIComponent(song.songId)}/clips/${encodeURIComponent(clipFileName)}`,
        startSec: rendered.startSec,
        endSec: rendered.endSec,
        startSample: rendered.startSample,
        endSample: rendered.endSample,
        filter: rendered.filter,
        sampleRate: rendered.sampleRate,
        channels: rendered.channels,
      };
    }

    throw new Error(`Unsupported export format "${format}". Expected "osu", "jsonl", or "clip".`);
  }

  async function handleInternal(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void> {
    const method = request.method ?? "GET";
    const subPath = url.pathname.slice(TEMPO_API_PREFIX.length).replace(/^\/+/, "");
    const parts = subPath ? subPath.split("/").map((p) => decodeURIComponent(p)) : [];

    const requireLocalHeader =
      method !== "GET" && method !== "HEAD"
        ? true
        : url.searchParams.has("dir") || url.searchParams.has("stateDir");
    assertTempoLocalRequest(
      request,
      url,
      {
        ...(options.allowedHost ? { allowedHost: options.allowedHost } : {}),
        ...(options.allowRemote !== undefined ? { allowRemote: options.allowRemote } : {}),
        ...(options.allowRemoteMutations !== undefined
          ? { allowRemoteMutations: options.allowRemoteMutations }
          : {}),
      },
      requireLocalHeader,
    );

    // Workspace endpoints (GET is strictly zero-disk-write!)
    if (parts[0] === "workspace" && parts.length === 1 && method === "GET") {
      const dirQuery = url.searchParams.get("dir");
      const stateDirQuery = url.searchParams.get("stateDir") ?? configuredStateDir;
      if (dirQuery) {
        const opened = await openWorkspaceInternal(dirQuery, stateDirQuery, false, {
          persist: false,
        });
        sendJson(response, formatWorkspaceResponse(opened));
        return;
      }
      const current = await ensureInitialWorkspace({ persist: false });
      if (!current) {
        sendJson(response, {
          schemaVersion: 1,
          workspaceDir: null,
          activeSongId: null,
          songs: [],
          triggerPolicy: effectiveTriggerPolicy(),
        });
        return;
      }
      sendJson(response, formatWorkspaceResponse(store.getSnapshot()));
      return;
    }

    if (
      parts[0] === "workspace" &&
      parts[1] === "open" &&
      parts.length === 2 &&
      method === "POST"
    ) {
      const body = await readJsonBody(request);
      if (typeof body.dir !== "string" || !body.dir.trim()) {
        throw new Error("Provide { dir: string } to open a Tempo workspace folder.");
      }
      const stateDir = typeof body.stateDir === "string" ? body.stateDir : configuredStateDir;
      const manifest = await openWorkspaceInternal(body.dir, stateDir, false, { persist: true });
      sendJson(response, formatWorkspaceResponse(manifest));
      return;
    }

    if (
      parts[0] === "workspace" &&
      parts[1] === "import" &&
      parts.length === 2 &&
      method === "POST"
    ) {
      const parsedHeaderBefore = parseExpectedWorkspaceHeader(request);
      const preGuard: CapturedWorkspaceGuard | null = store.isOpen
        ? {
            expectedHeaderDir: parsedHeaderBefore
              ? matchesExpectedWorkspaceHeader(parsedHeaderBefore)
                ? store.currentWorkspaceDir
                : parsedHeaderBefore.expanded
              : null,
            targetWorkspaceDir: store.currentWorkspaceDir,
            targetStateDir: store.currentStateDir,
          }
        : null;
      const body = await readJsonBody(request);
      if (typeof body.dir !== "string") {
        const postGuard = await captureAndVerifyRequestWorkspace(request, { persist: false });
        if (preGuard) {
          reassertRequestWorkspace(preGuard);
        }
        reassertRequestWorkspace(postGuard);
      }
      const { target } = await ensureWorkspaceForImport(
        typeof body.dir === "string" ? body.dir : undefined,
        typeof body.stateDir === "string" ? body.stateDir : undefined,
      );
      if (!Array.isArray(body.paths)) {
        throw new Error("Provide { paths: string[] } to import local audio files or folders.");
      }
      const expectedStateDir =
        typeof body.dir !== "string" && preGuard?.targetStateDir
          ? preGuard.targetStateDir
          : target.stateDir;
      const expectedWorkspaceDir =
        typeof body.dir !== "string" && preGuard?.targetWorkspaceDir
          ? preGuard.targetWorkspaceDir
          : target.workspaceDir;
      const { workspace, importedSongIds } = await store.importPaths({
        paths: body.paths as string[],
        target,
        expectedStateDir,
        expectedWorkspaceDir,
        ...(typeof body.copyIntoWorkspace === "boolean"
          ? { copyIntoWorkspace: body.copyIntoWorkspace }
          : {}),
      });
      const formatted = formatWorkspaceResponse(workspace);
      sendJson(response, {
        ...formatted,
        workspace: formatted,
        importedSongIds,
        songId: importedSongIds[0] ?? formatted.activeSongId,
      });
      return;
    }

    if (
      parts[0] === "workspace" &&
      (parts[1] === "import-upload" || parts[1] === "upload") &&
      parts.length === 2 &&
      method === "POST"
    ) {
      let wsGuard: CapturedWorkspaceGuard | undefined;
      if (!url.searchParams.has("dir")) {
        wsGuard = await captureAndVerifyRequestWorkspace(request, { persist: false });
      }
      sendJson(response, await handleUploadRequest(request, url, wsGuard));
      return;
    }

    // Per-song endpoints: /api/tempo/songs/:songId/...
    if (parts[0] === "songs" && typeof parts[1] === "string" && parts[1].length > 0) {
      const songId = assertValidSongId(parts[1]);
      const action = parts[2];

      if (action === undefined && method === "GET") {
        await ensureInitialWorkspace({ persist: false });
        const song = store.getSong(songId);
        if (song.pendingTraceRotation) {
          const tempHost = await getOrLoadHost(songId, {
            healOnDisk: false,
            persistWorkspace: false,
          });
          try {
            sendJson(response, await buildSongSessionPayload(tempHost, { persist: false }));
          } finally {
            tempHost.dispose();
          }
          return;
        }
        const host = await getOrLoadHost(songId, {
          healOnDisk: false,
          persistWorkspace: false,
        });
        sendJson(response, await buildSongSessionPayload(host, { persist: false }));
        return;
      }

      if (action === "audio" && parts.length === 3 && (method === "GET" || method === "HEAD")) {
        await ensureInitialWorkspace({ persist: false });
        const song = store.getSong(songId);
        const canonicalAudio = await realpath(song.audioPath);
        if (!isSupportedAudioFileName(basename(canonicalAudio))) {
          throw new DOMException("Unsupported audio file.", "NotAllowedError");
        }
        const mime =
          AUDIO_MIME_BY_EXT[extname(canonicalAudio).toLowerCase()] ?? "application/octet-stream";
        await streamFileWithRange(request, response, canonicalAudio, mime);
        return;
      }

      if (action === "audition" && parts.length === 3 && (method === "GET" || method === "HEAD")) {
        const { signal, cleanup } = disconnectSignal(request, response);
        let rendered: CachedAuditionEntry;
        try {
          if (signal.aborted || response.destroyed) return;
          await ensureInitialWorkspace({ persist: false });
          if (signal.aborted || response.destroyed) return;
          const song = store.getSong(songId);
          const t0 = parseFiniteNumber(
            url.searchParams.get("t0") ?? url.searchParams.get("start"),
            "t0",
          );
          const t1 = parseFiniteNumber(
            url.searchParams.get("t1") ?? url.searchParams.get("end"),
            "t1",
          );
          const filter = validateAuditionFilter(
            url.searchParams.get("filter") ?? url.searchParams.get("view"),
          );
          rendered = await renderCachedAudition(song, t0, t1, filter, signal);
        } catch (error) {
          cleanup();
          if (signal.aborted || response.destroyed) return;
          throw error;
        }
        cleanup();
        if (signal.aborted || response.destroyed) return;
        sendBufferWithRange(request, response, rendered.wavBytes, "audio/wav", {
          "X-Audition-Only": "listening view; timestamps stay on the original mix",
          "X-Audition-Start-Sample": String(rendered.startSample),
          "X-Audition-End-Sample": String(rendered.endSample),
          "X-Audition-Sample-Rate": String(rendered.sampleRate),
        });
        return;
      }

      if (
        action === "clips" &&
        typeof parts[3] === "string" &&
        parts.length === 4 &&
        (method === "GET" || method === "HEAD")
      ) {
        await ensureInitialWorkspace({ persist: false });
        store.getSong(songId);
        const rawClipName = parts[3];
        if (
          !rawClipName ||
          rawClipName !== basename(rawClipName) ||
          !rawClipName.endsWith(".wav")
        ) {
          throw new DOMException("Invalid clip path.", "NotAllowedError");
        }
        const safeClipPath = await store.resolveContainedStatePath("clips", rawClipName);
        await streamFileWithRange(request, response, safeClipPath, "audio/wav");
        return;
      }

      if (method !== "GET" && method !== "HEAD") {
        const wsGuard = await captureAndVerifyRequestWorkspace(request, { persist: false });

        if (action === "open" && parts.length === 3 && method === "POST") {
          const { signal, cleanup } = disconnectSignal(request, response);
          try {
            await readBody(request);
            if (signal.aborted || response.destroyed) return;
            reassertRequestWorkspace(wsGuard);
            const payload = await openSongSession(songId, signal, wsGuard);
            if (!signal.aborted && !response.destroyed) {
              sendJson(response, payload);
            }
          } catch (error) {
            if (signal.aborted || response.destroyed) return;
            throw error;
          } finally {
            cleanup();
          }
          return;
        }

        if (action === "edit" && parts.length === 3 && method === "POST") {
          const body = await readJsonBody(request);
          reassertRequestWorkspace(wsGuard);
          await ensureInitialWorkspace({ persist: true });
          const effectiveGuard: CapturedWorkspaceGuard = {
            expectedHeaderDir: wsGuard.expectedHeaderDir,
            targetWorkspaceDir: wsGuard.targetWorkspaceDir ?? store.currentWorkspaceDir,
            targetStateDir: wsGuard.targetStateDir ?? store.currentStateDir,
          };
          reassertRequestWorkspace(effectiveGuard);
          const host = await getOrLoadHost(songId, {
            expectedStateDir: effectiveGuard.targetStateDir,
            expectedWorkspaceDir: effectiveGuard.targetWorkspaceDir,
            healOnDisk: true,
            persistWorkspace: true,
          });
          sendJson(response, await handleEditRequest(host, body, effectiveGuard));
          return;
        }

        if (action === "snaps" && parts.length === 3 && method === "POST") {
          const { signal, cleanup } = disconnectSignal(request, response);
          try {
            const body = await readJsonBody(request);
            if (signal.aborted || response.destroyed) return;
            reassertRequestWorkspace(wsGuard);
            const timeSec = parseFiniteNumber(body.timeSec, "timeSec");
            const windowSec =
              body.windowSec !== undefined ? parseFiniteNumber(body.windowSec, "windowSec") : 0.12;
            const immediate = body.immediate === undefined ? true : Boolean(body.immediate);

            const host = await getOrLoadHost(songId, {
              signal,
              expectedStateDir: wsGuard.targetStateDir,
              expectedWorkspaceDir: wsGuard.targetWorkspaceDir,
              healOnDisk: false,
              persistWorkspace: false,
            });
            if (signal.aborted || response.destroyed) return;
            assertHostMatchesLiveWorkspace(host, wsGuard);
            const song = store.getSong(songId);

            if (!host.controller.getState().audio) {
              const direct = await daemon.suggestSnaps(
                song.audioPath,
                timeSec,
                windowSec,
                signal,
                song.audioSha256 ? { audioSha256: song.audioSha256 } : undefined,
              );
              reassertRequestWorkspace(wsGuard);
              if (!signal.aborted && !response.destroyed) {
                sendJson(response, {
                  status: "ok",
                  songId,
                  generation: 1,
                  candidates: direct.candidates,
                });
              }
              return;
            }
            const outcome = await host.controller.suggestSnaps(
              { timeSec, windowSec, immediate },
              signal,
            );
            reassertRequestWorkspace(wsGuard);
            if (!signal.aborted && !response.destroyed) {
              sendJson(response, {
                status: outcome.status,
                songId: outcome.songId,
                generation: outcome.generation,
                candidates: outcome.candidates,
              });
            }
          } catch (error) {
            if (signal.aborted || response.destroyed) return;
            throw error;
          } finally {
            cleanup();
          }
          return;
        }

        if (action === "recompute" && parts.length === 3 && method === "POST") {
          const { signal, cleanup } = disconnectSignal(request, response);
          let onDisconnectAbort: (() => void) | null = null;
          try {
            const body = await readJsonBody(request);
            if (signal.aborted || response.destroyed) return;
            reassertRequestWorkspace(wsGuard);
            await ensureInitialWorkspace({ persist: true });
            const effectiveGuard: CapturedWorkspaceGuard = {
              expectedHeaderDir: wsGuard.expectedHeaderDir,
              targetWorkspaceDir: wsGuard.targetWorkspaceDir ?? store.currentWorkspaceDir,
              targetStateDir: wsGuard.targetStateDir ?? store.currentStateDir,
            };
            reassertRequestWorkspace(effectiveGuard);

            const rawScope = body.scope ?? "song";
            const scope: Range | "song" =
              rawScope === "song"
                ? "song"
                : {
                    t0: parseFiniteNumber((rawScope as Record<string, unknown>).t0, "scope.t0"),
                    t1: parseFiniteNumber((rawScope as Record<string, unknown>).t1, "scope.t1"),
                  };
            const reason =
              typeof body.reason === "string" && body.reason.trim().length > 0
                ? body.reason.trim()
                : "User requested recompute";

            const host = await getOrLoadHost(songId, {
              signal,
              expectedStateDir: effectiveGuard.targetStateDir,
              expectedWorkspaceDir: effectiveGuard.targetWorkspaceDir,
              healOnDisk: true,
              persistWorkspace: true,
            });
            if (signal.aborted || response.destroyed) return;
            if (!host.controller.getState().audio) {
              const song = store.getSong(songId);
              host.openingCount += 1;
              try {
                const prepared = await daemon.prepare(
                  song.audioPath,
                  signal,
                  song.audioSha256 ? { audioSha256: song.audioSha256 } : undefined,
                );
                if (signal.aborted || response.destroyed) return;
                assertHostMatchesLiveWorkspace(host, effectiveGuard);
                if (!host.controller.getState().audio) {
                  await host.controller.bindAudio(
                    {
                      songId,
                      durationSec: prepared.durationSec,
                      sampleRate: prepared.sampleRate,
                      clock: "source-audio-sec",
                      decoder: "ffmpeg-f32le",
                    },
                    signal,
                  );
                  assertHostMatchesLiveWorkspace(host, effectiveGuard);
                  await host.flushTrace();
                }
              } finally {
                host.openingCount = Math.max(0, host.openingCount - 1);
              }
              if (signal.aborted || response.destroyed) return;
            }

            assertHostMatchesLiveWorkspace(host, effectiveGuard);
            const recomputePromise = host.controller.recompute({ scope, reason });
            const myGeneration = host.controller.getLayerState("heavy_recompute").generation;
            void host.flushTrace().catch(() => {});

            onDisconnectAbort = () => {
              const cur = host.controller.getLayerState("heavy_recompute");
              if (cur.inFlight && cur.generation === myGeneration) {
                host.controller.abortLayer("heavy_recompute", "Client disconnected");
              }
            };
            signal.addEventListener("abort", onDisconnectAbort, { once: true });
            if (signal.aborted) {
              onDisconnectAbort();
            }

            const outcome = await recomputePromise;
            assertHostMatchesLiveWorkspace(host, effectiveGuard);
            await host.flushTrace();
            const sessionPayload = await buildSongSessionPayload(host);
            if (!signal.aborted && !response.destroyed) {
              sendJson(response, {
                ...sessionPayload,
                status: outcome.status,
                generation: outcome.generation,
                offers: outcome.offers,
                suppressedOffers: outcome.suppressedOffers,
              });
            }
          } catch (error) {
            const liveKey = `${wsGuard.targetStateDir ?? store.currentStateDir ?? ""}::${songId}`;
            const curHost = hosts.get(liveKey);
            if (curHost?.isCurrent()) {
              await curHost.flushTrace().catch(() => {});
            }
            if (signal.aborted || response.destroyed) return;
            throw error;
          } finally {
            if (onDisconnectAbort) {
              signal.removeEventListener("abort", onDisconnectAbort);
            }
            cleanup();
          }
          return;
        }

        if (action === "hold-offers" && parts.length === 3 && method === "POST") {
          const body = await readJsonBody(request);
          reassertRequestWorkspace(wsGuard);
          await ensureInitialWorkspace({ persist: true });
          const effectiveGuard: CapturedWorkspaceGuard = {
            expectedHeaderDir: wsGuard.expectedHeaderDir,
            targetWorkspaceDir: wsGuard.targetWorkspaceDir ?? store.currentWorkspaceDir,
            targetStateDir: wsGuard.targetStateDir ?? store.currentStateDir,
          };
          reassertRequestWorkspace(effectiveGuard);
          const hold = Boolean(body.hold);
          const host = await getOrLoadHost(songId, {
            expectedStateDir: effectiveGuard.targetStateDir,
            expectedWorkspaceDir: effectiveGuard.targetWorkspaceDir,
            healOnDisk: true,
            persistWorkspace: true,
          });
          assertHostMatchesLiveWorkspace(host, effectiveGuard);
          const { flushed, offers } = host.controller.setHoldOffers(hold);
          if (flushed) {
            assertHostMatchesLiveWorkspace(host, effectiveGuard);
            await host.flushTrace();
          }
          const sessionPayload = await buildSongSessionPayload(host);
          sendJson(response, {
            ...sessionPayload,
            hold: host.controller.isHoldingOffers(),
            flushed,
            offers,
          });
          return;
        }

        if (
          action === "offers" &&
          typeof parts[3] === "string" &&
          parts[3].length > 0 &&
          (parts[4] === "accept" || parts[4] === "reject") &&
          parts.length === 5 &&
          method === "POST"
        ) {
          const offerId = parts[3];
          const offerAction = parts[4];
          const body = await readJsonBody(request);
          reassertRequestWorkspace(wsGuard);
          await ensureInitialWorkspace({ persist: true });
          const effectiveGuard: CapturedWorkspaceGuard = {
            expectedHeaderDir: wsGuard.expectedHeaderDir,
            targetWorkspaceDir: wsGuard.targetWorkspaceDir ?? store.currentWorkspaceDir,
            targetStateDir: wsGuard.targetStateDir ?? store.currentStateDir,
          };
          reassertRequestWorkspace(effectiveGuard);
          const host = await getOrLoadHost(songId, {
            expectedStateDir: effectiveGuard.targetStateDir,
            expectedWorkspaceDir: effectiveGuard.targetWorkspaceDir,
            healOnDisk: true,
            persistWorkspace: true,
          });
          assertHostMatchesLiveWorkspace(host, effectiveGuard);

          if (offerAction === "accept") {
            const outcome = host.controller.acceptOffer(offerId);
            if (outcome.ok) {
              assertHostMatchesLiveWorkspace(host, effectiveGuard);
              await host.flushTrace();
            }
            const sessionPayload = await buildSongSessionPayload(host);
            sendJson(response, {
              ...sessionPayload,
              ...outcome,
            });
            return;
          }

          const outcome = host.controller.rejectOffer(
            offerId,
            typeof body.reason === "string" ? body.reason : undefined,
          );
          assertHostMatchesLiveWorkspace(host, effectiveGuard);
          await host.flushTrace();
          const sessionPayload = await buildSongSessionPayload(host);
          sendJson(response, {
            ...sessionPayload,
            ...outcome,
          });
          return;
        }

        if (action === "export" && parts.length === 3 && method === "POST") {
          const { signal, cleanup } = disconnectSignal(request, response);
          try {
            const body = await readJsonBody(request);
            if (signal.aborted || response.destroyed) return;
            reassertRequestWorkspace(wsGuard);
            const format = String(body.format ?? "osu");
            const needsPersist = format === "jsonl" || format === "clip";
            const host = await getOrLoadHost(songId, {
              signal,
              expectedStateDir: wsGuard.targetStateDir,
              expectedWorkspaceDir: wsGuard.targetWorkspaceDir,
              healOnDisk: needsPersist,
              persistWorkspace: needsPersist,
            });
            if (signal.aborted || response.destroyed) return;
            const exported = await handleExportRequest(host, body, signal, wsGuard);
            if (!signal.aborted && !response.destroyed) {
              sendJson(response, exported);
            }
          } catch (error) {
            if (signal.aborted || response.destroyed) return;
            throw error;
          } finally {
            cleanup();
          }
          return;
        }
      }
    }

    const notFound = new Error("Unknown Tempo API endpoint.");
    notFound.name = "NotFoundError";
    throw notFound;
  }

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void> {
    try {
      await handleInternal(request, response, url);
    } catch (error) {
      if ((error as { name?: string } | null)?.name === "ConflictError") {
        if (!response.headersSent) {
          response.statusCode = 409;
          sendJson(response, {
            name: "ConflictError",
            error: sanitizeTempoErrorMessage(error),
          });
        } else {
          response.end();
        }
        return;
      }
      throw sanitizeTempoHttpError(error);
    }
  }

  async function close(): Promise<void> {
    const active = Array.from(hosts.values());
    hosts.clear();
    auditionCache.clear();
    if (store.isPersistedToDisk) {
      await Promise.allSettled(active.map((h) => h.flushTrace()));
    }
    for (const host of active) {
      host.dispose();
    }
    await daemon.close();
  }

  return {
    daemon,
    store,
    get activeHostCount() {
      return hosts.size;
    },
    ensureInitialWorkspace,
    openWorkspace: async (dir: string, stateDir?: string, openOpts?: { persist?: boolean }) =>
      formatWorkspaceResponse(await openWorkspaceInternal(dir, stateDir, false, openOpts)),
    handle,
    close,
  };
}

export function createTempoMiddleware(options?: TempoServiceOptions) {
  const service = createTempoService(options);
  const middleware = localService(TEMPO_API_PREFIX, (req, res, url) =>
    service.handle(req, res, url),
  );
  return Object.assign(middleware, { service });
}

export function tempoPlugin(options?: TempoServiceOptions): Plugin {
  let activeService: TempoService | null = null;
  const install = (server: {
    middlewares: Connect.Server;
    httpServer?: { once: (ev: string, fn: () => void) => void } | null;
  }) => {
    const svc = activeService ?? createTempoService(options);
    activeService = svc;
    server.middlewares.use(
      localService(TEMPO_API_PREFIX, (req, res, url) => svc.handle(req, res, url)),
    );
    server.httpServer?.once("close", () => {
      if (activeService === svc) activeService = null;
      void svc.close();
    });
  };

  return {
    name: "inspector-tempo",
    configureServer: install,
    configurePreviewServer: install,
    async closeBundle() {
      const svc = activeService;
      activeService = null;
      if (svc) await svc.close();
    },
  };
}

export type { AuditionFilter } from "./daemon-client.ts";
export { AUDITION_FILTERS, resolvePythonCommand, TempoDaemonClient } from "./daemon-client.ts";
export type {
  AudioSourceFingerprint,
  ExpectedWorkspaceGuard,
  TempoSongSummary,
  TempoWorkspaceManifest,
  TraceAppendOptions,
  WorkspaceTarget,
} from "./workspace-store.ts";
export {
  assertContainedInStateDir,
  assertValidSongId,
  computeAudioFingerprint,
  computeLegacySampledFingerprint,
  deriveLegacySongId,
  deriveSongId,
  isValidSongId,
  SUPPORTED_AUDIO_EXTENSIONS,
  TempoWorkspaceStore,
  TraceWriter,
  VALID_SONG_ID_RE,
} from "./workspace-store.ts";
