import { fetchSoundAuditionAudio, isAbortError, type SoundAuditionMode } from "./client";

const PREFETCH_MODES: readonly SoundAuditionMode[] = ["solo", "mix"];
const MAX_CACHED_CANDIDATE_CLIPS = 48;

interface CachedClip {
  buffer: AudioBuffer;
  startUs: number | null;
  endUs: number | null;
  soundStartUs: number | null;
  soundEndUs: number | null;
}

export interface AuditionPlaybackEvent {
  startContextTime: number;
  startPerfMs: number;
  clipStartMs: number;
  clipEndMs: number;
  soundStartMs: number;
  soundEndMs: number;
  rate: number;
}

interface ActiveAuditionTracking {
  context: AudioContext;
  source: AudioBufferSourceNode | null;
  anchorContextTime: number;
  anchorPerfMs: number;
  anchorSongMs: number;
  clipEndMs: number;
  soundStartMs: number;
  soundEndMs: number;
  rate: number;
}

function clampRate(rate: number | undefined, fallback = 1): number {
  const val = typeof rate === "number" && Number.isFinite(rate) ? rate : fallback;
  return Math.min(4, Math.max(0.1, val));
}

function setSourcePlaybackRate(source: AudioBufferSourceNode, rate: number): void {
  const param = (source as unknown as { playbackRate?: { value: number } }).playbackRate;
  if (param && typeof param === "object" && "value" in param) {
    param.value = rate;
  }
}

/**
 * Synchronized hi-fi WebAudio clip & span audition player for `/tempo`.
 *
 * Enforces all three Universal Audition Principles:
 *  1. Honors global `playbackRate` (`0.25×`..`1×`) and updates `activeSource.playbackRate.value`
 *     dynamically if `setPlaybackRate` is called mid-playback;
 *  2. Plays Phase-1 `Span` / `Context` slices directly from in-memory native-rate `mixChannels`
 *     (`0 ms` network latency, 100% original fidelity with smooth `2 ms` cosine taper), while
 *     fetching native-rate 32-bit IEEE float WAVs for `Focus` (`solo`) and Phase-2 `Synth`;
 *  3. Emits exact `{ startPerfMs, clipStartMs, clipEndMs, rate }` lifecycle events so `TempoStage`
 *     advances a live synchronized playhead cursor across every audition clip.
 */
export class SoundCandidateAuditionPlayer {
  private readonly cache = new Map<string, CachedClip>();
  private readonly inflight = new Map<string, Promise<CachedClip | null>>();
  private activeSource: AudioBufferSourceNode | null = null;
  private activeGain: GainNode | null = null;
  private activeTracking: ActiveAuditionTracking | null = null;
  private headlessTimer: ReturnType<typeof setTimeout> | undefined;
  private playAbort: AbortController | null = null;
  private prefetchAbort: AbortController | null = null;
  private volume = 0.85;
  private playbackRate = 1;

  onPlaybackStart?: (event: AuditionPlaybackEvent) => void;
  onPlaybackStop?: (finalMs?: number) => void;

  get isPlaying(): boolean {
    return this.activeTracking !== null;
  }

  get currentRate(): number {
    return this.playbackRate;
  }

  setVolume(volume: number): void {
    this.volume = Math.min(1, Math.max(0, volume));
    if (this.activeGain) {
      this.activeGain.gain.value = this.volume;
    }
  }

