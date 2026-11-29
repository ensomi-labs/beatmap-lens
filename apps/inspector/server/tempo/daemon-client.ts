import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { SegmentRegime, SnapRole, SoundCharacteristics, SoundEndKind } from "ensomi";
import type { SoundAuditionMode, SoundVersionKind } from "./projections.ts";

export const AUDITION_FILTERS = ["mix", "percussive", "harmonic", "low", "mid", "high"] as const;

export type AuditionFilter = (typeof AUDITION_FILTERS)[number];

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const daemonScriptPath = fileURLToPath(new URL("./tempo_daemon.py", import.meta.url));

export interface PythonCommand {
  command: string;
  args: string[];
  label: string;
}

/**
 * Resolves the Python runtime for the warm Tempo daemon:
 *  1. `ENSOMI_PYTHON` when explicitly configured;
 *  2. `ensomi-model` `.venv/bin/python` (which provides BeatThis + PyTorch);
 *  3. repository `.venv/bin/python` if synced locally;
 *  4. `uv run --locked --project <repoRoot> python`.
 */
export function resolvePythonCommand(env: NodeJS.ProcessEnv = process.env): PythonCommand {
  if (env.ENSOMI_PYTHON) {
    return {
      command: env.ENSOMI_PYTHON,
      args: [],
      label: `ENSOMI_PYTHON (${env.ENSOMI_PYTHON})`,
    };
  }
  const modelVenv = join(
    env.ENSOMI_MODEL_DIR ?? join(homedir(), "ensomi", "ensomi-model"),
    ".venv",
    "bin",
    "python",
  );
  if (existsSync(modelVenv)) {
    return {
      command: modelVenv,
      args: [],
      label: `ensomi-model (${modelVenv})`,
    };
  }
  const localVenv = join(repoRoot, ".venv", "bin", "python");
  if (existsSync(localVenv)) {
    return {
      command: localVenv,
      args: [],
      label: `repo venv (${localVenv})`,
    };
  }
  return {
    command: "uv",
    args: ["run", "--locked", "--project", repoRoot, "python"],
    label: "uv run --locked python",
  };
}

export interface DaemonPrepareResponse {
  audioPath: string;
  durationSec: number;
  sampleRate: number;
  channels: number;
  providerKind: "model" | "rule";
}

export interface DaemonDraftSegment {
  id: string;
  t0: number;
  t1: number;
  regime: SegmentRegime;
  kept: boolean;
}

export interface DaemonDraftBeat {
  id: string;
  timeSec: number;
  confidence?: number;
}

export interface DaemonDraftSound {
  id: string;
  timeSec: number;
  strength?: number;
  family?: string;
  role?: SnapRole;
}

export interface DaemonAnalyzeResponse extends DaemonPrepareResponse {
  segments: DaemonDraftSegment[];
  beats: DaemonDraftBeat[];
  sounds: DaemonDraftSound[];
  elapsedSec: number;
}

export interface DaemonLegacySnapCandidate {
  eventId: string;
  targetSec: number;
  deltaMs: number;
  family: "percussion" | "piano_keys" | "strings_winds" | "vocal" | "bass_synth" | "other";
  role: SnapRole;
  sigmaMs?: number;
  label: string;
  salience: number;
}

export interface DaemonSuggestSnapsResponse {
  candidates: DaemonLegacySnapCandidate[];
  elapsedMs: number;
}

export interface DaemonRecomputeOffer {
  id: string;
  batchId: string;
  writeScopes: Array<{ segmentId: string; t0: number; t1: number }>;
  scopeKind: "local" | "cross_region";
  optionIndex?: number;
  optionCount?: number;
  title: string;
  advisoryNotes?: string[];
  ops: {
    upsertBeats?: Array<{ id: string; timeSec: number; confidence?: number }>;
    removeBeatIds?: string[];
  };
}

