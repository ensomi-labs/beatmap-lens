// @vitest-environment happy-dom
import {
  type AudioBinding,
  type BeatId,
  type BoundaryId,
  buildRangeReadStamp,
  createKernelSession,
  entityId,
  type KernelSession,
  type OfferDraft,
  type OfferGroupDraft,
  type OfferGroupId,
  type OfferId,
  type ProposalDraft,
  rangeUs,
  resolveBarSnap,
  type SegmentId,
  type SegmentRegime,
  type SnapCandidate,
  type SoundId,
  sampleIndex,
  type UnbeatId,
  us,
  usToSec,
} from "ensomi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick } from "vue";
import {
  computeKernelGridFit,
  DEFAULT_TRIGGER_POLICY,
  projectOsuTimingPoints,
  rankKernelInboxSpans,
  SessionOfferMetadataRegistry,
  serializeTempoKernelState,
} from "../../server/tempo/projections";
import type {
  LandmarkSnapOption,
  TempoPulseOfferView,
  TempoRecomputeResponse,
  TempoSongSessionPayload,
  TempoSongSummary,
  TimeSpan,
} from "./client";
import {
  AuditionSliceCache,
  computeAuditionWindow,
  MAX_AUDITION_SLICE_CACHE_BYTES,
  MAX_AUDITION_SLICE_CACHE_ENTRIES,
} from "./state";
import TempoWorkspace from "./TempoWorkspace.vue";

const engineSpy = vi.hoisted(() => ({
  plays: 0,
  stops: 0,
  loads: 0,
  swaps: 0,
  unloads: 0,
  lastBufferChannels: null as Float32Array[] | null,
  lastPlayOptions: null as {
    fromMs: number;
    endMs: number;
    rate: number;
    loop: { startMs: number; endMs: number } | null;
  } | null,
  clicks: [] as (number[] | null)[],
  clickVolumes: [] as number[],
  playing: false,
  positionMs: 0,
  forceContextSampleRate: null as number | null,
  overrideHeardAt: undefined as (() => number | undefined) | undefined,
  overrideAudioFrames: null as number | null,
  soundAuditionPlays: 0,
  sourcePlaybackRates: [] as number[],
  lastActiveSource: null as { playbackRate: { value: number } } | null,
}));

vi.mock("../stage-audio", async () => {
  const actual = await vi.importActual<typeof import("../stage-audio")>("../stage-audio");
  return {
    ...actual,
    StageAudioEngine: class {
      readonly sampleRate: number;
      readonly context: {
        state: string;
        destination: Record<string, unknown>;
        createGain: () => {
          gain: { value: number };
          connect: () => void;
          disconnect: () => void;
        };
        createBufferSource: () => {
          buffer: AudioBuffer | null;
          playbackRate: { value: number };
          onended: (() => void) | null;
          connect: () => void;
          disconnect: () => void;
          start: () => void;
          stop: () => void;
        };
        decodeAudioData: (buf: ArrayBuffer) => Promise<AudioBuffer>;
      };
      loaded: AudioBuffer | undefined;
      playing = false;
      starting = false;
      onEnded: ((posMs: number) => void) | undefined;

      constructor(sampleRate: number) {
        this.sampleRate = engineSpy.forceContextSampleRate ?? sampleRate;
        this.context = {
          state: "running",
          destination: {},
          createGain: () => ({
            gain: { value: 1 },
            connect() {},
            disconnect() {},
          }),
          createBufferSource: () => {
            const node = {
              buffer: null as AudioBuffer | null,
              playbackRate: { value: 1 },
              onended: null as (() => void) | null,
              connect() {},
              disconnect() {},
              start() {
                engineSpy.soundAuditionPlays += 1;
                engineSpy.sourcePlaybackRates.push(node.playbackRate.value);
                engineSpy.lastActiveSource = node;
              },
              stop() {},
            };
            return node;
          },
          decodeAudioData: async (buf: ArrayBuffer) => {
            if (buf.byteLength >= 12) {
              const dv = new DataView(buf);
              if (dv.getUint32(0, true) === 0x21445541) {
                const len = dv.getUint32(4, true);
                const fill = dv.getFloat32(8, true);
                const data = new Float32Array(len).fill(fill);
                return {
                  numberOfChannels: 1,
                  sampleRate: this.sampleRate,
                  length: len,
                  duration: len / this.sampleRate,
                  getChannelData: () => data,
                } as unknown as AudioBuffer;
              }
            }
            const defaultFrames = engineSpy.overrideAudioFrames ?? this.sampleRate * 16;
            return {
              numberOfChannels: 1,
              sampleRate: this.sampleRate,
              length: defaultFrames,
              duration: defaultFrames / this.sampleRate,
              getChannelData: () => new Float32Array(defaultFrames),
            } as unknown as AudioBuffer;
          },
        };
      }

      createBuffer(channels: Float32Array[], frames: number): AudioBuffer {
        const cloned = channels.map((c) => Float32Array.from(c));
        return {
          numberOfChannels: cloned.length,
          sampleRate: this.sampleRate,
          length: frames,
          duration: frames / this.sampleRate,
          getChannelData: (c: number) => cloned[c] ?? new Float32Array(frames),
        } as unknown as AudioBuffer;
      }

      load(channels: Float32Array[], frames: number): AudioBuffer {
        engineSpy.loads += 1;
        const buf = this.createBuffer(channels, frames);
        this.loaded = buf;
        engineSpy.lastBufferChannels = channels.map((c) => Float32Array.from(c));
        return buf;
      }

      swapBuffer(nextBuffer: AudioBuffer) {
        engineSpy.swaps += 1;
        this.loaded = nextBuffer;
        engineSpy.lastBufferChannels = Array.from({ length: nextBuffer.numberOfChannels }, (_, c) =>
          Float32Array.from(nextBuffer.getChannelData(c)),
        );
      }

      unload() {
        engineSpy.unloads += 1;
        this.playing = false;
        engineSpy.playing = false;
        this.loaded = undefined;
      }

      async play(opts: {
        fromMs: number;
        endMs: number;
        rate: number;
        loop: { startMs: number; endMs: number } | null;
      }) {
        engineSpy.plays += 1;
        engineSpy.playing = true;
        engineSpy.positionMs = opts.fromMs;
        engineSpy.lastPlayOptions = opts;
        this.playing = true;
        return true;
      }

      stop() {
        engineSpy.stops += 1;
        engineSpy.playing = false;
        this.playing = false;
        return engineSpy.positionMs;
      }

      sampleClock() {}
      motion() {
        return undefined;
      }
      shownAt() {
        return engineSpy.positionMs;
      }
      heardAt() {
        if (engineSpy.overrideHeardAt) {
          return engineSpy.overrideHeardAt();
        }
        return this.playing ? engineSpy.positionMs : undefined;
      }
      setClicks(beats: number[] | null) {
        engineSpy.clicks.push(beats ? [...beats] : null);
      }
      setVolume() {}
      setClickVolume(val: number) {
        engineSpy.clickVolumes.push(val);
      }
      async close() {
        this.playing = false;
      }
    },
  };
});

const stageHook = vi.hoisted(() => ({
  props: {} as Record<string, unknown>,
  emit: undefined as ((event: string, ...args: unknown[]) => void) | undefined,
}));

vi.mock("./TempoStage.vue", () => ({
  default: defineComponent({
    inheritAttrs: false,
    emits: [
      "resize",
      "update:view",
      "manual-pan",
      "hover-time",
      "select",
      "range-select",
      "place-beat",
      "place-unbeat",
      "guess-sound",
      "focus-candidate-bar",
      "refit-candidate-span",
      "refit-sound-span",
      "apply-snap",
      "seek",
      "locate",
    ],
    setup(_, { attrs, emit, expose }) {
      stageHook.emit = emit as (event: string, ...args: unknown[]) => void;
      expose({ cancelDrag: () => false });
      return () => {
        stageHook.props = attrs;
        const inlineSnaps = (
          (attrs.snapCandidates ?? attrs["snap-candidates"]) as LandmarkSnapOption[] | undefined
        )?.slice(0, 4);
        const sel = attrs.selection as { kind?: string } | undefined;
        const preview = (attrs.activeSoundPreview ?? attrs["active-sound-preview"]) as unknown;
        const showSnaps =
          Boolean(inlineSnaps && inlineSnaps.length > 0) &&
          (sel?.kind === "beat" || sel?.kind === "sound" || Boolean(preview));
        return h(
          "div",
          { class: "tempo-stage-stub" },
          showSnaps && inlineSnaps
            ? inlineSnaps.map((cand, i) =>
                h(
                  "button",
                  {
                    type: "button",
                    class: "tempo-snap-chip-stub",
                    onClick: () => emit("apply-snap", cand),
                  },
                  `${i + 1} ${cand.label}`,
                ),
              )
            : [],
        );
      };
    },
  }),
}));

interface MockSongRecord {
  summary: TempoSongSummary;
  session: KernelSession | null;
  registry: SessionOfferMetadataRegistry;
  ready: boolean;
  holdingOffers: boolean;
  heldProposal: ProposalDraft | null;
  snapsCalls: number[];
  holdCalls: boolean[];
  soundAuditionCalls: Array<{ candidateId: string | null; soundId: string | null; mode: string }>;
  snapBarCalls: Array<Record<string, unknown>>;
  guessCounter: number;
  recomputeCounter: number;
}

function makeSongRecord(songId: string, title: string, fileName: string): MockSongRecord {
  return {
    summary: {
      songId,
      title,
      fileName,
      audioPath: `/music/${fileName}`,
      audioSizeBytes: 1_000_000,
      audioSha256: "a".repeat(64),
      audioSha256Sample: "a".repeat(64),
      durationSec: 16,
      analyzed: false,
      segmentCount: 0,
      keptSegmentCount: 0,
      inboxCount: 0,
      highestPriority: null,
      ready: false,
      updatedAtMs: 1000,
    },
    session: null,
    registry: new SessionOfferMetadataRegistry(),
    ready: false,
    holdingOffers: false,
    heldProposal: null,
    snapsCalls: [],
    holdCalls: [],
    soundAuditionCalls: [],
    snapBarCalls: [],
    guessCounter: 0,
    recomputeCounter: 0,
  };
}