  setPlaybackRate(rate: number): void {
    const nextRate = clampRate(rate, this.playbackRate);
    this.playbackRate = nextRate;
    const tracking = this.activeTracking;
    if (!tracking) return;

    const nowPerf = performance.now();
    const nowCtx =
      typeof tracking.context.currentTime === "number" &&
      Number.isFinite(tracking.context.currentTime)
        ? tracking.context.currentTime
        : tracking.anchorContextTime + Math.max(0, nowPerf - tracking.anchorPerfMs) / 1000;
    const elapsedSec = Math.max(0, nowCtx - tracking.anchorContextTime);
    const currentSongMs = Math.min(
      tracking.clipEndMs,
      tracking.anchorSongMs + elapsedSec * tracking.rate * 1000,
    );

    if (tracking.source) {
      setSourcePlaybackRate(tracking.source, nextRate);
    }

    tracking.anchorContextTime = nowCtx;
    tracking.anchorPerfMs = nowPerf;
    tracking.anchorSongMs = currentSongMs;
    tracking.rate = nextRate;

    this.onPlaybackStart?.({
      startContextTime: nowCtx,
      startPerfMs: nowPerf,
      clipStartMs: currentSongMs,
      clipEndMs: tracking.clipEndMs,
      soundStartMs: tracking.soundStartMs,
      soundEndMs: tracking.soundEndMs,
      rate: nextRate,
    });
  }

  currentSongPositionMs(nowPerfMs = performance.now()): number | undefined {
    const tracking = this.activeTracking;
    if (!tracking) return undefined;
    const elapsedSec = Math.max(0, nowPerfMs - tracking.anchorPerfMs) / 1000;
    return Math.min(tracking.clipEndMs, tracking.anchorSongMs + elapsedSec * tracking.rate * 1000);
  }

  stop(notify = true): void {
    this.playAbort?.abort();
    this.playAbort = null;
    clearTimeout(this.headlessTimer);
    this.headlessTimer = undefined;

    const lastPos = this.currentSongPositionMs();
    const hadActive = this.activeTracking !== null || this.activeSource !== null;
    this.activeTracking = null;

    if (this.activeSource) {
      const src = this.activeSource;
      this.activeSource = null;
      src.onended = null;
      try {
        src.stop();
        src.disconnect();
      } catch {}
    }
    if (this.activeGain) {
      try {
        this.activeGain.disconnect();
      } catch {}
      this.activeGain = null;
    }
    if (notify && hadActive) {
      this.onPlaybackStop?.(lastPos);
    }
  }

  clear(): void {
    this.stop();
    this.prefetchAbort?.abort();
    this.prefetchAbort = null;
    this.inflight.clear();
    this.cache.clear();
  }

