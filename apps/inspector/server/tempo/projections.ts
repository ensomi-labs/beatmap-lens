import {
  type ConstraintIntent,
  evaluateGroupInState,
  evaluateOfferInState,
  evaluateProposalInState,
  type KernelState,
  type OfferGroupId,
  type OfferId,
  type OfferLiveStatus,
  type OfferNodeLiveStatus,
  type OfferProposalId,
  type SegmentKinematics,
  type SegmentRegime,
  type SignalLane,
  type SnapRole,
  type SoundCharacteristics,
  type SoundEndKind,
  type SoundFacet,
  type SoundId,
  type SoundSourceRole,
  type SpanPolicy,
  usToSec,
} from "ensomi";

export const SNAP_ROLES: readonly SnapRole[] = [
  "transient_attack",
  "p_center",
  "harmonic_change",
  "release",
];

export const SOUND_SOURCE_ROLES: readonly SoundSourceRole[] = [
  "percussive",
  "bass",
  "harmony",
  "vocal_lead",
];

export const SOUND_AUDITION_MODES = ["span", "solo", "synth", "mix", "residual"] as const;
export type SoundAuditionMode = (typeof SOUND_AUDITION_MODES)[number];

export const SOUND_VERSION_KINDS = [
  "single",
  "compound",
  "chord_split",
  "contrastive_span",
  "residual_complement",
] as const;
export type SoundVersionKind = (typeof SOUND_VERSION_KINDS)[number];

export const TRIGGER_LAYERS: readonly SignalLane[] = [
  "song_open",
  "micro_assist",
  "heavy_recompute",
];
export type TriggerLayer = SignalLane;

export type SpanPriority = "high" | "medium" | "low";

export interface LayerLifecycleState {
  inFlight: boolean;
  generation: number;
}

export interface TriggerPolicyLayer {
  mode: "auto" | "manual";
}

export interface TriggerPolicy {
  song_open: TriggerPolicyLayer;
  micro_assist: TriggerPolicyLayer;
  heavy_recompute: TriggerPolicyLayer;
}

export interface TriggerPolicyOverride {
  song_open?: Partial<TriggerPolicyLayer>;
  micro_assist?: Partial<TriggerPolicyLayer>;
  heavy_recompute?: Partial<TriggerPolicyLayer>;
}

export const DEFAULT_TRIGGER_POLICY: TriggerPolicy = {
  song_open: { mode: "auto" },
  micro_assist: { mode: "auto" },
  heavy_recompute: { mode: "manual" },
};

export interface TimeSpanSec {
  t0: number;
  t1: number;
}

export interface TempoAudioView {
  songId: string;
  audioHash: string;
  sampleRate: number;
  sampleCount: number;
  durationSec: number;
  durationUs: number;
}

export interface TempoBeatView {
  id: string;
  atUs: number;
  timeSec: number;
  source: "import" | "rule" | "user" | "offer";
  intent?: ConstraintIntent;
  boundTo?: {
    soundId: string;
    anchorRole: SnapRole;
    anchorAtUs: number;
  };
  snapRole?: SnapRole;
  revision: number;
}

export interface TempoUnbeatView {
  id: string;
  atUs: number;
  timeSec: number;
  source: "import" | "rule" | "user" | "offer";
  intent?: ConstraintIntent;
  revision: number;
}

export interface TempoSoundAnchorView {
  role: SnapRole;
  atUs: number;
  timeSec: number;
  confidence: number;
}

export interface TempoSoundView {
  id: string;
  startUs: number;
  endUs: number;
  startSec: number;
  endSec: number;
  timeSec: number;
  endKind: SoundEndKind;
  source: "import" | "rule" | "user" | "offer";
  sourceRole?: SoundSourceRole;
  label: string;
  kind: SoundVersionKind | "draft" | "manual";
  anchors: TempoSoundAnchorView[];
  characteristics?: SoundCharacteristics;
  voiceGroupId?: string;
  intents?: Partial<Record<SoundFacet, ConstraintIntent>>;
  auditionCandidateId?: string;
  hasSynthPattern?: boolean;
  canSplitSublayers: boolean;
  revision: number;
}

export interface TempoBoundaryView {
  id: string;
  atUs: number;
  timeSec: number;
  leftSegmentId: string;
  rightSegmentId: string;
  source: "import" | "rule" | "user" | "offer";
  intent?: ConstraintIntent;
  revision: number;
}

export interface TempoSegmentView {
  id: string;
  startUs: number;
  endUs: number;
  t0: number;
  t1: number;
  regime: SegmentRegime;
  kinematics: SegmentKinematics;
  kept: boolean;
  revision: number;
}

export interface TempoSpanView {
  id: string;
  segmentId: string;
  startUs: number;
  endUs: number;
  t0: number;
  t1: number;
  kind: SpanPolicy;
  policy: SpanPolicy;
  kept: boolean;
  revision: number;
}

export interface TempoPulseOfferView {
  id: string;
  proposalId?: string;
  batchId: string;
  status: "valid" | "stale";
  liveStatus: OfferLiveStatus;
  scopeKind: "local" | "cross_region";
  writeScopes: Array<{ segmentId: string; t0: number; t1: number }>;
  optionIndex?: number;
  optionCount?: number;
  title: string;
  consequenceSummary: string;
  advisoryNotes: string[];
  conflicts: Array<{ message: string }>;
  ops: {
    upsertBeats: Array<{ id: string; timeSec: number; atUs: number; source: "offer" }>;
    removeBeatIds: string[];
  };
}

