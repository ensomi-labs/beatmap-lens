import type { SegmentRegime, SnapRole, SoundSourceRole } from "ensomi";
import type {
  AuditionFilter,
  LandmarkSnapOption,
  SnapTargetBarKind,
  SoundAuditionMode,
  SoundVersionKind,
  TempoBeatView,
  TempoPulseOfferView,
  TempoSegmentView,
  TimeSpan,
} from "./client";

export type TempoSubMode = "edit" | "audition";
export type StageVisualMode = "wave" | "spec" | "both";
export type SoundBarFocus = "start" | "end";

export type TempoSelection =
  | { kind: "none" }
  | { kind: "beat"; id: string }
  | { kind: "unbeat"; id: string }
  | { kind: "sound"; id: string; bar?: SoundBarFocus }
  | { kind: "boundary"; id: string }
  | { kind: "segment"; id: string }
  | { kind: "range"; t0: number; t1: number };

export const SNAP_ROLE_LABELS: Record<SnapRole, string> = {
  transient_attack: "Attack",
  p_center: "Swell",
  harmonic_change: "Harmony",
  release: "Release",
};

export const SEGMENT_REGIME_LABELS: Record<SegmentRegime, string> = {
  auto: "Auto",
  free: "Free",
  break: "Break",
};

export const SOUND_VERSION_KIND_LABELS: Record<SoundVersionKind, string> = {
  single: "Single layer",
  compound: "Compound",
  chord_split: "Chord voices",
  contrastive_span: "Contrastive",
  residual_complement: "Residual",
};

export const SOUND_SOURCE_ROLE_LABELS: Record<SoundSourceRole, string> = {
  percussive: "Percussive",
  bass: "Bass",
  harmony: "Harmony",
  vocal_lead: "Lead / Vocal",
};

export const SOUND_AUDITION_OPTIONS: readonly {
  readonly id: SoundAuditionMode;
  readonly label: string;
  readonly title: string;
}[] = [
  { id: "span", label: "Span", title: "Original native-rate audio across [start, end] (0 ms lag)" },
  { id: "solo", label: "Focus", title: "Isolated source focus across [start, end]" },
  { id: "synth", label: "Synth", title: "Phase 2: Reconstructed unoccluded source pattern" },
  { id: "mix", label: "Mix", title: "Original mix with surrounding context" },
];

export const OFFER_SCOPE_LABELS: Record<"local" | "cross_region", string> = {
  local: "Local",
  cross_region: "Cross-section",
};

export const AUDITION_FILTER_OPTIONS: readonly {
  readonly id: AuditionFilter;
  readonly label: string;
  readonly title: string;
}[] = [
  { id: "mix", label: "Mix", title: "Original stereo mix" },
  { id: "percussive", label: "Perc", title: "Percussive component (audition only)" },
  { id: "harmonic", label: "Harm", title: "Harmonic component (audition only)" },
  { id: "low", label: "Low", title: "Low frequency band (< 200 Hz, audition only)" },
  { id: "mid", label: "Mid", title: "Mid frequency band (200 Hz – 4 kHz, audition only)" },
  { id: "high", label: "High", title: "High frequency band (> 4 kHz, audition only)" },
];

/** Keys typed into form fields stay in the field rather than firing workspace shortcuts. */
export function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    Boolean(target.closest("input, textarea, select, [contenteditable='true']"))
  );
}

/** Space and Enter activate focused buttons/links natively unless handled explicitly. */
export function isNativeActivationTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    Boolean(target.closest("button, a, summary, [role='button'], [role='link']"))
  );
}

/** Formats seconds as compact `m:ss.d` (e.g. `0:14.0`). */
export function formatShortTimeSec(timeSec: number, decimals = 1): string {
  const clamped = Math.max(0, Number.isFinite(timeSec) ? timeSec : 0);
  const scale = 10 ** decimals;
  const rounded = Math.round(clamped * scale) / scale;
  const minutes = Math.floor(rounded / 60);
  const rem = rounded - minutes * 60;
  const secFixed = rem.toFixed(decimals);
  const [wholeSec = "0", frac] = secFixed.split(".");
  const paddedSec = wholeSec.padStart(2, "0");
  return decimals > 0 ? `${minutes}:${paddedSec}.${frac ?? ""}` : `${minutes}:${paddedSec}`;
}