export interface DaemonRecomputeResponse {
  batchId?: string;
  offers: DaemonRecomputeOffer[];
  elapsedMs: number;
}

export interface DaemonRenderSpanResponse {
  outputPath: string;
  filter: AuditionFilter;
  startSec: number;
  endSec: number;
  startSample: number;
  endSample: number;
  sampleRate: number;
  channels: number;
  elapsedSec: number;
}

export interface DaemonRenderAuditionBufferResponse {
  wavBase64: string;
  filter: AuditionFilter;
  startSec: number;
  endSec: number;
  startSample: number;
  endSample: number;
  sampleRate: number;
  channels: number;
  elapsedSec: number;
}

export interface DaemonLandmarkItem {
  role: SnapRole;
  atUs: number;
  confidence: number;
}

export interface DaemonSuggestLandmarksResponse {
  landmarks: DaemonLandmarkItem[];
  elapsedMs: number;
}

export interface DaemonGuessedSoundItem {
  candidateId: string;
  label: string;
  startUs: number;
  endUs: number;
  endKind: SoundEndKind;
  anchors: Array<{ role: string; atUs: number; confidence: number }>;
  characteristics?: {
    pitchHz?: number | null;
    brightness?: number | null;
    loudnessDb?: number | null;
  };
  canSplitSublayers: boolean;
}

export interface DaemonGuessedSoundVersion {
  versionId: string;
  label: string;
  kind: SoundVersionKind;
  confidence: number;
  auditionCandidateId: string;
  startUs: number;
  endUs: number;
  items: DaemonGuessedSoundItem[];
}

export interface DaemonGuessSoundsResponse {
  query: {
    clickUs: number;
    windowStartUs: number;
    windowEndUs: number;
  };
  elapsedMs: number;
  versions: DaemonGuessedSoundVersion[];
}

export interface DaemonRefitSoundSpanResponse {
  soundId: string;
  candidateId: string;
  auditionCandidateId?: string;
  label?: string;
  startUs: number;
  endUs: number;
  endKind: SoundEndKind;
  anchors: Array<{ role: string; atUs: number; confidence: number }>;
  characteristics?:
    | SoundCharacteristics
    | {
        pitchHz?: number | null;
        brightness?: number | null;
        loudnessDb?: number | null;
      };
  canSplitSublayers?: boolean;
  elapsedMs?: number;
}

export interface DaemonRenderSoundAuditionResponse {
  wavBase64: string;
  mode: SoundAuditionMode;
  candidateId: string;
  startUs: number;
  endUs: number;
  soundStartUs: number;
  soundEndUs: number;
  sampleRateHz: number;
  sampleCount: number;
}

interface PendingRpc {
  child: ChildProcessWithoutNullStreams;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  cleanupAbort: () => void;
}

interface RpcEnvelope {
  id: string | null;
  ok: boolean;
  cancelled?: boolean;
  result?: unknown;
  error?: { code?: string; message?: string };
}

export interface TempoDaemonClientOptions {
  env?: NodeJS.ProcessEnv;
  maxCachedTracks?: number;
}

function makeAbortError(message = "The operation was aborted."): DOMException {
  return new DOMException(message, "AbortError");
}

/**
 * Persistent warm stdio NDJSON client to `tempo_daemon.py`.
 * Lazily spawns the Python daemon, auto-restarts on unexpected exit, forwards cooperative
 * `cancel` signals by `requestId`, and shuts down cleanly on `close()`.
 */
export class TempoDaemonClient {
  private readonly env: NodeJS.ProcessEnv;
  private readonly python: PythonCommand;
  private readonly maxCachedTracks: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: ReadlineInterface | null = null;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly stdinFailureHandlers = new WeakMap<
    ChildProcessWithoutNullStreams,
    (err: Error) => void
  >();
  private closed = false;
  private closingPromise: Promise<void> | null = null;
  private nextId = 1;

