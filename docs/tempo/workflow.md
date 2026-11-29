# Tempo Time Model, Interactive Sound Peeling, and Unified Snap Workflow

`/tempo` organizes time into three explicit tiers, pairs interactive sound-layer
peeling with `[start, end]` localization, and treats human edits as immediate
state updates plus constraints for recompute.

## Three-Tier Time Model

1. **`Segment` (macro partition):** A contiguous, non-overlapping partition
   covering `[0, durationUs)` induced by interior `Boundary` entities:
   - Each `Segment` carries a `regime` (`auto`, `free`, or `break`) and an
     optional `approval` (`Keep` lock).
   - Select a segment on the Whole-Song `Segment` Strip and press `V` to `Keep`,
     drag or click interior boundaries, split at cursor (`⇧S`), or merge (`M`).
2. **`Range` (transient working selection):** An ephemeral half-open interval
   `[t0, t1)` that may cross segment boundaries:
   - Created by `Shift+drag` on the stage/ruler (with `40 px` horizontal edge
     auto-scroll) or by setting start and end cursor points with `[` and `]`.
   - Scopes local operations (`Loop`, `Keep`, `Free`, `Shift beats`,
     `Delete beats in range`, `⌘K` recompute, WAV clip export) and can be
     promoted into permanent segment boundaries (`Promote to Segment`).
3. **`Span` (policy sub-interval):** A persistent `keep` or `free` sub-interval
   inside `[0, durationUs)`, plus derived `Inbox` review spans and offer scopes.

## Interactive Sound-Source Guessing & Hierarchical Layer Peeling

1. **Click-to-Guess (`N`, `Sounds` lane click, or `Guess` pointer mode):**
   Clicking an onset or region queries `POST /api/tempo/songs/:songId/sounds/guess`,
   surfaces candidate versions `1..K` as an `OfferProposal` whose `OfferGroup`s
   share an `alternativeGroup`, and auto-plays version `1` in `Solo`.
2. **Instant `Solo` / `Residual` / `Mix` Audition:**
   `Solo`, `Residual`, and `Mix` WAV renders are pre-fetched in the background
   (`solo + residual == mix`) so musicians can verify whether a candidate
   cleanly captures the target instrument or leaves artifacts in the residual.
3. **Layer Peeling (`Peel / Not This`) & Sub-Layer Splitting (`Split Layers`):**
   - If the dominant layer is e.g. a kick drum when the user wanted a synth stab
     underneath, clicking `Peel / Not This` subtracts rejected candidates into
     the residual (`mode: "peel_residual"`, `rejectedCandidateIds`) and guesses
     the next layer (`Reset Peel` restores the unpeeled mix).
   - If a candidate blends multiple simultaneous voices (chord or layered hit),
     clicking `Split Layers` decomposes it into sub-layers (`mode: "split_sublayers"`),
     enabling per-voice audition and either `Accept All Voices`
     (`acceptOffers(group.includedOfferIds)`) or `Accept Selected` (`acceptOffers([offerId])`).
4. **Independent `[start, end]` Bar Dragging & Span-Clamped Refit:**
   Both candidate previews and accepted `Sound` spans expose independent
   `start bar` and `end bar` handles (`ew-resize`). Dragging or nudging either
   bar calls `refit_sound_span` to re-estimate mask energy strictly within the
   user's `[startUs, endUs]` bounds and updates the sound span (`session.move`).

## Unified `Snap Key` (`S`) & Core Cues

| Input | Target / Cue Behavior |
| --- | --- |
| **`S` (`Snap`)** | Snaps whichever bar is focused—`sound_start`, `sound_end`, `candidate_start`, `candidate_end`, `Boundary`, or `Beat`—to the strongest nearby acoustic landmark (`suggest_landmarks` + `session.snap`) |
| **`B` / `Enter`** | Places an `observe` `Beat` cue; pressing `Enter` on a selected `Beat` promotes/toggles `clamp` intent |
| **`U` (`Unbeat`)** | Converts a nearby `Beat` via `beatToUnbeat` or places a standalone `Unbeat` (`placeUnbeat`) using zoom-scaled `captureRadiusUs`, undoing cleanly in one `⌘Z` step |
| **`V` / `R`** | Locks `Keep` (`session.keep`) or marks `Free` (`session.free`) on the selected `Segment` or `Range` |

## Multi-Corpus Search & Mapping Loop

1. **Open Folder, Upload, or Search `Corpus…`:** Browse or search across
   `hard-songs`, `dataset/0`, and `dataset/std-taiko` via `GET /api/tempo/corpus?q=...`
   and import any track in 1 click without copying large dataset audio files.
2. **Triage `Inbox`, Peel Sound Layers, & Snap Bars:** Step through ranked
   `Inbox` spans (`J` / `⇧J`), peel and accept key sound layers, snap `Beat` /
   `Sound` / `Boundary` bars with `S`, verify subtle flams with `G` (`0.25×`
   `±750 ms`), and run `⌘K` recompute with `Alt` A/B preview.
3. **Lock and Export:** `Keep` verified segments (`V`) and export `.osu`
   `[TimingPoints]`, v2 `.jsonl` kernel journals, or filtered WAV clips.