/** Formats `[t0, t1)` in seconds as `0:14.0–0:18.2`. */
export function formatSecSpan(t0: number, t1: number, decimals = 1): string {
  return `${formatShortTimeSec(t0, decimals)}–${formatShortTimeSec(t1, decimals)}`;
}

/** Formats signed milliseconds using a typographic minus sign (`+3.2 ms` / `−1.8 ms`). */
export function formatSignedMs(ms: number, decimals = 1): string {
  if (!Number.isFinite(ms)) return "—";
  const rounded = Number(ms.toFixed(decimals));
  if (Object.is(rounded, -0) || rounded === 0) {
    return `${(0).toFixed(decimals)} ms`;
  }
  return rounded > 0
    ? `+${rounded.toFixed(decimals)} ms`
    : `−${Math.abs(rounded).toFixed(decimals)} ms`;
}

/**
 * Formats an explicit pre-click onset badge (e.g. `started −0.62s`) when a sustained
 * chord or harmony started meaningfully earlier than `clickUs` (`>= 35 ms`).
 */
export function formatStartedBeforeClick(startUs: number, clickUs: number): string | null {
  const leadUs = clickUs - startUs;
  if (!Number.isFinite(leadUs) || leadUs < 35_000) return null;
  const leadSec = leadUs / 1_000_000;
  return `started −${leadSec.toFixed(2)}s`;
}

function semanticLabelForBarSnap(
  role: SnapRole,
  targetKind: SnapTargetBarKind,
  deltaUs: number,
  fallbackLabel: string,
): string {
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
  return fallbackLabel;
}

/**
 * Client-side semantic snap curation enforcing at most 2 preceding (`←`) + 2 succeeding (`→`)
 * snap options (`<= 4` total, minimum `15 ms` spacing) with role-appropriate labels for
 * `sound_start`, `sound_end`, `candidate_start`, `candidate_end`, and `beat`.
 */
export function curateSemanticBarSnaps(
  candidates: readonly LandmarkSnapOption[],
  originUs: number,
  options: {
    targetKind: SnapTargetBarKind;
    startUs?: number;
    endUs?: number;
    minSpacingUs?: number;
  },
): LandmarkSnapOption[] {
  const minSpacingUs = Math.max(1_000, options.minSpacingUs ?? 15_000);
  const isStart = options.targetKind === "sound_start" || options.targetKind === "candidate_start";
  const isEnd = options.targetKind === "sound_end" || options.targetKind === "candidate_end";

  let filtered = candidates.filter((c) => {
    const atUs = Number.isFinite(c.atUs) ? c.atUs : Math.round(c.targetSec * 1_000_000);
    if ((isStart || isEnd) && Math.abs(atUs - originUs) < 500) return false;
    if (isStart) {
      if (c.role === "release") return false;
      if (options.endUs !== undefined && atUs > options.endUs - 10_000) return false;
    } else if (isEnd) {
      if (options.startUs !== undefined && atUs <= options.startUs + 10_000) return false;
      if (c.role === "p_center") return false;
    }
    return true;
  });

  if (isEnd && filtered.length === 0) {
    filtered = candidates.filter((c) => {
      const atUs = Number.isFinite(c.atUs) ? c.atUs : Math.round(c.targetSec * 1_000_000);
      return (
        Math.abs(atUs - originUs) >= 500 &&
        (options.startUs === undefined || atUs > options.startUs + 10_000)
      );
    });
  }

  const getAtUs = (c: LandmarkSnapOption) =>
    Number.isFinite(c.atUs) ? c.atUs : Math.round(c.targetSec * 1_000_000);

  const preceding = filtered
    .filter((c) => getAtUs(c) < originUs)
    .sort((a, b) => originUs - getAtUs(a) - (originUs - getAtUs(b)) || b.confidence - a.confidence);
  const succeeding = filtered
    .filter((c) => getAtUs(c) >= originUs)
    .sort((a, b) => getAtUs(a) - originUs - (getAtUs(b) - originUs) || b.confidence - a.confidence);

  const chosen: LandmarkSnapOption[] = [];
  const canTake = (atUs: number) =>
    chosen.every((existing) => Math.abs(getAtUs(existing) - atUs) >= minSpacingUs);

  let preCount = 0;
  for (const cand of preceding) {
    if (preCount >= 2) break;
    const atUs = getAtUs(cand);
    if (canTake(atUs)) {
      chosen.push(cand);
      preCount += 1;
    }
  }

  let postCount = 0;
  for (const cand of succeeding) {
    if (postCount >= 2) break;
    const atUs = getAtUs(cand);
    if (canTake(atUs)) {
      chosen.push(cand);
      postCount += 1;
    }
  }

  if (isStart || isEnd) {
    chosen.sort((a, b) => getAtUs(a) - getAtUs(b));
  } else {
    chosen.sort(
      (a, b) =>
        Math.abs(getAtUs(a) - originUs) - Math.abs(getAtUs(b) - originUs) ||
        b.confidence - a.confidence,
    );
  }

  return chosen.slice(0, 4).map((c) => {
    const atUs = getAtUs(c);
    const deltaUs = atUs - originUs;
    return {
      ...c,
      atUs,
      targetSec: atUs / 1_000_000,
      deltaMs: Number((deltaUs / 1000).toFixed(2)),
      label: semanticLabelForBarSnap(c.role, options.targetKind, deltaUs, c.label),
    };
  });
}

