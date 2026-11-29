import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import {
  type AudioBinding,
  type BeatId,
  type BoundaryId,
  bumpEntityCounter,
  type ConstraintIntent,
  createInitialKernelState,
  type DeltaOp,
  entityId,
  evaluateGroupInState,
  type JournalEntry,
  KernelError,
  type KernelSession,
  type KernelState,
  type OfferDraft,
  type OfferGroupDraft,
  type OfferGroupId,
  type OfferId,
  type OfferProposalId,
  type ProposalDraft,
  type RangeUs,
  type ReadStamp,
  rangeUs,
  resolveBarSnap,
  resolveSemanticBarSnaps,
  revision,
  type SegmentId,
  type SegmentRegime,
  type SnapBarTarget,
  type SnapCandidate,
  type SnapRole,
  type SoundAnchor,
  type SoundCharacteristics,
  type SoundEndKind,
  type SoundFacet,
  type SoundId,
  type SoundSourceRole,
  type SpecialistRegistry,
  sampleIndex,
  type UnbeatId,
  us,
  usToSec,
} from "ensomi";
import type { Connect, Plugin } from "vite";
import { fullPath, localService, readBody, sendJson } from "../local-service.ts";
import {
  type CorpusRootConfig,
  type CorpusSearchResponse,
  TempoCorpusIndex,
} from "./corpus-search.ts";
import {
  AUDITION_FILTERS,
  type AuditionFilter,
  type DaemonAnalyzeResponse,
  type DaemonGuessedSoundItem,
  TempoDaemonClient,
} from "./daemon-client.ts";
import {
  type AcceptedSoundMetadata,
  computeKernelGridFit,
  DEFAULT_TRIGGER_POLICY,
  type GridFitItem,
  type InboxSpan,
  type LayerLifecycleState,
  projectOsuTimingPoints,
  type RedLineProjection,
  rankKernelInboxSpans,
  SessionOfferMetadataRegistry,
  SNAP_ROLES,
  SOUND_AUDITION_MODES,
  SOUND_SOURCE_ROLES,
  type SoundAuditionMode,
  type SoundGroupMetadata,
  type SoundOfferMetadata,
  type SoundVersionKind,
  serializeTempoKernelState,
  type TempoPulseOfferView,
  type TempoSerializedState,
  type TimeSpanSec,
  type TriggerLayer,
  type TriggerPolicy,
  type TriggerPolicyOverride,
} from "./projections.ts";
import {
  assertValidSongId,
  createSongKernelSession,
  type ExpectedWorkspaceGuard,
  isSupportedAudioFileName,
  type JournalHeaderLine,
  type JournalRecordLine,
  type PersistedJournalLine,
  serializeJournalNdjson,
  slugifySongStem,
  TEMPO_JOURNAL_FORMAT,
  TEMPO_JOURNAL_VERSION,
  type TempoSongSummary,
  type TempoWorkspaceManifest,
  TempoWorkspaceStore,
  type TraceAppendOptions,
  type WorkspaceTarget,
} from "./workspace-store.ts";

export const TEMPO_API_PREFIX = "/api/tempo";
export const MAX_AUDITION_SPAN_SEC = 60;
export const MAX_AUDITION_CACHE_ENTRIES = 12;
export const MAX_SOUND_AUDITION_CACHE_ENTRIES = 24;
export const DEFAULT_MAX_ACTIVE_HOSTS = 8;

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const SNAP_ROLE_SET = new Set<string>(SNAP_ROLES);
const SOUND_SOURCE_ROLE_SET = new Set<string>(SOUND_SOURCE_ROLES);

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

const KERNEL_ERROR_MESSAGES: Record<string, string> = {
  INVALID_SCALAR: "Timestamp must stay within the recording bounds.",
  INVALID_TIME: "Timestamp must stay within the recording bounds.",
  INVALID_RANGE: "Selected time range is outside valid section bounds.",
  OUT_OF_BOUNDS: "Timing marker must stay ordered inside the recording bounds.",
  INVALID_PARTITION: "Invalid section edit for the current song boundaries.",
  MISSING_ENTITY: "That timing cue or section could not be found in the current song state.",
  DUPLICATE_ID: "Duplicate identifier rejected.",
  RETIRED_ID_REUSE: "Retired identifier cannot be reused.",
  PROTECTED_CLAMP: "A clamped timing cue prevents overriding that position.",
  PROTECTED_KEEP: "A locked Keep section prevents modifying beats in that span.",
  PROTECTED_DOCUMENT: "Protected edits prevent resetting the document.",
  UNAUTHORIZED_RESET: "Protected edits prevent resetting the document.",
  UNAUTHORIZED_PROVENANCE: "Unauthorized edit provenance rejected.",
  INVALID_OFFER_DAG: "Invalid suggestion dependency graph.",
  INVALID_OFFER_STATE: "That suggestion can no longer be applied in its current state.",
  STALE_OFFER: "That suggestion is outdated after newer edits in this section.",
  SUPPRESSED_OFFER: "That suggestion was already dismissed for the current state.",
  CONFLICTING_OFFERS: "Selected suggestions conflict with one another.",
  BLOCKED_BY_DEPENDENCY: "That suggestion requires an unaccepted prerequisite.",
  INVALID_RETRACTION: "That undo or redo step is no longer available.",
  INVALID_OPERATION: "Invalid section edit for the current song boundaries.",
};

const INTERNAL_TOKEN_RE =
  /\b(?:(?:beat|unbeat|sound|boundary|segment|span|offer|offer_group|offer_proposal|approval):[A-Za-z0-9_-]+|sk:[A-Za-z0-9_-]+|\d+:(?:edit|draft_loaded|offer_accept|offer_reject|audio_bound|retract|ready)_[A-Za-z0-9_-]+|(?:offer_b|seg|span|beat|snd|sound|unbeat|offer|batch|evt|snap|ub|kb|cand|ver|sgp|sgg|sgo|sgs|poff|pprop|pgrp)[_-][A-Za-z0-9_-]+|b[_-][A-Za-z0-9_-]{2,}|e\d+|(?:audio_bound|draft_loaded|offer_batch|offer_accept|offer_reject|listen_effort|retract|signal|edit|ready)_\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,64})\b/gi;

