# Tempo Interface Architecture

`/tempo` is the standalone interactive tempo-mapping and sound-layer workspace in
Beatmap Lens Inspector (`apps/inspector/src/tempo/`). It follows the dark audio
workstation conventions in [`apps/inspector/DESIGN.md`](../../apps/inspector/DESIGN.md)
v2.0.

## Standing Product and Visual Principles

1. **100% user-useful surface:** Every label, badge, and row carries musical,
   acoustic, or timing meaning. Internal entity IDs, offer IDs, group IDs,
   candidate IDs (`cand_...`), kernel references (`sound:e1`), semantic keys, and
   hashes never appear on screen.
2. **Zero development or mock chrome:** No internal provider badges, mock notices,
   or model caveats render in the workspace.
3. **Zero vanity count panels:** The right pane contains only actionable sound
   layer guesses, timing suggestions, and contextual selection controls—never
   static track metadata, capability flags, or raw entity counters.
4. **Standalone route:** Visiting `/tempo` mounts `TempoWorkspace.vue` inside
   `WorkspaceFrame` without `mode`, omitting the `Inspect`, `Annotate`, `Review`,
   `Compare`, and `Timing` mode switch tabs.

## Layout Contract

| Region | Sizing | Responsibility |
| --- | --- | --- |
| **Top toolbar** (`.frame-toolbar`) | `40 px` | `Tempo` title, `Import`, `Corpus…`, `Folder…`, `Export`; `Edit` / `Audition` switch; transport (`Play`/`Stop`, `Loop`, `Clicks`, `Rate`, `Follow`, `Undo`/`Redo`); contained `.time-counter`; status dot |
| **Left pane** (`tempo-left`) | `248 px` (`184–420 px`) | Vertically split collapsible `Songs` and `Inbox` lists plus searchable multi-corpus import popover (`hard-songs`, `dataset/0`, `dataset/std-taiko`) |
| **Stage view bar** (`.stage-toolbar`) | `≥ 32 px`, `flex-wrap: wrap` | Shrinking song title (`flex: 1 1 0; min-width: 96px`) plus sub-mode tools (`Beat`, `Unbeat`, `Guess`, `Snap`, `Split at cursor`, `Keep`, `Free`, `Recompute` or `Audition` filters + `Cache` toggle) with zero horizontal overflow across `1440 px`, `1240 px`, and `1100 px` |
| **Sound Guess bar** (`.tempo-sound-guess-bar`) | Compact strip (when active) | Instant version chips (`1`–`K`), `Solo` / `Residual` / `Mix` audition switch, `Replay`, `Peel / Not This`, `Split Layers`, `Accept`, and `Dismiss` |
| **Segment strip** (`TempoSegmentStrip`) | `30 px` | Whole-song `[0, duration)` `Segment` partition, `Keep`/`Free`/`Break` shading, `Inbox` priority pips, selectable/draggable boundary handles, and viewport lens |
| **Detail stage** (`TempoStage`) | Flexible well (`#101820`) | Time ruler, worker STFT spectrogram, multi-scale stereo waveform, `Pulse` lane (`Beat` + `×` `Unbeat` cues), interactive `Sounds` lane (`[start, end]` span bars, `chord_split` voice sub-bars, draggable `ew-resize` start/end handles), and inline `Snap-to-Sound` candidates |
| **Right pane** (`tempo-right`) | `308 px` (`256–480 px`) | `Sound Layer Guess` inspector (when active), `Suggestions` (when `valid` or `stale` timing offers exist), and contextual `Selection` / `Fine-Tune` |
| **Status bar** (`.frame-status`) | `24 px` | Passive non-per-frame facts: `Zoom`, `Rate`, `Loop`, `Kept`, and `.status-optional` workspace folder |

During playback, `.time-counter` (`contain: layout paint`, tabular `Azeret Mono
Variable`) and `PlayheadLayer` compositor transforms are the only elements that
update continuously; nothing triggers layout reflows.

## Visual Grammar