/**
 * Zoom-scaled capture radius in seconds for `placeUnbeat`:
 * `[15 ms, 35 ms]` when stopped (`6 * view.msPerPx / 1000`), and `35 ms` during live playback taps.
 */
export function computeUnbeatCaptureRadiusSec(msPerPx: number, isLivePlaying: boolean): number {
  if (isLivePlaying) return 0.035;
  return Math.min(0.035, Math.max(0.015, (6 * msPerPx) / 1000));
}

const INTERNAL_UI_TOKEN_RE =
  /\b(?:(?:beat|unbeat|sound|boundary|segment|span|offer|offer_group|offer_proposal|approval):[A-Za-z0-9_-]+|sk:[A-Za-z0-9_-]+|\d+:(?:edit|draft_loaded|offer_accept|offer_reject|audio_bound|retract|ready)_[A-Za-z0-9_-]+|(?:offer_b|seg|span|beat|snd|sound|unbeat|offer|batch|evt|snap|ub|kb|cand|ver|sgp|sgg|sgo|sgs|poff|pprop|pgrp)[_-][A-Za-z0-9_-]+|b[_-][A-Za-z0-9_-]{2,}|e\d+|(?:audio_bound|draft_loaded|offer_batch|offer_accept|offer_reject|listen_effort|retract|signal|edit|ready)_\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,64})\b/gi;

/** Strips internal entity/trace identifiers so human-facing banners and conflict notes stay clean. */
export function sanitizeUserFacingText(text: string): string {
  return text
    .replace(/"[^"]*"/g, (quoted) => {
      const inner = quoted.slice(1, -1);
      if (INTERNAL_UI_TOKEN_RE.test(inner)) {
        INTERNAL_UI_TOKEN_RE.lastIndex = 0;
        return "this item";
      }
      INTERNAL_UI_TOKEN_RE.lastIndex = 0;
      return quoted;
    })
    .replace(INTERNAL_UI_TOKEN_RE, "item")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export interface DisplayOfferItem {
  offer: TempoPulseOfferView;
  optionLabel: string | null;
  scopeLabel: string;
  spanLabel: string;
}

/**
 * Filters pulse offers to human-actionable `valid` and `stale` entries, sorts `valid` offers
 * ahead of `stale` offers, and computes clean 1-based `Option X of Y` labels.
 */