export interface TempoSoundVoiceItemView {
  offerId: string;
  soundId: string;
  candidateId: string;
  auditionCandidateId: string;
  sourceRole?: SoundSourceRole;
  label: string;
  startUs: number;
  endUs: number;
  startSec: number;
  endSec: number;
  endKind: SoundEndKind;
  anchors: TempoSoundAnchorView[];
  characteristics?: SoundCharacteristics;
  hasSynthPattern?: boolean;
  canSplitSublayers: boolean;
  status: OfferLiveStatus;
  actionable: boolean;
  accepted: boolean;
}

export interface TempoSoundVersionView {
  groupId: string;
  versionIndex: number;
  sourceRole?: SoundSourceRole;
  label: string;
  kind: SoundVersionKind;
  confidence: number;
  auditionCandidateId: string;
  hasSynthPattern?: boolean;
  startUs: number;
  endUs: number;
  startSec: number;
  endSec: number;
  status: OfferNodeLiveStatus;
  actionable: boolean;
  canBatchAccept: boolean;
  canSplitSublayers: boolean;
  includedOfferIds: string[];
  items: TempoSoundVoiceItemView[];
}

export interface TempoSoundProposalView {
  proposalId: string;
  clickUs: number;
  windowStartUs: number;
  windowEndUs: number;
  rejectedCandidateIds: string[];
  refineMode?: string;
  versions: TempoSoundVersionView[];
}

export interface TempoSerializedState {
  durationSec: number;
  durationUs: number;
  lastSeq: number;
  ready: boolean;
  audio: TempoAudioView | null;
  segments: TempoSegmentView[];
  boundaries: TempoBoundaryView[];
  spans: TempoSpanView[];
  beats: TempoBeatView[];
  unbeats: TempoUnbeatView[];
  sounds: TempoSoundView[];
  offers: TempoPulseOfferView[];
  soundProposal: TempoSoundProposalView | null;
}

export interface GridFitItem {
  soundId: string;
  status: "on_grid" | "subdivision" | "unexplained";
  nearestDivisor: number | null;
  slotTimeSec: number | null;
  residualMs: number;
}

export interface InboxSpan {
  id: string;
  segmentId: string;
  t0: number;
  t1: number;
  startUs: number;
  endUs: number;
  kind: "inbox";
  priority: SpanPriority;
  reason: string;
}

export interface OsuRedLine {
  timeMs: number;
  beatLengthMs: number;
  bpm: number;
  meter: number;
  kind?: "steady" | "free_pulse";
}

export interface RedLineProjection {
  barPolicy: "barlines_not_inferred";
  redLines: OsuRedLine[];
  osuTimingPoints: string;
}

export interface SoundGroupMetadata {
  groupId: OfferGroupId;
  proposalId: OfferProposalId;
  versionIndex: number;
  sourceRole?: SoundSourceRole;
  label: string;
  kind: SoundVersionKind;
  confidence: number;
  auditionCandidateId: string;
  hasSynthPattern?: boolean;
  startUs: number;
  endUs: number;
  canSplitSublayers: boolean;
}

export interface SoundOfferMetadata {
  offerId: OfferId;
  groupId: OfferGroupId;
  soundId: SoundId;
  candidateId: string;
  auditionCandidateId: string;
  sourceRole?: SoundSourceRole;
  hasSynthPattern?: boolean;
  label: string;
  kind: SoundVersionKind;
  startUs: number;
  endUs: number;
  endKind: SoundEndKind;
  anchors: TempoSoundAnchorView[];
  characteristics?: SoundCharacteristics;
  canSplitSublayers: boolean;
}

export interface AcceptedSoundMetadata {
  soundId: SoundId;
  candidateId?: string;
  auditionCandidateId?: string;
  sourceRole?: SoundSourceRole;
  hasSynthPattern?: boolean;
  label: string;
  kind: SoundVersionKind | "draft" | "manual";
  canSplitSublayers: boolean;
}

export interface SoundProposalMetadata {
  proposalId: OfferProposalId;
  clickUs: number;
  windowStartUs: number;
  windowEndUs: number;
  rejectedCandidateIds: string[];
  refineMode?: string;
}

export interface PulseOfferMetadata {
  offerId: OfferId;
  proposalId?: OfferProposalId;
  batchId: string;
  scopeKind: "local" | "cross_region";
  writeScopes: Array<{ segmentId: string; t0: number; t1: number }>;
  optionIndex?: number;
  optionCount?: number;
  title: string;
  consequenceSummary: string;
  advisoryNotes: string[];
}

export class SessionOfferMetadataRegistry {
  readonly soundGroups = new Map<OfferGroupId, SoundGroupMetadata>();
  readonly soundOffers = new Map<OfferId, SoundOfferMetadata>();
  readonly soundEntities = new Map<SoundId, AcceptedSoundMetadata>();
  readonly pulseOffers = new Map<OfferId, PulseOfferMetadata>();
  activeSoundProposal: SoundProposalMetadata | null = null;
}