function openMockSong(rec: MockSongRecord, durationSec = 16, sampleRateHz = 44_100): KernelSession {
  if (rec.session) return rec.session;
  const audio: AudioBinding = {
    audioHash: `sha256:${rec.summary.songId}`,
    sampleRateHz,
    sampleCount: sampleIndex(Math.round(durationSec * sampleRateHz)),
    durationUs: us(Math.round(durationSec * 1_000_000)),
  };
  const session = createKernelSession({ audio });
  session.applyDraft({
    boundaries: [{ id: entityId("boundary", "bnd_mid"), atUs: us(8_000_000) }],
    beats: [
      { id: entityId("beat", "b-s14-01"), atUs: us(1_000_000) },
      { id: entityId("beat", "b-s14-02"), atUs: us(2_000_000) },
      { id: entityId("beat", "b-s14-03"), atUs: us(3_000_000) },
      { id: entityId("beat", "b-s14-04"), atUs: us(4_000_000) },
      { id: entityId("beat", "b-s14-05"), atUs: us(9_000_000) },
      { id: entityId("beat", "b-s14-06"), atUs: us(10_000_000) },
    ],
    sounds: [
      {
        id: entityId("sound", "snd_01"),
        startUs: us(990_000),
        endUs: us(1_120_000),
        endKind: "estimated",
        anchors: [{ atUs: us(1_000_000), role: "transient_attack", confidence: 0.9 }],
      },
      {
        id: entityId("sound", "snd_02"),
        startUs: us(2_170_000),
        endUs: us(2_310_000),
        endKind: "estimated",
        anchors: [{ atUs: us(2_180_000), role: "transient_attack", confidence: 0.88 }],
      },
      {
        id: entityId("sound", "snd_03"),
        startUs: us(8_990_000),
        endUs: us(9_140_000),
        endKind: "estimated",
        anchors: [{ atUs: us(9_000_000), role: "transient_attack", confidence: 0.85 }],
      },
    ],
  });
  rec.session = session;
  return session;
}

function canMockUndo(session: KernelSession | null): boolean {
  if (!session) return false;
  const st = session.getState();
  for (let i = st.undoStack.length - 1; i >= 0; i -= 1) {
    const tid = st.undoStack[i]!;
    if (st.retractedTxIds.has(tid) || st.orphanedTxIds.has(tid)) continue;
    const tx = st.trace.find((t) => t.txId === tid);
    if (tx && tx.label !== "applyDraft") return true;
  }
  return false;
}

function canMockRedo(session: KernelSession | null): boolean {
  if (!session) return false;
  const st = session.getState();
  return st.redoStack.some((tid) => st.retractedTxIds.has(tid));
}

function buildPayload(rec: MockSongRecord): TempoSongSessionPayload {
  const session = rec.session!;
  const st = session.getState();
  const lastSeq = session.getJournalCursor();
  const serialized = serializeTempoKernelState({
    songId: rec.summary.songId,
    state: st,
    ready: rec.ready,
    lastSeq,
    registry: rec.registry,
  });
  const gridFit = computeKernelGridFit(st);
  const inboxSpans = rankKernelInboxSpans(st);
  const redLineProjection = projectOsuTimingPoints(st);

  let heldOffers: TempoPulseOfferView[] = [];
  if (rec.holdingOffers && rec.heldProposal) {
    heldOffers = [
      {
        id: "offer:held_1",
        proposalId: "offer_proposal:held_1",
        batchId: "batch_held_1",
        optionIndex: 1,
        optionCount: 2,
        title: "Align triplet pickup",
        consequenceSummary: "Moves 1 beat (+18 ms) and adds 1 pickup beat",
        advisoryNotes: ["Soft cue near 0:02.0 shifted by 6 ms to match kick attack"],
        scopeKind: "local",
        writeScopes: [{ segmentId: st.segments[0]?.id ?? "segment:0", t0: 0, t1: 8 }],
        ops: {
          upsertBeats: [
            { id: "beat:offer_a1", timeSec: 2.018, atUs: 2_018_000, source: "offer" },
            { id: "beat:offer_a2", timeSec: 2.5, atUs: 2_500_000, source: "offer" },
          ],
          removeBeatIds: ["b-s14-02"],
        },
        conflicts: [],
        status: "valid",
        liveStatus: "ready",
      },
    ];
  }

  const summary: TempoSongSummary = {
    ...rec.summary,
    durationSec: usToSec(st.audio.durationUs),
    analyzed: st.beats.size > 0 || st.segments.length > 0,
    segmentCount: st.segments.length,
    keptSegmentCount: st.segments.filter((s) => s.approval !== undefined).length,
    inboxCount: inboxSpans.length,
    highestPriority: inboxSpans[0]?.priority ?? null,
    ready: rec.ready,
  };
  rec.summary = summary;
  return {
    song: summary,
    songSummary: summary,
    state: serialized,
    gridFit,
    inboxSpans,
    redLineProjection,
    layerStates: {
      song_open: { inFlight: false, generation: 1 },
      micro_assist: { inFlight: false, generation: rec.snapsCalls.length },
      heavy_recompute: { inFlight: false, generation: rec.recomputeCounter },
    },
    holdingOffers: rec.holdingOffers,
    heldOffers,
    canUndo: canMockUndo(session),
    canRedo: canMockRedo(session),
  };
}