export function buildDisplayOffers(offers: readonly TempoPulseOfferView[]): DisplayOfferItem[] {
  const actionable = offers.filter((o) => o.status === "valid" || o.status === "stale");
  const byBatch = new Map<string, TempoPulseOfferView[]>();
  for (const offer of actionable) {
    const list = byBatch.get(offer.batchId) ?? [];
    list.push(offer);
    byBatch.set(offer.batchId, list);
  }
  for (const list of byBatch.values()) {
    list.sort((a, b) => (a.optionIndex ?? 0) - (b.optionIndex ?? 0));
  }

  const ordered = actionable
    .map((offer, originalIdx) => ({ offer, originalIdx }))
    .sort((a, b) => {
      const aRank = a.offer.status === "valid" ? 0 : 1;
      const bRank = b.offer.status === "valid" ? 0 : 1;
      return aRank - bRank || a.originalIdx - b.originalIdx;
    })
    .map((entry) => entry.offer);

  return ordered.map((offer) => {
    const siblings = byBatch.get(offer.batchId) ?? [offer];
    const totalOptions = Math.max(offer.optionCount ?? 1, siblings.length);
    let optionLabel: string | null = null;
    if (totalOptions > 1) {
      const hasZeroIndex = siblings.some((s) => s.optionIndex === 0);
      const posInSiblings = siblings.findIndex((s) => s.id === offer.id);
      const oneBased =
        offer.optionIndex !== undefined
          ? hasZeroIndex
            ? offer.optionIndex + 1
            : offer.optionIndex
          : posInSiblings + 1;
      const clampedIdx = Math.min(totalOptions, Math.max(1, oneBased));
      optionLabel = `Option ${clampedIdx} of ${totalOptions}`;
    }

    const scopeLabel = OFFER_SCOPE_LABELS[offer.scopeKind] ?? "Local";
    let spanLabel = "Whole song";
    if (offer.writeScopes.length > 0) {
      const minT0 = Math.min(...offer.writeScopes.map((w) => w.t0));
      const maxT1 = Math.max(...offer.writeScopes.map((w) => w.t1));
      spanLabel = formatSecSpan(minT0, maxT1, 1);
    }

    return {
      offer,
      optionLabel,
      scopeLabel,
      spanLabel,
    };
  });
}

export interface OfferBeatPreview {
  /** Resulting beats in ascending `timeSec` order if the offer were applied. */
  previewBeats: TempoBeatView[];
  /** Beat IDs removed or moved away by the offer. */
  removedBeatIds: Set<string>;
  /** Candidate beats added or moved by the offer, in ascending `timeSec` order. */
  candidateBeats: TempoBeatView[];
}

/** Computes ghost/candidate beats for momentary `Alt` A/B visual and click comparison. */
export function computeOfferBeatPreview(
  currentBeats: readonly TempoBeatView[],
  offer: TempoPulseOfferView | undefined,
): OfferBeatPreview | null {
  if (!offer) return null;
  const removedBeatIds = new Set<string>(offer.ops.removeBeatIds ?? []);
  const upserts = offer.ops.upsertBeats ?? [];
  const map = new Map<string, TempoBeatView>();
  for (const beat of currentBeats) {
    if (!removedBeatIds.has(beat.id)) {
      map.set(beat.id, beat);
    }
  }

  const candidateBeats: TempoBeatView[] = [];
  for (const raw of upserts) {
    const existing = currentBeats.find((b) => b.id === raw.id);
    if (existing && Math.abs(existing.timeSec - raw.timeSec) > 1e-6) {
      removedBeatIds.add(existing.id);
    }
    const materialized: TempoBeatView = {
      id: raw.id,
      atUs: raw.atUs ?? Math.round(raw.timeSec * 1_000_000),
      timeSec: raw.timeSec,
      source: "offer",
      revision: 1,
    };
    map.set(materialized.id, materialized);
    candidateBeats.push(materialized);
  }

  const previewBeats = Array.from(map.values()).sort((a, b) => a.timeSec - b.timeSec);
  candidateBeats.sort((a, b) => a.timeSec - b.timeSec);
  return {
    previewBeats,
    removedBeatIds,
    candidateBeats,
  };
}

/** Finds the segment containing `timeSec` (falling back to the last segment at track end). */
export function findSegmentAtTime(
  segments: readonly TempoSegmentView[],
  timeSec: number,
): TempoSegmentView | undefined {
  if (segments.length === 0) return undefined;
  for (const seg of segments) {
    if (timeSec >= seg.t0 && timeSec < seg.t1) return seg;
  }
  return timeSec < (segments[0]?.t0 ?? 0) ? segments[0] : segments.at(-1);
}

export const MAX_AUDITION_SLICE_CACHE_BYTES = 128 * 1024 * 1024;
export const MAX_AUDITION_SLICE_CACHE_ENTRIES = 12;

export interface DecodedAuditionSlice {
  startFrame: number;
  channels: Float32Array[];
  sampleRate: number;
  byteLength: number;
}