function findEnclosingSegmentId(state: KernelState, startUs: number, endUs: number): string {
  const mid = 0.5 * (startUs + endUs);
  const hit =
    state.segments.find((s) => mid >= s.startUs && mid < s.endUs) ??
    state.segments.find((s) => s.endUs > startUs && s.startUs < endUs) ??
    state.segments[0];
  return hit?.id ?? "e1";
}

function summarizeBeatDeltaOps(
  state: KernelState,
  upsertBeats: ReadonlyArray<{ id: string; timeSec: number }>,
  removeBeatIds: readonly string[],
): string {
  let moved = 0;
  let added = 0;
  for (const b of upsertBeats) {
    if (state.beats.has(b.id as never)) moved += 1;
    else added += 1;
  }
  const parts: string[] = [];
  if (moved > 0) parts.push(`Refines ${moved} beat${moved === 1 ? "" : "s"}`);
  if (added > 0)
    parts.push(`${parts.length > 0 ? "adds" : "Adds"} ${added} beat${added === 1 ? "" : "s"}`);
  if (removeBeatIds.length > 0) {
    parts.push(
      `${parts.length > 0 ? "removes" : "Removes"} ${removeBeatIds.length} beat${removeBeatIds.length === 1 ? "" : "s"}`,
    );
  }
  return parts.length > 0 ? parts.join(", ") : "Updates pulse alignment";
}

/**
 * Projects `KernelState` beats + segments + spans into `.osu` `[TimingPoints]` red lines.
 * Coalesces steady-tempo runs in `auto` sections while emitting piecewise red lines across
 * `free` rubato intervals or tempo changes, using `barlines_not_inferred` (`meter = 4`).
 */
export function projectOsuTimingPoints(state: KernelState): RedLineProjection {
  const sortedBeats = Array.from(state.beats.values()).sort((a, b) => a.atUs - b.atUs);
  if (sortedBeats.length < 2) {
    if (sortedBeats.length === 1) {
      const timeMs = Number((sortedBeats[0]!.atUs / 1000).toFixed(3));
      const line: OsuRedLine = { timeMs, beatLengthMs: 500, bpm: 120, meter: 4 };
      return {
        barPolicy: "barlines_not_inferred",
        redLines: [line],
        osuTimingPoints: `${formatOsuNum(timeMs)},500,4,2,0,100,1,0`,
      };
    }
    return {
      barPolicy: "barlines_not_inferred",
      redLines: [],
      osuTimingPoints: "",
    };
  }

  const freeSpans = Array.from(state.spans.values()).filter((sp) => sp.policy === "free");
  const isFreeAtUs = (atUs: number): boolean => {
    const seg = state.segments.find((s) => atUs >= s.startUs && atUs < s.endUs);
    if (seg?.regime === "free") return true;
    return freeSpans.some((sp) => atUs >= sp.startUs && atUs < sp.endUs);
  };

  const isInBreakAtUs = (atUs: number): boolean => {
    const seg = state.segments.find((s) => atUs >= s.startUs && atUs < s.endUs);
    return seg?.regime === "break";
  };

  // Partition beats by non-break segments and > 2.5 s gaps
  const groups: Array<typeof sortedBeats> = [];
  let curGroup: typeof sortedBeats = [];
  let prevSegId: string | null = null;

  for (const beat of sortedBeats) {
    if (isInBreakAtUs(beat.atUs)) continue;
    const seg =
      state.segments.find((s) => beat.atUs >= s.startUs && beat.atUs < s.endUs) ??
      state.segments.at(-1);
    const segId = seg?.id ?? "";
    const prevBeat = curGroup.at(-1);
    if (prevBeat !== undefined && (segId !== prevSegId || beat.atUs - prevBeat.atUs > 2_500_000)) {
      if (curGroup.length > 0) groups.push(curGroup);
      curGroup = [beat];
    } else {
      curGroup.push(beat);
    }
    prevSegId = segId;
  }
  if (curGroup.length > 0) groups.push(curGroup);

  const redLines: OsuRedLine[] = [];

  for (const grp of groups) {
    if (grp.length === 1) {
      const tMs = Number((grp[0]!.atUs / 1000).toFixed(3));
      const kind = isFreeAtUs(grp[0]!.atUs) ? "free_pulse" : "steady";
      redLines.push({ timeMs: tMs, beatLengthMs: 500, bpm: 120, meter: 4, kind });
      continue;
    }

    let anchorIdx = 0;
    while (anchorIdx < grp.length - 1) {
      const anchor = grp[anchorIdx]!;
      const next = grp[anchorIdx + 1]!;
      if (isFreeAtUs(anchor.atUs)) {
        const ibiMs = Math.max(20, (next.atUs - anchor.atUs) / 1000);
        redLines.push({
          timeMs: Number((anchor.atUs / 1000).toFixed(3)),
          beatLengthMs: Number(ibiMs.toFixed(6)),
          bpm: Number((60_000 / ibiMs).toFixed(2)),
          meter: 4,
          kind: "free_pulse",
        });
        anchorIdx += 1;
        continue;
      }

      // Grow longest steady linear run starting at anchorIdx within +-2.2 ms max beat residual
      let bestEndIdx = anchorIdx + 1;
      for (let testEnd = anchorIdx + 2; testEnd < grp.length; testEnd += 1) {
        if (isFreeAtUs(grp[testEnd - 1]!.atUs)) break;
        const spanBeats = testEnd - anchorIdx;
        const meanPeriodUs = (grp[testEnd]!.atUs - anchor.atUs) / spanBeats;
        let fits = true;
        for (let k = anchorIdx + 1; k <= testEnd; k += 1) {
          const predUs = anchor.atUs + (k - anchorIdx) * meanPeriodUs;
          if (Math.abs(grp[k]!.atUs - predUs) > 2_200) {
            fits = false;
            break;
          }
        }
        if (!fits) break;
        bestEndIdx = testEnd;
      }

      const beatCount = bestEndIdx - anchorIdx;
      const beatLengthMs = Math.max(20, (grp[bestEndIdx]!.atUs - anchor.atUs) / (1000 * beatCount));
      redLines.push({
        timeMs: Number((anchor.atUs / 1000).toFixed(3)),
        beatLengthMs: Number(beatLengthMs.toFixed(6)),
        bpm: Number((60_000 / beatLengthMs).toFixed(2)),
        meter: 4,
        kind: "steady",
      });

      if (bestEndIdx === grp.length - 1) {
        break;
      }
      anchorIdx = bestEndIdx;
    }
  }

  const osuTimingPoints = redLines
    .map(
      (rl) => `${formatOsuNum(rl.timeMs)},${formatOsuNum(rl.beatLengthMs)},${rl.meter},2,0,100,1,0`,
    )
    .join("\n");

  return {
    barPolicy: "barlines_not_inferred",
    redLines,
    osuTimingPoints,
  };
}