function buildRecomputeProposal(rec: MockSongRecord): ProposalDraft {
  const session = rec.session!;
  const st = session.getState();
  const n = ++rec.recomputeCounter;
  const propId = entityId("offer_proposal", `pprop_${n}`);
  const grpA = entityId("offer_group", `pgrp_a_${n}`);
  const grpB = entityId("offer_group", `pgrp_b_${n}`);
  const offA = entityId("offer", "offer_internal_alpha_01");
  const offB = entityId("offer", "offer_internal_beta_02");
  const targetBeatId = entityId("beat", "b-s14-02");
  const beatExists = st.beats.has(targetBeatId);
  const scopeRange = rangeUs(us(0), us(8_000_000));
  const readStamp = buildRangeReadStamp(
    st,
    scopeRange,
    ["beats"],
    beatExists ? [targetBeatId] : [],
  );

  rec.registry.pulseOffers.set(offA, {
    offerId: offA,
    proposalId: propId,
    batchId: `batch_${n}`,
    optionIndex: 1,
    optionCount: 2,
    title: "Align triplet pickup",
    consequenceSummary: "Moves 1 beat (+18 ms) and adds 1 pickup beat",
    advisoryNotes: ["Soft cue near 0:02.0 shifted by 6 ms to match kick attack"],
    scopeKind: "local",
    writeScopes: [{ segmentId: st.segments[0]?.id ?? "segment:0", t0: 0, t1: 8 }],
  });
  rec.registry.pulseOffers.set(offB, {
    offerId: offB,
    proposalId: propId,
    batchId: `batch_${n}`,
    optionIndex: 2,
    optionCount: 2,
    title: "Hold steady duple pulse",
    consequenceSummary: "Keeps 4 beats steady across 0:00.0–0:08.0",
    advisoryNotes: [],
    scopeKind: "local",
    writeScopes: [{ segmentId: st.segments[0]?.id ?? "segment:0", t0: 0, t1: 8 }],
  });

  return {
    id: propId,
    lane: "heavy_recompute",
    readStamp,
    groups: [
      {
        id: grpA,
        kind: "alternative_option",
        alternativeGroup: `alt_${n}`,
        offers: [
          {
            id: offA,
            readStamp,
            delta: {
              ops: [
                ...(beatExists ? [{ kind: "remove_beat" as const, id: targetBeatId }] : []),
                {
                  kind: "upsert_beat" as const,
                  id: entityId("beat", `b_off_a1_${n}`),
                  atUs: us(2_018_000),
                },
                {
                  kind: "upsert_beat" as const,
                  id: entityId("beat", `b_off_a2_${n}`),
                  atUs: us(2_500_000),
                },
              ],
            },
          },
        ],
      },
      {
        id: grpB,
        kind: "alternative_option",
        alternativeGroup: `alt_${n}`,
        offers: [
          {
            id: offB,
            readStamp,
            delta: {
              ops: [
                ...(beatExists ? [{ kind: "remove_beat" as const, id: targetBeatId }] : []),
                {
                  kind: "upsert_beat" as const,
                  id: entityId("beat", `b_off_b1_${n}`),
                  atUs: us(2_004_000),
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

function publishMockSoundGuess(rec: MockSongRecord, body: Record<string, unknown>): string {
  const session = rec.session!;
  const st = session.getState();
  const q = ++rec.guessCounter;
  const clickUs =
    body.clickUs !== undefined
      ? Math.round(Number(body.clickUs))
      : Math.round(Number(body.clickSec ?? body.timeSec ?? 2.0) * 1_000_000);
  const winStartUs = Math.max(0, clickUs - 200_000);
  const winEndUs = Math.min(Number(st.audio.durationUs), clickUs + 400_000);
  const winRange = rangeUs(us(winStartUs), us(winEndUs));
  const rawMode = body.refineMode ?? body.mode;
  const mode = typeof rawMode === "string" && rawMode.length > 0 ? rawMode : undefined;
  const rejected = Array.isArray(body.rejectedCandidateIds)
    ? body.rejectedCandidateIds.map(String)
    : [];

  const readStamp = buildRangeReadStamp(st, winRange, ["sounds"]);
  const propId = entityId("offer_proposal", `sgp_${q}`);
  const altKey = `sound_alt_${q}`;

  if (mode === "split_sublayers") {
    const grpChord = entityId("offer_group", `sgg_chord_${q}`);
    const offLow = entityId("offer", `sgo_low_${q}`);
    const offHigh = entityId("offer", `sgo_high_${q}`);
    const sndLow = entityId("sound", `sgs_low_${q}`);
    const sndHigh = entityId("sound", `sgs_high_${q}`);

    const offers: OfferDraft[] = [
      {
        id: offLow,
        readStamp,
        delta: {
          ops: [
            {
              kind: "upsert_sound",
              id: sndLow,
              startUs: us(clickUs - 10_000),
              endUs: us(clickUs + 220_000),
              endKind: "estimated",
              anchors: [{ atUs: us(clickUs), role: "p_center", confidence: 0.86 }],
              characteristics: { pitchHz: 110, brightness: 0.25 },
            },
          ],
        },
      },
      {
        id: offHigh,
        readStamp,
        delta: {
          ops: [
            {
              kind: "upsert_sound",
              id: sndHigh,
              startUs: us(clickUs - 5_000),
              endUs: us(clickUs + 190_000),
              endKind: "estimated",
              anchors: [{ atUs: us(clickUs), role: "harmonic_change", confidence: 0.84 }],
              characteristics: { pitchHz: 440, brightness: 0.68 },
            },
          ],
        },
      },
    ];

    const groups: OfferGroupDraft[] = [
      {
        id: grpChord,
        kind: "chord_split",
        alternativeGroup: altKey,
        offers,
      },
    ];

    session.publishProposals([
      {
        id: propId,
        lane: "micro_assist",
        readStamp,
        groups,
      },
    ]);

    rec.registry.activeSoundProposal = {
      proposalId: propId,
      clickUs,
      windowStartUs: winStartUs,
      windowEndUs: winEndUs,
      rejectedCandidateIds: rejected,
      refineMode: mode,
    };
    rec.registry.soundGroups.set(grpChord, {
      groupId: grpChord,
      proposalId: propId,
      versionIndex: 1,
      kind: "chord_split",
      label: "Split chord voices (2)",
      confidence: 0.88,
      auditionCandidateId: `cand_chord_${q}`,
      canSplitSublayers: false,
      startUs: clickUs - 10_000,
      endUs: clickUs + 220_000,
    });
    rec.registry.soundOffers.set(offLow, {
      offerId: offLow,
      groupId: grpChord,
      soundId: sndLow,
      candidateId: `cand_low_${q}`,
      auditionCandidateId: `cand_low_${q}`,
      label: "Bass fundamental",
      kind: "chord_split",
      startUs: clickUs - 10_000,
      endUs: clickUs + 220_000,
      endKind: "estimated",
      anchors: [{ atUs: clickUs, timeSec: clickUs / 1e6, role: "p_center", confidence: 0.86 }],
      canSplitSublayers: false,
    });
    rec.registry.soundOffers.set(offHigh, {
      offerId: offHigh,
      groupId: grpChord,
      soundId: sndHigh,
      candidateId: `cand_high_${q}`,
      auditionCandidateId: `cand_high_${q}`,
      label: "Lead synth",
      kind: "chord_split",
      startUs: clickUs - 5_000,
      endUs: clickUs + 190_000,
      endKind: "estimated",
      anchors: [
        { atUs: clickUs, timeSec: clickUs / 1e6, role: "harmonic_change", confidence: 0.84 },
      ],
      canSplitSublayers: false,
    });
    return propId;
  }

  const grp1 = entityId("offer_group", `sgg_1_${q}`);
  const grp2 = entityId("offer_group", `sgg_2_${q}`);
  const off1 = entityId("offer", `sgo_1_${q}`);
  const off2 = entityId("offer", `sgo_2_${q}`);
  const snd1 = entityId("sound", `sgs_1_${q}`);
  const snd2 = entityId("sound", `sgs_2_${q}`);

  const sustainedStartUs = Math.max(0, clickUs - 620_000);
  const isOtherSource = mode === "other_source" || mode === "peel_residual";

  session.publishProposals([
    {
      id: propId,
      lane: "micro_assist",
      readStamp,
      groups: [
        {
          id: grp1,
          kind: "single",
          alternativeGroup: altKey,
          offers: [
            {
              id: off1,
              readStamp,
              delta: {
                ops: [
                  {
                    kind: "upsert_sound",
                    id: snd1,
                    startUs: us(clickUs - 8_000),
                    endUs: us(clickUs + 160_000),
                    endKind: "estimated",
                    anchors: [{ atUs: us(clickUs), role: "transient_attack", confidence: 0.91 }],
                  },
                ],
              },
            },
          ],
        },
        {
          id: grp2,
          kind: "compound",
          alternativeGroup: altKey,
          offers: [
            {
              id: off2,
              readStamp,
              delta: {
                ops: [
                  {
                    kind: "upsert_sound",
                    id: snd2,
                    startUs: us(sustainedStartUs),
                    endUs: us(clickUs + 280_000),
                    endKind: "observed",
                    anchors: [
                      { atUs: us(sustainedStartUs), role: "harmonic_change", confidence: 0.83 },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
    },
  ]);

  rec.registry.activeSoundProposal = {
    proposalId: propId,
    clickUs,
    windowStartUs: Math.min(winStartUs, sustainedStartUs),
    windowEndUs: winEndUs,
    rejectedCandidateIds: rejected,
    ...(mode ? { refineMode: mode } : {}),
  };
  rec.registry.soundGroups.set(grp1, {
    groupId: grp1,
    proposalId: propId,
    versionIndex: 1,
    kind: "single",
    label: isOtherSource ? "Synth stab underlayer" : "Punchy kick drum",
    confidence: 0.91,
    auditionCandidateId: `cand_v1_${q}`,
    canSplitSublayers: true,
    startUs: clickUs - 8_000,
    endUs: clickUs + 160_000,
  });
  rec.registry.soundGroups.set(grp2, {
    groupId: grp2,
    proposalId: propId,
    versionIndex: 2,
    kind: "compound",
    label: "Sustained pad chord",
    confidence: 0.83,
    auditionCandidateId: `cand_v2_${q}`,
    canSplitSublayers: true,
    startUs: sustainedStartUs,
    endUs: clickUs + 280_000,
  });
  rec.registry.soundOffers.set(off1, {
    offerId: off1,
    groupId: grp1,
    soundId: snd1,
    candidateId: `cand_v1_${q}`,
    auditionCandidateId: `cand_v1_${q}`,
    label: isOtherSource ? "Synth stab underlayer" : "Punchy kick drum",
    kind: "single",
    startUs: clickUs - 8_000,
    endUs: clickUs + 160_000,
    endKind: "estimated",
    anchors: [
      { atUs: clickUs, timeSec: clickUs / 1e6, role: "transient_attack", confidence: 0.91 },
    ],
    canSplitSublayers: true,
  });
  rec.registry.soundOffers.set(off2, {
    offerId: off2,
    groupId: grp2,
    soundId: snd2,
    candidateId: `cand_v2_${q}`,
    auditionCandidateId: `cand_v2_${q}`,
    label: "Sustained pad chord",
    kind: "compound",
    startUs: sustainedStartUs,
    endUs: clickUs + 280_000,
    endKind: "observed",
    anchors: [
      {
        atUs: sustainedStartUs,
        timeSec: sustainedStartUs / 1e6,
        role: "harmonic_change",
        confidence: 0.83,
      },
    ],
    canSplitSublayers: true,
  });

  return propId;
}

function applyMockEditOp(
  rec: MockSongRecord,
  rawOp: Record<string, unknown>,
): Record<string, unknown> {
  const session = rec.session!;
  const st = session.getState();
  const durUs = Number(st.audio.durationUs);
  const kind = String(rawOp.op ?? "");

  if (kind === "upsert_beat" || kind === "place_beat") {
    const beatObj = (rawOp.beat ?? rawOp) as Record<string, unknown>;
    const bId = entityId("beat", String(beatObj.id ?? `beat:${crypto.randomUUID()}`));
    const atUsVal = us(
      Math.min(durUs, Math.max(0, Math.round(Number(beatObj.timeSec ?? 0) * 1e6))),
    );
    const intent = beatObj.intent === "clamp" ? "clamp" : "observe";
    if (st.beats.has(bId)) {
      session.move({ kind: "beat", id: bId, atUs: atUsVal, intent });
    } else {
      session.placeBeat({ id: bId, atUs: atUsVal, intent });
    }
    return { beatId: bId };
  }

  if (kind === "move_beat") {
    const bId = entityId("beat", String(rawOp.id ?? ""));
    const atUsVal = us(Math.min(durUs, Math.max(0, Math.round(Number(rawOp.timeSec ?? 0) * 1e6))));
    const explicitIntent =
      rawOp.intent === "clamp" || rawOp.intent === "observe" ? rawOp.intent : undefined;
    session.move({
      kind: "beat",
      id: bId,
      atUs: atUsVal,
      ...(explicitIntent ? { intent: explicitIntent } : {}),
    });
    return { beatId: bId };
  }

  if (kind === "set_beat_intent" || kind === "set_intent") {
    const bId = entityId("beat", String(rawOp.id ?? ""));
    session.setIntent({ kind: "beat", id: bId }, rawOp.intent === "clamp" ? "clamp" : "observe");
    return { beatId: bId };
  }

  if (kind === "snap_beat") {
    const bId = entityId("beat", String(rawOp.id ?? ""));
    const atUsVal = us(Math.min(durUs, Math.max(0, Math.round(Number(rawOp.timeSec ?? 0) * 1e6))));
    session.snap({
      bar: { kind: "beat", id: bId },
      candidate: {
        atUs: atUsVal,
        role: (rawOp.snapRole as "transient_attack" | undefined) ?? "transient_attack",
        confidence: 0.9,
      },
    });
    return { beatId: bId };
  }

  if (kind === "remove_beat") {
    const bId = entityId("beat", String(rawOp.id ?? ""));
    if (st.beats.has(bId)) session.removeBeat(bId);
    return { beatId: bId };
  }

  if (kind === "beat_to_unbeat") {
    const bId = entityId("beat", String(rawOp.beatId ?? ""));
    const res = session.beatToUnbeat({ beatId: bId });
    return { unbeatId: res.unbeatId };
  }

  if (kind === "apply_unbeat_cue" || kind === "place_unbeat") {
    const atUsVal = Math.min(durUs, Math.max(0, Math.round(Number(rawOp.timeSec ?? 0) * 1e6)));
    const radiusUs =
      rawOp.captureRadiusUs !== undefined
        ? Math.round(Number(rawOp.captureRadiusUs))
        : Math.round(Number(rawOp.captureRadiusSec ?? 0.03) * 1e6);
    const nearby = Array.from(st.beats.values()).find(
      (b) => Math.abs(Number(b.atUs) - atUsVal) <= radiusUs,
    );
    if (nearby) {
      const res = session.beatToUnbeat({ beatId: nearby.id });
      return { unbeatId: res.unbeatId };
    }
    const uId =
      typeof rawOp.id === "string" && rawOp.id.length > 0
        ? entityId("unbeat", rawOp.id)
        : undefined;
    const res = session.placeUnbeat({
      ...(uId ? { id: uId } : {}),
      atUs: us(atUsVal),
      captureRadiusUs: us(radiusUs),
    });
    return { unbeatId: res.id };
  }

  if (kind === "move_unbeat") {
    const uId = String(rawOp.id ?? "") as UnbeatId;
    session.move({
      kind: "unbeat",
      id: uId,
      atUs: us(Math.min(durUs, Math.max(0, Math.round(Number(rawOp.timeSec ?? 0) * 1e6)))),
    });
    return { unbeatId: uId };
  }

  if (kind === "remove_unbeat") {
    session.removeUnbeat(String(rawOp.id ?? "") as UnbeatId);
    return {};
  }

  if (kind === "place_sound") {
    const rawId = String(rawOp.id ?? `sound:${crypto.randomUUID()}`);
    const sId = (rawId.startsWith("sound:") ? rawId : `sound:${rawId}`) as SoundId;
    const atUsVal = Math.min(durUs, Math.max(0, Math.round(Number(rawOp.timeSec ?? 0) * 1e6)));
    session.placeSound({
      id: sId,
      startUs: us(atUsVal),
      endUs: us(Math.min(durUs, atUsVal + 120_000)),
      endKind: "estimated",
      anchors: [{ atUs: us(atUsVal), role: "transient_attack", confidence: 0.9 }],
    });
    return { soundId: sId };
  }

  if (kind === "remove_sound") {
    session.removeSound(String(rawOp.id ?? "") as SoundId);
    return {};
  }

  if (kind === "split_segment") {
    const atUsVal = us(
      Math.min(durUs - 10_000, Math.max(10_000, Math.round(Number(rawOp.timeSec ?? 0) * 1e6))),
    );
    const res = session.placeBoundary({
      atUs: atUsVal,
      ...(typeof rawOp.newSegmentId === "string"
        ? { rightSegmentId: entityId("segment", rawOp.newSegmentId) }
        : {}),
    });
    return { boundaryId: res.id, rightSegmentId: res.rightSegmentId };
  }

  if (kind === "merge_segments") {
    const left = st.segments.find((s) => s.id === rawOp.leftSegmentId);
    const bnd = left
      ? Array.from(st.boundaries.values()).find((b) => b.atUs === left.endUs)
      : undefined;
    if (bnd) {
      const res = session.removeBoundary(bnd.id);
      return { mergedSegmentId: res.mergedSegmentId };
    }
    return {};
  }

  if (kind === "remove_boundary") {
    const res = session.removeBoundary(String(rawOp.boundaryId ?? "") as BoundaryId);
    return { mergedSegmentId: res.mergedSegmentId };
  }

  if (kind === "move_segment_boundary") {
    const left = st.segments.find((s) => s.id === rawOp.leftSegmentId);
    const bnd = left
      ? Array.from(st.boundaries.values()).find((b) => b.atUs === left.endUs)
      : undefined;
    if (bnd) {
      session.move({
        kind: "boundary",
        id: bnd.id,
        atUs: us(Math.round(Number(rawOp.timeSec ?? 0) * 1e6)),
      });
    }
    return {};
  }

  if (kind === "move_boundary") {
    session.move({
      kind: "boundary",
      id: String(rawOp.boundaryId ?? "") as BoundaryId,
      atUs: us(Math.round(Number(rawOp.timeSec ?? 0) * 1e6)),
    });
    return {};
  }

  if (kind === "set_segment_keep") {
    const segId = String(rawOp.segmentId ?? "") as SegmentId;
    if (rawOp.kept) {
      session.keep({ kind: "segment", segmentId: segId });
    } else {
      session.free({ kind: "segment", segmentId: segId });
      const seg = session.getState().segments.find((s) => s.id === segId);
      if (seg && seg.regime === "free") {
        session.setRegime({ segmentId: segId, regime: "auto", kinematics: "unknown" });
      }
    }
    return {};
  }

  if (kind === "set_segment_regime") {
    session.setRegime({
      segmentId: String(rawOp.segmentId ?? "") as SegmentId,
      regime: String(rawOp.regime ?? "auto") as SegmentRegime,
      kinematics: rawOp.regime === "free" ? "rubato" : "unknown",
    });
    return {};
  }

  if (kind === "set_range_keep") {
    const sLo = us(Math.round(Number(rawOp.t0 ?? 0) * 1e6));
    const sHi = us(Math.round(Number(rawOp.t1 ?? 0) * 1e6));
    if (rawOp.kept) {
      session.keep({ kind: "span", startUs: sLo, endUs: sHi });
    } else {
      session.freeRange({ startUs: sLo, endUs: sHi, createFreeSpan: false });
    }
    return {};
  }

  if (kind === "set_range_free") {
    const sLo = us(Math.round(Number(rawOp.t0 ?? 0) * 1e6));
    const sHi = us(Math.round(Number(rawOp.t1 ?? 0) * 1e6));
    if (rawOp.free) {
      session.free({ kind: "span", startUs: sLo, endUs: sHi });
    } else {
      for (const sp of Array.from(st.spans.values())) {
        if (sp.policy === "free") session.removeSpan(sp.id);
      }
    }
    return {};
  }

  return {};
}

async function flushUi() {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
    await nextTick();
  }
}

describe("TempoWorkspace v2 interactive UI", () => {
  let songsMap: Map<string, MockSongRecord>;
  let activeSongId: string;
  let container: HTMLElement;
  let app: ReturnType<typeof createApp> | null = null;
  let lastImportBody: Record<string, unknown> | null = null;

  beforeEach(() => {
    localStorage.clear();
    lastImportBody = null;
    Object.assign(engineSpy, {
      plays: 0,
      stops: 0,
      loads: 0,
      swaps: 0,
      unloads: 0,
      lastBufferChannels: null,
      lastPlayOptions: null,
      clicks: [],
      clickVolumes: [],
      playing: false,
      positionMs: 0,
      forceContextSampleRate: null,
      overrideHeardAt: undefined,
      overrideAudioFrames: null,
      soundAuditionPlays: 0,
      sourcePlaybackRates: [],
      lastActiveSource: null,
    });

    vi.stubGlobal(
      "Audio",
      class MockHtmlAudio {
        src = "";
        currentTime = 0;
        volume = 1;
        playbackRate = 1;
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        pause() {}
        async play() {
          engineSpy.soundAuditionPlays += 1;
        }
      },
    );
    if (!URL.createObjectURL) {
      URL.createObjectURL = () => "blob:mock-sound-audition";
    } else {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-sound-audition");
    }
    if (!URL.revokeObjectURL) {
      URL.revokeObjectURL = () => {};
    } else {
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    }

    const song1 = makeSongRecord("01-campanella-a1b2c3d4", "01 - Lime - Campanella", "01.mp3");
    const song2 = makeSongRecord("02-hyper-vivacity-e5f60718", "02 - Hyper Vivacity", "02.mp3");
    songsMap = new Map([
      [song1.summary.songId, song1],
      [song2.summary.songId, song2],
    ]);
    activeSongId = song1.summary.songId;

    window.history.replaceState({}, "", "/tempo");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === "string" ? input : input.toString();
        const url = new URL(rawUrl, "http://127.0.0.1");
        const path = url.pathname;
        const method = init?.method ?? "GET";
        const body =
          init?.body && typeof init.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};

        const jsonRes = (data: unknown) =>
          new Response(JSON.stringify(data), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });

        if (path === "/api/tempo/workspace" && method === "GET") {
          return jsonRes({
            schemaVersion: 1,
            workspaceDir: "/music/hard-songs",
            activeSongId,
            songs: Array.from(songsMap.values()).map((r) => r.summary),
            triggerPolicy: DEFAULT_TRIGGER_POLICY,
          });
        }

        if (path === "/api/tempo/corpus" && method === "GET") {
          const q = (url.searchParams.get("q") ?? "").toLowerCase();
          const source = url.searchParams.get("source") ?? "";
          const allItems = [
            {
              id: "mania-4k:1001",
              title: "GHOST",
              artist: "Camellia",
              creator: "MapperA",
              displayTitle: "Camellia — GHOST",
              audioPath: "/dataset/0/1001/audio.mp3",
              source: "mania-4k" as const,
              sourceLabel: "Mania",
            },
            {
              id: "std-taiko:2002",
              title: "Sound Chimera",
              artist: "Laur",
              creator: "TaikoMaster",
              displayTitle: "Laur — Sound Chimera",
              audioPath: "/dataset/std-taiko/2002/track.mp3",
              source: "std-taiko" as const,
              sourceLabel: "Std / Taiko",
            },
          ].filter(
            (it) =>
              (!source || source === "all" || it.source === source) &&
              (!q ||
                it.displayTitle.toLowerCase().includes(q) ||
                it.creator.toLowerCase().includes(q)),
          );
          return jsonRes({
            query: q,
            source,
            totalIndexed: 10462,
            totalMatched: allItems.length,
            items: allItems,
          });
        }

        if (path === "/api/tempo/workspace/import" && method === "POST") {
          lastImportBody = body;
          const paths = (body.paths as string[] | undefined) ?? [];
          const titles = (body.titles as Record<string, string> | undefined) ?? {};
          const p0 = paths[0] ?? "/dataset/0/1001/audio.mp3";
          const newId = "03-corpus-imported-99887766";
          const newTitle = titles[p0] ?? "Imported Track";
          const rec = makeSongRecord(newId, newTitle, "audio.mp3");
          songsMap.set(newId, rec);
          activeSongId = newId;
          return jsonRes({
            schemaVersion: 1,
            workspaceDir: "/music/hard-songs",
            activeSongId,
            importedSongIds: [newId],
            songs: Array.from(songsMap.values()).map((r) => r.summary),
            triggerPolicy: DEFAULT_TRIGGER_POLICY,
          });
        }

        const songMatch = path.match(/^\/api\/tempo\/songs\/([^/]+)(?:\/(.+))?$/);
        if (songMatch) {
          const id = decodeURIComponent(songMatch[1] ?? "");
          const rest = songMatch[2] ?? "";
          const rec = songsMap.get(id);
          if (!rec) return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });

          if (rest === "open" && method === "POST") {
            activeSongId = id;
            openMockSong(rec, 16, 44_100);
            return jsonRes(buildPayload(rec));
          }

          if ((rest === "audio" || rest === "audition") && method === "GET") {
            return new Response(new ArrayBuffer(64), {
              status: 200,
              headers: { "Content-Type": "audio/wav" },
            });
          }

          if (rest === "sound-audition" && method === "GET") {
            rec.soundAuditionCalls.push({
              candidateId: url.searchParams.get("candidateId"),
              soundId: url.searchParams.get("soundId"),
              mode: url.searchParams.get("mode") ?? "solo",
            });
            return new Response(new ArrayBuffer(64), {
              status: 200,
              headers: {
                "Content-Type": "audio/wav",
                "X-Sound-Start-Us": "1990000",
                "X-Sound-End-Us": "2160000",
              },
            });
          }

          if (rest === "snaps" && method === "POST") {
            const timeSec = Number(body.timeSec ?? 0);
            rec.snapsCalls.push(timeSec);
            return jsonRes({
              status: "ok",
              songId: id,
              generation: rec.snapsCalls.length,
              candidates: [
                {
                  id: "evt_kick_01",
                  role: "transient_attack",
                  atUs: Math.round((timeSec + 0.008) * 1e6),
                  targetSec: Number((timeSec + 0.008).toFixed(4)),
                  deltaMs: 8.0,
                  confidence: 0.94,
                  label: "Kick transient",
                },
                {
                  id: "evt_pad_02",
                  role: "p_center",
                  atUs: Math.round((timeSec - 0.014) * 1e6),
                  targetSec: Number((timeSec - 0.014).toFixed(4)),
                  deltaMs: -14.0,
                  confidence: 0.72,
                  label: "Strings swell",
                },
              ],
            });
          }

          if (rest === "sounds/guess" && method === "POST") {
            openMockSong(rec);
            const proposalId = publishMockSoundGuess(rec, body);
            return jsonRes({
              ...buildPayload(rec),
              proposalId,
              generation: rec.guessCounter,
            });
          }

          if (rest === "sounds/reconstruct" && method === "POST") {
            openMockSong(rec);
            if (typeof body.soundId === "string" && body.soundId) {
              const sId = body.soundId as SoundId;
              const existing = rec.registry.soundEntities.get(sId);
              if (existing) {
                rec.registry.soundEntities.set(sId, { ...existing, hasSynthPattern: true });
              }
              return jsonRes({
                ...buildPayload(rec),
                reconstruct: {
                  targetKind: "sound",
                  soundId: sId,
                  auditionCandidateId: existing?.auditionCandidateId ?? "cand_synth_snd",
                  startUs: Number(body.startUs ?? 1_990_000),
                  endUs: Number(body.endUs ?? 2_200_000),
                  hasSynthPattern: true,
                },
              });
            }
            const gId = String(body.groupId ?? "") as OfferGroupId;
            const gMeta = rec.registry.soundGroups.get(gId);
            if (gMeta) {
              rec.registry.soundGroups.set(gId, { ...gMeta, hasSynthPattern: true });
            }
            return jsonRes({
              ...buildPayload(rec),
              reconstruct: {
                targetKind: "candidate",
                groupId: gId,
                auditionCandidateId: gMeta?.auditionCandidateId ?? "cand_synth_grp",
                startUs: Number(body.startUs ?? gMeta?.startUs ?? 1_990_000),
                endUs: Number(body.endUs ?? gMeta?.endUs ?? 2_200_000),
                hasSynthPattern: true,
              },
            });
          }

          if (rest === "sounds/refit" && method === "POST") {
            const session = openMockSong(rec);
            const startUsVal = Number(body.startUs ?? 1_980_000);
            const endUsVal = Number(body.endUs ?? 2_200_000);
            if (typeof body.soundId === "string" && body.soundId) {
              session.move({
                kind: "sound",
                id: body.soundId as SoundId,
                startUs: us(startUsVal),
                endUs: us(endUsVal),
              });
            } else if (typeof body.groupId === "string" && body.groupId) {
              const gId = body.groupId as OfferGroupId;
              const gMeta = rec.registry.soundGroups.get(gId);
              if (gMeta) {
                rec.registry.soundGroups.set(gId, {
                  ...gMeta,
                  startUs: startUsVal,
                  endUs: endUsVal,
                });
              }
              for (const [oid, oMeta] of rec.registry.soundOffers.entries()) {
                if (oMeta.groupId === gId) {
                  rec.registry.soundOffers.set(oid, {
                    ...oMeta,
                    startUs: startUsVal,
                    endUs: endUsVal,
                  });
                }
              }
            }
            return jsonRes({
              ...buildPayload(rec),
              refit: {
                targetKind: typeof body.soundId === "string" ? "sound" : "candidate",
                auditionCandidateId: "cand_refit_1",
                startUs: startUsVal,
                endUs: endUsVal,
              },
            });
          }

          if (rest === "snap-bar" && method === "POST") {
            const session = openMockSong(rec);
            rec.snapBarCalls.push(body);
            const kind = String(body.kind ?? "");
            const targetId = String(body.id ?? "");
            const landmark: SnapCandidate = {
              atUs: us(2_008_000),
              role: "transient_attack",
              confidence: 0.95,
            };
            if (kind === "beat") {
              const b = session.getState().beats.get(targetId as BeatId);
              const snappedUsVal = b ? us(Number(b.atUs) + 8_000) : landmark.atUs;
              session.snap({
                bar: { kind: "beat", id: targetId as BeatId },
                candidate: { atUs: snappedUsVal, role: "transient_attack", confidence: 0.95 },
              });
              return jsonRes({ ...buildPayload(rec), snapped: true, atUs: Number(snappedUsVal) });
            }
            if (kind === "boundary") {
              const bnd = session.getState().boundaries.get(targetId as BoundaryId);
              const snappedUsVal = bnd ? us(Number(bnd.atUs) + 12_000) : us(8_012_000);
              session.snap({
                bar: { kind: "boundary", id: targetId as BoundaryId },
                candidate: { atUs: snappedUsVal, role: "transient_attack", confidence: 0.95 },
              });
              return jsonRes({ ...buildPayload(rec), snapped: true, atUs: Number(snappedUsVal) });
            }
            if (kind === "sound_start" || kind === "sound_end") {
              const s = session.getState().sounds.get(targetId as SoundId);
              const snappedUsVal = s
                ? kind === "sound_start"
                  ? us(Math.max(0, Number(s.startUs) - 6_000))
                  : us(Number(s.endUs) + 10_000)
                : us(2_000_000);
              session.snap({
                bar: { kind, id: targetId as SoundId },
                candidate: { atUs: snappedUsVal, role: "transient_attack", confidence: 0.95 },
              });
              return jsonRes({ ...buildPayload(rec), snapped: true, atUs: Number(snappedUsVal) });
            }
            const snappedUsVal = Number(body.startUs ?? 1_990_000) - 5_000;
            const gId = String(body.groupId ?? "") as OfferGroupId;
            const gMeta = rec.registry.soundGroups.get(gId);
            if (gMeta) {
              rec.registry.soundGroups.set(gId, {
                ...gMeta,
                startUs: kind === "candidate_start" ? snappedUsVal : gMeta.startUs,
                endUs:
                  kind === "candidate_end"
                    ? Number(body.endUs ?? gMeta.endUs) + 5_000
                    : gMeta.endUs,
              });
            }
            return jsonRes({
              ...buildPayload(rec),
              snapped: true,
              atUs: snappedUsVal,
            });
          }

          if (rest === "edit" && method === "POST") {
            const session = openMockSong(rec);
            let editResult: Record<string, unknown> = {};
            if (body.action === "undo") {
              if (canMockUndo(session)) session.undo();
            } else if (body.action === "redo") {
              if (canMockRedo(session)) session.redo();
            } else if (body.action === "ready") {
              rec.ready = Boolean(body.ready ?? true);
            } else {
              const rawOps = Array.isArray(body.ops)
                ? body.ops
                : body.op && typeof body.op === "object"
                  ? [body.op]
                  : [body];
              for (const op of rawOps) {
                editResult = applyMockEditOp(rec, op as Record<string, unknown>);
              }
            }
            return jsonRes({ ...buildPayload(rec), editResult });
          }

          if (rest === "recompute" && method === "POST") {
            const session = openMockSong(rec);
            const draft = buildRecomputeProposal(rec);
            if (rec.holdingOffers) {
              rec.heldProposal = draft;
              const base = buildPayload(rec);
              const payload: TempoRecomputeResponse = {
                ...base,
                status: "held",
                generation: rec.recomputeCounter,
                offers: base.heldOffers,
                suppressedOffers: [],
              };
              return jsonRes(payload);
            }
            session.publishProposals([draft]);
            const base = buildPayload(rec);
            const payload: TempoRecomputeResponse = {
              ...base,
              status: "applied",
              generation: rec.recomputeCounter,
              offers: base.state.offers,
              suppressedOffers: [],
            };
            return jsonRes(payload);
          }

          if (rest === "hold-offers" && method === "POST") {
            const hold = Boolean(body.hold);
            rec.holdCalls.push(hold);
            rec.holdingOffers = hold;
            let flushed = false;
            if (!hold && rec.heldProposal && rec.session) {
              rec.session.publishProposals([rec.heldProposal]);
              rec.heldProposal = null;
              flushed = true;
            }
            const base = buildPayload(rec);
            return jsonRes({
              ...base,
              hold,
              flushed,
              offers: base.state.offers,
            });
          }

          if (rest === "offers/accept" && method === "POST") {
            const session = openMockSong(rec);
            const offerIds = ((body.offerIds as string[] | undefined) ?? []) as OfferId[];
            session.acceptOffers(offerIds);
            return jsonRes({ ...buildPayload(rec), ok: true, acceptedOfferIds: offerIds });
          }

          if (rest === "offers/reject" && method === "POST") {
            const session = openMockSong(rec);
            const offerIds = ((body.offerIds as string[] | undefined) ?? []) as OfferId[];
            session.rejectOffers(offerIds);
            return jsonRes({ ...buildPayload(rec), ok: true, rejectedOfferIds: offerIds });
          }

          const offerMatch = rest.match(/^offers\/([^/]+)\/(accept|reject)$/);
          if (offerMatch && method === "POST") {
            const session = openMockSong(rec);
            const offerId = decodeURIComponent(offerMatch[1] ?? "") as OfferId;
            const act = offerMatch[2];
            if (act === "accept") {
              session.acceptOffers([offerId]);
              return jsonRes({ ...buildPayload(rec), ok: true });
            }
            session.rejectOffers([offerId]);
            return jsonRes({ ...buildPayload(rec), ok: true });
          }
        }

        throw new Error(`Unhandled mock fetch: ${method} ${path}`);
      }),
    );

    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    app?.unmount();
    app = null;
    container.remove();
    vi.unstubAllGlobals();
  });

  async function mountWorkspace() {
    app = createApp(TempoWorkspace);
    app.mount(container);
    await flushUi();
    stageHook.emit?.("resize", 900, 1);
    await flushUi();
  }

  function requireSong(songId: string): MockSongRecord {
    const rec = songsMap.get(songId);
    if (!rec) throw new Error(`Missing mock song ${songId}`);
    return rec;
  }

  it("renders standalone Tempo toolbar with Import, Corpus…, Folder…, & Export, zero mode tabs, zero #1 similarity UI, and zero leaked IDs", async () => {
    await mountWorkspace();

    expect(container.querySelector(".workspace-mode-switch")).toBeNull();
    const toolbarButtons = Array.from(container.querySelectorAll(".frame-toolbar button")).map(
      (b) => b.textContent?.trim() ?? "",
    );
    expect(toolbarButtons).toContain("Import");
    expect(toolbarButtons).toContain("Corpus…");
    expect(toolbarButtons).toContain("Folder…");
    expect(toolbarButtons).toContain("Export");
    expect(toolbarButtons).not.toContain("inspect");
    expect(toolbarButtons).not.toContain("annotate");
    expect(toolbarButtons).not.toContain("timing");

    const panelTitles = Array.from(container.querySelectorAll(".panel-section-title")).map(
      (el) => el.textContent?.trim() ?? "",
    );
    expect(panelTitles).toContain("Songs");
    expect(panelTitles).toContain("Inbox");
    expect(panelTitles).not.toContain("Track");
    expect(panelTitles).not.toContain("Capabilities");

    const text = container.textContent ?? "";
    expect(text).not.toContain("01-campanella-a1b2c3d4");
    expect(text).not.toContain("segment:");
    expect(text).not.toContain("beat:b-s14-01");
    expect(text).not.toContain("sound:snd_01");
    expect(text.toLowerCase()).not.toContain("whole-song similarity");
    expect(typeof resolveBarSnap).toBe("function");
  });

  it("supports Corpus… search & 1-click non-copying import into workspace", async () => {
    await mountWorkspace();

    const corpusBtn = Array.from(container.querySelectorAll(".frame-toolbar button")).find(
      (b) => b.textContent?.trim() === "Corpus…",
    ) as HTMLButtonElement;
    expect(corpusBtn).toBeDefined();
    corpusBtn.click();
    await flushUi();

    const popover = container.querySelector(".tempo-corpus-popover");
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain("10,462 tracks");

    const taikoSrcBtn = Array.from(container.querySelectorAll(".tempo-corpus-sources button")).find(
      (b) => b.textContent?.trim() === "Std / Taiko",
    ) as HTMLButtonElement;
    taikoSrcBtn.click();
    await flushUi();

    const rows = container.querySelectorAll(".tempo-corpus-row");
    expect(rows.length).toBe(1);
    expect(rows[0]?.textContent).toContain("Laur — Sound Chimera");

    (rows[0] as HTMLButtonElement).click();
    await flushUi();

    expect(lastImportBody).toEqual({
      paths: ["/dataset/std-taiko/2002/track.mp3"],
      copyIntoWorkspace: false,
      titles: { "/dataset/std-taiko/2002/track.mp3": "Laur — Sound Chimera" },
    });
    expect(container.querySelector(".tempo-song-identity")?.textContent).toContain(
      "Laur — Sound Chimera",
    );
  });

  it("supports Two-Phase Sound Workflow (#2): click-to-guess with started -0.62s badge, Span/Focus/Synth/Mix audition, Other Source / Not This + Reset Excluded, Phase-2 Reconstruct Pattern (Synth), Split Layers, [start,end] bar refit, and Unified Snap Key (S)", async () => {
    await mountWorkspace();
    const song1 = requireSong("01-campanella-a1b2c3d4");

    stageHook.emit?.("guess-sound", 2.0);
    await flushUi();

    const soundBar = container.querySelector(".tempo-sound-bar");
    const soundInspector = container.querySelector("#tempo-sound-guess");
    expect(soundBar).not.toBeNull();
    expect(soundInspector).not.toBeNull();
    expect(soundBar?.textContent).toContain("Punchy kick drum");
    expect(soundBar?.textContent).toContain("Sustained pad chord");
    expect(soundBar?.textContent).toContain("started −0.62s");

    const combinedGuessText = `${soundBar?.textContent ?? ""} ${soundInspector?.textContent ?? ""}`;
    expect(combinedGuessText).not.toContain("cand_");
    expect(combinedGuessText).not.toContain("sgo_");
    expect(combinedGuessText).not.toContain("sgg_");
    expect(combinedGuessText).not.toContain("sgp_");
    expect(combinedGuessText).not.toContain("sound:");
    expect(combinedGuessText.toLowerCase()).not.toContain("unexplained residual");

    // Phase 1 plays native-rate Span immediately from in-memory mixChannels (0 ms lag) while prefetching Focus & Mix!
    expect(engineSpy.soundAuditionPlays).toBeGreaterThanOrEqual(1);
    expect(song1.soundAuditionCalls.map((c) => c.mode)).toEqual(
      expect.arrayContaining(["solo", "mix"]),
    );

    const playsBeforeV2 = engineSpy.soundAuditionPlays;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "2" }));
    await flushUi();
    expect(soundInspector?.textContent).toContain("Sustained pad chord");
    expect(soundInspector?.textContent).toContain("started −0.62s");
    expect(engineSpy.soundAuditionPlays).toBeGreaterThan(playsBeforeV2);

    const focusBtn = Array.from(
      container.querySelectorAll('.tempo-sound-bar [aria-label="Sound audition mode"] button'),
    ).find((b) => b.textContent?.trim() === "Focus") as HTMLButtonElement;
    focusBtn.click();
    await flushUi();
    expect(focusBtn.getAttribute("aria-pressed")).toBe("true");

    // Optional Phase 2: Reconstruct Pattern (Synth) switches to Synth mode and plays reconstructed pattern!
    const reconBtn = Array.from(container.querySelectorAll(".tempo-sound-bar button")).find((b) =>
      b.textContent?.includes("Reconstruct Pattern (Synth)"),
    ) as HTMLButtonElement;
    expect(reconBtn).toBeDefined();
    reconBtn.click();
    await flushUi();
    expect(song1.soundAuditionCalls.some((c) => c.mode === "synth")).toBe(true);

    const otherSourceBtn = Array.from(container.querySelectorAll(".tempo-sound-bar button")).find(
      (b) => b.textContent?.trim() === "Other Source / Not This",
    ) as HTMLButtonElement;
    otherSourceBtn.click();
    await flushUi();
    expect(container.querySelector(".tempo-sound-bar")?.textContent).toContain(
      "Synth stab underlayer",
    );
    expect(container.querySelector(".tempo-sound-bar")?.textContent).toContain(
      "Reset Excluded (1)",
    );

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s" }));
    await flushUi();
    expect(song1.snapBarCalls.at(-1)?.kind).toBe("candidate_start");

    stageHook.emit?.("refit-candidate-span", 1_960_000, 2_210_000, "end");
    await flushUi();
    const previewProp = (stageHook.props.activeSoundPreview ??
      stageHook.props["active-sound-preview"]) as { startUs: number; endUs: number } | null;
    expect(previewProp?.startUs).toBe(1_960_000);
    expect(previewProp?.endUs).toBe(2_210_000);

    const splitLayersBtn = Array.from(container.querySelectorAll(".tempo-sound-bar button")).find(
      (b) => b.textContent?.trim() === "Split Layers",
    ) as HTMLButtonElement;
    splitLayersBtn.click();
    await flushUi();
    expect(container.querySelector("#tempo-sound-guess")?.textContent).toContain("Voices (2)");
    expect(container.querySelector("#tempo-sound-guess")?.textContent).toContain(
      "Bass fundamental",
    );
    expect(container.querySelector("#tempo-sound-guess")?.textContent).toContain("Lead synth");

    const soundsBefore = song1.session!.getState().sounds.size;
    const acceptAllVoicesBtn = Array.from(
      container.querySelectorAll("#tempo-sound-guess button"),
    ).find((b) => b.textContent?.trim() === "Accept All Voices") as HTMLButtonElement;
    acceptAllVoicesBtn.click();
    await flushUi();
    expect(song1.session!.getState().sounds.size).toBe(soundsBefore + 2);

    const acceptedId = Array.from(song1.session!.getState().sounds.keys()).at(-1)!;
    stageHook.emit?.("refit-sound-span", acceptedId, 1_980_000, 2_250_000, "end");
    await flushUi();
    expect(Number(song1.session!.getState().sounds.get(acceptedId)?.endUs)).toBe(2_250_000);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s" }));
    await flushUi();
    expect(song1.snapBarCalls.at(-1)?.kind).toBe("sound_end");

    const bndHandle = container.querySelector(".tempo-seg-boundary") as HTMLElement;
    bndHandle.click();
    await flushUi();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s" }));
    await flushUi();
    expect(song1.snapBarCalls.at(-1)?.kind).toBe("boundary");
  });

  it("supports multi-song switching, Inbox focus/loop, and Keep clearing covered Inbox items", async () => {
    await mountWorkspace();

    const songRows = container.querySelectorAll("#tempo-songs .tempo-list-row");
    expect(songRows.length).toBe(2);
    expect(songRows[0]?.textContent).toContain("01 - Lime - Campanella");

    const inboxBefore = container.querySelectorAll("#tempo-inbox .tempo-inbox-row");
    expect(inboxBefore.length).toBeGreaterThan(0);

    (inboxBefore[0] as HTMLButtonElement).click();
    await flushUi();
    expect(stageHook.props.looping).toBe(true);
    expect(stageHook.props.activeRange ?? stageHook.props["active-range"]).toBeTruthy();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushUi();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "v" }));
    await flushUi();

    expect(songRows[0]?.textContent).toContain("1/2");

    const segCells = container.querySelectorAll(".tempo-seg-cell");
    (segCells[1] as HTMLElement | undefined)?.click();
    await flushUi();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "v" }));
    await flushUi();

    const inboxAfterAllKept = container.querySelectorAll("#tempo-inbox .tempo-inbox-row");
    expect(inboxAfterAllKept.length).toBe(0);
    expect(songRows[0]?.textContent).toContain("Ready");

    (songRows[1] as HTMLButtonElement).click();
    await flushUi();
    expect(container.querySelector(".tempo-song-identity")?.textContent).toContain(
      "02 - Hyper Vivacity",
    );
  });

  it("supports whole-song Segment strip split (Shift+S), merge (M), boundary move, and [ / ] cursor Range selection", async () => {
    await mountWorkspace();
    const song1 = requireSong("01-campanella-a1b2c3d4");
    expect(song1.session!.getState().segments.length).toBe(2);

    stageHook.emit?.("hover-time", 4000);
    await flushUi();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "S", shiftKey: true }));
    await flushUi();
    expect(song1.session!.getState().segments.length).toBe(3);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "m" }));
    await flushUi();
    expect(song1.session!.getState().segments.length).toBe(2);

    const handle = container.querySelector(".tempo-seg-boundary") as HTMLElement | null;
    expect(handle).not.toBeNull();
    const strip = container.querySelector(".tempo-segment-strip") as HTMLElement;
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 800,
      bottom: 30,
      width: 800,
      height: 30,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    handle?.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 400 }));
    handle?.dispatchEvent(new PointerEvent("pointermove", { clientX: 450 }));
    handle?.dispatchEvent(new PointerEvent("pointerup", { clientX: 450 }));
    await flushUi();
    expect(usToSec(song1.session!.getState().segments[0]!.endUs)).toBeCloseTo(9.0, 2);

    stageHook.emit?.("hover-time", 2000);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "[" }));
    stageHook.emit?.("hover-time", 6000);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "]" }));
    await flushUi();

    const activeRange = (stageHook.props.activeRange ??
      stageHook.props["active-range"]) as TimeSpan;
    expect(activeRange).toEqual({ t0: 2, t1: 6 });

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "r" }));
    await flushUi();
    expect(
      Array.from(song1.session!.getState().spans.values()).some((sp) => sp.policy === "free"),
    ).toBe(true);
  });

  it("places Beat (B) with observe intent, Enter clamp, micro_assist snaps, U beatToUnbeat & placeUnbeat with 1-step Undo, Shift+N manual Sound, and Fine-Tune nudges", async () => {
    await mountWorkspace();
    const song1 = requireSong("01-campanella-a1b2c3d4");

    stageHook.emit?.("hover-time", 5200);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "b" }));
    await flushUi();

    expect(song1.snapsCalls.length).toBeGreaterThanOrEqual(1);
    const snapRows = container.querySelectorAll(".tempo-snap-row");
    expect(snapRows.length).toBe(2);
    expect(snapRows[0]?.textContent).toContain("Kick transient");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "1" }));
    await flushUi();
    const snappedBeat = Array.from(song1.session!.getState().beats.values()).find(
      (b) => Math.abs(usToSec(b.atUs) - 5.208) < 1e-3,
    );
    expect(snappedBeat).toBeDefined();

    // Press Enter on selected Beat -> ensures `clamp` intent!
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await flushUi();
    expect(song1.session!.getState().beats.get(snappedBeat!.id)?.intent).toBe("clamp");

    const plus5Btn = Array.from(
      container.querySelectorAll("#tempo-selection .segmented button"),
    ).find((b) => b.textContent?.trim() === "+5") as HTMLButtonElement | undefined;
    expect(plus5Btn).toBeDefined();
    plus5Btn?.click();
    await flushUi();
    expect(usToSec(song1.session!.getState().beats.get(snappedBeat!.id)!.atUs)).toBeCloseTo(
      5.213,
      3,
    );

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "." }));
    await flushUi();
    expect(usToSec(song1.session!.getState().beats.get(snappedBeat!.id)!.atUs)).toBeGreaterThan(
      5.213,
    );

    stageHook.emit?.("select", { kind: "none" });
    await flushUi();
    const beatsBeforeUnbeat = song1.session!.getState().beats.size;
    stageHook.emit?.("hover-time", 6500);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "u" }));
    await flushUi();
    expect(song1.session!.getState().unbeats.size).toBe(1);
    expect(song1.session!.getState().beats.size).toBe(beatsBeforeUnbeat);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true }));
    await flushUi();
    expect(song1.session!.getState().unbeats.size).toBe(0);

    stageHook.emit?.("hover-time", 3005);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "u" }));
    await flushUi();
    expect(song1.session!.getState().unbeats.size).toBe(1);
    expect(song1.session!.getState().beats.has(entityId("beat", "b-s14-03"))).toBe(false);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true }));
    await flushUi();
    expect(song1.session!.getState().unbeats.size).toBe(0);
    expect(song1.session!.getState().beats.has(entityId("beat", "b-s14-03"))).toBe(true);

    stageHook.emit?.("hover-time", 7100);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "N", shiftKey: true }));
    await flushUi();
    expect(
      Array.from(song1.session!.getState().sounds.values()).some(
        (s) => s.provenance.kind === "user" && Math.abs(usToSec(s.startUs) - 7.1) < 1e-3,
      ),
    ).toBe(true);
  });

  it("renders human-safe Offers on Cmd+K recompute, toggles hold-offers on Alt A/B, and supports Tab accept / Shift+Tab dismiss", async () => {
    await mountWorkspace();
    const song1 = requireSong("01-campanella-a1b2c3d4");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }));
    await flushUi();

    const suggestions = container.querySelector("#tempo-suggestions");
    expect(suggestions).not.toBeNull();
    const suggText = suggestions?.textContent ?? "";
    expect(suggText).toContain("Option 1 of 2");
    expect(suggText).toContain("Option 2 of 2");
    expect(suggText).toContain("Align triplet pickup");
    expect(suggText).toContain("Moves 1 beat (+18 ms) and adds 1 pickup beat");

    expect(suggText).not.toContain("offer_internal");
    expect(suggText).not.toContain("pprop_");
    expect(suggText).not.toContain("sk:");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt" }));
    await flushUi();
    expect(song1.holdCalls).toContain(true);
    expect(engineSpy.clicks.at(-1)).toContain(2018);

    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" }));
    await flushUi();
    expect(song1.holdCalls.at(-1)).toBe(false);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true }));
    await flushUi();
    expect(
      song1.session!.getState().offers.get(entityId("offer", "offer_internal_alpha_01"))?.status,
    ).toBe("rejected");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    await flushUi();
    expect(
      song1.session!.getState().offers.get(entityId("offer", "offer_internal_beta_02"))?.status,
    ).toBe("accepted");
    expect(container.querySelector("#tempo-suggestions")).toBeNull();
  });

  it("never interrupts playback when toggling Edit and Audition on Mix, splices 0-sample-aligned Audition via swapBuffer, and disables Accept/Tab on Stale offers", async () => {
    const auditionRequests: Array<{ t0: string; t1: string; filter: string }> = [];
    const baseFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === "string" ? input : input.toString();
        const url = new URL(rawUrl, "http://127.0.0.1");
        if (url.pathname.endsWith("/audition")) {
          const t0 = url.searchParams.get("t0") ?? "0";
          const t1 = url.searchParams.get("t1") ?? "0";
          const filter = url.searchParams.get("filter") ?? "mix";
          auditionRequests.push({ t0, t1, filter });

          const marker = new ArrayBuffer(12);
          const dv = new DataView(marker);
          dv.setUint32(0, 0x21445541, true);
          dv.setUint32(4, 100, true);
          dv.setFloat32(8, 0.75, true);
          return new Response(marker, {
            status: 200,
            headers: {
              "Content-Type": "audio/wav",
              "X-Audition-Start-Sample": "44100",
              "X-Audition-End-Sample": "44200",
              "X-Audition-Sample-Rate": "44100",
            },
          });
        }
        return await baseFetch(input, init);
      }),
    );

    await mountWorkspace();
    const song1 = requireSong("01-campanella-a1b2c3d4");

    const undoBtn = container.querySelector('button[aria-label="Undo"]') as HTMLButtonElement;
    const redoBtn = container.querySelector('button[aria-label="Redo"]') as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(true);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: " " }));
    await flushUi();
    expect(engineSpy.stops).toBe(0);

    const auditionBtn = Array.from(
      container.querySelectorAll(".frame-toolbar .segmented button"),
    ).find((b) => b.textContent?.trim() === "Audition") as HTMLButtonElement;
    auditionBtn.click();
    await flushUi();
    expect(engineSpy.stops).toBe(0);

    const percBtn = Array.from(container.querySelectorAll(".stage-toolbar .segmented button")).find(
      (b) => b.textContent?.trim() === "Perc",
    ) as HTMLButtonElement;
    percBtn.click();
    await flushUi();

    expect(engineSpy.stops).toBe(0);
    expect(engineSpy.swaps).toBeGreaterThanOrEqual(1);
    expect(engineSpy.lastBufferChannels?.[0]?.[44_100]).toBeCloseTo(0.75, 5);

    const editBtn = Array.from(container.querySelectorAll(".frame-toolbar .segmented button")).find(
      (b) => b.textContent?.trim() === "Edit",
    ) as HTMLButtonElement;
    editBtn.click();
    await flushUi();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }));
    await flushUi();

    stageHook.emit?.("select", { kind: "beat", id: "b-s14-02" });
    await flushUi();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    await flushUi();

    const acceptButtons = Array.from(
      container.querySelectorAll("#tempo-suggestions .tempo-offer-actions button"),
    ).filter((b) => b.textContent?.includes("Accept")) as HTMLButtonElement[];
    expect(acceptButtons.length).toBeGreaterThan(0);
    expect(acceptButtons.every((b) => b.disabled)).toBe(true);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    await flushUi();
    expect(
      Array.from(song1.session!.getState().offers.values()).every((o) => o.status !== "accepted"),
    ).toBe(true);
  });

  it("accumulates exact 100 source-sample nudges at 44.1 kHz under 48 kHz WebAudio, promotes coincident beats, and gates live-tap heardAt", async () => {
    engineSpy.forceContextSampleRate = 48_000;
    await mountWorkspace();
    const song1 = requireSong("01-campanella-a1b2c3d4");

    const countBefore = song1.session!.getState().beats.size;
    stageHook.emit?.("hover-time", 1000.3);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "b" }));
    await flushUi();
    expect(song1.session!.getState().beats.size).toBe(countBefore);
    expect(song1.session!.getState().beats.get(entityId("beat", "b-s14-01"))?.provenance.kind).toBe(
      "user",
    );

    stageHook.emit?.("select", { kind: "beat", id: "b-s14-02" });
    await flushUi();
    const baseFrame = Math.round(2.0 * 44_100);
    for (let i = 0; i < 100; i += 1) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "." }));
    }
    await flushUi();

    const movedBeat = song1.session!.getState().beats.get(entityId("beat", "b-s14-02"));
    expect(movedBeat).toBeDefined();
    expect(Math.round(usToSec(movedBeat!.atUs) * 44_100) - baseFrame).toBe(100);

    engineSpy.overrideHeardAt = () => undefined;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: " " }));
    await flushUi();
    const beatsBeforeTap = song1.session!.getState().beats.size;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "b" }));
    await flushUi();
    expect(song1.session!.getState().beats.size).toBe(beatsBeforeTap);
  });

  it("tags TempoStage spectrogram worker requests with requestId and re-crops past 10:00 on > 10 min songs", async () => {
    const RealTempoStage = (
      await vi.importActual<{ default: ReturnType<typeof defineComponent> }>("./TempoStage.vue")
    ).default;

    const postedMessages: Array<{
      requestId?: number;
      startMs: number;
      endMs: number;
      frameHop?: number;
    }> = [];
    const workerSpy = { onMessage: null as ((ev: MessageEvent) => void) | null };
    class MockSpecWorker {
      set onmessage(fn: ((ev: MessageEvent) => void) | null) {
        workerSpy.onMessage = fn;
      }
      get onmessage() {
        return workerSpy.onMessage;
      }
      postMessage(msg: { requestId?: number; startMs: number; endMs: number; frameHop?: number }) {
        postedMessages.push({
          ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
          startMs: msg.startMs,
          endMs: msg.endMs,
          ...(msg.frameHop !== undefined ? { frameHop: msg.frameHop } : {}),
        });
      }
      terminate() {}
    }
    vi.stubGlobal("Worker", MockSpecWorker);

    const makeStubBuffer = (seconds: number, sr = 1000): AudioBuffer =>
      ({
        numberOfChannels: 1,
        sampleRate: sr,
        length: seconds * sr,
        duration: seconds,
        getChannelData: () => new Float32Array(seconds * sr),
      }) as unknown as AudioBuffer;

    const bufA = makeStubBuffer(720);
    const bufB = makeStubBuffer(120);

    const stageHost = document.createElement("div");
    document.body.appendChild(stageHost);

    const { ref: vueRef } = await import("vue");
    const rBuf = vueRef<AudioBuffer>(bufA);
    const rBounds = vueRef({ startMs: 0, endMs: 720_000 });
    const rView = vueRef({ startMs: 0, msPerPx: 10 });

    const stageApp = createApp({
      setup() {
        return () =>
          h(RealTempoStage, {
            buffer: rBuf.value,
            bounds: rBounds.value,
            view: rView.value,
            visualMode: "spec",
            segments: [],
            spans: [],
            beats: [],
            unbeats: [],
            sounds: [],
            gridFit: [],
            selection: { kind: "none" },
            activeRange: null,
            snapCandidates: [],
            offerPreview: null,
            abComparing: false,
            playheadMs: 0,
            loopRegion: { startMs: 0, endMs: 0 },
            looping: false,
          });
      },
    });

    try {
      stageApp.mount(stageHost);
      await flushUi();

      expect(postedMessages).toHaveLength(1);
      expect(postedMessages[0]).toEqual({ requestId: 1, startMs: 0, endMs: 600_000 });

      workerSpy.onMessage?.({
        data: {
          requestId: 1,
          sampleRate: 1000,
          firstFrame: 0,
          frameCount: 10,
          bins: 513,
          db: new Float32Array(10 * 513),
        },
      } as MessageEvent);
      await flushUi();

      rView.value = { startMs: 650_000, msPerPx: 10 };
      await flushUi();
      expect(postedMessages).toHaveLength(2);
      expect(postedMessages[1]?.endMs).toBe(720_000);

      rBuf.value = bufB;
      rBounds.value = { startMs: 0, endMs: 120_000 };
      rView.value = { startMs: 0, msPerPx: 10 };
      await flushUi();
      expect(postedMessages).toHaveLength(3);
    } finally {
      stageApp.unmount();
      stageHost.remove();
    }
  });

  it("runs Flam check (G) at 0.25x over +-750 ms with clicks and enforces <= 128 MiB / <= 12-slice AuditionSliceCache bounds", async () => {
    expect(
      computeAuditionWindow({
        durationSec: 3600,
        playheadSec: 100.0,
        activeRange: null,
        looping: false,
        loopStartSec: 0,
        loopEndSec: 0,
      }),
    ).toEqual({ t0: 75, t1: 135 });

    const byteCache = new AuditionSliceCache();
    expect(byteCache.maxBytes).toBe(MAX_AUDITION_SLICE_CACHE_BYTES);
    expect(byteCache.maxEntries).toBe(MAX_AUDITION_SLICE_CACHE_ENTRIES);
    const sliceBytes48kStereo = 60 * 48_000 * 2 * 4;
    for (let i = 0; i < 6; i += 1) {
      if (i === 5) expect(byteCache.get("key_0")).toBeDefined();
      byteCache.set(`key_${i}`, {
        startFrame: i * 1000,
        channels: [],
        sampleRate: 48_000,
        byteLength: sliceBytes48kStereo,
      });
    }
    expect(byteCache.size).toBe(5);
    expect(byteCache.totalBytes).toBeLessThanOrEqual(MAX_AUDITION_SLICE_CACHE_BYTES);
    expect(byteCache.has("key_0")).toBe(true);
    expect(byteCache.has("key_1")).toBe(false);

    await mountWorkspace();

    stageHook.emit?.("select", { kind: "beat", id: "b-s14-03" });
    await flushUi();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "g" }));
    await flushUi();

    expect(engineSpy.playing).toBe(true);
    expect(engineSpy.lastPlayOptions?.rate).toBe(0.25);
    expect(engineSpy.lastPlayOptions?.loop).toEqual({ startMs: 2250, endMs: 3750 });

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "g" }));
    await flushUi();
    expect(engineSpy.playing).toBe(false);
  });

  it("enforces Universal Audition Principles (rate 0.5x -> 0.25x live update + synchronized playheadMotion) and zero-flicker optimistic [start, end] refit ignoring stale responses", async () => {
    await mountWorkspace();
    const song1 = requireSong("01-campanella-a1b2c3d4");

    // Set global playback rate to 0.5x BEFORE guessing a sound
    const rateHalfBtn = Array.from(container.querySelectorAll(".tempo-rate-segmented button")).find(
      (b) => b.textContent?.trim() === "0.5×",
    ) as HTMLButtonElement;
    rateHalfBtn.click();
    await flushUi();

    stageHook.emit?.("guess-sound", 2.0);
    await flushUi();

    // Audition starts immediately at 0.5x with live playheadMotion speed === 0.5!
    expect(engineSpy.sourcePlaybackRates.at(-1)).toBe(0.5);
    const motionAtHalf = (stageHook.props.playheadMotion ?? stageHook.props["playhead-motion"]) as
      | { speed: number; holdMs: number; firstEndMs: number }
      | undefined;
    expect(motionAtHalf).toBeDefined();
    expect(motionAtHalf?.speed).toBe(0.5);

    // Dynamically change rate to 0.25x MID-AUDITION -> updates activeSource.playbackRate.value & re-anchors playheadMotion!
    const rateQuarterBtn = Array.from(
      container.querySelectorAll(".tempo-rate-segmented button"),
    ).find((b) => b.textContent?.trim() === "0.25×") as HTMLButtonElement;
    rateQuarterBtn.click();
    await flushUi();

    expect(engineSpy.lastActiveSource?.playbackRate.value).toBe(0.25);
    const motionAtQuarter = (stageHook.props.playheadMotion ??
      stageHook.props["playhead-motion"]) as { speed: number } | undefined;
    expect(motionAtQuarter?.speed).toBe(0.25);

    // Inline semantic snap chips appear for candidate_start; clicking one snaps immediately!
    const snapChip = container.querySelector(".tempo-snap-chip-stub") as HTMLButtonElement | null;
    expect(snapChip).not.toBeNull();
    snapChip?.click();
    await flushUi();
    expect(song1.snapBarCalls.at(-1)?.kind).toBe("candidate_start");

    // Out-of-order refit responses: drag #1 resolves AFTER drag #2 -> zero snap-back flicker!
    const baseFetch = globalThis.fetch;
    const deferredRefits: Array<() => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === "string" ? input : input.toString();
        if (rawUrl.includes("/sounds/refit")) {
          await new Promise<void>((resolve) => {
            deferredRefits.push(resolve);
          });
        }
        return await baseFetch(input, init);
      }),
    );

    // Drag #1 (to [1.91s, 2.20s])
    stageHook.emit?.("refit-candidate-span", 1_910_000, 2_200_000, "start");
    await nextTick();
    expect(
      (
        (stageHook.props.activeSoundPreview ?? stageHook.props["active-sound-preview"]) as {
          startUs: number;
        }
      ).startUs,
    ).toBe(1_910_000);

    // Drag #2 immediately after (to [1.85s, 2.28s]) BEFORE drag #1 resolves!
    stageHook.emit?.("refit-candidate-span", 1_850_000, 2_280_000, "end");
    await nextTick();
    expect(
      (stageHook.props.activeSoundPreview ?? stageHook.props["active-sound-preview"]) as {
        startUs: number;
        endUs: number;
      },
    ).toMatchObject({ startUs: 1_850_000, endUs: 2_280_000 });

    // Resolve drag #2 FIRST, then stale drag #1 SECOND -> state stays at [1.85s, 2.28s]!
    expect(deferredRefits.length).toBe(2);
    deferredRefits[1]?.();
    await flushUi();
    deferredRefits[0]?.();
    await flushUi();

    const finalPreview = (stageHook.props.activeSoundPreview ??
      stageHook.props["active-sound-preview"]) as { startUs: number; endUs: number };
    expect(finalPreview.startUs).toBe(1_850_000);
    expect(finalPreview.endUs).toBe(2_280_000);
  });

  it("renders TempoStage Sound spans with zero internal anchor dashed-line clutter and shows <= 4 semantic snap chips on focused Sound/Candidate bars", async () => {
    const RealTempoStage = (
      await vi.importActual<{ default: ReturnType<typeof defineComponent> }>("./TempoStage.vue")
    ).default;

    let dashedCalls = 0;
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => {
      return {
        canvas: { width: 800, height: 320 },
        save() {},
        restore() {},
        scale() {},
        clearRect() {},
        fillRect() {},
        strokeRect() {},
        beginPath() {},
        closePath() {},
        moveTo() {},
        lineTo() {},
        arc() {},
        quadraticCurveTo() {},
        fill() {},
        stroke() {},
        clip() {},
        rect() {},
        setLineDash(segments: number[]) {
          if (segments.length > 0) dashedCalls += 1;
        },
        fillText() {},
        measureText: (t: string) => ({ width: t.length * 6 }),
        createLinearGradient: () => ({ addColorStop() {} }),
        putImageData() {},
        createImageData: (w: number, h: number) => ({
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
        }),
      } as unknown as RenderingContext;
    }) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    class SilentSpecWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      postMessage() {}
      terminate() {}
    }
    vi.stubGlobal("Worker", SilentSpecWorker);

    const stubBuf = {
      numberOfChannels: 1,
      sampleRate: 44_100,
      length: 44_100 * 4,
      duration: 4,
      getChannelData: () => new Float32Array(44_100 * 4),
    } as unknown as AudioBuffer;

    const stageHost = document.createElement("div");
    document.body.appendChild(stageHost);
    const { ref: vueRef } = await import("vue");
    const rSnaps = vueRef<LandmarkSnapOption[]>([]);
    const emittedSnaps: LandmarkSnapOption[] = [];

    const stageApp = createApp({
      setup() {
        return () =>
          h(RealTempoStage, {
            buffer: stubBuf,
            bounds: { startMs: 0, endMs: 4000 },
            view: { startMs: 0, msPerPx: 5 },
            visualMode: "wave",
            segments: [],
            spans: [],
            beats: [],
            unbeats: [],
            sounds: [],
            gridFit: [],
            selection: { kind: "none" },
            activeSoundPreview: {
              groupId: "sgg_test",
              label: "Sustained Chord (A3+C#4+E4)",
              startUs: 1_000_000,
              endUs: 2_000_000,
              activeBar: "start",
              anchors: [
                { role: "transient_attack", atUs: 1_000_000, timeSec: 1.0, confidence: 0.95 },
                { role: "p_center", atUs: 1_120_000, timeSec: 1.12, confidence: 0.88 },
                { role: "harmonic_change", atUs: 1_340_000, timeSec: 1.34, confidence: 0.85 },
                { role: "harmonic_change", atUs: 1_580_000, timeSec: 1.58, confidence: 0.82 },
                { role: "release", atUs: 1_990_000, timeSec: 1.99, confidence: 0.9 },
              ],
            },
            activeRange: null,
            snapCandidates: rSnaps.value,
            offerPreview: null,
            abComparing: false,
            playheadMs: 1000,
            loopRegion: { startMs: 0, endMs: 0 },
            looping: false,
            onApplySnap: (cand: LandmarkSnapOption) => emittedSnaps.push(cand),
          });
      },
    });

    try {
      stageApp.mount(stageHost);
      await flushUi();

      // Zero dashed lines despite 5 internal anchors on activeSoundPreview!
      expect(dashedCalls).toBe(0);
      expect(stageHost.querySelector(".tempo-snap-strip")).toBeNull();

      // Provide 3 semantic snap options -> inline floating snap strip renders with <- / -> chips!
      rSnaps.value = [
        {
          id: "s1",
          role: "transient_attack",
          atUs: 984_000,
          targetSec: 0.984,
          deltaMs: -16,
          confidence: 0.91,
          label: "Prev attack",
        },
        {
          id: "s2",
          role: "transient_attack",
          atUs: 1_004_000,
          targetSec: 1.004,
          deltaMs: 4,
          confidence: 0.95,
          label: "Attack transient",
        },
        {
          id: "s3",
          role: "harmonic_change",
          atUs: 1_022_000,
          targetSec: 1.022,
          deltaMs: 22,
          confidence: 0.88,
          label: "Chord entry",
        },
      ];
      await flushUi();

      const chips = stageHost.querySelectorAll(".tempo-snap-chip");
      expect(chips.length).toBe(3);
      expect(chips[0]?.textContent).toContain("←");
      expect(chips[0]?.textContent).toContain("Prev attack");
      expect(chips[1]?.textContent).toContain("→");
      expect(chips[1]?.textContent).toContain("Attack transient");

      (chips[1] as HTMLButtonElement).click();
      await flushUi();
      expect(emittedSnaps).toHaveLength(1);
      expect(emittedSnaps[0]?.atUs).toBe(1_004_000);
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
      stageApp.unmount();
      stageHost.remove();
    }
  });
});