/**
 * Byte-bounded and count-bounded client LRU cache of decoded `<= 60 s` audition slices.
 * Never retains full-song `AudioBuffer`s so multi-hour tracks stay strictly `<= 128 MiB`.
 */
export class AuditionSliceCache {
  private readonly entries = new Map<string, DecodedAuditionSlice>();
  private bytesUsed = 0;
  readonly maxBytes: number;
  readonly maxEntries: number;

  constructor(
    maxBytes = MAX_AUDITION_SLICE_CACHE_BYTES,
    maxEntries = MAX_AUDITION_SLICE_CACHE_ENTRIES,
  ) {
    this.maxBytes = Math.max(0, maxBytes);
    this.maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.entries.size;
  }

  get totalBytes(): number {
    return this.bytesUsed;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): DecodedAuditionSlice | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  set(key: string, slice: DecodedAuditionSlice): void {
    const existing = this.entries.get(key);
    if (existing) {
      this.bytesUsed = Math.max(0, this.bytesUsed - existing.byteLength);
      this.entries.delete(key);
    }
    if (slice.byteLength > this.maxBytes) {
      return;
    }
    while (
      this.entries.size > 0 &&
      (this.entries.size >= this.maxEntries || this.bytesUsed + slice.byteLength > this.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.bytesUsed = Math.max(0, this.bytesUsed - oldest.byteLength);
      }
    }
    this.entries.set(key, slice);
    this.bytesUsed += slice.byteLength;
  }

  clear(): void {
    this.entries.clear();
    this.bytesUsed = 0;
  }
}

/** Computes a bounded `<= maxSpanSec` audition render window covering the active loop/range/view. */
export function computeAuditionWindow(options: {
  durationSec: number;
  playheadSec: number;
  activeRange: TimeSpan | null;
  looping: boolean;
  loopStartSec: number;
  loopEndSec: number;
  maxSpanSec?: number;
  forwardBias?: boolean;
}): TimeSpan {
  const maxSpan = options.maxSpanSec ?? 60;
  const dur = Math.max(0.1, options.durationSec);
  if (dur <= maxSpan) {
    return { t0: 0, t1: dur };
  }
  if (
    !options.forwardBias &&
    options.activeRange &&
    options.activeRange.t1 > options.activeRange.t0 &&
    options.playheadSec >= options.activeRange.t0 &&
    options.playheadSec < options.activeRange.t1
  ) {
    const len = options.activeRange.t1 - options.activeRange.t0;
    if (len <= maxSpan) {
      const pad = Math.min(4, (maxSpan - len) / 2);
      const t0 = Math.max(0, options.activeRange.t0 - pad);
      const t1 = Math.min(dur, Math.max(t0 + 0.5, options.activeRange.t1 + pad));
      return { t0, t1: Math.min(dur, Math.min(t0 + maxSpan, t1)) };
    }
  }
  if (
    !options.forwardBias &&
    options.looping &&
    options.loopEndSec > options.loopStartSec &&
    options.playheadSec >= options.loopStartSec &&
    options.playheadSec < options.loopEndSec
  ) {
    const len = options.loopEndSec - options.loopStartSec;
    if (len <= maxSpan) {
      const pad = Math.min(4, (maxSpan - len) / 2);
      const t0 = Math.max(0, options.loopStartSec - pad);
      const t1 = Math.min(dur, Math.min(t0 + maxSpan, options.loopEndSec + pad));
      return { t0, t1 };
    }
  }
  const maxT0 = Math.max(0, dur - maxSpan);
  const gridStep = Math.max(1, Math.min(15, maxSpan / 4));
  if (options.forwardBias) {
    const unclamped = Math.max(0, options.playheadSec - 4);
    const quantized = Math.floor(unclamped / gridStep) * gridStep;
    const t0 = Math.max(0, Math.min(maxT0, quantized));
    const t1 = Math.min(dur, t0 + maxSpan);
    return { t0, t1 };
  }
  const half = maxSpan / 2;
  const unclamped = Math.max(0, options.playheadSec - half);
  const quantized = Math.round(unclamped / gridStep) * gridStep;
  const t0 = Math.max(0, Math.min(maxT0, quantized));
  const t1 = Math.min(dur, t0 + maxSpan);
  return { t0, t1 };
}