function formatOsuNum(val: number): string {
  if (Number.isInteger(val)) return String(val);
  return String(Number(val.toFixed(6)));
}

/**
 * Computes derived `Sounds` lane alignment (`on_grid`, `subdivision`, `unexplained`)
 * against the active beat grid in each non-break segment.
 */
export function computeKernelGridFit(state: KernelState): GridFitItem[] {
  const beats = Array.from(state.beats.values()).sort((a, b) => a.atUs - b.atUs);
  const sounds = Array.from(state.sounds.values()).sort((a, b) => a.startUs - b.startUs);
  if (sounds.length === 0) return [];
  if (beats.length < 2) {
    return sounds.map((s) => {
      const anchorUs = s.anchors[0]?.atUs ?? s.startUs;
      const onlyBeat = beats[0];
      if (onlyBeat && Math.abs(anchorUs - onlyBeat.atUs) <= 15_000) {
        return {
          soundId: s.id,
          status: "on_grid",
          nearestDivisor: 1,
          slotTimeSec: usToSec(onlyBeat.atUs),
          residualMs: Number(((anchorUs - onlyBeat.atUs) / 1000).toFixed(2)),
        };
      }
      return {
        soundId: s.id,
        status: "unexplained",
        nearestDivisor: null,
        slotTimeSec: onlyBeat ? usToSec(onlyBeat.atUs) : null,
        residualMs: onlyBeat ? Number(((anchorUs - onlyBeat.atUs) / 1000).toFixed(2)) : 0,
      };
    });
  }

  const divisors = [1, 2, 3, 4, 6, 8] as const;
  const out: GridFitItem[] = [];

  for (const s of sounds) {
    const anchorUs = s.anchors[0]?.atUs ?? s.startUs;
    const seg = state.segments.find((g) => anchorUs >= g.startUs && anchorUs < g.endUs);
    if (seg?.regime === "break") {
      out.push({
        soundId: s.id,
        status: "on_grid",
        nearestDivisor: 1,
        slotTimeSec: usToSec(anchorUs),
        residualMs: 0,
      });
      continue;
    }

    // Binary/linear search enclosing beat pair
    let rightIdx = beats.findIndex((b) => b.atUs >= anchorUs);
    if (rightIdx < 0) rightIdx = beats.length - 1;
    const leftIdx = Math.max(0, rightIdx - 1);
    const b0 = beats[leftIdx]!;
    const b1 = beats[Math.min(beats.length - 1, leftIdx + 1)]!;

    if (b1.atUs <= b0.atUs) {
      const resMs = (anchorUs - b0.atUs) / 1000;
      out.push({
        soundId: s.id,
        status: Math.abs(resMs) <= 14 ? "on_grid" : "unexplained",
        nearestDivisor: Math.abs(resMs) <= 14 ? 1 : null,
        slotTimeSec: usToSec(b0.atUs),
        residualMs: Number(resMs.toFixed(2)),
      });
      continue;
    }

    const ibiUs = b1.atUs - b0.atUs;
    const nearestBeatUs =
      Math.abs(anchorUs - b0.atUs) <= Math.abs(anchorUs - b1.atUs) ? b0.atUs : b1.atUs;
    const beatResidualMs = (anchorUs - nearestBeatUs) / 1000;
    if (Math.abs(beatResidualMs) <= 14) {
      out.push({
        soundId: s.id,
        status: "on_grid",
        nearestDivisor: 1,
        slotTimeSec: usToSec(nearestBeatUs),
        residualMs: Number(beatResidualMs.toFixed(2)),
      });
      continue;
    }

    let bestDiv: number | null = null;
    let bestSlotUs: number = Number(nearestBeatUs);
    let bestAbsUs = Math.abs(anchorUs - nearestBeatUs);

    for (const div of divisors) {
      if (div === 1) continue;
      const stepUs = ibiUs / div;
      const k = Math.round((anchorUs - b0.atUs) / stepUs);
      if (k <= 0 || k >= div) continue;
      const slotUs = b0.atUs + k * stepUs;
      const diffUs = Math.abs(anchorUs - slotUs);
      const tolUs = div <= 4 ? 12_000 : 9_500;
      if (diffUs <= tolUs && (bestDiv === null || diffUs < bestAbsUs - 1_500)) {
        bestDiv = div;
        bestSlotUs = slotUs;
        bestAbsUs = diffUs;
      }
    }

    if (bestDiv !== null) {
      out.push({
        soundId: s.id,
        status: "subdivision",
        nearestDivisor: bestDiv,
        slotTimeSec: Number((bestSlotUs / 1_000_000).toFixed(6)),
        residualMs: Number(((anchorUs - bestSlotUs) / 1000).toFixed(2)),
      });
    } else {
      out.push({
        soundId: s.id,
        status: "unexplained",
        nearestDivisor: null,
        slotTimeSec: usToSec(nearestBeatUs),
        residualMs: Number(beatResidualMs.toFixed(2)),
      });
    }
  }

  return out;
}