  constructor(options: TempoDaemonClientOptions = {}) {
    this.env = options.env ? { ...process.env, ...options.env } : process.env;
    this.python = resolvePythonCommand(this.env);
    this.maxCachedTracks = options.maxCachedTracks ?? 3;
  }

  get runtimeLabel(): string {
    return this.python.label;
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.closed) {
      throw new Error("Tempo daemon client is closed.");
    }
    if (
      this.child &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      !this.child.killed
    ) {
      return this.child;
    }

    const args = [
      ...this.python.args,
      daemonScriptPath,
      "--max-cached-tracks",
      String(this.maxCachedTracks),
      ...(this.env.TEMPO_ANALYZER_BACKEND === "dsp" ? ["--backend", "dsp"] : []),
    ];

    const child = spawn(this.python.command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: this.env,
    });
    this.child = child;
    const stderrTail: string[] = [];

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;

    const rejectPendingForChild = (err: unknown) => {
      rl.close();
      if (this.child === child) {
        this.child = null;
      }
      if (this.rl === rl) {
        this.rl = null;
      }
      const owned: Array<[string, PendingRpc]> = [];
      for (const [id, entry] of this.pending) {
        if (entry.child === child) {
          owned.push([id, entry]);
        }
      }
      for (const [id, entry] of owned) {
        this.pending.delete(id);
        entry.cleanupAbort();
        entry.reject(err);
      }
    };

    const handleStdinError = (err: Error) => {
      const reason = this.closed
        ? makeAbortError("Tempo daemon closed.")
        : new Error(`Tempo daemon stdin write failed (${err.message || "broken pipe"}).`);
      rejectPendingForChild(reason);
      if (child.exitCode === null && child.signalCode === null && !child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
    };
    this.stdinFailureHandlers.set(child, handleStdinError);

    child.stdin.on("error", handleStdinError);
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        stderrTail.push(trimmed);
        if (stderrTail.length > 20) stderrTail.shift();
      }
    });

    rl.on("line", (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: RpcEnvelope;
      try {
        msg = JSON.parse(trimmed) as RpcEnvelope;
      } catch {
        return;
      }
      if (!msg.id) return;
      const entry = this.pending.get(msg.id);
      if (!entry || entry.child !== child) return;
      this.pending.delete(msg.id);
      entry.cleanupAbort();
      if (msg.ok) {
        entry.resolve(msg.result);
      } else if (msg.cancelled || msg.error?.code === "CANCELLED") {
        entry.reject(makeAbortError(msg.error?.message ?? "Request cancelled"));
      } else {
        entry.reject(new Error(msg.error?.message ?? "Tempo daemon request failed."));
      }
    });

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = stderrTail.at(-1) ?? `code=${String(code)} signal=${String(signal)}`;
      const err = this.closed
        ? makeAbortError("Tempo daemon closed.")
        : new Error(`Tempo daemon exited unexpectedly (${detail}).`);
      rejectPendingForChild(err);
    };

    child.once("exit", onExit);
    child.once("error", (err) => {
      rejectPendingForChild(err);
    });

    return child;
  }

  private sendRaw(child: ChildProcessWithoutNullStreams, payload: Record<string, unknown>): void {
    if (child.stdin.destroyed || !child.stdin.writable) {
      throw new Error("Tempo daemon stdin pipe is not writable.");
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
      if (err) {
        this.stdinFailureHandlers.get(child)?.(err);
      }
    });
  }

  request<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    if (this.closed) {
      return Promise.reject(new Error("Tempo daemon client is closed."));
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.ensureProcess();
    } catch (err) {
      return Promise.reject(err);
    }

    const reqId = `req_${this.nextId++}_${randomUUID().slice(0, 6)}`;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(reqId);
        if (!entry) return;
        this.pending.delete(reqId);
        entry.cleanupAbort();
        if (
          entry.child.exitCode === null &&
          entry.child.signalCode === null &&
          !entry.child.killed &&
          !entry.child.stdin.destroyed &&
          entry.child.stdin.writable
        ) {
          try {
            entry.child.stdin.write(
              `${JSON.stringify({ method: "cancel", params: { targetId: reqId } })}\n`,
              () => {},
            );
          } catch {}
        }
        reject(makeAbortError());
      };

      const cleanupAbort = () => {
        signal?.removeEventListener("abort", onAbort);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(reqId, {
        child,
        resolve: (val) => resolve(val as T),
        reject,
        cleanupAbort,
      });

      try {
        this.sendRaw(child, { id: reqId, method, params });
      } catch (err) {
        this.pending.delete(reqId);
        cleanupAbort();
        reject(err);
      }
    });
  }

  prepare(
    audioPath: string,
    signal?: AbortSignal,
    options?: { audioSha256?: string },
  ): Promise<DaemonPrepareResponse> {
    return this.request<DaemonPrepareResponse>(
      "prepare",
      {
        audioPath,
        ...(options?.audioSha256 ? { audioSha256: options.audioSha256 } : {}),
      },
      signal,
    );
  }

  analyze(
    audioPath: string,
    options?: { useBeatThis?: boolean; audioSha256?: string },
    signal?: AbortSignal,
  ): Promise<DaemonAnalyzeResponse> {
    return this.request<DaemonAnalyzeResponse>(
      "analyze",
      {
        audioPath,
        ...(options?.useBeatThis !== undefined ? { useBeatThis: options.useBeatThis } : {}),
        ...(options?.audioSha256 ? { audioSha256: options.audioSha256 } : {}),
      },
      signal,
    );
  }

  suggestSnaps(
    audioPath: string,
    timeSec: number,
    windowSec = 0.12,
    signal?: AbortSignal,
    options?: { audioSha256?: string },
  ): Promise<DaemonSuggestSnapsResponse> {
    return this.request<DaemonSuggestSnapsResponse>(
      "suggest_snaps",
      {
        audioPath,
        timeSec,
        windowSec,
        ...(options?.audioSha256 ? { audioSha256: options.audioSha256 } : {}),
      },
      signal,
    );
  }

  suggestLandmarks(
    audioPath: string,
    params: { startUs: number; endUs: number; audioHash?: string | undefined },
    signal?: AbortSignal,
  ): Promise<DaemonSuggestLandmarksResponse> {
    return this.request<DaemonSuggestLandmarksResponse>(
      "suggest_landmarks",
      {
        audioPath,
        startUs: params.startUs,
        endUs: params.endUs,
        ...(params.audioHash ? { audioHash: params.audioHash } : {}),
      },
      signal,
    );
  }

  guessSounds(
    params: {
      audioPath: string;
      clickUs: number;
      windowStartUs?: number | undefined;
      windowEndUs?: number | undefined;
      clampedStartUs?: number | undefined;
      clampedEndUs?: number | undefined;
      acceptedSounds?: ReadonlyArray<Record<string, unknown>> | undefined;
      rejectedCandidateIds?: readonly string[] | undefined;
      parentCandidateId?: string | undefined;
      refineMode?: string | undefined;
      audioHash?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<DaemonGuessSoundsResponse> {
    return this.request<DaemonGuessSoundsResponse>("guess_sounds", { ...params }, signal);
  }

  refitSoundSpan(
    params: {
      audioPath: string;
      soundId: string;
      startUs: number;
      endUs: number;
      sourceCandidateId?: string | undefined;
      acceptedSounds?: ReadonlyArray<Record<string, unknown>> | undefined;
      audioHash?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<DaemonRefitSoundSpanResponse> {
    return this.request<DaemonRefitSoundSpanResponse>("refit_sound_span", { ...params }, signal);
  }

  renderSoundAudition(
    params: {
      audioPath: string;
      candidateId: string;
      mode?: SoundAuditionMode | undefined;
      padBeforeUs?: number | undefined;
      padAfterUs?: number | undefined;
      audioHash?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<DaemonRenderSoundAuditionResponse> {
    return this.request<DaemonRenderSoundAuditionResponse>(
      "render_sound_audition",
      { ...params },
      signal,
    );
  }

  recompute(
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<DaemonRecomputeResponse> {
    return this.request<DaemonRecomputeResponse>("recompute", params, signal);
  }

  renderAudition(
    params: {
      audioPath: string;
      audioSha256?: string;
      startSec: number;
      endSec: number;
      filter: AuditionFilter;
      outputPath?: undefined;
    },
    signal?: AbortSignal,
  ): Promise<DaemonRenderAuditionBufferResponse>;
  renderAudition(
    params: {
      audioPath: string;
      audioSha256?: string;
      startSec: number;
      endSec: number;
      filter: AuditionFilter;
      outputPath: string;
    },
    signal?: AbortSignal,
  ): Promise<DaemonRenderSpanResponse>;
  renderAudition(
    params: {
      audioPath: string;
      audioSha256?: string | undefined;
      startSec: number;
      endSec: number;
      filter: AuditionFilter;
      outputPath?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<DaemonRenderAuditionBufferResponse | DaemonRenderSpanResponse> {
    return this.request<DaemonRenderAuditionBufferResponse | DaemonRenderSpanResponse>(
      "render_audition",
      { ...params },
      signal,
    );
  }

  exportClip(
    params: {
      audioPath: string;
      audioSha256?: string;
      startSec: number;
      endSec: number;
      filter: AuditionFilter;
      outputPath: string;
    },
    signal?: AbortSignal,
  ): Promise<DaemonRenderSpanResponse> {
    return this.request<DaemonRenderSpanResponse>("export_clip", { ...params }, signal);
  }

  close(): Promise<void> {
    if (this.closingPromise) {
      return this.closingPromise;
    }
    this.closed = true;
    const child = this.child;
    if (!child) {
      this.rl?.close();
      this.rl = null;
      this.closingPromise = Promise.resolve();
      return this.closingPromise;
    }

    this.closingPromise = (async () => {
      const closeErr = makeAbortError("Tempo daemon closed.");
      for (const [id, entry] of Array.from(this.pending.entries())) {
        if (entry.child === child) {
          this.pending.delete(id);
          entry.cleanupAbort();
          entry.reject(closeErr);
        }
      }

      const alreadyClosed =
        (child.exitCode !== null || child.signalCode !== null) &&
        child.stdout.destroyed &&
        child.stderr.destroyed;

      if (!alreadyClosed) {
        await new Promise<void>((done) => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(termTimer);
            clearTimeout(killTimer);
            child.off("close", finish);
            child.off("exit", onExitCheck);
            done();
          };
          const onExitCheck = () => {
            if (child.stdout.destroyed && child.stderr.destroyed) {
              finish();
            }
          };

          child.once("close", finish);
          child.once("exit", onExitCheck);

          if (
            (child.exitCode !== null || child.signalCode !== null) &&
            child.stdout.destroyed &&
            child.stderr.destroyed
          ) {
            finish();
            return;
          }

          const termTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill("SIGTERM");
              } catch {}
            }
          }, 400);
          termTimer.unref?.();

          const killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {}
            }
            child.stdin.destroy();
            child.stdout.destroy();
            child.stderr.destroy();
          }, 800);
          killTimer.unref?.();

          try {
            if (!child.stdin.destroyed && child.stdin.writable) {
              child.stdin.write(
                `${JSON.stringify({ id: "shutdown", method: "shutdown", params: {} })}\n`,
                () => {},
              );
              child.stdin.end();
            } else if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGTERM");
            }
          } catch {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill("SIGTERM");
              } catch {}
            }
          }
        });
      }

      if (this.child === child) {
        this.child = null;
      }
      this.rl?.close();
      this.rl = null;
    })();

    return this.closingPromise;
  }
}