  invalidateCandidate(songId: string, candidateId: string): void {
    const prefix = `${songId}::${candidateId}::`;
    for (const key of Array.from(this.cache.keys())) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  private makeKey(songId: string, candidateId: string, mode: SoundAuditionMode): string {
    return `${songId}::${candidateId}::${mode}`;
  }

  private putCache(key: string, clip: CachedClip): void {
    this.cache.delete(key);
    this.cache.set(key, clip);
    while (this.cache.size > MAX_CACHED_CANDIDATE_CLIPS) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private async loadClip(
    context: AudioContext,
    songId: string,
    candidateId: string,
    mode: SoundAuditionMode,
    soundId: string | undefined,
    signal: AbortSignal,
  ): Promise<CachedClip | null> {
    const key = this.makeKey(songId, candidateId, mode);
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const existingPromise = this.inflight.get(key);
    if (existingPromise) {
      return await existingPromise;
    }

    const p = (async (): Promise<CachedClip | null> => {
      try {
        const res = await fetchSoundAuditionAudio(
          songId,
          {
            candidateId,
            mode,
            ...(soundId ? { soundId } : {}),
          },
          signal,
        );
        if (signal.aborted) return null;
        const decoded = await context.decodeAudioData(res.bytes.slice(0));
        const entry: CachedClip = {
          buffer: decoded,
          startUs: res.startUs,
          endUs: res.endUs,
          soundStartUs: res.soundStartUs,
          soundEndUs: res.soundEndUs,
        };
        this.putCache(key, entry);
        return entry;
      } catch (err) {
        if (isAbortError(err) || signal.aborted) return null;
        return null;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, p);
    return await p;
  }

  /**
   * Pre-warms server-rendered modes (`solo`, `mix`, and `synth` when requested) in the background.
   * Note: `span` needs zero network prefetch because it slices directly from `mixChannels` in memory!
   */
  prefetchAllModes(
    context: AudioContext | undefined,
    songId: string,
    candidateId: string,
    priorityMode: SoundAuditionMode = "solo",
    soundId?: string,
  ): void {
    if (!context || !songId || !candidateId) return;
    this.prefetchAbort?.abort();
    const controller = new AbortController();
    this.prefetchAbort = controller;

    const baseModes =
      priorityMode === "span"
        ? PREFETCH_MODES
        : [priorityMode, ...PREFETCH_MODES.filter((m) => m !== priorityMode)];
    void (async () => {
      for (const mode of baseModes) {
        if (controller.signal.aborted) break;
        await this.loadClip(context, songId, candidateId, mode, soundId, controller.signal);
      }
    })();
  }

  /**
   * Zero-lag lossless Phase-1 Span / Context Audition sliced directly from decoded native-rate
   * stereo `mixChannels` in browser memory (`0 ms` network latency, smooth `2 ms` cosine fades).
   */
  playSpanFromChannels(
    context: AudioContext | undefined,
    options: {
      channels: readonly Float32Array[];
      sampleRate: number;
      startUs: number;
      endUs: number;
      padBeforeUs?: number;
      padAfterUs?: number;
      rate?: number;
      onStart?: (event: AuditionPlaybackEvent) => void;
      onEnded?: () => void;
    },
  ): boolean {
    const firstCh = options.channels[0];
    if (!context || !firstCh || firstCh.length === 0 || options.sampleRate <= 0) {
      return false;
    }
    this.stop();

    const sr = options.sampleRate;
    const totalFrames = firstCh.length;
    const totalDurUs = Math.round((totalFrames * 1_000_000) / sr);
    const soundStartUs = Math.min(
      Math.max(0, totalDurUs - 1_000),
      Math.max(0, Math.round(options.startUs)),
    );
    const soundEndUs = Math.min(
      totalDurUs,
      Math.max(soundStartUs + 1_000, Math.round(options.endUs)),
    );
    const padBeforeUs = Math.max(0, Math.round(options.padBeforeUs ?? 0));
    const padAfterUs = Math.max(0, Math.round(options.padAfterUs ?? 0));
    const clipStartUs = Math.max(0, soundStartUs - padBeforeUs);
    const clipEndUs = Math.min(totalDurUs, soundEndUs + padAfterUs);

    const s0 = Math.min(totalFrames - 1, Math.max(0, Math.round((clipStartUs * sr) / 1_000_000)));
    const s1 = Math.min(totalFrames, Math.max(s0 + 1, Math.round((clipEndUs * sr) / 1_000_000)));
    const frameCount = Math.max(1, s1 - s0);
    const effRate = clampRate(options.rate, this.playbackRate);
    this.playbackRate = effRate;

    const clipStartMs = (s0 * 1000) / sr;
    const clipEndMs = (s1 * 1000) / sr;
    const soundStartMs = soundStartUs / 1000;
    const soundEndMs = soundEndUs / 1000;

    if (
      typeof context.createBufferSource !== "function" ||
      typeof context.createGain !== "function" ||
      !context.destination
    ) {
      const nowPerf = performance.now();
      const ev: AuditionPlaybackEvent = {
        startContextTime: 0,
        startPerfMs: nowPerf,
        clipStartMs,
        clipEndMs,
        soundStartMs,
        soundEndMs,
        rate: effRate,
      };
      this.activeTracking = {
        context,
        source: null,
        anchorContextTime: 0,
        anchorPerfMs: nowPerf,
        anchorSongMs: clipStartMs,
        clipEndMs,
        soundStartMs,
        soundEndMs,
        rate: effRate,
      };
      this.onPlaybackStart?.(ev);
      options.onStart?.(ev);
      const wallMs = Math.min(120, Math.max(16, (clipEndMs - clipStartMs) / effRate));
      this.headlessTimer = setTimeout(() => {
        this.headlessTimer = undefined;
        if (this.activeTracking) {
          this.activeTracking = null;
          this.onPlaybackStop?.(clipEndMs);
          options.onEnded?.();
        }
      }, wallMs);
      return true;
    }

    try {
      if (context.state === "suspended" && typeof context.resume === "function") {
        void context.resume().catch(() => {});
      }

      const numCh = Math.max(1, options.channels.length);
      const fadeFrames = Math.min(Math.floor(frameCount / 3), Math.max(8, Math.round(0.002 * sr)));
      const slicedChannels: Float32Array[] = [];

      for (let chIdx = 0; chIdx < numCh; chIdx += 1) {
        const srcCh = options.channels[Math.min(chIdx, options.channels.length - 1)]!;
        const dst = new Float32Array(frameCount);
        dst.set(srcCh.subarray(s0, s1));
        if (fadeFrames > 1) {
          for (let i = 0; i < fadeFrames; i += 1) {
            const ramp = 0.5 * (1 - Math.cos((Math.PI * i) / fadeFrames));
            dst[i] = (dst[i] ?? 0) * ramp;
            const tailIdx = frameCount - 1 - i;
            dst[tailIdx] = (dst[tailIdx] ?? 0) * ramp;
          }
        }
        slicedChannels.push(dst);
      }

      let buffer: AudioBuffer;
      if (typeof context.createBuffer === "function") {
        buffer = context.createBuffer(numCh, frameCount, sr);
        for (let chIdx = 0; chIdx < numCh; chIdx += 1) {
          buffer.getChannelData(chIdx).set(slicedChannels[chIdx]!);
        }
      } else {
        buffer = {
          numberOfChannels: numCh,
          sampleRate: sr,
          length: frameCount,
          duration: frameCount / sr,
          getChannelData: (chIdx: number) => slicedChannels[chIdx] ?? slicedChannels[0]!,
        } as unknown as AudioBuffer;
      }

      const source = context.createBufferSource();
      const gain = context.createGain();
      source.buffer = buffer;
      setSourcePlaybackRate(source, effRate);
      gain.gain.value = this.volume;
      source.connect(gain);
      gain.connect(context.destination);

      const nowCtx = typeof context.currentTime === "number" ? context.currentTime : 0;
      const nowPerf = performance.now();
      const ev: AuditionPlaybackEvent = {
        startContextTime: nowCtx,
        startPerfMs: nowPerf,
        clipStartMs,
        clipEndMs,
        soundStartMs,
        soundEndMs,
        rate: effRate,
      };

      this.activeSource = source;
      this.activeGain = gain;
      this.activeTracking = {
        context,
        source,
        anchorContextTime: nowCtx,
        anchorPerfMs: nowPerf,
        anchorSongMs: clipStartMs,
        clipEndMs,
        soundStartMs,
        soundEndMs,
        rate: effRate,
      };

      source.onended = () => {
        if (this.activeSource === source) {
          this.activeSource = null;
          this.activeGain = null;
          this.activeTracking = null;
          this.onPlaybackStop?.(clipEndMs);
        }
        options.onEnded?.();
      };

      this.onPlaybackStart?.(ev);
      options.onStart?.(ev);
      source.start(0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Plays `candidateId` in `mode` (`solo` | `synth` | `mix` | `residual` | `span`) at `rate`
   * while driving `onPlaybackStart` / `onPlaybackStop` for synchronized playhead motion.
   */
  async playCandidate(
    context: AudioContext | undefined,
    options: {
      songId: string;
      candidateId: string;
      soundId?: string;
      mode: SoundAuditionMode;
      rate?: number;
      fallbackStartUs?: number;
      fallbackEndUs?: number;
      onStart?: (event: AuditionPlaybackEvent) => void;
      onEnded?: () => void;
    },
  ): Promise<boolean> {
    if (!context || !options.songId || !options.candidateId) return false;
    this.stop();
    const controller = new AbortController();
    this.playAbort = controller;
    const effRate = clampRate(options.rate, this.playbackRate);
    this.playbackRate = effRate;

    const clip = await this.loadClip(
      context,
      options.songId,
      options.candidateId,
      options.mode,
      options.soundId,
      controller.signal,
    );
    if (!clip || controller.signal.aborted || this.playAbort !== controller) {
      return false;
    }

    this.prefetchAllModes(
      context,
      options.songId,
      options.candidateId,
      options.mode,
      options.soundId,
    );

    const soundStartMs = (clip.soundStartUs ?? options.fallbackStartUs ?? clip.startUs ?? 0) / 1000;
    const bufDurationMs =
      clip.buffer && clip.buffer.duration > 0 ? clip.buffer.duration * 1000 : 250;
    const clipStartMs =
      clip.startUs !== null ? clip.startUs / 1000 : Math.max(0, soundStartMs - 150);
    const clipEndMs =
      clip.endUs !== null && clip.endUs / 1000 > clipStartMs
        ? clip.endUs / 1000
        : clipStartMs + bufDurationMs;
    const soundEndMs =
      clip.soundEndUs !== null
        ? clip.soundEndUs / 1000
        : options.fallbackEndUs !== undefined
          ? options.fallbackEndUs / 1000
          : clipEndMs;

    if (
      typeof context.createBufferSource !== "function" ||
      typeof context.createGain !== "function" ||
      !context.destination
    ) {
      const nowPerf = performance.now();
      const ev: AuditionPlaybackEvent = {
        startContextTime: 0,
        startPerfMs: nowPerf,
        clipStartMs,
        clipEndMs,
        soundStartMs,
        soundEndMs,
        rate: effRate,
      };
      this.activeTracking = {
        context,
        source: null,
        anchorContextTime: 0,
        anchorPerfMs: nowPerf,
        anchorSongMs: clipStartMs,
        clipEndMs,
        soundStartMs,
        soundEndMs,
        rate: effRate,
      };
      this.onPlaybackStart?.(ev);
      options.onStart?.(ev);
      const wallMs = Math.min(120, Math.max(16, (clipEndMs - clipStartMs) / effRate));
      this.headlessTimer = setTimeout(() => {
        this.headlessTimer = undefined;
        if (this.activeTracking) {
          this.activeTracking = null;
          this.onPlaybackStop?.(clipEndMs);
        }
        options.onEnded?.();
      }, wallMs);
      return true;
    }

    try {
      if (context.state === "suspended" && typeof context.resume === "function") {
        await context.resume().catch(() => {});
      }
      if (controller.signal.aborted || this.playAbort !== controller) return false;

      const source = context.createBufferSource();
      const gain = context.createGain();
      source.buffer = clip.buffer;
      setSourcePlaybackRate(source, effRate);
      gain.gain.value = this.volume;
      source.connect(gain);
      gain.connect(context.destination);

      const nowCtx = typeof context.currentTime === "number" ? context.currentTime : 0;
      const nowPerf = performance.now();
      const activeRate = this.playbackRate;
      setSourcePlaybackRate(source, activeRate);

      const ev: AuditionPlaybackEvent = {
        startContextTime: nowCtx,
        startPerfMs: nowPerf,
        clipStartMs,
        clipEndMs,
        soundStartMs,
        soundEndMs,
        rate: activeRate,
      };

      this.activeSource = source;
      this.activeGain = gain;
      this.activeTracking = {
        context,
        source,
        anchorContextTime: nowCtx,
        anchorPerfMs: nowPerf,
        anchorSongMs: clipStartMs,
        clipEndMs,
        soundStartMs,
        soundEndMs,
        rate: activeRate,
      };

      source.onended = () => {
        if (this.activeSource === source) {
          this.activeSource = null;
          this.activeGain = null;
          this.activeTracking = null;
          this.onPlaybackStop?.(clipEndMs);
        }
        options.onEnded?.();
      };

      this.onPlaybackStart?.(ev);
      options.onStart?.(ev);
      source.start(0);
      return true;
    } catch {
      return false;
    }
  }
}