function subtractIntervals(
  lo: number,
  hi: number,
  locks: ReadonlyArray<{ startUs: number; endUs: number }>,
): Array<[number, number]> {
  let slices: Array<[number, number]> = [[lo, hi]];
  for (const lk of locks) {
    const next: Array<[number, number]> = [];
    for (const [a, b] of slices) {
      if (lk.endUs <= a || lk.startUs >= b) {
        next.push([a, b]);
        continue;
      }
      if (a < lk.startUs) next.push([a, lk.startUs]);
      if (b > lk.endUs) next.push([lk.endUs, b]);
    }
    slices = next;
    if (slices.length === 0) break;
  }
  return slices.filter(([a, b]) => b - a >= 250_000);
}

/**
 * Ranks unlocked non-break review intervals for the left-pane `Inbox` list (`J` / `⇧J`).
 * Automatically excludes Kept `Segment`s and Kept `Span`s.
 */
export function rankKernelInboxSpans(
  state: KernelState,
  precomputedGridFit?: readonly GridFitItem[],
): InboxSpan[] {
  if (state.beats.size === 0 && state.sounds.size === 0 && state.trace.length === 0) {
    return [];
  }
  const gridFit = precomputedGridFit ?? computeKernelGridFit(state);
  const unexplainedUs: number[] = [];
  for (const item of gridFit) {
    if (item.status === "unexplained") {
      const s = state.sounds.get(item.soundId as SoundId);
      if (s) unexplainedUs.push(s.anchors[0]?.atUs ?? s.startUs);
    }
  }

  const beats = Array.from(state.beats.values()).sort((a, b) => a.atUs - b.atUs);
  const keptSpans = Array.from(state.spans.values()).filter(
    (sp) => sp.policy === "keep" && sp.approval !== undefined,
  );

  const items: Array<InboxSpan & { score: number }> = [];
  let counter = 1;

  for (const seg of state.segments) {
    if (seg.approval !== undefined || seg.regime === "break") continue;
    const unlockedSlices = subtractIntervals(seg.startUs, seg.endUs, keptSpans);
    for (const [u0, u1] of unlockedSlices) {
      const segBeats = beats.filter((b) => b.atUs >= u0 && b.atUs < u1);
      if (segBeats.length < 2 && u1 - u0 >= 1_500_000) {
        items.push({
          id: `inbox_${counter++}`,
          segmentId: seg.id,
          startUs: u0,
          endUs: u1,
          t0: usToSec(u0),
          t1: usToSec(u1),
          kind: "inbox",
          priority: "high",
          reason: "Sparse beat coverage",
          score: 0.9,
        });
        continue;
      }

      // Check local tempo jumps inside auto segments
      if (seg.regime === "auto" && segBeats.length >= 3) {
        let maxJumpRatio = 0;
        let jumpAtUs = u0;
        for (let i = 1; i < segBeats.length - 1; i += 1) {
          const prevIbi = segBeats[i]!.atUs - segBeats[i - 1]!.atUs;
          const nextIbi = segBeats[i + 1]!.atUs - segBeats[i]!.atUs;
          const rel = Math.abs(nextIbi - prevIbi) / Math.max(prevIbi, nextIbi, 1);
          if (rel > maxJumpRatio) {
            maxJumpRatio = rel;
            jumpAtUs = segBeats[i]!.atUs;
          }
        }
        if (maxJumpRatio >= 0.14) {
          const w0 = Math.max(u0, jumpAtUs - 2_000_000);
          const w1 = Math.min(u1, Math.max(w0 + 1_000_000, jumpAtUs + 2_000_000));
          items.push({
            id: `inbox_${counter++}`,
            segmentId: seg.id,
            startUs: w0,
            endUs: w1,
            t0: usToSec(w0),
            t1: usToSec(w1),
            kind: "inbox",
            priority: maxJumpRatio >= 0.25 ? "high" : "medium",
            reason: "Sudden pulse shift",
            score: 0.7 + Math.min(0.28, maxJumpRatio),
          });
          continue;
        }
      }

      // Check unexplained sound density in 4-second windows
      const unexpInSlice = unexplainedUs.filter((t) => t >= u0 && t < u1);
      if (unexpInSlice.length >= 1) {
        const firstT = unexpInSlice[0]!;
        const w0 = Math.max(u0, firstT - 1_500_000);
        const w1 = Math.min(u1, Math.max(w0 + 1_000_000, firstT + 2_500_000));
        const countInWin = unexpInSlice.filter((t) => t >= w0 && t <= w1).length;
        const priority: SpanPriority =
          countInWin >= 3 ? "high" : countInWin >= 2 ? "medium" : "low";
        items.push({
          id: `inbox_${counter++}`,
          segmentId: seg.id,
          startUs: w0,
          endUs: w1,
          t0: usToSec(w0),
          t1: usToSec(w1),
          kind: "inbox",
          priority,
          reason: "Off-grid sound attacks",
          score: 0.35 + 0.12 * countInWin,
        });
      }
    }
  }

  items.sort((a, b) => b.score - a.score || a.startUs - b.startUs);
  return items.slice(0, 24).map(({ score: _score, ...rest }) => rest);
}

