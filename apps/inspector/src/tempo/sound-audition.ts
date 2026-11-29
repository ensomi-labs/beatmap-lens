import { fetchSoundAuditionAudio, isAbortError, type SoundAuditionMode } from "./client";

const MODES: readonly SoundAuditionMode[] = ["solo", "residual", "mix"];
const MAX_CACHED_CANDIDATE_CLIPS = 36;

interface CachedClip {
  buffer: AudioBuffer;
  startUs: number | null;
  endUs: number | null;
}

/**
 * Synchronized zero-lag WebAudio clip player for Sound-Source Guessing (`Solo` / `Residual` / `Mix`).
 * Pre-fetches all 3 modes (`solo`, `residual`, `mix`) for the active candidate so switching modes
 * or replaying is instantaneous, while remaining graceful in headless / unit-test environments.
 */
export class SoundCandidateAuditionPlayer {
  private readonly cache = new Map<string, CachedClip>();
  private readonly inflight = new Map<string, Promise<CachedClip | null>>();
  private activeSource: AudioBufferSourceNode | null = null;
  private activeGain: GainNode | null = null;
  private playAbort: AbortController | null = null;
  private prefetchAbort: AbortController | null = null;
  private volume = 0.85;

  setVolume(volume: number): void {
    this.volume = Math.min(1, Math.max(0, volume));
    if (this.activeGain) {
      this.activeGain.gain.value = this.volume;
    }
  }

  stop(): void {
    this.playAbort?.abort();
    this.playAbort = null;
    if (this.activeSource) {
      try {
        this.activeSource.stop();
        this.activeSource.disconnect();
      } catch {}
      this.activeSource = null;
    }
    if (this.activeGain) {
      try {
        this.activeGain.disconnect();
      } catch {}
      this.activeGain = null;
    }
  }

  clear(): void {
    this.stop();
    this.prefetchAbort?.abort();
    this.prefetchAbort = null;
    this.inflight.clear();
    this.cache.clear();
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
   * Pre-warms `solo`, `residual`, and `mix` WAV buffers in the background for instant toggling.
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

    const ordered = [priorityMode, ...MODES.filter((m) => m !== priorityMode)];
    void (async () => {
      for (const mode of ordered) {
        if (controller.signal.aborted) break;
        await this.loadClip(context, songId, candidateId, mode, soundId, controller.signal);
      }
    })();
  }

  /**
   * Plays `candidateId` in `mode` (`solo` | `residual` | `mix`) immediately through `context`
   * (or fetches + decodes if not yet cached) and triggers background pre-fetch of sibling modes.
   */
  async playCandidate(
    context: AudioContext | undefined,
    options: {
      songId: string;
      candidateId: string;
      soundId?: string;
      mode: SoundAuditionMode;
      onEnded?: () => void;
    },
  ): Promise<boolean> {
    if (!context || !options.songId || !options.candidateId) return false;
    this.stop();
    const controller = new AbortController();
    this.playAbort = controller;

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

    // Warm the remaining modes in parallel for zero-lag Solo <-> Residual <-> Mix toggling!
    this.prefetchAllModes(
      context,
      options.songId,
      options.candidateId,
      options.mode,
      options.soundId,
    );

    if (
      typeof context.createBufferSource !== "function" ||
      typeof context.createGain !== "function" ||
      !context.destination
    ) {
      // Headless / mock AudioContext environment: fetch & decode succeeded cleanly.
      options.onEnded?.();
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
      gain.gain.value = this.volume;
      source.connect(gain);
      gain.connect(context.destination);

      this.activeSource = source;
      this.activeGain = gain;
      source.onended = () => {
        if (this.activeSource === source) {
          this.activeSource = null;
          this.activeGain = null;
        }
        options.onEnded?.();
      };
      source.start(0);
      return true;
    } catch {
      return false;
    }
  }
}
