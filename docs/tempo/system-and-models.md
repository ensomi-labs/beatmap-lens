# Tempo System Boundaries, `ensomi` v2 Seam, and Specialist Contracts

## Four-Way Module Split in `beatmap-lens`

`beatmap-lens` enforces strict ownership and import boundaries across four
surfaces:

1. **`packages/beatmap-lens/`:** Independently published, DOM-free npm chart
   parser and projection toolkit. Zero awareness of Inspector servers or `ensomi`.
2. **`apps/inspector/src/stage-audio/`:** Protocol-free browser audio and canvas
   primitives (`StageAudioEngine`, `OutputClock`, `PlayheadLayer`, multi-scale
   waveform, worker STFT spectrogram, `TimeView`, and
   `createTimeViewEdgeAutoScroller`). Shared by `/timing` and `/tempo` without
   domain coupling.
3. **`apps/inspector/src/timing/` + `server/timing*.ts`:** Blind human beat-label
   evaluation tool (`osu` ms clock, guarded proposal reveal, self-contained
   `timing:bundle`). Completely untouched by `/tempo`.
4. **`apps/inspector/src/tempo/` + `server/tempo/`:** Interactive multi-corpus
   tempo and sound-layer workspace backed by `ensomi` v2 (`createKernelSession`).
   `src/tempo/module-boundary.test.ts` verifies that `src/tempo/` never imports
   from `../timing`, `../annotation`, or `../draft`.

## `ensomi` v2 Kernel Seam and Canonical Microsecond Clock

`ensomi` v2 is the sole authority for single-song `KernelState`, journal folding
(`foldKernelJournal`), retraction (`undo` / `redo`), structural partition laws,
3-layer offer DAG evaluation (`OfferProposal` -> `OfferGroup` -> `Offer`),
synchronous `ReadStamp` staleness tracking (`ReactiveKernelStore`), and bar snap
resolution (`resolveBarSnap`).

Inside the kernel and `.ensomi-tempo/traces/<songId>.jsonl`, every coordinate is
an integer microsecond (`Us`) bound to an `AudioBinding` (`audioHash`,
`sampleRateHz`, `sampleCount`, `durationUs`) on the **original stereo mix**.
Legacy pre-v2 `.jsonl` trace files encountered in existing `.ensomi-tempo/traces/`
folders are gracefully archived to `.legacy-v1-*.bak` on mutating open so opening
older workspaces never crashes while `GET` endpoints remain strictly zero-disk-write.

Switching `Audition` to a stem or band (`mix`, `percussive`, `harmonic`, `low`,
`mid`, `high`) hot-swaps only the listening buffer inside `StageAudioEngine`
within a bounded `≤ 128 MiB` / `≤ 12`-slice LRU cache. Sound candidate audition
(`SoundCandidateAuditionPlayer`) pre-fetches `solo`, `residual`, and `mix` WAV
slices into a bounded client cache so toggling `Solo` / `Residual` / `Mix` or
switching versions `1..K` plays instantaneously with zero lag.

## `DagScheduler` Specialist Pipeline and `SoundPrototypeEngine` Seam

Each opened song owns a `createKernelSession({ audio, journal, specialists })`
with four specialists coordinated by `DagScheduler`:

| Specialist | Role & ReadStamp Discipline | Output |
| --- | --- | --- |
| **`evidence`** | Prepares decoded audio & sound-prototype features on the warm Python daemon | `EvidenceOutput` |
| **`landmarks`** | Queries `suggest_landmarks` around target microsecond windows with zero journal writes | `SnapCandidate[]` (`transient_attack`, `p_center`, `harmonic_change`, `release`) |
| **`sounds`** | Calls `ctx.reader.soundsInRange(expandedRange)` synchronously before its first `await`, invokes `guess_sounds`, and maps versions to `OfferProposal` -> `OfferGroup` (`alternativeGroup`) -> `Offer` (`upsert_sound`) | `ProposalDraft[]` + out-of-kernel `SessionOfferMetadataRegistry` |
| **`progression`** | Evaluates beat/segment constraints over the requested range and proposes timing revisions | `ProposalDraft[]` (with optional `hold-offers` A/B staging) |

In `tempo_daemon.py`, `_load_sound_prototype_engine_cls()` dynamically checks
`ENSOMI_SOUND_PROTOTYPE_DIR` (or `apps/inspector/server/sound_prototype/__init__.py`)
and imports `from sound_prototype import SoundPrototypeEngine` when present,
falling back cleanly to pure-NumPy `FallbackSoundPrototypeEngine`
(`apps/inspector/server/tempo/sound_fallback.py`) implementing the identical
5-method contract (`prepare_track`, `suggest_landmarks`, `guess_sounds`,
`refit_sound_span`, `render_audition_wav`) where `solo + residual == mix`.