export function serializeTempoKernelState(options: {
  songId: string;
  state: KernelState | null;
  ready: boolean;
  lastSeq: number;
  registry: SessionOfferMetadataRegistry;
  fallbackDurationSec?: number | null;
}): TempoSerializedState {
  const { songId, state, ready, lastSeq, registry } = options;
  if (!state) {
    const durSec = Math.max(0, options.fallbackDurationSec ?? 0);
    return {
      durationSec: durSec,
      durationUs: Math.round(durSec * 1_000_000),
      lastSeq,
      ready,
      audio: null,
      segments: [],
      boundaries: [],
      spans: [],
      beats: [],
      unbeats: [],
      sounds: [],
      offers: [],
      soundProposal: null,
    };
  }

  const durationUs = Number(state.audio.durationUs);
  const durationSec = usToSec(state.audio.durationUs);

  const segments: TempoSegmentView[] = state.segments.map((seg) => ({
    id: seg.id,
    startUs: Number(seg.startUs),
    endUs: Number(seg.endUs),
    t0: usToSec(seg.startUs),
    t1: usToSec(seg.endUs),
    regime: seg.regime,
    kinematics: seg.kinematics,
    kept: seg.approval !== undefined,
    revision: Number(seg.revision),
  }));

  const sortedBoundaries = Array.from(state.boundaries.values()).sort((a, b) => a.atUs - b.atUs);
  const boundaries: TempoBoundaryView[] = sortedBoundaries.map((bnd) => {
    const leftIdx = state.segments.findIndex((s) => s.endUs === bnd.atUs);
    const leftSeg = leftIdx >= 0 ? state.segments[leftIdx] : undefined;
    const rightSeg = leftIdx >= 0 ? state.segments[leftIdx + 1] : undefined;
    return {
      id: bnd.id,
      atUs: Number(bnd.atUs),
      timeSec: usToSec(bnd.atUs),
      leftSegmentId: leftSeg?.id ?? "",
      rightSegmentId: rightSeg?.id ?? "",
      source: bnd.provenance.kind,
      revision: Number(bnd.revision),
      ...(bnd.intent !== undefined ? { intent: bnd.intent } : {}),
    };
  });

  const spans: TempoSpanView[] = Array.from(state.spans.values())
    .sort((a, b) => a.startUs - b.startUs)
    .map((sp) => ({
      id: sp.id,
      segmentId: findEnclosingSegmentId(state, sp.startUs, sp.endUs),
      startUs: Number(sp.startUs),
      endUs: Number(sp.endUs),
      t0: usToSec(sp.startUs),
      t1: usToSec(sp.endUs),
      kind: sp.policy,
      policy: sp.policy,
      kept: sp.policy === "keep" && sp.approval !== undefined,
      revision: Number(sp.revision),
    }));

  const beats: TempoBeatView[] = Array.from(state.beats.values())
    .sort((a, b) => a.atUs - b.atUs)
    .map((b) => ({
      id: b.id,
      atUs: Number(b.atUs),
      timeSec: usToSec(b.atUs),
      source: b.provenance.kind,
      revision: Number(b.revision),
      ...(b.intent !== undefined ? { intent: b.intent } : {}),
      ...(b.boundTo !== undefined
        ? {
            boundTo: {
              soundId: b.boundTo.soundId,
              anchorRole: b.boundTo.anchorRole,
              anchorAtUs: Number(b.boundTo.anchorAtUs),
            },
            snapRole: b.boundTo.anchorRole,
          }
        : {}),
    }));

  const unbeats: TempoUnbeatView[] = Array.from(state.unbeats.values())
    .sort((a, b) => a.atUs - b.atUs)
    .map((u) => ({
      id: u.id,
      atUs: Number(u.atUs),
      timeSec: usToSec(u.atUs),
      source: u.provenance.kind,
      revision: Number(u.revision),
      ...(u.intent !== undefined ? { intent: u.intent } : {}),
    }));

  const sounds: TempoSoundView[] = Array.from(state.sounds.values())
    .sort((a, b) => a.startUs - b.startUs)
    .map((s) => {
      const meta = registry.soundEntities.get(s.id);
      const primaryAnchorUs = s.anchors[0]?.atUs ?? s.startUs;
      const defaultLabel =
        s.provenance.kind === "import"
          ? "Detected onset"
          : s.characteristics?.pitchHz
            ? `Sound (${Math.round(s.characteristics.pitchHz)} Hz)`
            : "Accepted sound";
      return {
        id: s.id,
        startUs: Number(s.startUs),
        endUs: Number(s.endUs),
        startSec: usToSec(s.startUs),
        endSec: usToSec(s.endUs),
        timeSec: usToSec(primaryAnchorUs),
        endKind: s.endKind,
        source: s.provenance.kind,
        label: meta?.label ?? defaultLabel,
        kind: meta?.kind ?? (s.provenance.kind === "import" ? "draft" : "manual"),
        anchors: s.anchors.map((a) => ({
          role: a.role,
          atUs: Number(a.atUs),
          timeSec: usToSec(a.atUs),
          confidence: a.confidence ?? 1,
        })),
        canSplitSublayers: meta?.canSplitSublayers ?? s.provenance.kind !== "import",
        revision: Number(s.revision),
        ...(meta?.sourceRole !== undefined ? { sourceRole: meta.sourceRole } : {}),
        ...(s.characteristics !== undefined ? { characteristics: s.characteristics } : {}),
        ...(s.voiceGroupId !== undefined ? { voiceGroupId: s.voiceGroupId } : {}),
        ...(s.intents !== undefined ? { intents: s.intents } : {}),
        ...(meta?.auditionCandidateId !== undefined
          ? { auditionCandidateId: meta.auditionCandidateId }
          : {}),
        ...(meta?.hasSynthPattern !== undefined ? { hasSynthPattern: meta.hasSynthPattern } : {}),
      };
    });

  // Serialize pulse recompute offers (excluding sound_guess offers)
  const pulseOffers: TempoPulseOfferView[] = [];
  for (const [oid, offer] of state.offers) {
    if (registry.soundOffers.has(oid)) continue;
    const hasPulseOps = offer.delta.ops.some(
      (op) => op.kind === "upsert_beat" || op.kind === "remove_beat",
    );
    if (!hasPulseOps) continue;
    if (offer.status !== "pending") continue;

    const evaluated = evaluateOfferInState(state, offer);
    if (evaluated.status === "suppressed" || evaluated.status === "invalid") continue;

    const isValid = evaluated.actionable && !evaluated.requiresChallengeConfirm;
    const isStale =
      evaluated.status === "stale" ||
      evaluated.status === "blocked_by_keep" ||
      evaluated.status === "blocked_by_clamp" ||
      evaluated.requiresChallengeConfirm;
    if (!isValid && !isStale) continue;

    const pMeta = registry.pulseOffers.get(oid);
    const upsertBeats = offer.delta.ops
      .filter((op): op is Extract<typeof op, { kind: "upsert_beat" }> => op.kind === "upsert_beat")
      .map((op) => ({
        id: op.id,
        atUs: Number(op.atUs),
        timeSec: usToSec(op.atUs),
        source: "offer" as const,
      }));
    const removeBeatIds = offer.delta.ops
      .filter((op): op is Extract<typeof op, { kind: "remove_beat" }> => op.kind === "remove_beat")
      .map((op) => op.id);

    const defaultWriteScope = {
      segmentId: findEnclosingSegmentId(state, offer.scope.range.startUs, offer.scope.range.endUs),
      t0: usToSec(offer.scope.range.startUs),
      t1: usToSec(offer.scope.range.endUs),
    };
    const conflictMsg =
      evaluated.status === "blocked_by_keep"
        ? "Blocked by a locked Keep section."
        : evaluated.status === "blocked_by_clamp" || evaluated.requiresChallengeConfirm
          ? "Conflicts with a clamped beat cue."
          : "Outdated after newer edits in this section.";

    pulseOffers.push({
      id: oid,
      batchId: pMeta?.batchId ?? offer.alternativeGroup ?? `batch_${oid}`,
      status: isValid ? "valid" : "stale",
      liveStatus: evaluated.status,
      scopeKind: pMeta?.scopeKind ?? (offer.scope.kind === "song" ? "cross_region" : "local"),
      writeScopes: pMeta?.writeScopes ?? [defaultWriteScope],
      title: pMeta?.title ?? offer.summary ?? "Pulse suggestion",
      consequenceSummary:
        pMeta?.consequenceSummary ?? summarizeBeatDeltaOps(state, upsertBeats, removeBeatIds),
      advisoryNotes: pMeta?.advisoryNotes ?? [],
      conflicts: isStale ? [{ message: conflictMsg }] : [],
      ops: { upsertBeats, removeBeatIds },
      ...(pMeta?.proposalId !== undefined ? { proposalId: pMeta.proposalId } : {}),
      ...(pMeta?.optionIndex !== undefined ? { optionIndex: pMeta.optionIndex } : {}),
      ...(pMeta?.optionCount !== undefined ? { optionCount: pMeta.optionCount } : {}),
    });
  }

  // Serialize active 3-layer Sound Guess OfferProposal -> OfferGroup[] -> Offer[]
  let soundProposal: TempoSoundProposalView | null = null;
  const activePropMeta = registry.activeSoundProposal;
  if (activePropMeta) {
    const prop = state.offerProposals.get(activePropMeta.proposalId);
    if (prop) {
      const evalProp = evaluateProposalInState(state, prop);
      if (
        evalProp.status !== "superseded" &&
        evalProp.status !== "rejected" &&
        evalProp.status !== "invalidated"
      ) {
        const versions: TempoSoundVersionView[] = [];
        for (let idx = 0; idx < prop.groups.length; idx += 1) {
          const grp = prop.groups[idx]!;
          const evalGrp = evaluateGroupInState(state, grp);
          if (evalGrp.status === "superseded" || evalGrp.status === "rejected") continue;
          const gMeta = registry.soundGroups.get(grp.id);
          const items: TempoSoundVoiceItemView[] = [];

          for (const oid of grp.offerIds) {
            const o = state.offers.get(oid);
            const oMeta = registry.soundOffers.get(oid);
            if (!o || !oMeta) continue;
            const evalOff = evaluateOfferInState(state, o);
            const liveSound = state.sounds.get(oMeta.soundId);
            const startUs = liveSound ? Number(liveSound.startUs) : oMeta.startUs;
            const endUs = liveSound ? Number(liveSound.endUs) : oMeta.endUs;
            items.push({
              offerId: oid,
              soundId: oMeta.soundId,
              candidateId: oMeta.candidateId,
              auditionCandidateId: oMeta.auditionCandidateId,
              label: oMeta.label,
              startUs,
              endUs,
              startSec: startUs / 1_000_000,
              endSec: endUs / 1_000_000,
              endKind: liveSound ? liveSound.endKind : oMeta.endKind,
              anchors: liveSound
                ? liveSound.anchors.map((a) => ({
                    role: a.role,
                    atUs: Number(a.atUs),
                    timeSec: usToSec(a.atUs),
                    confidence: a.confidence ?? 1,
                  }))
                : oMeta.anchors,
              canSplitSublayers: oMeta.canSplitSublayers,
              status: evalOff.status,
              actionable: evalOff.actionable,
              accepted: o.status === "accepted",
              ...(oMeta.sourceRole !== undefined ? { sourceRole: oMeta.sourceRole } : {}),
              ...(oMeta.characteristics !== undefined
                ? { characteristics: oMeta.characteristics }
                : {}),
              ...(oMeta.hasSynthPattern !== undefined
                ? { hasSynthPattern: oMeta.hasSynthPattern }
                : {}),
            });
          }

          if (items.length === 0) continue;
          const startUs = Math.min(...items.map((i) => i.startUs));
          const endUs = Math.max(...items.map((i) => i.endUs));
          const resolvedRole = gMeta?.sourceRole ?? items[0]?.sourceRole;
          versions.push({
            groupId: grp.id,
            versionIndex: gMeta?.versionIndex ?? idx + 1,
            ...(resolvedRole !== undefined ? { sourceRole: resolvedRole } : {}),
            label: gMeta?.label ?? grp.label ?? `Candidate ${idx + 1}`,
            kind: gMeta?.kind ?? (grp.kind as SoundVersionKind | undefined) ?? "single",
            confidence: gMeta?.confidence ?? 0.8,
            auditionCandidateId: gMeta?.auditionCandidateId ?? items[0]!.auditionCandidateId,
            ...(gMeta?.hasSynthPattern !== undefined
              ? { hasSynthPattern: gMeta.hasSynthPattern }
              : {}),
            startUs,
            endUs,
            startSec: startUs / 1_000_000,
            endSec: endUs / 1_000_000,
            status: evalGrp.status,
            actionable: evalGrp.actionable,
            canBatchAccept: evalGrp.canBatchAccept,
            canSplitSublayers: gMeta?.canSplitSublayers ?? items.some((i) => i.canSplitSublayers),
            includedOfferIds: [...evalGrp.includedOfferIds],
            items,
          });
        }

        if (versions.length > 0) {
          soundProposal = {
            proposalId: prop.id,
            clickUs: activePropMeta.clickUs,
            windowStartUs: activePropMeta.windowStartUs,
            windowEndUs: activePropMeta.windowEndUs,
            rejectedCandidateIds: [...activePropMeta.rejectedCandidateIds],
            versions,
            ...(activePropMeta.refineMode !== undefined
              ? { refineMode: activePropMeta.refineMode }
              : {}),
          };
        }
      }
    }
  }

  return {
    durationSec,
    durationUs,
    lastSeq,
    ready,
    audio: {
      songId,
      audioHash: state.audio.audioHash,
      sampleRate: state.audio.sampleRateHz,
      sampleCount: Number(state.audio.sampleCount),
      durationSec,
      durationUs,
    },
    segments,
    boundaries,
    spans,
    beats,
    unbeats,
    sounds,
    offers: pulseOffers,
    soundProposal,
  };
}