- **Segments, Spans, and Ranges:** Kept intervals carry a subtle emerald wash and
  top edge; `Free` regimes and spans carry a diagonal hatch; `Break` segments dim
  the backdrop; transient `Range` selections highlight `[t0, t1)` with `1 px`
  `--signal` edges.
- **Pulse lane:** `clamp` and `observe` user beats render as crisp white
  hairlines and triangles (with clamp lock indicator when clamped); `draft`/`offer`
  beats use a quieter secondary blue; candidate beats during `Alt` A/B hold glow
  emerald and drive `StageAudioEngine` clicks. Standalone `Unbeat` cues sit along
  the `Pulse` baseline as muted `×` ticks.
- **Interactive `Sounds` lane:** Renders accepted `[startUs, endUs]` sound spans
  and active sound-guess previews with distinct `start bar` and `end bar` handles
  (`ew-resize` drag to refit `[start, end]`), `chord_split` per-voice stacked
  sub-bars, and `gridFit` alignment markers (`on_grid`, `subdivision`,
  `unexplained`).
- **Inline `Snap-to-Sound` & Unified `Snap`:** Selecting or placing a beat opens
  a clamped toolbar of up to 4 nearby acoustic landmarks (`Attack` / `Swell` /
  `Harmony` / `Release`, signed `deltaMs`), while pressing `S` snaps whichever
  bar is active (`sound_start`, `sound_end`, `candidate_start`, `candidate_end`,
  `boundary`, or `beat`).

## Keyboard and Pointer Shortcuts

| Input | Action |
| --- | --- |
| `Space` / `L` / `C` / `F` | Play or stop / toggle loop / toggle audible beat clicks / toggle playhead follow |
| `B` / `Enter` | Place `Beat` (`observe` cue) / confirm & toggle `clamp` on selected `Beat` (or accept active Sound guess) |
| `U` | Convert nearby `Beat` to `Unbeat` (`beatToUnbeat`) or place standalone `Unbeat` (`placeUnbeat`) with zoom-scaled capture radius |
| `N` or click `Sounds` lane | Guess dominant sound layer at cursor/click (`guess_sounds`) with instant `Solo` audition |
| `S` | **Unified Snap Key:** snap active Sound `start`/`end` bar, candidate `start`/`end` bar, selected `Boundary`, or selected `Beat` to nearest acoustic landmark |
| `⇧S` / `M` | Split active `Segment` at cursor / merge selected `Segment` with neighbor |
| `V` / `R` | Toggle `Keep` / `Free` on active `Range` or selected `Segment` |
| `Shift+drag` or `[` / `]` | Select transient `Range` `[t0, t1)` (with `40 px` quadratic horizontal edge auto-scroll on drag) |
| `1`–`9` | Switch Sound Guess version `1..K` (with auto-play) or snap selected `Beat` to `SnapCandidate` 1–4 |
| `←` / `→`, `⇧←` / `⇧→`, `,` / `.` | Nudge selection or focused Sound `start`/`end` bar (`±1 ms`, `±5 ms`, or `±1 sample`) |
| `Delete` / `Backspace` | Delete selected beat, unbeat cue, sound, boundary, or beats inside active `Range` |
| `J` / `⇧J` | Focus and loop next / previous ranked `Inbox` span |
| `⌘K` (`Ctrl+K`) | Run `progression` recompute on active `Range` or whole song |
| `Alt` (hold) / `\` / `Tab` / `⇧Tab` | Momentary A/B offer preview (`hold-offers`) / cycle options / accept / dismiss |
| `G` / `X` | Toggle `±750 ms` `0.25×` flam check / loop `±500 ms` around selection |
| `Ctrl+wheel`, `+` / `-` / `0` / `Z` | Zoom at pointer, zoom in/out/fit, or toggle `0.5 ms/devicePx` fine zoom |
| `Option+click` / middle-click | Locate playhead (restarts playback once with pre-roll while playing) |
| `⌘Z` / `⇧⌘Z` | Undo / redo kernel journal transactions |