export function sanitizeTempoErrorMessage(error: unknown): string {
  const maybeErr = error as { name?: unknown; code?: unknown } | null | undefined;
  const errCode = typeof maybeErr?.code === "string" ? maybeErr.code : "";
  if (
    error instanceof KernelError ||
    maybeErr?.name === "KernelError" ||
    (errCode.length > 0 && Object.hasOwn(KERNEL_ERROR_MESSAGES, errCode))
  ) {
    return (
      KERNEL_ERROR_MESSAGES[errCode] ??
      "That timing action could not be applied to the current song state."
    );
  }
  const raw = error instanceof Error ? error.message : String(error ?? "Request failed.");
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
  if (rawErr?.name && rawErr.name !== "KernelError") {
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
  /** Optional explicit corpus roots for `GET /api/tempo/corpus`. */
  corpusRoots?: readonly CorpusRootConfig[];
  /** Custom allowed bind host when CLI server runs with `--host`. */
  allowedHost?: string;
  /** Explicit opt-in required to accept non-loopback read connections (`--allow-remote`). */
  allowRemote?: boolean;
  /** Explicit opt-in required to accept non-loopback mutation requests (`POST`/`PUT`/`DELETE`). */
  allowRemoteMutations?: boolean;
  /** Optional `TriggerPolicy` overrides. */
  triggerPolicy?: TriggerPolicyOverride;
  /** Environment overrides forwarded to `TempoDaemonClient`. */
  env?: NodeJS.ProcessEnv;
  maxCachedTracks?: number;
  /** Maximum retained `SongSessionHost` instances in memory before evicting oldest idle host. */
  maxActiveHosts?: number;
}

export interface TempoWorkspaceResponse {
  schemaVersion: 1;
  workspaceDir: string | null;
  activeSongId: string | null;
  songs: TempoSongSummary[];
  triggerPolicy: TriggerPolicy;
}

export interface TempoSongSessionPayload {
  song: TempoSongSummary;
  songSummary: TempoSongSummary;
  state: TempoSerializedState;
  gridFit: GridFitItem[];
  inboxSpans: InboxSpan[];
  redLineProjection: RedLineProjection;
  layerStates: Record<TriggerLayer, LayerLifecycleState>;
  holdingOffers: boolean;
  heldOffers: TempoPulseOfferView[];
  canUndo: boolean;
  canRedo: boolean;
}

export interface LandmarkSnapOptionView {
  id: string;
  role: SnapRole;
  atUs: number;
  targetSec: number;
  deltaMs: number;
  confidence: number;
  label: string;
  soundId?: string;
  spanEndUs?: number;
}

interface AuditionRenderMeta {
  startSample: number;
  endSample: number;
  sampleRate: number;
}

interface HeldProposalBatch {
  proposals: readonly ProposalDraft[];
  readStamp: ReadStamp;
  previewOffers: TempoPulseOfferView[];
}

export interface PendingSoundGuessParams {
  tag: string;
  clickUs: number;
  windowStartUs: number;
  windowEndUs: number;
  clampedStartUs?: number | undefined;
  clampedEndUs?: number | undefined;
  rejectedCandidateIds: string[];
  parentCandidateId?: string | undefined;
  refineMode?: string | undefined;
}

interface StagedSoundProposalMeta {
  proposalId: OfferProposalId;
  clickUs: number;
  windowStartUs: number;
  windowEndUs: number;
  rejectedCandidateIds: string[];
  refineMode?: string | undefined;
  groups: SoundGroupMetadata[];
  offers: SoundOfferMetadata[];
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
  readonly triggerPolicy: TriggerPolicy;
  readonly registry = new SessionOfferMetadataRegistry();
  readonly pendingSoundQueries = new Map<string, PendingSoundGuessParams>();
  readonly stagedSoundProposals = new Map<string, StagedSoundProposalMeta>();
  session: KernelSession | null;
  header: JournalHeaderLine | null;
  ready: boolean;
  disposed = false;
  healedOnDisk: boolean;
  openingCount = 0;
  soundQueryCounter = 0;
  holdingOffers = false;
  heldBatches: HeldProposalBatch[] = [];

  private readonly layerActivity: Record<
    TriggerLayer,
    { inFlightCount: number; generation: number }
  > = {
    song_open: { inFlightCount: 0, generation: 0 },
    micro_assist: { inFlightCount: 0, generation: 0 },
    heavy_recompute: { inFlightCount: 0, generation: 0 },
  };
  private persistedHeader: boolean;
  private persistedRecordCount: number;
  private syncedJournalCursor: number;
  private lastSeq: number;
  private readonly records: JournalRecordLine[];
  private pendingMetaSoundEntities: Record<string, AcceptedSoundMetadata> | null = null;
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
    session?: KernelSession | null;
    header?: JournalHeaderLine | null;
    initialRecords?: readonly JournalRecordLine[];
    persistedHeader?: boolean;
    persistedRecordCount?: number;
    ready?: boolean;
    triggerPolicy?: TriggerPolicy;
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
    this.session = options.session ?? null;
    this.header = options.header ?? null;
    this.records = options.initialRecords ? [...options.initialRecords] : [];
    this.persistedHeader =
      options.persistedHeader ?? Boolean(options.header && this.records.length > 0);
    this.persistedRecordCount = options.persistedRecordCount ?? this.records.length;
    this.syncedJournalCursor = this.session ? this.session.getJournalCursor() : 0;
    this.lastSeq = this.records.at(-1)?.seq ?? 0;
    this.ready = options.ready ?? false;
    this.triggerPolicy = options.triggerPolicy ?? DEFAULT_TRIGGER_POLICY;
    this.traceWriter = options.traceWriter;

    for (const rec of this.records) {
      if (rec.meta?.soundEntities) {
        for (const [sid, meta] of Object.entries(rec.meta.soundEntities)) {
          this.registry.soundEntities.set(sid as SoundId, meta);
        }
      }
    }
  }

  bindSession(
    header: JournalHeaderLine,
    session: KernelSession,
    alreadyPersistedHeader = false,
  ): void {
    this.header = header;
    this.session = session;
    this.persistedHeader = alreadyPersistedHeader;
    this.syncedJournalCursor = session.getJournalCursor();
  }

  recordSoundEntityMeta(meta: AcceptedSoundMetadata): void {
    this.registry.soundEntities.set(meta.soundId, meta);
    this.pendingMetaSoundEntities ??= {};
    this.pendingMetaSoundEntities[meta.soundId] = meta;
  }

  syncJournalRecords(): void {
    if (!this.session) return;
    const journal = this.session.getJournal();
    while (this.syncedJournalCursor < journal.length) {
      const entry = journal[this.syncedJournalCursor]!;
      this.syncedJournalCursor += 1;
      const isLast = this.syncedJournalCursor === journal.length;
      const soundEntities =
        isLast && this.pendingMetaSoundEntities ? this.pendingMetaSoundEntities : undefined;
      if (isLast) {
        this.pendingMetaSoundEntities = null;
      }
      this.records.push({
        format: TEMPO_JOURNAL_FORMAT,
        version: TEMPO_JOURNAL_VERSION,
        seq: ++this.lastSeq,
        entry,
        ...(soundEntities ? { meta: { soundEntities } } : {}),
      });
    }
    if (this.pendingMetaSoundEntities) {
      const soundEntities = this.pendingMetaSoundEntities;
      this.pendingMetaSoundEntities = null;
      this.records.push({
        format: TEMPO_JOURNAL_FORMAT,
        version: TEMPO_JOURNAL_VERSION,
        seq: ++this.lastSeq,
        meta: { soundEntities },
      });
    }
  }

  setReady(nextReady: boolean): void {
    this.syncJournalRecords();
    if (this.ready === nextReady) return;
    this.ready = nextReady;
    this.records.push({
      format: TEMPO_JOURNAL_FORMAT,
      version: TEMPO_JOURNAL_VERSION,
      seq: ++this.lastSeq,
      meta: { ready: nextReady },
    });
  }

  get currentLastSeq(): number {
    this.syncJournalRecords();
    return this.lastSeq;
  }

  get recordCount(): number {
    this.syncJournalRecords();
    return this.records.length;
  }

  exportNdjson(): string {
    this.syncJournalRecords();
    const lines: PersistedJournalLine[] = [...(this.header ? [this.header] : []), ...this.records];
    return serializeJournalNdjson(lines);
  }

  canUndo(): boolean {
    if (!this.session) return false;
    const st = this.session.getState();
    for (let i = st.undoStack.length - 1; i >= 0; i -= 1) {
      const tid = st.undoStack[i]!;
      if (st.retractedTxIds.has(tid) || st.orphanedTxIds.has(tid)) continue;
      const tx = st.trace.find((t) => t.txId === tid);
      if (tx && tx.label !== "applyDraft") return true;
    }
    return false;
  }

  canRedo(): boolean {
    if (!this.session) return false;
    const st = this.session.getState();
    for (let i = st.redoStack.length - 1; i >= 0; i -= 1) {
      const tid = st.redoStack[i]!;
      if (st.retractedTxIds.has(tid)) return true;
    }
    return false;
  }

  hasDraftLoaded(): boolean {
    if (!this.session) return false;
    const st = this.session.getState();
    return st.trace.some(
      (tx) =>
        tx.label === "applyDraft" &&
        !st.retractedTxIds.has(tx.txId) &&
        !st.orphanedTxIds.has(tx.txId),
    );
  }

  hasUserMutations(): boolean {
    if (!this.session) return false;
    const st = this.session.getState();
    return st.trace.some(
      (tx) =>
        tx.label !== "applyDraft" &&
        !st.retractedTxIds.has(tx.txId) &&
        !st.orphanedTxIds.has(tx.txId),
    );
  }

  beginLayer(layer: TriggerLayer): number {
    const entry = this.layerActivity[layer];
    entry.inFlightCount += 1;
    entry.generation += 1;
    return entry.generation;
  }

  endLayer(layer: TriggerLayer): void {
    const entry = this.layerActivity[layer];
    entry.inFlightCount = Math.max(0, entry.inFlightCount - 1);
  }

  dispose(): void {
    this.disposed = true;
    this.session?.dispose();
  }

  isCurrent(): boolean {
    if (this.disposed) return false;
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
    if (this.disposed) {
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
   * Advances `persistedHeader` & `persistedRecordCount` ONLY after `traceWriter.append` resolves,
   * retrying the full unsaved suffix on transient failures.
   */
  flushTrace(): Promise<void> {
    if (!this.isCurrent()) {
      return Promise.resolve();
    }
    const task = this.flushChain.then(async () => {
      this.syncJournalRecords();
      const needHeader = Boolean(this.header && !this.persistedHeader);
      const targetRecordCount = this.records.length;
      const unsavedRecords = this.records.slice(this.persistedRecordCount, targetRecordCount);
      if (!needHeader && unsavedRecords.length === 0) return;

      const toWrite: PersistedJournalLine[] = [
        ...(needHeader && this.header ? [this.header] : []),
        ...unsavedRecords,
      ];
      if (toWrite.length === 0) return;

      this.assertValidBeforeWrite();
      const appendOptions: TraceAppendOptions = {
        ...(this.boundStateDir.length > 0 ? { expectedStateDir: this.boundStateDir } : {}),
        assertValid: () => this.assertValidBeforeWrite(),
      };
      await this.traceWriter.append(this.tracePath, toWrite, appendOptions);
      if (needHeader) {
        this.persistedHeader = true;
      }
      this.persistedRecordCount = targetRecordCount;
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
      song_open: {
        inFlight: this.layerActivity.song_open.inFlightCount > 0,
        generation: this.layerActivity.song_open.generation,
      },
      micro_assist: {
        inFlight: this.layerActivity.micro_assist.inFlightCount > 0,
        generation: this.layerActivity.micro_assist.generation,
      },
      heavy_recompute: {
        inFlight: this.layerActivity.heavy_recompute.inFlightCount > 0,
        generation: this.layerActivity.heavy_recompute.generation,
      },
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

function validateSoundAuditionMode(value: unknown): SoundAuditionMode {
  const m = value === undefined || value === null || value === "" ? "solo" : String(value);
  if (!(SOUND_AUDITION_MODES as readonly string[]).includes(m)) {
    throw new Error(`Invalid mode "${m}". Expected one of: ${SOUND_AUDITION_MODES.join(", ")}.`);
  }
  return m as SoundAuditionMode;
}

function normalizeSnapRole(role: string | undefined): SnapRole {
  if (role && SNAP_ROLE_SET.has(role)) {
    return role as SnapRole;
  }
  return "transient_attack";
}

function normalizeSoundSourceRole(raw: unknown): SoundSourceRole | undefined {
  if (typeof raw === "string" && SOUND_SOURCE_ROLE_SET.has(raw)) {
    return raw as SoundSourceRole;
  }
  return undefined;
}

function landmarkLabelForRole(role: SnapRole, targetKind?: string, deltaUs = 0): string {
  if (targetKind === "sound_start" || targetKind === "candidate_start") {
    if (role === "transient_attack") return deltaUs < 0 ? "Prev attack" : "Attack transient";
    if (role === "p_center") return deltaUs < 0 ? "Prev swell" : "Entry swell";
    if (role === "harmonic_change") return "Chord entry";
    return "Attack transient";
  }
  if (targetKind === "sound_end" || targetKind === "candidate_end") {
    if (role === "release") return "Decay end";
    if (role === "harmonic_change") return "Harmony handoff";
    if (role === "transient_attack") return "Next transient";
    return "Tail end";
  }
  if (role === "transient_attack") return "Transient attack";
  if (role === "p_center") return "Perceptual center";
  if (role === "harmonic_change") return "Harmonic change";
  return "Sound release";
}

export type SnapTargetBarKind =
  | "beat"
  | "boundary"
  | "sound_start"
  | "sound_end"
  | "candidate_start"
  | "candidate_end";

/**
 * Curates at most 2 preceding (`←`) and 2 succeeding (`→`) semantically clear snap options
 * (`<= 4` total, minimum `15 ms` apart) tailored to `targetKind` (`start` vs `end` vs `beat`).
 */
export function curateSemanticSnapOptions(
  rawLandmarks: readonly SnapCandidate[],
  originUs: number,
  options: {
    targetKind?: SnapTargetBarKind | undefined;
    startUs?: number | undefined;
    endUs?: number | undefined;
    minSpacingUs?: number | undefined;
    maxDistanceUs?: number | undefined;
    generation?: number | undefined;
    state?: KernelState | null | undefined;
    barId?: string | undefined;
  } = {},
): LandmarkSnapOptionView[] {
  const targetKind = options.targetKind;
  const minSpacingUs = Math.max(1_000, options.minSpacingUs ?? 15_000);
  const gen = options.generation ?? 1;
  const isStart = targetKind === "sound_start" || targetKind === "candidate_start";
  const isEnd = targetKind === "sound_end" || targetKind === "candidate_end";

  if (targetKind !== undefined) {
    const validInput = rawLandmarks.filter((c) => {
      const atUs = Number(c.atUs);
      if (!Number.isFinite(atUs) || atUs < 0) return false;
      if ((isStart || isEnd) && Math.abs(atUs - originUs) < 500) return false;
      return true;
    });
    if (validInput.length === 0) return [];

    let maxCoord = Math.max(0, originUs, options.endUs ?? 0, options.startUs ?? 0);
    let maxDistObserved = 300_000;
    for (const c of validInput) {
      const atUs = Number(c.atUs);
      if (atUs > maxCoord) maxCoord = atUs;
      const dist = Math.abs(atUs - originUs);
      if (dist > maxDistObserved) maxDistObserved = dist;
    }
    const maxDistanceUs = Math.max(1_000, options.maxDistanceUs ?? maxDistObserved);
    const durUs = maxCoord + 1_000_000;
    const clampedOrigin = Math.max(0, originUs);

    let evalState: KernelState;
    let bar: SnapBarTarget;
    if (
      targetKind === "boundary" &&
      options.state &&
      options.barId &&
      options.state.boundaries.has(options.barId as BoundaryId)
    ) {
      evalState = options.state;
      bar = { kind: "boundary", id: options.barId as BoundaryId };
    } else {
      const baseState = createInitialKernelState(
        {
          audioHash: "snap_eval",
          sampleRateHz: 48_000,
          sampleCount: sampleIndex(Math.max(48_000, Math.ceil((durUs / 1_000_000) * 48_000))),
          durationUs: us(durUs),
        },
        { rootSegmentId: entityId("segment", "s0") },
      );
      if (isStart) {
        const sid = entityId("sound", "s_snap");
        const maxStartUs =
          options.endUs !== undefined ? Math.max(clampedOrigin + 1, options.endUs - 9_999) : durUs;
        const sounds = new Map(baseState.sounds);
        sounds.set(sid, {
          id: sid,
          startUs: us(clampedOrigin),
          endUs: us(maxStartUs),
          endKind: "observed",
          provenance: { kind: "import" },
          anchors: [{ role: "transient_attack", atUs: us(clampedOrigin) }],
          revision: revision(1),
        });
        evalState = { ...baseState, sounds };
        bar = { kind: "sound_start", id: sid };
      } else if (isEnd) {
        const sid = entityId("sound", "s_snap");
        const minEndUs = options.startUs !== undefined ? Math.max(0, options.startUs + 10_000) : 0;
        const effEndUs = Math.max(minEndUs + 1, clampedOrigin);
        const sounds = new Map(baseState.sounds);
        sounds.set(sid, {
          id: sid,
          startUs: us(minEndUs),
          endUs: us(effEndUs),
          endKind: "observed",
          provenance: { kind: "import" },
          anchors: [{ role: "transient_attack", atUs: us(minEndUs) }],
          revision: revision(1),
        });
        evalState = { ...baseState, sounds };
        bar = { kind: "sound_end", id: sid };
      } else if (targetKind === "boundary") {
        const bid = entityId("boundary", "b_snap");
        const bndAt = Math.min(durUs - 1, Math.max(1, clampedOrigin));
        const sLeft = entityId("segment", "s_left");
        const sRight = entityId("segment", "s_right");
        const boundaries = new Map(baseState.boundaries);
        boundaries.set(bid, {
          id: bid,
          atUs: us(bndAt),
          provenance: { kind: "import" },
          revision: revision(1),
        });
        evalState = {
          ...baseState,
          boundaries,
          segments: [
            { ...baseState.segments[0]!, id: sLeft, startUs: us(0), endUs: us(bndAt) },
            { ...baseState.segments[0]!, id: sRight, startUs: us(bndAt), endUs: us(durUs) },
          ],
        };
        bar = { kind: "boundary", id: bid };
      } else {
        const bid = entityId("beat", "bt_snap");
        const beats = new Map(baseState.beats);
        beats.set(bid, {
          id: bid,
          atUs: us(clampedOrigin),
          provenance: { kind: "import" },
          revision: revision(1),
        });
        evalState = { ...baseState, beats };
        bar = { kind: "beat", id: bid };
      }
    }

    let sem = resolveSemanticBarSnaps(evalState, bar, {
      atUs: us(clampedOrigin),
      candidates: validInput,
      maxDistanceUs,
      minSeparationUs: minSpacingUs,
      maxBefore: 2,
      maxAfter: 2,
    });
    if (isEnd && sem.before.length === 0 && sem.after.length === 0) {
      sem = resolveSemanticBarSnaps(evalState, bar, {
        atUs: us(clampedOrigin),
        candidates: validInput,
        maxDistanceUs,
        minSeparationUs: minSpacingUs,
        maxBefore: 2,
        maxAfter: 2,
        roles: SNAP_ROLES,
      });
    }

    // Enforce >= minSpacingUs across the origin boundary as well as within each side
    const combinedRanked = [...sem.before, ...sem.after].sort(
      (a, b) =>
        Number(a.distanceUs) - Number(b.distanceUs) ||
        b.candidate.confidence - a.candidate.confidence ||
        Number(a.atUs) - Number(b.atUs),
    );
    const chosen: SnapCandidate[] = [];
    for (const res of combinedRanked) {
      const atUs = Number(res.atUs);
      if (chosen.every((existing) => Math.abs(Number(existing.atUs) - atUs) >= minSpacingUs)) {
        chosen.push(res.candidate);
      }
    }

    if (isStart || isEnd) {
      chosen.sort((a, b) => Number(a.atUs) - Number(b.atUs));
    } else {
      chosen.sort(
        (a, b) =>
          Math.abs(Number(a.atUs) - originUs) - Math.abs(Number(b.atUs) - originUs) ||
          b.confidence - a.confidence,
      );
    }

    return chosen.slice(0, 4).map((c, idx) => {
      const atUs = Number(c.atUs);
      const deltaUs = atUs - originUs;
      return {
        id: `lm_${gen}_${idx + 1}`,
        role: c.role,
        atUs,
        targetSec: usToSec(c.atUs),
        deltaMs: Number((deltaUs / 1000).toFixed(2)),
        confidence: c.confidence,
        label: landmarkLabelForRole(c.role, targetKind, deltaUs),
        ...(c.soundId !== undefined ? { soundId: c.soundId } : {}),
        ...(c.spanEndUs !== undefined ? { spanEndUs: Number(c.spanEndUs) } : {}),
      };
    });
  }

  const filtered = rawLandmarks.filter((c) => Number.isFinite(Number(c.atUs)));
  const preceding = filtered
    .filter((c) => Number(c.atUs) < originUs)
    .sort(
      (a, b) =>
        originUs - Number(a.atUs) - (originUs - Number(b.atUs)) || b.confidence - a.confidence,
    );
  const succeeding = filtered
    .filter((c) => Number(c.atUs) >= originUs)
    .sort(
      (a, b) =>
        Number(a.atUs) - originUs - (Number(b.atUs) - originUs) || b.confidence - a.confidence,
    );

  const chosen: SnapCandidate[] = [];
  const canAcceptAt = (atUs: number) =>
    chosen.every((existing) => Math.abs(Number(existing.atUs) - atUs) >= minSpacingUs);

  let preCount = 0;
  for (const cand of preceding) {
    if (preCount >= 2) break;
    const atUs = Number(cand.atUs);
    if (canAcceptAt(atUs)) {
      chosen.push(cand);
      preCount += 1;
    }
  }

  let postCount = 0;
  for (const cand of succeeding) {
    if (postCount >= 2) break;
    const atUs = Number(cand.atUs);
    if (canAcceptAt(atUs)) {
      chosen.push(cand);
      postCount += 1;
    }
  }

  chosen.sort(
    (a, b) =>
      Math.abs(Number(a.atUs) - originUs) - Math.abs(Number(b.atUs) - originUs) ||
      b.confidence - a.confidence,
  );

  return chosen.slice(0, 4).map((c, idx) => {
    const atUs = Number(c.atUs);
    const deltaUs = atUs - originUs;
    return {
      id: `lm_${gen}_${idx + 1}`,
      role: c.role,
      atUs,
      targetSec: usToSec(c.atUs),
      deltaMs: Number((deltaUs / 1000).toFixed(2)),
      confidence: c.confidence,
      label: landmarkLabelForRole(c.role, targetKind, deltaUs),
      ...(c.soundId !== undefined ? { soundId: c.soundId } : {}),
      ...(c.spanEndUs !== undefined ? { spanEndUs: Number(c.spanEndUs) } : {}),
    };
  });
}

function cleanCharacteristics(
  raw:
    | {
        pitchHz?: number | null | undefined;
        brightness?: number | null | undefined;
        loudnessDb?: number | null | undefined;
      }
    | undefined,
): SoundCharacteristics | undefined {
  if (!raw) return undefined;
  const out: { pitchHz?: number; brightness?: number; loudnessDb?: number } = {};
  if (typeof raw.pitchHz === "number" && Number.isFinite(raw.pitchHz) && raw.pitchHz > 0) {
    out.pitchHz = Number(raw.pitchHz.toFixed(2));
  }
  if (typeof raw.brightness === "number" && Number.isFinite(raw.brightness)) {
    out.brightness = Number(raw.brightness.toFixed(4));
  }
  if (typeof raw.loudnessDb === "number" && Number.isFinite(raw.loudnessDb)) {
    out.loudnessDb = Number(raw.loudnessDb.toFixed(2));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeSoundAnchors(
  rawAnchors: ReadonlyArray<{ role: string; atUs: number; confidence?: number }>,
  startUs: number,
  endUs: number,
): SoundAnchor[] {
  const mapped = rawAnchors.map((a) => {
    const role = normalizeSnapRole(a.role);
    const clampedAt = Math.min(endUs, Math.max(startUs, Math.round(a.atUs)));
    const conf =
      typeof a.confidence === "number" && Number.isFinite(a.confidence)
        ? Math.min(1, Math.max(0, Number(a.confidence.toFixed(4))))
        : 0.85;
    return {
      role,
      atUs: us(clampedAt),
      confidence: conf,
    };
  });
  if (mapped.length === 0) {
    return [{ role: "transient_attack", atUs: us(startUs), confidence: 0.9 }];
  }
  return mapped;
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
  readonly corpus: TempoCorpusIndex;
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

/**
 * Commits an initial `applyDraft` transaction onto `session` preserving `break` / `free` regimes
 * from `daemon.analyze` while keeping `hasHumanProtection === false` and `canUndo() === false`.
 */
function commitInitialDraftToSession(
  host: SongSessionHost,
  session: KernelSession,
  analyzed: DaemonAnalyzeResponse,
): void {
  const st = session.getState();
  const durUs = Number(st.audio.durationUs);
  let counter = st.nextEntityCounter;
  const take = <K extends "segment" | "boundary" | "sound" | "beat">(k: K, explicit?: string) => {
    if (explicit !== undefined) {
      counter = bumpEntityCounter(counter, explicit);
      return entityId(k, explicit);
    }
    return entityId(k, `e${counter++}`);
  };

  const rootSegId = take("segment");
  const ops: DeltaOp[] = [{ kind: "reset_entities", rootSegmentId: rootSegId }];
  const createdIds: string[] = [rootSegId];

  // Sounds from initial onset analysis
  for (const s of analyzed.sounds ?? []) {
    const startUs = Math.min(
      Math.max(0, durUs - 2_000),
      Math.max(0, Math.round(s.timeSec * 1_000_000)),
    );
    const endUs = Math.min(durUs, Math.max(startUs + 1_000, startUs + 60_000));
    if (endUs <= startUs || endUs > durUs) continue;
    const sid = take("sound", s.id);
    createdIds.push(sid);
    const role = normalizeSnapRole(s.role);
    ops.push({
      kind: "upsert_sound",
      id: sid,
      startUs: us(startUs),
      endUs: us(endUs),
      endKind: "estimated",
      provenanceKind: "import",
      anchors: [{ role, atUs: us(startUs), confidence: s.strength ?? 0.8 }],
    });
    host.registry.soundEntities.set(sid, {
      soundId: sid,
      label: "Detected onset",
      kind: "draft",
      canSplitSublayers: false,
    });
  }

  // Segments & interior boundaries
  const sortedDraftSegs = [...(analyzed.segments ?? [])].sort((a, b) => a.t0 - b.t0);
  const bndPoints: Array<{ atUs: number; leftRegime: SegmentRegime; rightRegime: SegmentRegime }> =
    [];
  for (let i = 1; i < sortedDraftSegs.length; i += 1) {
    const prev = sortedDraftSegs[i - 1]!;
    const cur = sortedDraftSegs[i]!;
    const atUs = Math.round(cur.t0 * 1_000_000);
    if (atUs <= 50_000 || atUs >= durUs - 50_000) continue;
    if (bndPoints.length > 0 && atUs <= bndPoints.at(-1)!.atUs + 50_000) continue;
    bndPoints.push({ atUs, leftRegime: prev.regime, rightRegime: cur.regime });
  }

  if (bndPoints.length === 0) {
    const singleRegime = sortedDraftSegs[0]?.regime ?? "auto";
    if (singleRegime !== "auto") {
      ops.push({
        kind: "update_segment",
        id: rootSegId,
        regime: singleRegime,
        kinematics: singleRegime === "free" ? "rubato" : "unknown",
      });
    }
  } else {
    let currentRightSegId = rootSegId;
    for (let i = 0; i < bndPoints.length; i += 1) {
      const bp = bndPoints[i]!;
      const bid = take("boundary");
      const lId = take("segment");
      const rId = take("segment");
      createdIds.push(bid, lId, rId);
      ops.push({
        kind: "place_boundary",
        id: bid,
        atUs: us(bp.atUs),
        provenanceKind: "import",
        leftSegmentId: lId,
        rightSegmentId: rId,
      });
      if (bp.leftRegime !== "auto") {
        ops.push({
          kind: "update_segment",
          id: lId,
          regime: bp.leftRegime,
          kinematics: bp.leftRegime === "free" ? "rubato" : "unknown",
        });
      }
      currentRightSegId = rId;
      if (i === bndPoints.length - 1 && bp.rightRegime !== "auto") {
        ops.push({
          kind: "update_segment",
          id: currentRightSegId,
          regime: bp.rightRegime,
          kinematics: bp.rightRegime === "free" ? "rubato" : "unknown",
        });
      }
    }
  }

  // Beats from BeatThis / DSP draft
  const seenBeatUs = new Set<number>();
  for (const b of analyzed.beats ?? []) {
    const atUs = Math.min(durUs, Math.max(0, Math.round(b.timeSec * 1_000_000)));
    if (seenBeatUs.has(atUs)) continue;
    seenBeatUs.add(atUs);
    const bid = take("beat", b.id);
    createdIds.push(bid);
    ops.push({
      kind: "upsert_beat",
      id: bid,
      atUs: us(atUs),
      provenanceKind: "import",
    });
  }

  session.commitCustomUserDelta({
    label: "applyDraft",
    delta: { ops },
    createdIds,
  });
}

export function createTempoService(options: TempoServiceOptions = {}): TempoService {
  const env = options.env ?? process.env;
  const maxActiveHosts = Math.max(1, options.maxActiveHosts ?? DEFAULT_MAX_ACTIVE_HOSTS);
  const store = new TempoWorkspaceStore();
  const corpus = new TempoCorpusIndex(options.corpusRoots, env);
  const daemon = new TempoDaemonClient({
    env,
    ...(options.maxCachedTracks !== undefined ? { maxCachedTracks: options.maxCachedTracks } : {}),
  });

  const resolvedTriggerPolicy: TriggerPolicy = {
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

  interface CachedAuditionEntry extends AuditionRenderMeta {
    wavBytes: Buffer;
  }

  interface CachedSoundAuditionEntry {
    wavBytes: Buffer;
    startUs: number;
    endUs: number;
    soundStartUs: number;
    soundEndUs: number;
    sampleRateHz: number;
    sampleCount: number;
  }

  const hosts = new Map<string, SongSessionHost>();
  const hostInitLocks = new Map<string, Promise<SongSessionHost>>();
  const auditionCache = new Map<string, CachedAuditionEntry>();
  const soundAuditionCache = new Map<string, CachedSoundAuditionEntry>();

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

  function buildSpecialistsForHost(host: SongSessionHost): SpecialistRegistry {
    return {
      evidence: async (ctx) => {
        const audioMeta = ctx.reader.audio();
        const song = store.getSong(host.songId);
        const prepared = await daemon.prepare(
          song.audioPath,
          ctx.signal,
          song.audioSha256 ? { audioSha256: song.audioSha256 } : undefined,
        );
        return {
          audioHash: ctx.audioHash,
          durationUs: audioMeta.durationUs,
          frameCount: Math.max(1, Math.round(prepared.durationSec * prepared.sampleRate)),
        };
      },

      landmarks: async (ctx) => {
        // Synchronous ReadStamp tracking before await!
        const persistedSounds = ctx.reader.soundsInRange(ctx.scope);
        const fromSounds: SnapCandidate[] = persistedSounds.flatMap((s) =>
          s.anchors.map((a) => ({
            role: a.role,
            atUs: a.atUs,
            confidence: a.confidence ?? 1,
            soundId: s.id,
            spanEndUs: s.endUs,
          })),
        );

        const song = store.getSong(host.songId);
        const daemonRes = await daemon.suggestLandmarks(
          song.audioPath,
          {
            startUs: Number(ctx.scope.startUs),
            endUs: Number(ctx.scope.endUs),
            audioHash: song.audioSha256 || undefined,
          },
          ctx.signal,
        );

        const durUs = Number(host.session?.getState().audio.durationUs ?? 0);
        const acoustic: SnapCandidate[] = daemonRes.landmarks
          .map((lm) => ({
            role: normalizeSnapRole(lm.role),
            atUs: us(Math.min(durUs, Math.max(0, Math.round(lm.atUs)))),
            confidence: Math.min(1, Math.max(0, Number(lm.confidence))),
          }))
          .filter((lm) => lm.atUs >= ctx.scope.startUs && lm.atUs <= ctx.scope.endUs);

        return [...fromSounds, ...acoustic];
      },

      sounds: async (ctx) => {
        const query = ctx.reason ? host.pendingSoundQueries.get(ctx.reason) : undefined;
        if (!query) {
          ctx.reader.soundsInRange(ctx.scope);
          return [];
        }

        // CRITICAL: Call ctx.reader.soundsInRange(expandedRange) SYNCHRONOUSLY before awaiting Python RPC!
        const audioMeta = ctx.reader.audio();
        const durUs = Number(audioMeta.durationUs);
        const expLo = Math.max(0, query.windowStartUs - 500_000);
        const expHi = Math.min(durUs, query.windowEndUs + 500_000);
        const expandedRange = rangeUs(expLo, Math.max(expLo, expHi));
        const overlappingAccepted = ctx.reader.soundsInRange(expandedRange);
        const acceptedPayload = overlappingAccepted
          .filter((s) => s.provenance.kind !== "import")
          .map((s) => ({
            id: s.id,
            startUs: Number(s.startUs),
            endUs: Number(s.endUs),
            pitchHz: s.characteristics?.pitchHz ?? null,
          }));

        const song = store.getSong(host.songId);
        const guessed = await daemon.guessSounds(
          {
            audioPath: song.audioPath,
            clickUs: query.clickUs,
            windowStartUs: query.windowStartUs,
            windowEndUs: query.windowEndUs,
            ...(query.clampedStartUs !== undefined ? { clampedStartUs: query.clampedStartUs } : {}),
            ...(query.clampedEndUs !== undefined ? { clampedEndUs: query.clampedEndUs } : {}),
            acceptedSounds: acceptedPayload,
            rejectedCandidateIds: query.rejectedCandidateIds,
            ...(query.parentCandidateId !== undefined
              ? { parentCandidateId: query.parentCandidateId }
              : {}),
            ...(query.refineMode !== undefined ? { refineMode: query.refineMode } : {}),
            audioHash: song.audioSha256 || undefined,
          },
          ctx.signal,
        );

        if (guessed.versions.length === 0) {
          return [];
        }

        const tag = query.tag;
        const proposalId = entityId("offer_proposal", `sgp_${tag}`);
        const altGroup = `sg_alt_${tag}`;
        const prevPropId = host.registry.activeSoundProposal?.proposalId;

        const groupDrafts: OfferGroupDraft[] = [];
        const stagedGroups: SoundGroupMetadata[] = [];
        const stagedOffers: SoundOfferMetadata[] = [];

        const mapItemToOfferDraft = (
          item: DaemonGuessedSoundItem,
          groupId: OfferGroupId,
          versionKind: SoundVersionKind,
          vIdx: number,
          iIdx: number,
        ): OfferDraft | null => {
          const itemStart = Math.min(
            Math.max(0, durUs - 1_000),
            Math.max(0, Math.round(item.startUs)),
          );
          const itemEnd = Math.min(durUs, Math.max(itemStart + 1_000, Math.round(item.endUs)));
          if (itemEnd <= itemStart || itemEnd > durUs) return null;

          const offerId = entityId("offer", `sgo_${tag}_${vIdx + 1}_${iIdx + 1}`);
          const soundId = entityId("sound", `sgs_${tag}_${vIdx + 1}_${iIdx + 1}`);
          const anchors = normalizeSoundAnchors(item.anchors ?? [], itemStart, itemEnd);
          const characteristics = cleanCharacteristics(item.characteristics);
          const itemSourceRole = normalizeSoundSourceRole(item.sourceRole);

          stagedOffers.push({
            offerId,
            groupId,
            soundId,
            candidateId: item.candidateId,
            auditionCandidateId: item.candidateId,
            ...(itemSourceRole !== undefined ? { sourceRole: itemSourceRole } : {}),
            label: item.label,
            kind: versionKind,
            startUs: itemStart,
            endUs: itemEnd,
            endKind: item.endKind,
            anchors: anchors.map((a) => ({
              role: a.role,
              atUs: Number(a.atUs),
              timeSec: usToSec(a.atUs),
              confidence: a.confidence ?? 0.85,
            })),
            canSplitSublayers: Boolean(item.canSplitSublayers),
            ...(characteristics !== undefined ? { characteristics } : {}),
          });

          return {
            id: offerId,
            scope: { kind: "span", range: rangeUs(itemStart, itemEnd) },
            summary: item.label,
            delta: {
              ops: [
                {
                  kind: "upsert_sound",
                  id: soundId,
                  startUs: us(itemStart),
                  endUs: us(itemEnd),
                  endKind: item.endKind,
                  // provenanceKind MUST stay omitted on Offer ops!
                  anchors,
                  ...(characteristics !== undefined ? { characteristics } : {}),
                  ...(versionKind === "chord_split" ? { voiceGroupId: groupId } : {}),
                },
              ],
            },
          };
        };

        const cleanVersions = guessed.versions
          .filter(
            (ver) =>
              ver.kind !== "residual_complement" &&
              !/unexplained residual|background residual/i.test(ver.label),
          )
          .slice(0, 5);
        const effectiveVersions =
          cleanVersions.length > 0 ? cleanVersions : guessed.versions.slice(0, 5);

        for (let vIdx = 0; vIdx < effectiveVersions.length; vIdx += 1) {
          const ver = effectiveVersions[vIdx]!;
          const groupId = entityId("offer_group", `sgg_${tag}_${vIdx + 1}`);
          const offers: OfferDraft[] = [];
          for (let iIdx = 0; iIdx < ver.items.length; iIdx += 1) {
            const draft = mapItemToOfferDraft(ver.items[iIdx]!, groupId, ver.kind, vIdx, iIdx);
            if (draft) offers.push(draft);
          }
          if (offers.length === 0) continue;

          const vStart = Math.min(Math.max(0, durUs - 1_000), Math.max(0, Math.round(ver.startUs)));
          const vEnd = Math.min(durUs, Math.max(vStart + 1_000, Math.round(ver.endUs)));
          const verSourceRole =
            normalizeSoundSourceRole(ver.sourceRole) ??
            stagedOffers.find((o) => o.groupId === groupId)?.sourceRole;

          stagedGroups.push({
            groupId,
            proposalId,
            versionIndex: groupDrafts.length + 1,
            ...(verSourceRole !== undefined ? { sourceRole: verSourceRole } : {}),
            label: ver.label,
            kind: ver.kind,
            confidence: ver.confidence,
            auditionCandidateId: ver.auditionCandidateId,
            startUs: vStart,
            endUs: vEnd,
            canSplitSublayers: ver.items.some((it) => it.canSplitSublayers),
          });

          groupDrafts.push({
            id: groupId,
            kind: ver.kind,
            label: ver.label,
            scope: { kind: "span", range: rangeUs(vStart, vEnd) },
            alternativeGroup: altGroup,
            offers,
          });
        }

        if (groupDrafts.length === 0) return [];

        host.stagedSoundProposals.set(tag, {
          proposalId,
          clickUs: guessed.query.clickUs,
          windowStartUs: guessed.query.windowStartUs,
          windowEndUs: guessed.query.windowEndUs,
          rejectedCandidateIds: [...query.rejectedCandidateIds],
          ...(query.refineMode !== undefined ? { refineMode: query.refineMode } : {}),
          groups: stagedGroups,
          offers: stagedOffers,
        });

        const propLo = Math.min(durUs, Math.max(0, Math.round(guessed.query.windowStartUs)));
        const propHi = Math.min(durUs, Math.max(propLo, Math.round(guessed.query.windowEndUs)));

        const proposalDraft: ProposalDraft = {
          id: proposalId,
          lane: "micro_assist",
          scope: { kind: "span", range: rangeUs(propLo, propHi) },
          summary: "Sound layer candidates",
          ...(prevPropId ? { supersedesProposals: [prevPropId] } : {}),
          groups: groupDrafts,
        };

        return [proposalDraft];
      },

      progression: async (ctx) => {
        // CRITICAL: Read all scope entities + constraints + kept regions SYNCHRONOUSLY before await!
        const audioMeta = ctx.reader.audio();
        const durUs = Number(audioMeta.durationUs);
        const durSec = usToSec(audioMeta.durationUs);
        const constraints = ctx.constraints;
        const kept = ctx.kept;
        const scopeBeats = ctx.reader.beatsInRange(ctx.scope);
        const scopeUnbeats = ctx.reader.unbeatsInRange(ctx.scope);
        const scopeSounds = ctx.reader.soundsInRange(ctx.scope);
        const scopeSegments = ctx.reader.segmentsInRange(ctx.scope);
        const scopeSpans = ctx.reader.spansInRange(ctx.scope);
        void constraints;
        void scopeSounds;

        const fullState = host.session!.getState();
        const allSegments = fullState.segments.map((s) => ({
          id: s.id,
          t0: usToSec(s.startUs),
          t1: usToSec(s.endUs),
          regime: s.regime,
          kept: s.approval !== undefined,
        }));
        const allBeats = Array.from(fullState.beats.values())
          .sort((a, b) => a.atUs - b.atUs)
          .map((b) => ({
            id: b.id,
            timeSec: usToSec(b.atUs),
            source: b.provenance.kind === "user" ? "user" : "draft",
          }));
        const allUnbeats = Array.from(fullState.unbeats.values()).map((u) => ({
          id: u.id,
          timeSec: usToSec(u.atUs),
        }));

        const keepLocks = kept.map((k) => ({
          t0: usToSec(k.range.startUs),
          t1: usToSec(k.range.endUs),
        }));
        const beatGuides = scopeBeats
          .filter((b) => b.intent !== undefined || b.provenance.kind === "user")
          .map((b) => ({
            beatId: b.id,
            timeSec: usToSec(b.atUs),
            toleranceSec: b.intent === "clamp" ? 0.002 : 0.025,
          }));
        const unbeatCues = scopeUnbeats.map((u) => ({
          unbeatId: u.id,
          timeSec: usToSec(u.atUs),
          radiusSec: 0.04,
        }));
        const freeIntervals = [
          ...scopeSegments
            .filter((s) => s.regime === "free")
            .map((s) => ({ t0: usToSec(s.startUs), t1: usToSec(s.endUs) })),
          ...scopeSpans
            .filter((sp) => sp.policy === "free")
            .map((sp) => ({ t0: usToSec(sp.startUs), t1: usToSec(sp.endUs) })),
        ];

        const isWholeSong = Number(ctx.scope.startUs) <= 0 && Number(ctx.scope.endUs) >= durUs;
        const song = store.getSong(host.songId);
        const daemonRes = await daemon.recompute(
          {
            audioPath: song.audioPath,
            ...(song.audioSha256 ? { audioSha256: song.audioSha256 } : {}),
            scope: isWholeSong
              ? "song"
              : { t0: usToSec(ctx.scope.startUs), t1: usToSec(ctx.scope.endUs) },
            reason: ctx.reason ?? "User requested recompute",
            state: {
              durationSec: durSec,
              segments: allSegments,
              beats: allBeats,
              unbeats: allUnbeats,
            },
            constraints: {
              keepLocks,
              beatGuides,
              unbeatCues,
              freeIntervals,
            },
          },
          ctx.signal,
        );

        if (daemonRes.offers.length === 0) return [];

        const liveState = host.session!.getState();
        const isLockedUs = (atUs: number): boolean =>
          kept.some((k) => atUs >= k.range.startUs && atUs <= k.range.endUs);

        const runTag = `${Date.now().toString(36)}_${randomUUID().slice(0, 5)}`;
        const proposalId = entityId("offer_proposal", `pprop_${runTag}`);
        const batchId = daemonRes.batchId ?? `batch_${runTag}`;
        const offerDrafts: OfferDraft[] = [];

        for (let idx = 0; idx < daemonRes.offers.length; idx += 1) {
          const rawOffer = daemonRes.offers[idx]!;
          const offerId = entityId("offer", `poff_${runTag}_${idx + 1}`);
          const ops: DeltaOp[] = [];

          const removeIds = rawOffer.ops.removeBeatIds ?? [];
          for (const remRaw of removeIds) {
            const bId = remRaw as BeatId;
            const existing = liveState.beats.get(bId);
            if (!existing) continue;
            if (existing.intent === "clamp" || isLockedUs(existing.atUs)) continue;
            ops.push({ kind: "remove_beat", id: bId });
          }

          const upserts = rawOffer.ops.upsertBeats ?? [];
          for (let bIdx = 0; bIdx < upserts.length; bIdx += 1) {
            const rawBeat = upserts[bIdx]!;
            const atUs = Math.min(durUs, Math.max(0, Math.round(rawBeat.timeSec * 1_000_000)));
            if (isLockedUs(atUs)) continue;
            // Skip if colliding with a clamped beat or unbeat
            const nearClamp = Array.from(liveState.beats.values()).some(
              (cb) => cb.intent === "clamp" && Math.abs(cb.atUs - atUs) <= 12_000,
            );
            if (nearClamp) continue;

            const candidateExisting = liveState.beats.get(rawBeat.id as BeatId);
            const targetBeatId =
              candidateExisting && candidateExisting.intent !== "clamp"
                ? candidateExisting.id
                : entityId("beat", `pbeat_${runTag}_${idx + 1}_${bIdx + 1}`);

            ops.push({
              kind: "upsert_beat",
              id: targetBeatId,
              atUs: us(atUs),
              // CRITICAL: provenanceKind omitted on Offer ops!
            });
          }

          if (ops.length === 0) continue;

          const writeScopes =
            rawOffer.writeScopes.length > 0
              ? rawOffer.writeScopes
              : [
                  {
                    segmentId: liveState.segments[0]?.id ?? "segment:e1",
                    t0: usToSec(ctx.scope.startUs),
                    t1: usToSec(ctx.scope.endUs),
                  },
                ];
          const minLoUs = Math.min(
            durUs,
            Math.max(0, Math.round(Math.min(...writeScopes.map((w) => w.t0)) * 1_000_000)),
          );
          const maxHiUs = Math.min(
            durUs,
            Math.max(minLoUs, Math.round(Math.max(...writeScopes.map((w) => w.t1)) * 1_000_000)),
          );
          const scopeKind = rawOffer.scopeKind === "cross_region" ? "song" : "segment";

          // Build scoped ReadStamp on exact writeScope so local edits outside writeScopes never stale unrelated offers!
          const { stamp: localStamp } = host.session!.withReadTracking((r) => {
            const sr = rangeUs(minLoUs, maxHiUs);
            r.beatsInRange(sr);
            r.unbeatsInRange(sr);
            r.segmentsInRange(sr);
            r.spansInRange(sr);
          });

          const upsertSummaries = ops
            .filter((o): o is Extract<DeltaOp, { kind: "upsert_beat" }> => o.kind === "upsert_beat")
            .map((o) => ({ id: o.id, timeSec: usToSec(o.atUs) }));
          const removeSummaries = ops
            .filter((o): o is Extract<DeltaOp, { kind: "remove_beat" }> => o.kind === "remove_beat")
            .map((o) => o.id);

          let moved = 0;
          let added = 0;
          for (const ub of upsertSummaries) {
            if (liveState.beats.has(ub.id)) moved += 1;
            else added += 1;
          }
          const parts: string[] = [];
          if (moved > 0) parts.push(`Moves ${moved} beat${moved === 1 ? "" : "s"}`);
          if (added > 0)
            parts.push(
              `${parts.length > 0 ? "adds" : "Adds"} ${added} beat${added === 1 ? "" : "s"}`,
            );
          if (removeSummaries.length > 0) {
            parts.push(
              `${parts.length > 0 ? "removes" : "Removes"} ${removeSummaries.length} beat${removeSummaries.length === 1 ? "" : "s"}`,
            );
          }

          host.registry.pulseOffers.set(offerId, {
            offerId,
            proposalId,
            batchId,
            scopeKind: rawOffer.scopeKind,
            writeScopes,
            ...(rawOffer.optionIndex !== undefined ? { optionIndex: rawOffer.optionIndex } : {}),
            ...(rawOffer.optionCount !== undefined ? { optionCount: rawOffer.optionCount } : {}),
            title: rawOffer.title,
            consequenceSummary: parts.length > 0 ? parts.join(" and ") : "Refines pulse grid",
            advisoryNotes: rawOffer.advisoryNotes ?? [],
          });

          offerDrafts.push({
            id: offerId,
            scope: { kind: scopeKind, range: rangeUs(minLoUs, maxHiUs) },
            readStamp: localStamp,
            supersedeSameScope: true,
            ...(daemonRes.offers.length > 1 ? { alternativeGroup: batchId } : {}),
            summary: rawOffer.title,
            delta: { ops },
          });
        }

        if (offerDrafts.length === 0) return [];
        return [
          {
            id: proposalId,
            lane: "heavy_recompute",
            scope: {
              kind: isWholeSong ? "song" : "segment",
              range: ctx.scope,
            },
            supersedeSameScope: true,
            summary: "Pulse recompute suggestions",
            offers: offerDrafts,
          },
        ];
      },
    };
  }

  async function ensureSessionBound(
    host: SongSessionHost,
    signal?: AbortSignal,
    guard?: CapturedWorkspaceGuard,
  ): Promise<KernelSession> {
    if (host.session) return host.session;
    const song = store.getSong(host.songId);
    const prepared = await daemon.prepare(
      song.audioPath,
      signal,
      song.audioSha256 ? { audioSha256: song.audioSha256 } : undefined,
    );
    signal?.throwIfAborted?.();
    assertHostMatchesLiveWorkspace(
      host,
      guard,
      "Song audio or workspace changed during preparation — reopen song.",
    );
    if (host.session) return host.session;

    const durationUs = Math.max(1, Math.round(prepared.durationSec * 1_000_000));
    const sampleCount = Math.max(1, Math.round(prepared.durationSec * prepared.sampleRate));
    const audioHash =
      song.audioSha256 ||
      createHash("sha256").update(`${song.audioPath}:${durationUs}`).digest("hex");

    const header: JournalHeaderLine = {
      format: TEMPO_JOURNAL_FORMAT,
      version: TEMPO_JOURNAL_VERSION,
      type: "header",
      songId: host.songId,
      audioPath: song.audioPath,
      audio: {
        audioHash,
        sampleRateHz: prepared.sampleRate,
        sampleCount,
        durationUs,
      },
    };
    const audioBinding: AudioBinding = {
      audioHash,
      sampleRateHz: prepared.sampleRate,
      sampleCount: sampleIndex(sampleCount),
      durationUs: us(durationUs),
    };
    const session = createSongKernelSession({
      audio: audioBinding,
      specialists: buildSpecialistsForHost(host),
    });
    host.bindSession(header, session, false);
    return session;
  }

  function effectiveTriggerPolicy(): TriggerPolicy {
    const sample = hosts.values().next().value as SongSessionHost | undefined;
    if (sample) return sample.triggerPolicy;
    return resolvedTriggerPolicy;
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
        workspaceDir: null,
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

  async function parseCanonicalExpectedWorkspaceHeader(
    request: IncomingMessage,
  ): Promise<{ raw: string; canonical: string } | null> {
    const rawExpected = request.headers["x-tempo-workspace-dir"];
    if (typeof rawExpected !== "string" || !rawExpected.trim()) {
      return null;
    }
    let decoded = rawExpected.trim();
    try {
      decoded = decodeURIComponent(decoded).trim();
    } catch {}
    if (!decoded) return null;

    let canonical = decoded;
    try {
      const expanded = fullPath(decoded);
      canonical = await realpath(expanded).catch(() => expanded);
    } catch {}
    return { raw: decoded, canonical };
  }

  async function captureAndVerifyRequestWorkspace(
    request: IncomingMessage,
    captureOptions?: { persist?: boolean },
  ): Promise<CapturedWorkspaceGuard> {
    const parsedHeader = await parseCanonicalExpectedWorkspaceHeader(request);
    await ensureInitialWorkspace({ persist: captureOptions?.persist ?? false });

    if (parsedHeader) {
      if (
        !store.isOpen ||
        (store.currentWorkspaceDir !== parsedHeader.canonical &&
          store.currentWorkspaceDir !== parsedHeader.raw)
      ) {
        throw makeWorkspaceConflictError();
      }
    }

    return {
      expectedHeaderDir: store.currentWorkspaceDir ?? parsedHeader?.canonical ?? null,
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
      return new SongSessionHost({
        songId,
        boundStateDir: stateDir,
        boundWorkspaceDir: workspaceDir,
        tracePath: await store.resolveContainedStatePath("traces", `${songId}.jsonl`),
        boundAudioSha256: song.audioSha256,
        boundTraceEpoch: store.traceEpochFor(songId, stateDir),
        healedOnDisk: false,
        store,
        session: null,
        header: null,
        initialRecords: [],
        persistedHeader: false,
        persistedRecordCount: 0,
        ready: false,
        triggerPolicy: resolvedTriggerPolicy,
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
      if (existing.disposed || fingerprintChanged || epochChanged) {
        hosts.delete(key);
        existing.dispose();
      } else {
        if (healOnDisk && !existing.healedOnDisk) {
          await store.traceWriter.readJournal(existing.tracePath, {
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
          await store.traceWriter.readJournal(resolvedHost.tracePath, {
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
        const loaded = liveSong.pendingTraceRotation
          ? {
              header: null,
              audio: null,
              records: [] as JournalRecordLine[],
              entries: [] as JournalEntry[],
              ready: false,
              lastSeq: 0,
              legacyIncompatible: false,
            }
          : await store.traceWriter.readJournal(tracePath, {
              expectedStateDir: stateDir,
              healOnDisk,
              readOnly: !healOnDisk,
            });
        reassertRequestWorkspace(activeGuard);
        const refreshedSong = store.getSong(songId);
        if (
          store.traceEpochFor(songId, stateDir) !== liveEpoch ||
          refreshedSong.audioSha256 !== liveSong.audioSha256
        ) {
          throw makeWorkspaceConflictError("Song audio or workspace changed while loading trace.");
        }

        const host = new SongSessionHost({
          songId,
          boundStateDir: stateDir,
          boundWorkspaceDir: workspaceDir,
          tracePath,
          boundAudioSha256: liveSong.audioSha256,
          boundTraceEpoch: liveEpoch,
          healedOnDisk: healOnDisk && !loaded.legacyIncompatible,
          store,
          header: loaded.header,
          initialRecords: loaded.records,
          persistedHeader: Boolean(loaded.header),
          persistedRecordCount: loaded.records.length,
          ready: loaded.ready,
          triggerPolicy: resolvedTriggerPolicy,
          traceWriter: store.traceWriter,
        });

        if (loaded.audio && loaded.header) {
          const session = createSongKernelSession({
            audio: loaded.audio,
            journal: loaded.entries,
            specialists: buildSpecialistsForHost(host),
          });
          host.bindSession(loaded.header, session, true);
        }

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
    const liveState: KernelState | null = host.session ? host.session.getState() : null;
    const fallbackSong = store.getSong(host.songId);
    const serialized = serializeTempoKernelState({
      songId: host.songId,
      state: liveState,
      ready: host.ready,
      lastSeq: host.currentLastSeq,
      registry: host.registry,
      fallbackDurationSec: fallbackSong.durationSec,
    });
    const gridFit = liveState ? computeKernelGridFit(liveState) : [];
    const inboxSpans = liveState ? rankKernelInboxSpans(liveState, gridFit) : [];
    const redLineProjection = liveState
      ? projectOsuTimingPoints(liveState)
      : { barPolicy: "barlines_not_inferred" as const, redLines: [], osuTimingPoints: "" };

    const persist = payloadOptions?.persist !== false;
    const expectedStateDir =
      payloadOptions?.expectedStateDir ?? (host.boundStateDir || store.currentStateDir);
    const expectedWorkspaceDir =
      payloadOptions?.expectedWorkspaceDir ?? (host.boundWorkspaceDir || store.currentWorkspaceDir);
    const songSummary = persist
      ? await store.updateSongFromState(host.songId, liveState, host.ready, inboxSpans, {
          expectedStateDir,
          expectedWorkspaceDir,
        })
      : store.projectSongSummary(host.songId, liveState, host.ready, inboxSpans);

    const heldOffers = host.heldBatches.flatMap((b) => b.previewOffers);

    return {
      song: songSummary,
      songSummary,
      state: serialized,
      gridFit,
      inboxSpans,
      redLineProjection,
      layerStates: host.layerStates(),
      holdingOffers: host.holdingOffers,
      heldOffers,
      canUndo: host.canUndo(),
      canRedo: host.canRedo(),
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

    host.openingCount += 1;
    try {
      const seqBeforeOpen = host.currentLastSeq;
      const hadSessionBefore = host.session !== null;

      if (!hadSessionBefore) {
        host.beginLayer("song_open");
        try {
          const session = await ensureSessionBound(host, signal, effectiveGuard);
          if (
            host.currentLastSeq === seqBeforeOpen &&
            !host.hasUserMutations() &&
            !host.hasDraftLoaded() &&
            host.triggerPolicy.song_open.mode === "auto"
          ) {
            const analyzed = await daemon.analyze(
              song.audioPath,
              song.audioSha256 ? { audioSha256: song.audioSha256 } : undefined,
              signal,
            );
            signal?.throwIfAborted?.();
            assertHostMatchesLiveWorkspace(
              host,
              effectiveGuard,
              "Song audio or workspace changed during analysis — reopen song.",
            );
            if (!host.hasUserMutations() && !host.hasDraftLoaded()) {
              commitInitialDraftToSession(host, session, analyzed);
            }
          }
          assertHostMatchesLiveWorkspace(
            host,
            effectiveGuard,
            "Song audio or workspace changed during open — reopen song.",
          );
          await host.flushTrace();
        } finally {
          host.endLayer("song_open");
        }
      } else if (
        !host.hasDraftLoaded() &&
        !host.hasUserMutations() &&
        host.triggerPolicy.song_open.mode === "auto"
      ) {
        host.beginLayer("song_open");
        try {
          const analyzed = await daemon.analyze(
            song.audioPath,
            song.audioSha256 ? { audioSha256: song.audioSha256 } : undefined,
            signal,
          );
          signal?.throwIfAborted?.();
          assertHostMatchesLiveWorkspace(
            host,
            effectiveGuard,
            "Song audio or workspace changed during analysis — reopen song.",
          );
          if (
            host.currentLastSeq === seqBeforeOpen &&
            !host.hasUserMutations() &&
            !host.hasDraftLoaded() &&
            host.session
          ) {
            commitInitialDraftToSession(host, host.session, analyzed);
            await host.flushTrace();
          }
        } finally {
          host.endLayer("song_open");
        }
      } else {
        // Warm PCM + SoundPrototypeEngine track cache in the background!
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

  async function renderCachedSoundAudition(
    song: TempoSongSummary,
    host: SongSessionHost | null,
    params: {
      candidateId: string;
      soundId?: string | undefined;
      mode: SoundAuditionMode;
      padBeforeUs?: number | undefined;
      padAfterUs?: number | undefined;
    },
    signal?: AbortSignal,
  ): Promise<CachedSoundAuditionEntry> {
    const canonicalAudio = await realpath(song.audioPath);
    if (!isSupportedAudioFileName(basename(canonicalAudio))) {
      throw new DOMException("Unsupported audio file.", "NotAllowedError");
    }
    const padBeforeUs = params.padBeforeUs ?? 150_000;
    const padAfterUs = params.padAfterUs ?? 250_000;

    let effectiveCandidateId = params.candidateId;
    const cacheKeyOf = (cid: string) =>
      `${song.audioSha256 || canonicalAudio}\0${cid}\0${params.mode}\0${padBeforeUs}\0${padAfterUs}`;

    const existingCached = soundAuditionCache.get(cacheKeyOf(effectiveCandidateId));
    if (existingCached) {
      soundAuditionCache.delete(cacheKeyOf(effectiveCandidateId));
      soundAuditionCache.set(cacheKeyOf(effectiveCandidateId), existingCached);
      return existingCached;
    }

    let rendered: Awaited<ReturnType<TempoDaemonClient["renderSoundAudition"]>>;
    try {
      rendered = await daemon.renderSoundAudition(
        {
          audioPath: canonicalAudio,
          candidateId: effectiveCandidateId,
          mode: params.mode,
          padBeforeUs,
          padAfterUs,
          audioHash: song.audioSha256 || undefined,
        },
        signal,
      );
    } catch (error) {
      // If an accepted sound is audited after a cold daemon restart, re-materialize via refitSoundSpan!
      const lookupSoundId =
        (params.soundId as SoundId | undefined) ??
        (host?.session?.getState().sounds.has(effectiveCandidateId as SoundId)
          ? (effectiveCandidateId as SoundId)
          : Array.from(host?.registry.soundEntities.values() ?? []).find(
              (m) => m.auditionCandidateId === effectiveCandidateId,
            )?.soundId);
      const persistedSound = lookupSoundId
        ? host?.session?.getState().sounds.get(lookupSoundId)
        : undefined;
      if (!persistedSound) throw error;

      const refitted = await daemon.refitSoundSpan(
        {
          audioPath: canonicalAudio,
          soundId: persistedSound.id,
          startUs: Number(persistedSound.startUs),
          endUs: Number(persistedSound.endUs),
          audioHash: song.audioSha256 || undefined,
        },
        signal,
      );
      effectiveCandidateId = refitted.auditionCandidateId ?? refitted.candidateId;
      if (host) {
        const prevMeta = host.registry.soundEntities.get(persistedSound.id);
        const refitRole = normalizeSoundSourceRole(refitted.sourceRole) ?? prevMeta?.sourceRole;
        host.registry.soundEntities.set(persistedSound.id, {
          soundId: persistedSound.id,
          candidateId: refitted.candidateId,
          auditionCandidateId: effectiveCandidateId,
          ...(refitRole !== undefined ? { sourceRole: refitRole } : {}),
          label: prevMeta?.label ?? refitted.label ?? "Accepted sound",
          kind: prevMeta?.kind ?? "single",
          canSplitSublayers: prevMeta?.canSplitSublayers ?? true,
        });
      }
      rendered = await daemon.renderSoundAudition(
        {
          audioPath: canonicalAudio,
          candidateId: effectiveCandidateId,
          mode: params.mode,
          padBeforeUs,
          padAfterUs,
          audioHash: song.audioSha256 || undefined,
        },
        signal,
      );
    }

    const entry: CachedSoundAuditionEntry = {
      wavBytes: Buffer.from(rendered.wavBase64, "base64"),
      startUs: rendered.startUs,
      endUs: rendered.endUs,
      soundStartUs: rendered.soundStartUs,
      soundEndUs: rendered.soundEndUs,
      sampleRateHz: rendered.sampleRateHz,
      sampleCount: rendered.sampleCount,
    };
    const finalKey = cacheKeyOf(effectiveCandidateId);
    soundAuditionCache.delete(finalKey);
    soundAuditionCache.set(finalKey, entry);
    while (soundAuditionCache.size > MAX_SOUND_AUDITION_CACHE_ENTRIES) {
      const oldest = soundAuditionCache.keys().next().value;
      if (oldest === undefined) break;
      soundAuditionCache.delete(oldest);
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

  function applySingleEditOp(
    host: SongSessionHost,
    session: KernelSession,
    rawOp: Record<string, unknown>,
    segmentAliases: Map<string, SegmentId>,
  ): Record<string, unknown> {
    const kind = String(rawOp.op ?? "");
    const st = session.getState();
    const durUs = Number(st.audio.durationUs);

    const resolveSegId = (rawId: unknown): SegmentId => {
      const s = String(rawId ?? "");
      return segmentAliases.get(s) ?? (s as SegmentId);
    };

    const resolveUs = (usVal: unknown, secVal: unknown, label: string): number => {
      if (usVal !== undefined) return Math.round(parseFiniteNumber(usVal, label));
      return Math.round(parseFiniteNumber(secVal, label) * 1_000_000);
    };

    if (kind === "place_beat" || kind === "upsert_beat") {
      const beatObj =
        rawOp.beat && typeof rawOp.beat === "object"
          ? (rawOp.beat as Record<string, unknown>)
          : rawOp;
      const atUs = Math.min(durUs, Math.max(0, resolveUs(beatObj.atUs, beatObj.timeSec, "atUs")));
      const rawId =
        typeof beatObj.id === "string" && beatObj.id.length > 0 ? beatObj.id : undefined;
      const intent =
        beatObj.intent === null || beatObj.intent === "observe" || beatObj.intent === "clamp"
          ? beatObj.intent
          : "observe";

      if (rawId) {
        const asBeatId = (rawId.startsWith("beat:") ? rawId : rawId) as BeatId;
        if (st.beats.has(asBeatId)) {
          const moved = session.move({ kind: "beat", id: asBeatId, atUs: us(atUs), intent });
          return { id: asBeatId, txId: moved.txId };
        }
        const created = session.placeBeat({
          id: asBeatId,
          atUs: us(atUs),
          intent,
        });
        return { id: created.id, txId: created.txId };
      }
      const created = session.placeBeat({ atUs: us(atUs), intent });
      return { id: created.id, txId: created.txId };
    }

    if (kind === "move_beat" || kind === "snap_beat") {
      const rawId = String(rawOp.id ?? "") as BeatId;
      const atUs = Math.min(durUs, Math.max(0, resolveUs(rawOp.atUs, rawOp.timeSec, "atUs")));
      const intent =
        rawOp.intent === null || rawOp.intent === "observe" || rawOp.intent === "clamp"
          ? rawOp.intent
          : undefined;
      const res = session.move({
        kind: "beat",
        id: rawId,
        atUs: us(atUs),
        ...(intent !== undefined ? { intent } : {}),
      });
      return { id: rawId, txId: res.txId };
    }

    if (kind === "remove_beat") {
      const id = String(rawOp.id ?? "") as BeatId;
      const res = session.removeBeat(id);
      return { id, txId: res.txId };
    }

    if (kind === "shift_beats") {
      const rangeObj =
        rawOp.range && typeof rawOp.range === "object"
          ? (rawOp.range as Record<string, unknown>)
          : rawOp;
      const lo = Math.min(durUs, Math.max(0, resolveUs(rawOp.startUs, rangeObj.t0, "range.start")));
      const hi = Math.min(durUs, Math.max(lo, resolveUs(rawOp.endUs, rangeObj.t1, "range.end")));
      const deltaUs =
        rawOp.deltaUs !== undefined
          ? Math.round(parseFiniteNumber(rawOp.deltaUs, "deltaUs"))
          : Math.round(parseFiniteNumber(rawOp.deltaSec, "deltaSec") * 1_000_000);
      const res = session.shiftBeats({
        range: rangeUs(lo, hi),
        deltaUs,
        includeClamped: rawOp.includeClamped === true || rawOp.source === "user",
      });
      return { shiftedIds: res.shiftedIds, txId: res.txId };
    }

    if (kind === "place_unbeat" || kind === "apply_unbeat_cue") {
      const atUs = Math.min(durUs, Math.max(0, resolveUs(rawOp.atUs, rawOp.timeSec, "atUs")));
      const captureRadiusUs =
        rawOp.captureRadiusUs !== undefined
          ? Math.max(0, Math.round(parseFiniteNumber(rawOp.captureRadiusUs, "captureRadiusUs")))
          : rawOp.captureRadiusSec !== undefined
            ? Math.max(
                0,
                Math.round(
                  parseFiniteNumber(rawOp.captureRadiusSec, "captureRadiusSec") * 1_000_000,
                ),
              )
            : 0;
      const rawId =
        typeof rawOp.id === "string" && rawOp.id.length > 0 ? (rawOp.id as UnbeatId) : undefined;
      const res = session.placeUnbeat({
        ...(rawId ? { id: rawId } : {}),
        atUs: us(atUs),
        captureRadiusUs,
      });
      return { id: res.id, capturedBeatIds: res.capturedBeatIds, txId: res.txId };
    }

    if (kind === "beat_to_unbeat") {
      const beatId = String(rawOp.beatId ?? rawOp.id ?? "") as BeatId;
      const rawUnbeatId =
        typeof rawOp.unbeatId === "string" && rawOp.unbeatId.length > 0
          ? (rawOp.unbeatId as UnbeatId)
          : undefined;
      const res = session.beatToUnbeat({
        beatId,
        ...(rawUnbeatId ? { unbeatId: rawUnbeatId } : {}),
      });
      return { id: res.unbeatId, unbeatId: res.unbeatId, txId: res.txId };
    }

    if (kind === "move_unbeat") {
      const id = String(rawOp.id ?? "") as UnbeatId;
      const atUs = Math.min(durUs, Math.max(0, resolveUs(rawOp.atUs, rawOp.timeSec, "atUs")));
      const res = session.move({ kind: "unbeat", id, atUs: us(atUs) });
      return { id, txId: res.txId };
    }

    if (kind === "remove_unbeat") {
      const id = String(rawOp.id ?? "") as UnbeatId;
      const res = session.removeUnbeat(id);
      return { id, txId: res.txId };
    }

    if (kind === "place_sound" || kind === "upsert_sound") {
      const sndObj =
        rawOp.sound && typeof rawOp.sound === "object"
          ? (rawOp.sound as Record<string, unknown>)
          : rawOp;
      const startUs = Math.min(
        Math.max(0, durUs - 1_000),
        Math.max(0, resolveUs(sndObj.startUs, sndObj.timeSec, "startUs")),
      );
      const endUs =
        sndObj.endUs !== undefined
          ? Math.min(
              durUs,
              Math.max(startUs + 1, Math.round(parseFiniteNumber(sndObj.endUs, "endUs"))),
            )
          : Math.min(durUs, Math.max(startUs + 1_000, startUs + 120_000));
      const rawId =
        typeof sndObj.id === "string" && sndObj.id.length > 0 ? (sndObj.id as SoundId) : undefined;
      const role = normalizeSnapRole(typeof sndObj.role === "string" ? sndObj.role : undefined);
      const endKind: SoundEndKind =
        sndObj.endKind === "observed" || sndObj.endKind === "right_censored"
          ? sndObj.endKind
          : "estimated";
      const label =
        typeof sndObj.label === "string" && sndObj.label.trim() ? sndObj.label.trim() : "Sound cue";

      if (rawId && st.sounds.has(rawId)) {
        const moved = session.move({
          kind: "sound",
          id: rawId,
          startUs: us(startUs),
          endUs: us(endUs),
          endKind,
        });
        return { id: rawId, txId: moved.txId };
      }

      const res = session.placeSound({
        ...(rawId ? { id: rawId } : {}),
        startUs: us(startUs),
        endUs: us(endUs),
        endKind,
        anchors: [{ role, atUs: us(startUs), confidence: 1 }],
      });
      host.recordSoundEntityMeta({
        soundId: res.id,
        label,
        kind: "manual",
        canSplitSublayers: true,
      });
      return { id: res.id, txId: res.txId };
    }

    if (kind === "move_sound") {
      const id = String(rawOp.id ?? "") as SoundId;
      const existing = st.sounds.get(id);
      if (!existing) {
        throw new KernelError("MISSING_ENTITY", `Missing sound ${id}`);
      }
      let nextStartUs = Number(existing.startUs);
      let nextEndUs = Number(existing.endUs);
      if (rawOp.startUs !== undefined || rawOp.endUs !== undefined) {
        if (rawOp.startUs !== undefined) {
          nextStartUs = Math.min(
            durUs - 1,
            Math.max(0, Math.round(parseFiniteNumber(rawOp.startUs, "startUs"))),
          );
        }
        if (rawOp.endUs !== undefined) {
          nextEndUs = Math.min(
            durUs,
            Math.max(nextStartUs + 1, Math.round(parseFiniteNumber(rawOp.endUs, "endUs"))),
          );
        } else if (nextEndUs <= nextStartUs) {
          nextEndUs = Math.min(durUs, nextStartUs + 1);
        }
      } else if (rawOp.timeSec !== undefined) {
        const targetUs = Math.min(
          Math.max(0, durUs - 1),
          Math.max(0, Math.round(parseFiniteNumber(rawOp.timeSec, "timeSec") * 1_000_000)),
        );
        const curAnchorUs = Number(existing.anchors[0]?.atUs ?? existing.startUs);
        const spanLen = Math.max(1, Number(existing.endUs) - Number(existing.startUs));
        const delta = targetUs - curAnchorUs;
        nextStartUs = Math.min(
          Math.max(0, durUs - spanLen),
          Math.max(0, Number(existing.startUs) + delta),
        );
        nextEndUs = Math.min(durUs, Math.max(nextStartUs + 1, nextStartUs + spanLen));
      }
      const endKind: SoundEndKind | undefined =
        rawOp.endKind === "observed" ||
        rawOp.endKind === "estimated" ||
        rawOp.endKind === "right_censored"
          ? rawOp.endKind
          : undefined;
      const res = session.move({
        kind: "sound",
        id,
        startUs: us(nextStartUs),
        endUs: us(nextEndUs),
        ...(endKind !== undefined ? { endKind } : {}),
      });
      return { id, txId: res.txId };
    }

    if (kind === "remove_sound") {
      const id = String(rawOp.id ?? "") as SoundId;
      const res = session.removeSound(id);
      host.registry.soundEntities.delete(id);
      return { id, txId: res.txId };
    }

    if (kind === "set_intent") {
      const targetKind = String(rawOp.targetKind ?? "beat") as
        | "beat"
        | "unbeat"
        | "boundary"
        | "sound";
      const id = String(rawOp.id ?? "");
      const intent = rawOp.intent;
      if (targetKind === "sound") {
        const facet: SoundFacet =
          rawOp.facet === "anchor" ||
          rawOp.facet === "voice" ||
          rawOp.facet === "span" ||
          rawOp.facet === "occurrence"
            ? rawOp.facet
            : "anchor";
        if (intent === null) {
          const res = session.clearIntent({ kind: "sound", id: id as SoundId, facet });
          return { id, txId: res.txId };
        }
        const validIntent: ConstraintIntent = intent === "observe" ? "observe" : "clamp";
        const res = session.setIntent({
          kind: "sound",
          id: id as SoundId,
          facet,
          intent: validIntent,
        });
        return { id, txId: res.txId };
      }
      if (intent === null) {
        const res = session.clearIntent({ kind: targetKind, id });
        return { id, txId: res.txId };
      }
      const validIntent: ConstraintIntent = intent === "observe" ? "observe" : "clamp";
      const res = session.setIntent({ kind: targetKind, id, intent: validIntent });
      return { id, txId: res.txId };
    }

    if (kind === "place_boundary" || kind === "split_segment") {
      const atUs = resolveUs(rawOp.atUs, rawOp.timeSec, "atUs");
      if (rawOp.segmentId !== undefined) {
        const expectedSegId = resolveSegId(rawOp.segmentId);
        const seg = st.segments.find((s) => s.id === expectedSegId);
        if (!seg || atUs <= seg.startUs || atUs >= seg.endUs) {
          throw new KernelError("INVALID_PARTITION", "Invalid section split bounds");
        }
      }
      const rightSegId =
        typeof rawOp.newSegmentId === "string" && rawOp.newSegmentId.length > 0
          ? (rawOp.newSegmentId as SegmentId)
          : typeof rawOp.rightSegmentId === "string" && rawOp.rightSegmentId.length > 0
            ? (rawOp.rightSegmentId as SegmentId)
            : undefined;
      const hostSegBefore = st.segments.find((s) => s.startUs < atUs && atUs < s.endUs);
      const res = session.placeBoundary({
        atUs: us(atUs),
        ...(rightSegId ? { rightSegmentId: rightSegId } : {}),
      });
      if (hostSegBefore) {
        segmentAliases.set(hostSegBefore.id, res.leftSegmentId);
      }
      if (typeof rawOp.segmentId === "string") {
        segmentAliases.set(rawOp.segmentId, res.leftSegmentId);
      }
      return {
        id: res.id,
        boundaryId: res.id,
        leftSegmentId: res.leftSegmentId,
        rightSegmentId: res.rightSegmentId,
        txId: res.txId,
      };
    }

    if (kind === "move_boundary" || kind === "move_segment_boundary") {
      const atUs = resolveUs(rawOp.atUs, rawOp.timeSec, "atUs");
      let boundaryId: BoundaryId | undefined =
        typeof rawOp.boundaryId === "string" && rawOp.boundaryId.length > 0
          ? (rawOp.boundaryId as BoundaryId)
          : typeof rawOp.id === "string" && rawOp.id.length > 0
            ? (rawOp.id as BoundaryId)
            : undefined;
      if (!boundaryId) {
        const leftId = resolveSegId(rawOp.leftSegmentId);
        const rightId = resolveSegId(rawOp.rightSegmentId);
        const leftIdx = st.segments.findIndex((s) => s.id === leftId);
        const leftSeg = leftIdx >= 0 ? st.segments[leftIdx] : undefined;
        const rightSeg = leftIdx >= 0 ? st.segments[leftIdx + 1] : undefined;
        if (!leftSeg || !rightSeg || rightSeg.id !== rightId) {
          throw new KernelError("INVALID_PARTITION", "Adjacent segments not found for boundary");
        }
        const foundBnd = Array.from(st.boundaries.values()).find((b) => b.atUs === leftSeg.endUs);
        if (!foundBnd) {
          throw new KernelError("MISSING_ENTITY", "Boundary not found");
        }
        boundaryId = foundBnd.id;
      }
      const res = session.move({ kind: "boundary", id: boundaryId, atUs: us(atUs) });
      return { id: boundaryId, boundaryId, txId: res.txId };
    }

    if (kind === "remove_boundary" || kind === "merge_segments") {
      let boundaryId: BoundaryId | undefined =
        typeof rawOp.boundaryId === "string" && rawOp.boundaryId.length > 0
          ? (rawOp.boundaryId as BoundaryId)
          : typeof rawOp.id === "string" && rawOp.id.length > 0
            ? (rawOp.id as BoundaryId)
            : undefined;
      let leftOrigId: string | undefined;
      let rightOrigId: string | undefined;
      if (!boundaryId) {
        leftOrigId = typeof rawOp.leftSegmentId === "string" ? rawOp.leftSegmentId : undefined;
        rightOrigId = typeof rawOp.rightSegmentId === "string" ? rawOp.rightSegmentId : undefined;
        const leftId = resolveSegId(rawOp.leftSegmentId);
        const rightId = resolveSegId(rawOp.rightSegmentId);
        const leftIdx = st.segments.findIndex((s) => s.id === leftId);
        const leftSeg = leftIdx >= 0 ? st.segments[leftIdx] : undefined;
        const rightSeg = leftIdx >= 0 ? st.segments[leftIdx + 1] : undefined;
        if (!leftSeg || !rightSeg || rightSeg.id !== rightId) {
          throw new KernelError("INVALID_PARTITION", "Adjacent segments not found for merge");
        }
        const foundBnd = Array.from(st.boundaries.values()).find((b) => b.atUs === leftSeg.endUs);
        if (!foundBnd) {
          throw new KernelError("MISSING_ENTITY", "Boundary not found");
        }
        boundaryId = foundBnd.id;
      }
      const res = session.removeBoundary(boundaryId);
      if (leftOrigId) segmentAliases.set(leftOrigId, res.mergedSegmentId);
      if (rightOrigId) segmentAliases.set(rightOrigId, res.mergedSegmentId);
      return { mergedSegmentId: res.mergedSegmentId, txId: res.txId };
    }

    if (kind === "set_segment_keep" || kind === "keep_segment") {
      const segId = resolveSegId(rawOp.segmentId ?? rawOp.id);
      const kept = Boolean(rawOp.kept ?? true);
      if (kept) {
        const res = session.keep({ kind: "segment", segmentId: segId });
        return { segmentId: segId, txId: res.txId };
      }
      const res = session.free({ kind: "segment", segmentId: segId, setFreeRegime: false });
      return { segmentId: segId, txId: res.txId };
    }

    if (kind === "set_segment_regime" || kind === "set_regime") {
      const segId = resolveSegId(rawOp.segmentId ?? rawOp.id);
      const regime = String(rawOp.regime ?? "auto") as SegmentRegime;
      if (regime !== "auto" && regime !== "free" && regime !== "break") {
        throw new KernelError("INVALID_OPERATION", "Invalid segment regime");
      }
      const res = session.setRegime({
        segmentId: segId,
        regime,
        kinematics: regime === "free" ? "rubato" : "unknown",
      });
      return { segmentId: segId, txId: res.txId };
    }

    if (kind === "set_range_keep" || kind === "keep_range") {
      const lo = Math.min(durUs, Math.max(0, resolveUs(rawOp.startUs, rawOp.t0, "t0")));
      const hi = Math.min(durUs, Math.max(lo, resolveUs(rawOp.endUs, rawOp.t1, "t1")));
      if (hi <= lo) throw new KernelError("INVALID_OPERATION", "Invalid range bounds");
      const kept = Boolean(rawOp.kept ?? true);
      if (!kept) {
        const res = session.freeRange({ startUs: us(lo), endUs: us(hi), createFreeSpan: false });
        return { txId: res.txId };
      }
      let lastTx = st.nextTxId;
      for (const seg of st.segments) {
        if (seg.endUs <= lo || seg.startUs >= hi || seg.approval !== undefined) continue;
        const sLo = Math.max(Number(seg.startUs), lo);
        const sHi = Math.min(Number(seg.endUs), hi);
        if (sHi <= sLo) continue;
        if (sLo === Number(seg.startUs) && sHi === Number(seg.endUs)) {
          lastTx = session.keep({ kind: "segment", segmentId: seg.id }).txId;
        } else {
          lastTx = session.keep({ kind: "span", startUs: us(sLo), endUs: us(sHi) }).txId;
        }
      }
      return { txId: lastTx };
    }

    if (kind === "set_range_free" || kind === "free_range") {
      const lo = Math.min(durUs, Math.max(0, resolveUs(rawOp.startUs, rawOp.t0, "t0")));
      const hi = Math.min(durUs, Math.max(lo, resolveUs(rawOp.endUs, rawOp.t1, "t1")));
      if (hi <= lo) throw new KernelError("INVALID_OPERATION", "Invalid range bounds");
      const free = Boolean(rawOp.free ?? true);
      if (free) {
        let lastTx = st.nextTxId;
        const freed = session.freeRange({ startUs: us(lo), endUs: us(hi), createFreeSpan: false });
        if (freed.changed) lastTx = freed.txId;
        const liveAfter = session.getState();
        for (const seg of liveAfter.segments) {
          if (seg.endUs <= lo || seg.startUs >= hi || seg.regime === "free") continue;
          const sLo = Math.max(Number(seg.startUs), lo);
          const sHi = Math.min(Number(seg.endUs), hi);
          if (sHi > sLo) {
            lastTx = session.free({ kind: "span", startUs: us(sLo), endUs: us(sHi) }).txId;
          }
        }
        return { txId: lastTx };
      }
      let lastTx = st.nextTxId;
      for (const sp of Array.from(st.spans.values())) {
        if (sp.policy !== "free" || sp.endUs <= lo || sp.startUs >= hi) continue;
        lastTx = session.removeSpan(sp.id).txId;
      }
      return { txId: lastTx };
    }

    if (kind === "promote_range_to_segments") {
      const lo = Math.min(durUs, Math.max(0, resolveUs(rawOp.startUs, rawOp.t0, "t0")));
      const hi = Math.min(durUs, Math.max(lo, resolveUs(rawOp.endUs, rawOp.t1, "t1")));
      if (hi <= lo) throw new KernelError("INVALID_OPERATION", "Invalid range bounds");
      let lastTx = st.nextTxId;
      for (const edgeUs of [lo, hi]) {
        const curState = session.getState();
        const interior = curState.segments.find(
          (s) => s.startUs + 50_000 < edgeUs && edgeUs < s.endUs - 50_000,
        );
        if (interior) {
          lastTx = session.placeBoundary({ atUs: us(edgeUs) }).txId;
        }
      }
      return { txId: lastTx };
    }

    throw new KernelError("INVALID_OPERATION", "Unsupported edit operation.");
  }

  async function handleEditRequest(
    host: SongSessionHost,
    body: Record<string, unknown>,
    guard?: CapturedWorkspaceGuard,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    assertHostMatchesLiveWorkspace(host, guard);
    const session = await ensureSessionBound(host, signal, guard);
    assertHostMatchesLiveWorkspace(host, guard);

    let editResult: Record<string, unknown> = {};

    if (body.action === "undo") {
      if (!host.canUndo()) {
        throw new Error("Nothing to undo.");
      }
      const res = session.undo();
      if (!res.changed) {
        throw new Error("Nothing to undo.");
      }
      editResult = { undoneTxId: res.txId };
    } else if (body.action === "redo") {
      if (!host.canRedo()) {
        throw new Error("Nothing to redo.");
      }
      const res = session.redo();
      if (!res.changed) {
        throw new Error("Nothing to redo.");
      }
      editResult = { redoneTxId: res.txId };
    } else if (body.action === "ready" || typeof body.ready === "boolean") {
      const wantReady = body.ready === undefined ? true : Boolean(body.ready);
      host.setReady(wantReady);
      editResult = { ready: host.ready };
    } else if (body.action === "listen_effort" || body.listenEffort !== undefined) {
      editResult = { ok: true };
    } else {
      const opsArray: Array<Record<string, unknown>> = Array.isArray(body.ops)
        ? (body.ops as Array<Record<string, unknown>>)
        : body.op && typeof body.op === "object"
          ? [body.op as Record<string, unknown>]
          : typeof body.op === "string"
            ? [body]
            : [];
      if (opsArray.length === 0) {
        throw new Error("Provide edit operation(s) or { action: 'undo' | 'redo' | 'ready' }.");
      }
      const segmentAliases = new Map<string, SegmentId>();
      for (const item of opsArray) {
        editResult = applySingleEditOp(host, session, item, segmentAliases);
      }
    }

    assertHostMatchesLiveWorkspace(host, guard);
    await host.flushTrace();
    assertHostMatchesLiveWorkspace(host, guard);
    const payload = await buildSongSessionPayload(host);
    return {
      ...payload,
      editResult,
    };
  }

  async function handleSoundGuessRequest(
    host: SongSessionHost,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    guard?: CapturedWorkspaceGuard,
  ): Promise<Record<string, unknown>> {
    assertHostMatchesLiveWorkspace(host, guard);
    const session = await ensureSessionBound(host, signal, guard);
    assertHostMatchesLiveWorkspace(host, guard);

    const durUs = Number(session.getState().audio.durationUs);
    const clickUs = Math.min(
      durUs,
      Math.max(
        0,
        body.clickUs !== undefined
          ? Math.round(parseFiniteNumber(body.clickUs, "clickUs"))
          : Math.round(parseFiniteNumber(body.timeSec ?? body.clickSec, "timeSec") * 1_000_000),
      ),
    );
    const windowStartUs =
      body.windowStartUs !== undefined
        ? Math.max(0, Math.round(parseFiniteNumber(body.windowStartUs, "windowStartUs")))
        : Math.max(0, clickUs - 1_800_000);
    const windowEndUs =
      body.windowEndUs !== undefined
        ? Math.min(
            durUs,
            Math.max(
              windowStartUs + 20_000,
              Math.round(parseFiniteNumber(body.windowEndUs, "windowEndUs")),
            ),
          )
        : Math.min(durUs, Math.max(windowStartUs + 40_000, clickUs + 2_500_000));

    const clampedStartUs =
      typeof body.clampedStartUs === "number" && Number.isFinite(body.clampedStartUs)
        ? Math.round(body.clampedStartUs)
        : undefined;
    const clampedEndUs =
      typeof body.clampedEndUs === "number" && Number.isFinite(body.clampedEndUs)
        ? Math.round(body.clampedEndUs)
        : undefined;
    const rejectedCandidateIds = Array.isArray(body.rejectedCandidateIds)
      ? body.rejectedCandidateIds.filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    const parentCandidateId =
      typeof body.parentCandidateId === "string" && body.parentCandidateId.length > 0
        ? body.parentCandidateId
        : undefined;
    const rawRefine = body.refineMode ?? body.mode;
    const refineMode =
      typeof rawRefine === "string" && rawRefine.length > 0 ? rawRefine : undefined;

    // If peeling/dismissing an active OfferGroup at the same time, reject its offers in kernel first!
    if (Array.isArray(body.rejectOfferIds) && body.rejectOfferIds.length > 0) {
      const toReject = body.rejectOfferIds
        .filter((x): x is string => typeof x === "string")
        .filter(
          (oid) => session.getState().offers.get(oid as OfferId)?.status === "pending",
        ) as OfferId[];
      if (toReject.length > 0) {
        session.rejectOffers(toReject);
      }
    }

    const qNum = ++host.soundQueryCounter;
    const tag = `${qNum}_${randomUUID().slice(0, 5)}`;
    const reasonKey = `sound_guess:${tag}`;
    host.pendingSoundQueries.set(reasonKey, {
      tag,
      clickUs,
      windowStartUs,
      windowEndUs,
      clampedStartUs,
      clampedEndUs,
      rejectedCandidateIds,
      parentCandidateId,
      refineMode,
    });

    host.beginLayer("micro_assist");
    try {
      const scopeKey = `sound_guess_${qNum}`;
      const onAbort = () => session.scheduler.cancelLane("micro_assist", scopeKey);
      signal?.addEventListener("abort", onAbort, { once: true });
      let runResult: Awaited<ReturnType<KernelSession["scheduler"]["schedule"]>>;
      try {
        runResult = await session.scheduler.schedule({
          lane: "micro_assist",
          scope: rangeUs(windowStartUs, windowEndUs),
          scopeKey,
          targets: ["sounds"],
          reason: reasonKey,
        });
      } finally {
        signal?.removeEventListener("abort", onAbort);
        host.pendingSoundQueries.delete(reasonKey);
      }

      signal?.throwIfAborted?.();
      assertHostMatchesLiveWorkspace(host, guard);

      const staged = host.stagedSoundProposals.get(tag);
      host.stagedSoundProposals.delete(tag);
      const proposals = runResult.outputs.sounds ?? [];

      if (!runResult.cancelled && !runResult.fencedOff && proposals.length > 0 && staged) {
        for (const g of staged.groups) {
          host.registry.soundGroups.set(g.groupId, g);
        }
        for (const o of staged.offers) {
          host.registry.soundOffers.set(o.offerId, o);
        }
        const published = session.publishProposals(proposals, runResult.readStamp);
        if (published[0]) {
          host.registry.activeSoundProposal = {
            proposalId: published[0].id,
            clickUs: staged.clickUs,
            windowStartUs: staged.windowStartUs,
            windowEndUs: staged.windowEndUs,
            rejectedCandidateIds: staged.rejectedCandidateIds,
            ...(staged.refineMode !== undefined ? { refineMode: staged.refineMode } : {}),
          };
        }
        await host.flushTrace();
      }
    } finally {
      host.endLayer("micro_assist");
    }

    const payload = await buildSongSessionPayload(host);
    return {
      ...payload,
      proposalId: host.registry.activeSoundProposal?.proposalId ?? null,
    };
  }

  async function handleSoundRefitRequest(
    host: SongSessionHost,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    guard?: CapturedWorkspaceGuard,
  ): Promise<Record<string, unknown>> {
    assertHostMatchesLiveWorkspace(host, guard);
    const session = await ensureSessionBound(host, signal, guard);
    assertHostMatchesLiveWorkspace(host, guard);

    const st = session.getState();
    const durUs = Number(st.audio.durationUs);
    const song = store.getSong(host.songId);

    const rawStartUs = parseFiniteNumber(body.startUs, "startUs");
    const rawEndUs = parseFiniteNumber(body.endUs, "endUs");
    const startUs = Math.min(Math.max(0, durUs - 1_000), Math.max(0, Math.round(rawStartUs)));
    const endUs = Math.min(durUs, Math.max(startUs + 1_000, Math.round(rawEndUs)));

    // Case 1: Refitting an ACCEPTED Sound in KernelState (`soundId`)
    if (typeof body.soundId === "string" && st.sounds.has(body.soundId as SoundId)) {
      const soundId = body.soundId as SoundId;
      const prevSound = st.sounds.get(soundId)!;
      const editedEnd = endUs !== Number(prevSound.endUs);
      session.move({
        kind: "sound",
        id: soundId,
        startUs: us(startUs),
        endUs: us(endUs),
        ...(editedEnd ? { endKind: "observed" } : {}),
      });

      const prevMeta = host.registry.soundEntities.get(soundId);
      const otherAccepted = Array.from(session.getState().sounds.values())
        .filter((s) => s.id !== soundId && s.provenance.kind !== "import")
        .map((s) => ({
          id: s.id,
          startUs: Number(s.startUs),
          endUs: Number(s.endUs),
          pitchHz: s.characteristics?.pitchHz ?? null,
        }));

      const refitted = await daemon.refitSoundSpan(
        {
          audioPath: song.audioPath,
          soundId,
          startUs,
          endUs,
          sourceCandidateId: prevMeta?.candidateId ?? prevMeta?.auditionCandidateId,
          acceptedSounds: otherAccepted,
          audioHash: song.audioSha256 || undefined,
        },
        signal,
      );
      signal?.throwIfAborted?.();
      assertHostMatchesLiveWorkspace(host, guard);

      const auditionCandidateId = refitted.auditionCandidateId ?? refitted.candidateId;
      const refitRole = normalizeSoundSourceRole(refitted.sourceRole) ?? prevMeta?.sourceRole;
      host.recordSoundEntityMeta({
        soundId,
        candidateId: refitted.candidateId,
        auditionCandidateId,
        ...(refitRole !== undefined ? { sourceRole: refitRole } : {}),
        label: prevMeta?.label ?? refitted.label ?? "Accepted sound",
        kind: prevMeta?.kind ?? "single",
        canSplitSublayers:
          prevMeta?.canSplitSublayers ?? Boolean(refitted.canSplitSublayers ?? true),
      });

      await host.flushTrace();
      const payload = await buildSongSessionPayload(host);
      return {
        ...payload,
        refit: {
          targetKind: "sound",
          soundId,
          auditionCandidateId,
          startUs,
          endUs,
        },
      };
    }

    // Case 2: Refitting a PENDING candidate preview (`groupId` / `offerId`) inside active `soundProposal`!
    const activeMeta = host.registry.activeSoundProposal;
    const activeProp = activeMeta ? st.offerProposals.get(activeMeta.proposalId) : undefined;
    if (!activeMeta || !activeProp) {
      throw new Error("Select a sound or candidate version before refitting its span.");
    }

    const targetGroupId =
      typeof body.groupId === "string" && body.groupId.length > 0
        ? (body.groupId as OfferGroupId)
        : activeProp.groups[0]?.id;
    const targetOfferId =
      typeof body.offerId === "string" && body.offerId.length > 0
        ? (body.offerId as OfferId)
        : undefined;

    if (!targetGroupId) {
      throw new Error("Candidate version is no longer active.");
    }
    const targetGrp = activeProp.groups.find((g) => g.id === targetGroupId);
    if (!targetGrp) {
      throw new Error("Candidate version is no longer active.");
    }

    const primaryOfferId = targetOfferId ?? targetGrp.offerIds[0];
    const primaryOfferMeta = primaryOfferId
      ? host.registry.soundOffers.get(primaryOfferId)
      : undefined;
    const sourceCandidateId =
      primaryOfferMeta?.candidateId ??
      host.registry.soundGroups.get(targetGroupId)?.auditionCandidateId;

    const otherAccepted = Array.from(st.sounds.values())
      .filter((s) => s.provenance.kind !== "import")
      .map((s) => ({
        id: s.id,
        startUs: Number(s.startUs),
        endUs: Number(s.endUs),
        pitchHz: s.characteristics?.pitchHz ?? null,
      }));

    const refitted = await daemon.refitSoundSpan(
      {
        audioPath: song.audioPath,
        soundId: primaryOfferMeta?.soundId ?? "preview",
        startUs,
        endUs,
        sourceCandidateId,
        acceptedSounds: otherAccepted,
        audioHash: song.audioSha256 || undefined,
      },
      signal,
    );
    signal?.throwIfAborted?.();
    assertHostMatchesLiveWorkspace(host, guard);

    // Rebuild superseding OfferProposal so Accepting commits the exact refitted [startUs, endUs]!
    const tag = `rf_${++host.soundQueryCounter}_${randomUUID().slice(0, 5)}`;
    const nextPropId = entityId("offer_proposal", `sgp_${tag}`);
    const altGroup = `sg_alt_${tag}`;
    const { stamp: freshStamp } = session.withReadTracking((r) => {
      const expLo = Math.max(0, Math.min(activeMeta.windowStartUs, startUs) - 500_000);
      const expHi = Math.min(durUs, Math.max(activeMeta.windowEndUs, endUs) + 500_000);
      r.soundsInRange(rangeUs(expLo, expHi));
    });

    const nextGroups: OfferGroupDraft[] = [];
    let updatedGroupId: OfferGroupId = targetGroupId;
    let updatedOfferId: OfferId | undefined;
    const auditionCandidateId = refitted.auditionCandidateId ?? refitted.candidateId;

    for (let gIdx = 0; gIdx < activeProp.groups.length; gIdx += 1) {
      const oldGrp = activeProp.groups[gIdx]!;
      const evalOld = evaluateGroupInState(session.getState(), oldGrp);
      if (evalOld.status === "rejected" || evalOld.status === "superseded") continue;
      const oldGMeta = host.registry.soundGroups.get(oldGrp.id);
      const newGroupId = entityId("offer_group", `sgg_${tag}_${gIdx + 1}`);
      const isTargetGrp = oldGrp.id === targetGroupId;
      if (isTargetGrp) updatedGroupId = newGroupId;

      const newOffers: OfferDraft[] = [];
      let grpMinLo = Number.POSITIVE_INFINITY;
      let grpMaxHi = 0;

      for (let oIdx = 0; oIdx < oldGrp.offerIds.length; oIdx += 1) {
        const oldOid = oldGrp.offerIds[oIdx]!;
        const oldOff = session.getState().offers.get(oldOid);
        const oldOMeta = host.registry.soundOffers.get(oldOid);
        if (!oldOff || !oldOMeta || oldOff.status !== "pending") continue;

        const isTargetItem = isTargetGrp && (targetOfferId ? oldOid === targetOfferId : oIdx === 0);
        const newOfferId = entityId("offer", `sgo_${tag}_${gIdx + 1}_${oIdx + 1}`);
        const newSoundId = entityId("sound", `sgs_${tag}_${gIdx + 1}_${oIdx + 1}`);
        if (isTargetItem) updatedOfferId = newOfferId;

        const itemLo = isTargetItem ? startUs : oldOMeta.startUs;
        const itemHi = isTargetItem ? endUs : oldOMeta.endUs;
        grpMinLo = Math.min(grpMinLo, itemLo);
        grpMaxHi = Math.max(grpMaxHi, itemHi);

        const anchors = isTargetItem
          ? normalizeSoundAnchors(refitted.anchors ?? [], itemLo, itemHi)
          : normalizeSoundAnchors(oldOMeta.anchors, itemLo, itemHi);
        const characteristics = isTargetItem
          ? (cleanCharacteristics(
              refitted.characteristics as {
                pitchHz?: number | null;
                brightness?: number | null;
                loudnessDb?: number | null;
              },
            ) ?? oldOMeta.characteristics)
          : oldOMeta.characteristics;
        const itemEndKind: SoundEndKind = isTargetItem ? "observed" : oldOMeta.endKind;
        const itemCandId = isTargetItem ? refitted.candidateId : oldOMeta.candidateId;
        const itemAudId = isTargetItem ? auditionCandidateId : oldOMeta.auditionCandidateId;
        const itemKind = oldOMeta.kind;
        const itemRole = isTargetItem
          ? (normalizeSoundSourceRole(refitted.sourceRole) ?? oldOMeta.sourceRole)
          : oldOMeta.sourceRole;

        host.registry.soundOffers.set(newOfferId, {
          offerId: newOfferId,
          groupId: newGroupId,
          soundId: newSoundId,
          candidateId: itemCandId,
          auditionCandidateId: itemAudId,
          ...(itemRole !== undefined ? { sourceRole: itemRole } : {}),
          label: oldOMeta.label,
          kind: itemKind,
          startUs: itemLo,
          endUs: itemHi,
          endKind: itemEndKind,
          anchors: anchors.map((a) => ({
            role: a.role,
            atUs: Number(a.atUs),
            timeSec: usToSec(a.atUs),
            confidence: a.confidence ?? 0.85,
          })),
          canSplitSublayers: oldOMeta.canSplitSublayers,
          ...(characteristics !== undefined ? { characteristics } : {}),
        });

        newOffers.push({
          id: newOfferId,
          scope: { kind: "span", range: rangeUs(itemLo, itemHi) },
          summary: oldOMeta.label,
          delta: {
            ops: [
              {
                kind: "upsert_sound",
                id: newSoundId,
                startUs: us(itemLo),
                endUs: us(itemHi),
                endKind: itemEndKind,
                anchors,
                ...(characteristics !== undefined ? { characteristics } : {}),
                ...(itemKind === "chord_split" ? { voiceGroupId: newGroupId } : {}),
              },
            ],
          },
        });
      }

      if (newOffers.length === 0) continue;
      const gLo = Number.isFinite(grpMinLo) ? grpMinLo : startUs;
      const gHi = Math.max(gLo + 1_000, grpMaxHi);
      const groupAudId =
        isTargetGrp && oldGrp.offerIds.length === 1
          ? auditionCandidateId
          : (oldGMeta?.auditionCandidateId ?? auditionCandidateId);

      const groupRole =
        isTargetGrp && oldGrp.offerIds.length === 1
          ? (normalizeSoundSourceRole(refitted.sourceRole) ?? oldGMeta?.sourceRole)
          : oldGMeta?.sourceRole;

      host.registry.soundGroups.set(newGroupId, {
        groupId: newGroupId,
        proposalId: nextPropId,
        versionIndex: nextGroups.length + 1,
        ...(groupRole !== undefined ? { sourceRole: groupRole } : {}),
        label: oldGMeta?.label ?? oldGrp.label ?? `Candidate ${gIdx + 1}`,
        kind: oldGMeta?.kind ?? "single",
        confidence: oldGMeta?.confidence ?? 0.85,
        auditionCandidateId: groupAudId,
        startUs: gLo,
        endUs: gHi,
        canSplitSublayers: oldGMeta?.canSplitSublayers ?? true,
      });

      nextGroups.push({
        id: newGroupId,
        kind: oldGMeta?.kind ?? "single",
        label: oldGMeta?.label ?? oldGrp.label ?? `Candidate ${gIdx + 1}`,
        scope: { kind: "span", range: rangeUs(gLo, gHi) },
        alternativeGroup: altGroup,
        offers: newOffers,
      });
    }

    if (nextGroups.length > 0) {
      const propLo = Math.min(activeMeta.windowStartUs, startUs);
      const propHi = Math.max(activeMeta.windowEndUs, endUs);
      const published = session.publishProposals(
        [
          {
            id: nextPropId,
            lane: "micro_assist",
            scope: { kind: "span", range: rangeUs(propLo, propHi) },
            supersedesProposals: [activeProp.id],
            summary: "Refitted sound layer candidates",
            groups: nextGroups,
          },
        ],
        freshStamp,
      );
      if (published[0]) {
        host.registry.activeSoundProposal = {
          proposalId: published[0].id,
          clickUs: activeMeta.clickUs,
          windowStartUs: propLo,
          windowEndUs: propHi,
          rejectedCandidateIds: activeMeta.rejectedCandidateIds,
          ...(activeMeta.refineMode !== undefined ? { refineMode: activeMeta.refineMode } : {}),
        };
      }
      await host.flushTrace();
    }

    const payload = await buildSongSessionPayload(host);
    return {
      ...payload,
      refit: {
        targetKind: "candidate",
        groupId: updatedGroupId,
        ...(updatedOfferId ? { offerId: updatedOfferId } : {}),
        auditionCandidateId,
        startUs,
        endUs,
      },
    };
  }

  async function handleSoundReconstructRequest(
    host: SongSessionHost,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    guard?: CapturedWorkspaceGuard,
  ): Promise<Record<string, unknown>> {
    assertHostMatchesLiveWorkspace(host, guard);
    const session = await ensureSessionBound(host, signal, guard);
    assertHostMatchesLiveWorkspace(host, guard);

    const st = session.getState();
    const song = store.getSong(host.songId);

    const otherAccepted = Array.from(st.sounds.values())
      .filter((s) => s.provenance.kind !== "import" && s.id !== body.soundId)
      .map((s) => ({
        id: s.id,
        startUs: Number(s.startUs),
        endUs: Number(s.endUs),
        pitchHz: s.characteristics?.pitchHz ?? null,
      }));

    // Case 1: Phase-2 pattern reconstruction on an ACCEPTED Sound (`soundId`)
    if (typeof body.soundId === "string" && st.sounds.has(body.soundId as SoundId)) {
      const soundId = body.soundId as SoundId;
      const snd = st.sounds.get(soundId)!;
      const prevMeta = host.registry.soundEntities.get(soundId);
      const startUs =
        typeof body.startUs === "number" && Number.isFinite(body.startUs)
          ? Math.round(body.startUs)
          : Number(snd.startUs);
      const endUs =
        typeof body.endUs === "number" && Number.isFinite(body.endUs)
          ? Math.round(body.endUs)
          : Number(snd.endUs);

      const requestedRole = normalizeSoundSourceRole(body.sourceRole) ?? prevMeta?.sourceRole;
      const recon = await daemon.reconstructSoundPattern(
        {
          audioPath: song.audioPath,
          candidateId: prevMeta?.candidateId ?? prevMeta?.auditionCandidateId,
          soundId,
          startUs,
          endUs,
          acceptedSounds: otherAccepted,
          ...(requestedRole !== undefined ? { sourceRole: requestedRole } : {}),
          audioHash: song.audioSha256 || undefined,
        },
        signal,
      );
      signal?.throwIfAborted?.();
      assertHostMatchesLiveWorkspace(host, guard);

      const auditionCandidateId =
        recon.synthCandidateId ?? recon.auditionCandidateId ?? recon.candidateId;
      const resolvedRole = normalizeSoundSourceRole(recon.sourceRole) ?? requestedRole;
      host.recordSoundEntityMeta({
        soundId,
        candidateId: recon.candidateId,
        auditionCandidateId,
        ...(resolvedRole !== undefined ? { sourceRole: resolvedRole } : {}),
        hasSynthPattern: true,
        label: prevMeta?.label ?? recon.label ?? "Accepted sound",
        kind: prevMeta?.kind ?? "single",
        canSplitSublayers: prevMeta?.canSplitSublayers ?? true,
      });

      await host.flushTrace();
      const payload = await buildSongSessionPayload(host);
      return {
        ...payload,
        reconstruct: {
          targetKind: "sound",
          soundId,
          auditionCandidateId,
          ...(resolvedRole !== undefined ? { sourceRole: resolvedRole } : {}),
          startUs: recon.startUs,
          endUs: recon.endUs,
          hasSynthPattern: true,
        },
      };
    }

    // Case 2: Phase-2 pattern reconstruction on an ACTIVE candidate (`groupId` / `offerId`)
    const activeMeta = host.registry.activeSoundProposal;
    const activeProp = activeMeta ? st.offerProposals.get(activeMeta.proposalId) : undefined;
    if (!activeMeta || !activeProp) {
      throw new Error("Select a sound or candidate version before reconstructing its pattern.");
    }
    const targetGroupId =
      typeof body.groupId === "string" && body.groupId.length > 0
        ? (body.groupId as OfferGroupId)
        : activeProp.groups[0]?.id;
    const targetOfferId =
      typeof body.offerId === "string" && body.offerId.length > 0
        ? (body.offerId as OfferId)
        : undefined;
    if (!targetGroupId) {
      throw new Error("Candidate version is no longer active.");
    }
    const grpMeta = host.registry.soundGroups.get(targetGroupId);
    const offMeta = targetOfferId ? host.registry.soundOffers.get(targetOfferId) : undefined;
    const candidateId =
      offMeta?.candidateId ?? offMeta?.auditionCandidateId ?? grpMeta?.auditionCandidateId;
    const requestedRole =
      normalizeSoundSourceRole(body.sourceRole) ?? offMeta?.sourceRole ?? grpMeta?.sourceRole;
    const startUs =
      typeof body.startUs === "number" && Number.isFinite(body.startUs)
        ? Math.round(body.startUs)
        : (offMeta?.startUs ?? grpMeta?.startUs ?? 0);
    const endUs =
      typeof body.endUs === "number" && Number.isFinite(body.endUs)
        ? Math.round(body.endUs)
        : (offMeta?.endUs ?? grpMeta?.endUs ?? startUs + 200_000);

    const recon = await daemon.reconstructSoundPattern(
      {
        audioPath: song.audioPath,
        candidateId,
        startUs,
        endUs,
        acceptedSounds: otherAccepted,
        ...(requestedRole !== undefined ? { sourceRole: requestedRole } : {}),
        audioHash: song.audioSha256 || undefined,
      },
      signal,
    );
    signal?.throwIfAborted?.();
    assertHostMatchesLiveWorkspace(host, guard);

    const auditionCandidateId =
      recon.synthCandidateId ?? recon.auditionCandidateId ?? recon.candidateId;
    const resolvedRole = normalizeSoundSourceRole(recon.sourceRole) ?? requestedRole;
    if (offMeta && targetOfferId) {
      host.registry.soundOffers.set(targetOfferId, {
        ...offMeta,
        candidateId: recon.candidateId,
        auditionCandidateId,
        ...(resolvedRole !== undefined ? { sourceRole: resolvedRole } : {}),
        hasSynthPattern: true,
      });
    }
    if (grpMeta) {
      const targetGrp = activeProp.groups.find((g) => g.id === targetGroupId);
      const isSingleOffer = !targetGrp || targetGrp.offerIds.length <= 1;
      host.registry.soundGroups.set(targetGroupId, {
        ...grpMeta,
        ...(isSingleOffer ? { auditionCandidateId } : {}),
        ...(resolvedRole !== undefined ? { sourceRole: resolvedRole } : {}),
        hasSynthPattern: true,
      });
      if (isSingleOffer && targetGrp?.offerIds[0]) {
        const singleOff = host.registry.soundOffers.get(targetGrp.offerIds[0]);
        if (singleOff) {
          host.registry.soundOffers.set(targetGrp.offerIds[0], {
            ...singleOff,
            candidateId: recon.candidateId,
            auditionCandidateId,
            ...(resolvedRole !== undefined ? { sourceRole: resolvedRole } : {}),
            hasSynthPattern: true,
          });
        }
      }
    }

    const payload = await buildSongSessionPayload(host);
    return {
      ...payload,
      reconstruct: {
        targetKind: "candidate",
        groupId: targetGroupId,
        ...(targetOfferId ? { offerId: targetOfferId } : {}),
        auditionCandidateId,
        ...(resolvedRole !== undefined ? { sourceRole: resolvedRole } : {}),
        startUs: recon.startUs,
        endUs: recon.endUs,
        hasSynthPattern: true,
      },
    };
  }

  async function handleSnapBarRequest(
    host: SongSessionHost,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    guard?: CapturedWorkspaceGuard,
  ): Promise<Record<string, unknown>> {
    assertHostMatchesLiveWorkspace(host, guard);
    const session = await ensureSessionBound(host, signal, guard);
    assertHostMatchesLiveWorkspace(host, guard);

    const st = session.getState();
    const durUs = Number(st.audio.durationUs);
    const maxDistanceUs =
      body.maxDistanceUs !== undefined
        ? Math.max(1_000, Math.round(parseFiniteNumber(body.maxDistanceUs, "maxDistanceUs")))
        : 120_000;

    // Candidate preview bar snap (`candidate_start` / `candidate_end`) delegates to landmarks + refit!
    const rawKind = String(body.kind ?? "");
    if (rawKind === "candidate_start" || rawKind === "candidate_end") {
      const curStartUs = Math.round(parseFiniteNumber(body.startUs, "startUs"));
      const curEndUs = Math.round(parseFiniteNumber(body.endUs, "endUs"));
      const minAllowed = rawKind === "candidate_start" ? 0 : curStartUs + 10_000;
      const maxAllowed = rawKind === "candidate_start" ? curEndUs - 10_000 : durUs;

      if (body.candidate && typeof body.candidate === "object") {
        const rawCand = body.candidate as Record<string, unknown>;
        const chosenRawUs =
          rawCand.atUs !== undefined
            ? Math.round(parseFiniteNumber(rawCand.atUs, "candidate.atUs"))
            : Math.round(parseFiniteNumber(rawCand.targetSec, "candidate.targetSec") * 1_000_000);
        const chosenAtUs = Math.min(maxAllowed, Math.max(minAllowed, chosenRawUs));
        const role = normalizeSnapRole(typeof rawCand.role === "string" ? rawCand.role : undefined);
        const nextStartUs = rawKind === "candidate_start" ? chosenAtUs : curStartUs;
        const nextEndUs = rawKind === "candidate_end" ? chosenAtUs : curEndUs;
        const refittedPayload = await handleSoundRefitRequest(
          host,
          {
            groupId: body.groupId,
            offerId: body.offerId,
            startUs: nextStartUs,
            endUs: nextEndUs,
          },
          signal,
          guard,
        );
        return {
          ...refittedPayload,
          snapped: true,
          atUs: chosenAtUs,
          role,
        };
      }

      const originUs = rawKind === "candidate_start" ? curStartUs : curEndUs;
      const winLo = Math.max(0, originUs - maxDistanceUs);
      const winHi = Math.min(durUs, originUs + maxDistanceUs);
      const lmRun = await session.scheduler.schedule({
        lane: "micro_assist",
        scope: rangeUs(winLo, winHi),
        scopeKey: `snap_cand_${++host.soundQueryCounter}`,
        targets: ["landmarks"],
      });
      signal?.throwIfAborted?.();
      const pool = lmRun.outputs.landmarks ?? [];
      const semantic = pool.filter((c) => {
        const at = Number(c.atUs);
        if (at < minAllowed || at > maxAllowed || Math.abs(at - originUs) > maxDistanceUs)
          return false;
        if (rawKind === "candidate_start") return c.role !== "release";
        return c.role !== "p_center";
      });
      const valid = (
        semantic.length > 0
          ? semantic
          : pool.filter(
              (c) =>
                Number(c.atUs) >= minAllowed &&
                Number(c.atUs) <= maxAllowed &&
                Math.abs(Number(c.atUs) - originUs) <= maxDistanceUs,
            )
      ).sort(
        (a, b) =>
          Math.abs(Number(a.atUs) - originUs) - Math.abs(Number(b.atUs) - originUs) ||
          b.confidence - a.confidence,
      );
      const best = valid[0];
      if (!best) {
        const payload = await buildSongSessionPayload(host);
        return { ...payload, snapped: false, atUs: originUs };
      }
      const nextStartUs = rawKind === "candidate_start" ? Number(best.atUs) : curStartUs;
      const nextEndUs = rawKind === "candidate_end" ? Number(best.atUs) : curEndUs;
      const refittedPayload = await handleSoundRefitRequest(
        host,
        {
          groupId: body.groupId,
          offerId: body.offerId,
          startUs: nextStartUs,
          endUs: nextEndUs,
        },
        signal,
        guard,
      );
      return {
        ...refittedPayload,
        snapped: true,
        atUs: Number(best.atUs),
        role: best.role,
      };
    }

    const targetId = String(body.id ?? "");
    let bar: SnapBarTarget;
    if (rawKind === "beat") {
      bar = { kind: "beat", id: targetId as BeatId };
    } else if (rawKind === "boundary") {
      bar = { kind: "boundary", id: targetId as BoundaryId };
    } else if (rawKind === "sound_start") {
      bar = { kind: "sound_start", id: targetId as SoundId };
    } else if (rawKind === "sound_end") {
      bar = { kind: "sound_end", id: targetId as SoundId };
    } else {
      throw new Error("Invalid snap target kind.");
    }

    // Explicit candidate chosen (e.g. clicking Snap chip 1..4 on a Beat!)
    if (body.candidate && typeof body.candidate === "object") {
      const rawCand = body.candidate as Record<string, unknown>;
      const atUs =
        rawCand.atUs !== undefined
          ? Math.round(parseFiniteNumber(rawCand.atUs, "candidate.atUs"))
          : Math.round(parseFiniteNumber(rawCand.targetSec, "candidate.targetSec") * 1_000_000);
      const role = normalizeSnapRole(typeof rawCand.role === "string" ? rawCand.role : undefined);
      const confidence =
        typeof rawCand.confidence === "number" && Number.isFinite(rawCand.confidence)
          ? rawCand.confidence
          : 0.9;
      const soundId =
        typeof rawCand.soundId === "string" && st.sounds.has(rawCand.soundId as SoundId)
          ? (rawCand.soundId as SoundId)
          : undefined;
      const snapRes = session.snap({
        bar,
        candidate: {
          role,
          atUs: us(atUs),
          confidence,
          ...(soundId ? { soundId } : {}),
        },
      });
      if (snapRes.snapped && (bar.kind === "sound_start" || bar.kind === "sound_end")) {
        const updatedSound = session.getState().sounds.get(bar.id);
        if (updatedSound) {
          const song = store.getSong(host.songId);
          const prevMeta = host.registry.soundEntities.get(bar.id);
          try {
            const refitted = await daemon.refitSoundSpan(
              {
                audioPath: song.audioPath,
                soundId: bar.id,
                startUs: Number(updatedSound.startUs),
                endUs: Number(updatedSound.endUs),
                sourceCandidateId: prevMeta?.candidateId ?? prevMeta?.auditionCandidateId,
                audioHash: song.audioSha256 || undefined,
              },
              signal,
            );
            const snapRefitRole =
              normalizeSoundSourceRole(refitted.sourceRole) ?? prevMeta?.sourceRole;
            host.recordSoundEntityMeta({
              soundId: bar.id,
              candidateId: refitted.candidateId,
              auditionCandidateId: refitted.auditionCandidateId ?? refitted.candidateId,
              ...(snapRefitRole !== undefined ? { sourceRole: snapRefitRole } : {}),
              label: prevMeta?.label ?? refitted.label ?? "Accepted sound",
              kind: prevMeta?.kind ?? "single",
              canSplitSublayers: prevMeta?.canSplitSublayers ?? true,
            });
          } catch {}
        }
      }
      await host.flushTrace();
      const payload = await buildSongSessionPayload(host);
      return {
        ...payload,
        snapped: snapRes.snapped,
        atUs: Number(snapRes.atUs),
        role,
      };
    }

    // Unified Snap Key (`S`): query `landmarks` specialist around the active bar, rank via `session.suggestBarSnaps` (`resolveSemanticBarSnaps`), and call `session.snap`!
    const currentAtUs =
      bar.kind === "beat"
        ? Number(st.beats.get(bar.id)?.atUs ?? 0)
        : bar.kind === "boundary"
          ? Number(st.boundaries.get(bar.id)?.atUs ?? 0)
          : bar.kind === "sound_start"
            ? Number(st.sounds.get(bar.id)?.startUs ?? 0)
            : Number(st.sounds.get(bar.id)?.endUs ?? 0);

    const winLo = Math.max(0, currentAtUs - maxDistanceUs);
    const winHi = Math.min(durUs, currentAtUs + maxDistanceUs);
    const lmRun = await session.scheduler.schedule({
      lane: "micro_assist",
      scope: rangeUs(winLo, winHi),
      scopeKey: `snap_bar_${++host.soundQueryCounter}`,
      targets: ["landmarks"],
    });
    signal?.throwIfAborted?.();
    assertHostMatchesLiveWorkspace(host, guard);

    const candidates = lmRun.outputs.landmarks ?? [];
    const semSnaps = session.suggestBarSnaps(bar, {
      candidates,
      maxDistanceUs,
    });
    const bestSemantic = [...semSnaps.before, ...semSnaps.after].sort(
      (a, b) =>
        Number(a.distanceUs) - Number(b.distanceUs) ||
        b.candidate.confidence - a.candidate.confidence ||
        Number(a.atUs) - Number(b.atUs),
    )[0];
    const roles: readonly SnapRole[] | undefined =
      bar.kind === "sound_end"
        ? ["release", "harmonic_change", "transient_attack"]
        : bar.kind === "sound_start" || bar.kind === "beat"
          ? ["transient_attack", "p_center", "harmonic_change"]
          : undefined;

    const preview =
      bestSemantic ??
      resolveBarSnap(session.getState(), bar, {
        candidates,
        maxDistanceUs,
        ...(roles ? { roles } : {}),
      });
    const snapRes = bestSemantic
      ? session.snap({ bar, candidate: bestSemantic.candidate })
      : session.snap({
          bar,
          candidates,
          maxDistanceUs,
          ...(roles ? { roles } : {}),
        });

    // If an accepted Sound's start or end bar snapped, refit its acoustic mask so Solo/Residual stays synced!
    if (snapRes.snapped && (bar.kind === "sound_start" || bar.kind === "sound_end")) {
      const updatedSound = session.getState().sounds.get(bar.id);
      if (updatedSound) {
        const song = store.getSong(host.songId);
        const prevMeta = host.registry.soundEntities.get(bar.id);
        try {
          const refitted = await daemon.refitSoundSpan(
            {
              audioPath: song.audioPath,
              soundId: bar.id,
              startUs: Number(updatedSound.startUs),
              endUs: Number(updatedSound.endUs),
              sourceCandidateId: prevMeta?.candidateId ?? prevMeta?.auditionCandidateId,
              audioHash: song.audioSha256 || undefined,
            },
            signal,
          );
          const snapKeyRole = normalizeSoundSourceRole(refitted.sourceRole) ?? prevMeta?.sourceRole;
          host.recordSoundEntityMeta({
            soundId: bar.id,
            candidateId: refitted.candidateId,
            auditionCandidateId: refitted.auditionCandidateId ?? refitted.candidateId,
            ...(snapKeyRole !== undefined ? { sourceRole: snapKeyRole } : {}),
            label: prevMeta?.label ?? refitted.label ?? "Accepted sound",
            kind: prevMeta?.kind ?? "single",
            canSplitSublayers: prevMeta?.canSplitSublayers ?? true,
          });
        } catch {}
      }
    } else if (snapRes.snapped && snapRes.createdSound && snapRes.soundId) {
      host.recordSoundEntityMeta({
        soundId: snapRes.soundId,
        label: preview ? landmarkLabelForRole(preview.candidate.role) : "Snapped sound",
        kind: "single",
        canSplitSublayers: true,
      });
    }

    if (snapRes.snapped) {
      await host.flushTrace();
    }
    const payload = await buildSongSessionPayload(host);
    return {
      ...payload,
      snapped: snapRes.snapped,
      atUs: Number(snapRes.atUs),
      ...(preview ? { role: preview.candidate.role } : {}),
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
    const state = host.session?.getState() ?? null;

    if (format === "osu") {
      const projection = state
        ? projectOsuTimingPoints(state)
        : { barPolicy: "barlines_not_inferred" as const, redLines: [], osuTimingPoints: "" };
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
      const content = host.exportNdjson();
      return {
        format: "jsonl",
        fileName: `${song.songId}.jsonl`,
        tracePath: host.tracePath,
        content,
        eventCount: host.recordCount,
      };
    }

    if (format === "clip") {
      await ensureInitialWorkspace({ persist: true });
      assertHostMatchesLiveWorkspace(host, guard);
      const filter = validateAuditionFilter(body.filter);
      const maxDur = state ? usToSec(state.audio.durationUs) : (song.durationSec ?? 30);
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

    // Corpus search endpoint (GET is strictly zero-disk-write!)
    if (parts[0] === "corpus" && parts.length === 1 && method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      const source = url.searchParams.get("source") ?? "all";
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit ? Number(rawLimit) : 40;
      const result: CorpusSearchResponse = await corpus.search({
        q,
        source,
        limit: Number.isFinite(limit) ? limit : 40,
      });
      sendJson(response, result);
      return;
    }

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
        sendJson(response, formatWorkspaceResponse(null));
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
      const parsedHeaderBefore = await parseCanonicalExpectedWorkspaceHeader(request);
      const preGuard: CapturedWorkspaceGuard | null = store.isOpen
        ? {
            expectedHeaderDir: parsedHeaderBefore?.canonical ?? null,
            targetWorkspaceDir: store.currentWorkspaceDir,
            targetStateDir: store.currentStateDir,
          }
        : null;
      const body = await readJsonBody(request);
      if (typeof body.dir !== "string" && store.isOpen) {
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
      const rawTitles =
        body.titles && typeof body.titles === "object" && !Array.isArray(body.titles)
          ? (body.titles as Record<string, string>)
          : undefined;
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
        ...(rawTitles ? { titles: rawTitles } : {}),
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
        action === "sound-audition" &&
        parts.length === 3 &&
        (method === "GET" || method === "HEAD")
      ) {
        const { signal, cleanup } = disconnectSignal(request, response);
        let rendered: CachedSoundAuditionEntry;
        try {
          if (signal.aborted || response.destroyed) return;
          await ensureInitialWorkspace({ persist: false });
          if (signal.aborted || response.destroyed) return;
          const song = store.getSong(songId);
          const candidateId = (url.searchParams.get("candidateId") ?? "").trim();
          const soundIdParam = (url.searchParams.get("soundId") ?? "").trim() || undefined;
          if (!candidateId && !soundIdParam) {
            throw new Error("Provide ?candidateId=<id> for sound audition.");
          }
          const mode = validateSoundAuditionMode(url.searchParams.get("mode"));
          const padBeforeRaw = url.searchParams.get("padBeforeUs");
          const padAfterRaw = url.searchParams.get("padAfterUs");
          const liveHost = store.currentStateDir
            ? (hosts.get(`${store.currentStateDir}::${songId}`) ?? null)
            : null;
          rendered = await renderCachedSoundAudition(
            song,
            liveHost,
            {
              candidateId: candidateId || (soundIdParam as string),
              soundId: soundIdParam,
              mode,
              ...(padBeforeRaw
                ? { padBeforeUs: parseFiniteNumber(padBeforeRaw, "padBeforeUs") }
                : {}),
              ...(padAfterRaw ? { padAfterUs: parseFiniteNumber(padAfterRaw, "padAfterUs") } : {}),
            },
            signal,
          );
        } catch (error) {
          cleanup();
          if (signal.aborted || response.destroyed) return;
          throw error;
        }
        cleanup();
        if (signal.aborted || response.destroyed) return;
        sendBufferWithRange(request, response, rendered.wavBytes, "audio/wav", {
          "X-Sound-Audition-Mode": validateSoundAuditionMode(url.searchParams.get("mode")),
          "X-Slice-Start-Us": String(rendered.startUs),
          "X-Slice-End-Us": String(rendered.endUs),
          "X-Sound-Start-Us": String(rendered.soundStartUs),
          "X-Sound-End-Us": String(rendered.soundEndUs),
          "X-Sample-Rate-Hz": String(rendered.sampleRateHz),
          "X-Sample-Count": String(rendered.sampleCount),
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
          const { signal, cleanup } = disconnectSignal(request, response);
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
            const host = await getOrLoadHost(songId, {
              signal,
              expectedStateDir: effectiveGuard.targetStateDir,
              expectedWorkspaceDir: effectiveGuard.targetWorkspaceDir,
              healOnDisk: true,
              persistWorkspace: true,
            });
            const result = await handleEditRequest(host, body, effectiveGuard, signal);
            if (!signal.aborted && !response.destroyed) {
              sendJson(response, result);
            }
          } finally {
            cleanup();
          }
          return;
        }

        if (action === "snaps" && parts.length === 3 && method === "POST") {
          // Zero-.jsonl-write micro-assist query returning acoustic landmarks around timeSec!
          const { signal, cleanup } = disconnectSignal(request, response);
          try {
            const body = await readJsonBody(request);
            if (signal.aborted || response.destroyed) return;
            reassertRequestWorkspace(wsGuard);
            const timeSec = parseFiniteNumber(body.timeSec, "timeSec");
            const windowSec =
              body.windowSec !== undefined ? parseFiniteNumber(body.windowSec, "windowSec") : 0.12;
            const originUs = Math.round(timeSec * 1_000_000);
            const halfUs = Math.max(5_000, Math.round(windowSec * 1_000_000));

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
            const gen = host.beginLayer("micro_assist");
            try {
              const validTargetKinds = new Set<SnapTargetBarKind>([
                "beat",
                "boundary",
                "sound_start",
                "sound_end",
                "candidate_start",
                "candidate_end",
              ]);
              const targetKind =
                typeof body.targetKind === "string" &&
                validTargetKinds.has(body.targetKind as SnapTargetBarKind)
                  ? (body.targetKind as SnapTargetBarKind)
                  : undefined;
              const startUsParam =
                typeof body.startUs === "number" && Number.isFinite(body.startUs)
                  ? Math.round(body.startUs)
                  : undefined;
              const endUsParam =
                typeof body.endUs === "number" && Number.isFinite(body.endUs)
                  ? Math.round(body.endUs)
                  : undefined;
              const barIdParam =
                typeof body.id === "string" && body.id.length > 0 ? body.id : undefined;

              let rawLandmarks: SnapCandidate[] = [];
              if (host.session) {
                const durUs = Number(host.session.getState().audio.durationUs);
                const run = await host.session.scheduler.schedule({
                  lane: "micro_assist",
                  scope: rangeUs(
                    Math.max(0, originUs - halfUs),
                    Math.min(durUs, originUs + halfUs),
                  ),
                  scopeKey: `snaps_${gen}`,
                  targets: ["landmarks"],
                });
                rawLandmarks = [...(run.outputs.landmarks ?? [])];
              } else if (targetKind !== undefined) {
                const daemonBarKind =
                  targetKind === "candidate_start"
                    ? "sound_start"
                    : targetKind === "candidate_end"
                      ? "sound_end"
                      : targetKind;
                const barSnapRes = await daemon.suggestBarSnaps(
                  song.audioPath,
                  {
                    barKind: daemonBarKind,
                    atUs: Math.max(0, originUs),
                    ...(startUsParam !== undefined ? { soundStartUs: startUsParam } : {}),
                    ...(endUsParam !== undefined ? { soundEndUs: endUsParam } : {}),
                    maxBefore: 2,
                    maxAfter: 2,
                    windowUs: halfUs,
                    audioHash: song.audioSha256 || undefined,
                  },
                  signal,
                );
                rawLandmarks = barSnapRes.snaps.map((sn) => ({
                  role: normalizeSnapRole(sn.role),
                  atUs: us(Math.round(sn.atUs)),
                  confidence: sn.confidence,
                }));
              } else {
                const direct = await daemon.suggestLandmarks(
                  song.audioPath,
                  {
                    startUs: Math.max(0, originUs - halfUs),
                    endUs: originUs + halfUs,
                    audioHash: song.audioSha256 || undefined,
                  },
                  signal,
                );
                rawLandmarks = direct.landmarks.map((lm) => ({
                  role: normalizeSnapRole(lm.role),
                  atUs: us(Math.round(lm.atUs)),
                  confidence: lm.confidence,
                }));
              }
              reassertRequestWorkspace(wsGuard);

              const sorted: LandmarkSnapOptionView[] = curateSemanticSnapOptions(
                rawLandmarks,
                originUs,
                {
                  targetKind,
                  startUs: startUsParam,
                  endUs: endUsParam,
                  minSpacingUs: 15_000,
                  maxDistanceUs: halfUs,
                  generation: gen,
                  state: host.session?.getState(),
                  barId: barIdParam,
                },
              );

              if (!signal.aborted && !response.destroyed) {
                sendJson(response, {
                  status: "ok",
                  songId,
                  generation: gen,
                  candidates: sorted,
                });
              }
            } finally {
              host.endLayer("micro_assist");
            }
          } catch (error) {
            if (signal.aborted || response.destroyed) return;
            throw error;
          } finally {
            cleanup();
          }
          return;
        }

        if (action === "snap-bar" && parts.length === 3 && method === "POST") {
          const { signal, cleanup } = disconnectSignal(request, response);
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
            const host = await getOrLoadHost(songId, {
              signal,
              expectedStateDir: effectiveGuard.targetStateDir,
              expectedWorkspaceDir: effectiveGuard.targetWorkspaceDir,
              healOnDisk: true,
              persistWorkspace: true,
            });
            const snapped = await handleSnapBarRequest(host, body, signal, effectiveGuard);
            if (!signal.aborted && !response.destroyed) {
              sendJson(response, snapped);
            }
          } catch (error) {
            if (signal.aborted || response.destroyed) return;
            throw error;
          } finally {
            cleanup();
          }
          return;
        }

        if (
          action === "sounds" &&
          (parts[3] === "guess" || parts[3] === "refit" || parts[3] === "reconstruct") &&
          parts.length === 4 &&
          method === "POST"
        ) {
          const subAction = parts[3];
          const { signal, cleanup } = disconnectSignal(request, response);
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
            const host = await getOrLoadHost(songId, {
              signal,
              expectedStateDir: effectiveGuard.targetStateDir,
              expectedWorkspaceDir: effectiveGuard.targetWorkspaceDir,
              healOnDisk: true,
              persistWorkspace: true,
            });
            const resPayload =
              subAction === "guess"
                ? await handleSoundGuessRequest(host, body, signal, effectiveGuard)
                : subAction === "refit"
                  ? await handleSoundRefitRequest(host, body, signal, effectiveGuard)
                  : await handleSoundReconstructRequest(host, body, signal, effectiveGuard);
            if (!signal.aborted && !response.destroyed) {
              sendJson(response, resPayload);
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
            const parsedSpan: TimeSpanSec | "song" =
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
            host.openingCount += 1;
            let session: KernelSession;
            try {
              session = await ensureSessionBound(host, signal, effectiveGuard);
              await host.flushTrace();
            } finally {
              host.openingCount = Math.max(0, host.openingCount - 1);
            }
            if (signal.aborted || response.destroyed) return;

            assertHostMatchesLiveWorkspace(host, effectiveGuard);
            const durUs = Number(session.getState().audio.durationUs);
            const scopeRange: RangeUs =
              parsedSpan === "song"
                ? rangeUs(0, durUs)
                : rangeUs(
                    Math.min(durUs, Math.max(0, Math.round(parsedSpan.t0 * 1_000_000))),
                    Math.min(durUs, Math.max(0, Math.round(parsedSpan.t1 * 1_000_000))),
                  );

            const gen = host.beginLayer("heavy_recompute");
            const scopeKey = "recompute";
            onDisconnectAbort = () => {
              session.scheduler.cancelLane("heavy_recompute", scopeKey);
            };
            signal.addEventListener("abort", onDisconnectAbort, { once: true });

            let status: "applied" | "held" | "cancelled" | "superseded" = "applied";
            try {
              const runResult = await session.scheduler.schedule({
                lane: "heavy_recompute",
                scope: scopeRange,
                scopeKey,
                targets: ["progression"],
                reason,
              });
              assertHostMatchesLiveWorkspace(host, effectiveGuard);

              if (runResult.cancelled) {
                status = "cancelled";
              } else if (runResult.fencedOff) {
                status = "superseded";
              } else {
                const proposals = runResult.outputs.progression ?? [];
                if (proposals.length > 0) {
                  if (host.holdingOffers) {
                    status = "held";
                    const previewOffers: TempoPulseOfferView[] = (proposals[0]?.offers ?? []).map(
                      (od) => {
                        const oid = od.id ?? entityId("offer", "preview");
                        const pm = host.registry.pulseOffers.get(oid);
                        return {
                          id: oid,
                          batchId: pm?.batchId ?? "held_batch",
                          status: "valid",
                          liveStatus: "ready",
                          scopeKind: pm?.scopeKind ?? "local",
                          writeScopes: pm?.writeScopes ?? [],
                          title: pm?.title ?? od.summary ?? "Pulse suggestion",
                          consequenceSummary: pm?.consequenceSummary ?? "Updates pulse alignment",
                          advisoryNotes: pm?.advisoryNotes ?? [],
                          conflicts: [],
                          ops: {
                            upsertBeats: od.delta.ops
                              .filter(
                                (op): op is Extract<DeltaOp, { kind: "upsert_beat" }> =>
                                  op.kind === "upsert_beat",
                              )
                              .map((op) => ({
                                id: op.id,
                                atUs: Number(op.atUs),
                                timeSec: usToSec(op.atUs),
                                source: "offer" as const,
                              })),
                            removeBeatIds: od.delta.ops
                              .filter(
                                (op): op is Extract<DeltaOp, { kind: "remove_beat" }> =>
                                  op.kind === "remove_beat",
                              )
                              .map((op) => op.id),
                          },
                        };
                      },
                    );
                    host.heldBatches.push({
                      proposals,
                      readStamp: runResult.readStamp,
                      previewOffers,
                    });
                  } else {
                    session.publishProposals(proposals, runResult.readStamp);
                    await host.flushTrace();
                  }
                }
              }

              const sessionPayload = await buildSongSessionPayload(host);
              if (!signal.aborted && !response.destroyed) {
                sendJson(response, {
                  ...sessionPayload,
                  status,
                  generation: gen,
                  offers:
                    status === "held" ? sessionPayload.heldOffers : sessionPayload.state.offers,
                  suppressedOffers: [],
                });
              }
            } finally {
              host.endLayer("heavy_recompute");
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
          host.holdingOffers = hold;
          let flushed = false;
          if (!hold && host.heldBatches.length > 0 && host.session) {
            const batches = host.heldBatches.splice(0);
            for (const b of batches) {
              host.session.publishProposals(b.proposals, b.readStamp);
            }
            flushed = true;
            await host.flushTrace();
          }
          const sessionPayload = await buildSongSessionPayload(host);
          sendJson(response, {
            ...sessionPayload,
            hold: host.holdingOffers,
            flushed,
            offers: sessionPayload.state.offers,
          });
          return;
        }

        // Batch or single Offer Accept / Reject:
        //   POST /api/tempo/songs/:songId/offers/accept  ({ offerIds: string[] })
        //   POST /api/tempo/songs/:songId/offers/reject  ({ offerIds: string[] })
        //   POST /api/tempo/songs/:songId/offers/:offerId/accept
        //   POST /api/tempo/songs/:songId/offers/:offerId/reject
        if (
          action === "offers" &&
          method === "POST" &&
          ((parts.length === 4 && (parts[3] === "accept" || parts[3] === "reject")) ||
            (parts.length === 5 &&
              typeof parts[3] === "string" &&
              parts[3].length > 0 &&
              (parts[4] === "accept" || parts[4] === "reject")))
        ) {
          const offerAction = (parts.length === 4 ? parts[3] : parts[4]) as "accept" | "reject";
          const singleOfferId = parts.length === 5 ? parts[3] : undefined;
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
          const session = await ensureSessionBound(host, undefined, effectiveGuard);

          const targetOfferIds: OfferId[] = singleOfferId
            ? [singleOfferId as OfferId]
            : Array.isArray(body.offerIds)
              ? (body.offerIds.filter(
                  (x): x is string => typeof x === "string" && x.length > 0,
                ) as OfferId[])
              : [];

          if (targetOfferIds.length === 0) {
            throw new Error("Provide at least one offer identifier.");
          }

          if (offerAction === "accept") {
            const validation = session.validateOffers(targetOfferIds);
            if (!validation.valid) {
              const sessionPayload = await buildSongSessionPayload(host);
              sendJson(response, {
                ...sessionPayload,
                ok: false,
                conflicts: [
                  {
                    message: sanitizeTempoErrorMessage(
                      new Error(validation.message ?? "Suggestion is no longer valid."),
                    ),
                  },
                ],
              });
              return;
            }
            const accepted = session.acceptOffers(targetOfferIds);
            const acceptedSoundIds: string[] = [];
            for (const oid of accepted.acceptedOfferIds) {
              const sMeta = host.registry.soundOffers.get(oid);
              if (sMeta) {
                acceptedSoundIds.push(sMeta.soundId);
                host.recordSoundEntityMeta({
                  soundId: sMeta.soundId,
                  candidateId: sMeta.candidateId,
                  auditionCandidateId: sMeta.auditionCandidateId,
                  ...(sMeta.sourceRole !== undefined ? { sourceRole: sMeta.sourceRole } : {}),
                  ...(sMeta.hasSynthPattern !== undefined
                    ? { hasSynthPattern: sMeta.hasSynthPattern }
                    : {}),
                  label: sMeta.label,
                  kind: sMeta.kind,
                  canSplitSublayers: sMeta.canSplitSublayers,
                });
              }
            }
            assertHostMatchesLiveWorkspace(host, effectiveGuard);
            await host.flushTrace();
            const sessionPayload = await buildSongSessionPayload(host);
            sendJson(response, {
              ...sessionPayload,
              ok: true,
              acceptedOfferIds: accepted.acceptedOfferIds,
              acceptedSoundIds,
            });
            return;
          }

          const rejected = session.rejectOffers(targetOfferIds);
          assertHostMatchesLiveWorkspace(host, effectiveGuard);
          await host.flushTrace();
          const sessionPayload = await buildSongSessionPayload(host);
          sendJson(response, {
            ...sessionPayload,
            ok: true,
            rejectedOfferIds: rejected.rejectedOfferIds,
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
    soundAuditionCache.clear();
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
    corpus,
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

export type {
  CorpusRootConfig,
  CorpusSearchResponse,
  CorpusSourceId,
  CorpusTrackItem,
} from "./corpus-search.ts";
export { defaultCorpusRoots, TempoCorpusIndex } from "./corpus-search.ts";
export type { AuditionFilter } from "./daemon-client.ts";
export { AUDITION_FILTERS, resolvePythonCommand, TempoDaemonClient } from "./daemon-client.ts";
export type {
  AcceptedSoundMetadata,
  GridFitItem,
  InboxSpan,
  LayerLifecycleState,
  OsuRedLine,
  RedLineProjection,
  SoundAuditionMode,
  SoundVersionKind,
  SpanPriority,
  TempoAudioView,
  TempoBeatView,
  TempoBoundaryView,
  TempoPulseOfferView,
  TempoSegmentView,
  TempoSerializedState,
  TempoSoundAnchorView,
  TempoSoundProposalView,
  TempoSoundVersionView,
  TempoSoundView,
  TempoSoundVoiceItemView,
  TempoSpanView,
  TempoUnbeatView,
  TriggerLayer,
  TriggerPolicy,
  TriggerPolicyOverride,
} from "./projections.ts";
export {
  computeKernelGridFit,
  DEFAULT_TRIGGER_POLICY,
  projectOsuTimingPoints,
  rankKernelInboxSpans,
  SessionOfferMetadataRegistry,
  SNAP_ROLES,
  SOUND_AUDITION_MODES,
  SOUND_VERSION_KINDS,
  serializeTempoKernelState,
  TRIGGER_LAYERS,
} from "./projections.ts";
export type {
  AudioSourceFingerprint,
  ExpectedWorkspaceGuard,
  JournalHeaderLine,
  JournalRecordLine,
  LoadedJournalResult,
  PersistedJournalLine,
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
  createSongKernelSession,
  deriveLegacySongId,
  deriveSongId,
  inspectJournalContent,
  isValidSongId,
  SUPPORTED_AUDIO_EXTENSIONS,
  serializeJournalNdjson,
  TEMPO_JOURNAL_FORMAT,
  TEMPO_JOURNAL_VERSION,
  TempoWorkspaceStore,
  TraceWriter,
  toAudioBinding,
  VALID_SONG_ID_RE,
} from "./workspace-store.ts";
