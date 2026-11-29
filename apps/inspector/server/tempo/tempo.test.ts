import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createKernelSession, entityId, foldKernelJournal, sampleIndex, us, usToSec } from "ensomi";
import { afterEach, describe, expect, it } from "vitest";
import { resolveGitCommonRepoRoot, resolvePythonCommand } from "./daemon-client.ts";
import {
  assertTempoLocalRequest,
  type CorpusSearchResponse,
  computeAudioFingerprint,
  computeLegacySampledFingerprint,
  createSongKernelSession,
  createTempoMiddleware,
  curateSemanticSnapOptions,
  deriveLegacySongId,
  deriveSongId,
  inspectJournalContent,
  type JournalHeaderLine,
  type JournalRecordLine,
  MAX_AUDITION_CACHE_ENTRIES,
  type PersistedJournalLine,
  SongSessionHost,
  sanitizeTempoErrorMessage,
  serializeJournalNdjson,
  TEMPO_JOURNAL_FORMAT,
  TEMPO_JOURNAL_VERSION,
  TempoDaemonClient,
  type TempoSerializedState,
  type TempoServiceOptions,
  type TempoSongSummary,
  type TraceWriter,
  toAudioBinding,
} from "./index.ts";
import { startTempoServer } from "./tempo-server.ts";

const tempoServerScript = fileURLToPath(new URL("./tempo-server.ts", import.meta.url));

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

/** Synthesize a deterministic 16-bit PCM mono/stereo WAV click-and-tone track in memory. */
function buildSyntheticWav(options: {
  durationSec: number;
  clickTimesSec: readonly number[];
  sampleRate?: number;
  channels?: 1 | 2;
  toneHz?: number;
  chordHz?: readonly number[];
}): Buffer {
  const sr = options.sampleRate ?? 22050;
  const channels = options.channels ?? 1;
  const frames = Math.max(1, Math.round(options.durationSec * sr));
  const samples = new Float64Array(frames);

  if (options.toneHz) {
    for (let i = 0; i < frames; i += 1) {
      samples[i] = 0.12 * Math.sin((2 * Math.PI * options.toneHz * i) / sr);
    }
  }

  if (options.chordHz && options.chordHz.length > 0) {
    for (let i = 0; i < frames; i += 1) {
      let v = samples[i] ?? 0;
      for (const hz of options.chordHz) {
        v += (0.18 / options.chordHz.length) * Math.sin((2 * Math.PI * hz * i) / sr);
      }
      samples[i] = v;
    }
  }

  const burstFrames = Math.round(0.024 * sr);
  for (const clickSec of options.clickTimesSec) {
    const start = Math.round(clickSec * sr);
    for (let k = 0; k < burstFrames && start + k < frames; k += 1) {
      if (start + k < 0) continue;
      const env = Math.exp(-k / (0.0035 * sr));
      const osc =
        Math.sin((2 * Math.PI * 1600 * k) / sr) + 0.6 * Math.cos((2 * Math.PI * 3100 * k) / sr);
      samples[start + k] = (samples[start + k] ?? 0) + 0.42 * env * osc;
    }
  }

  const bytesPerSample = 2;
  const dataBytes = frames * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataBytes, 40);

  let offset = 44;
  for (let i = 0; i < frames; i += 1) {
    const val = Math.max(-0.95, Math.min(0.95, samples[i] ?? 0));
    const int16 = Math.round(val * 32767);
    for (let c = 0; c < channels; c += 1) {
      buf.writeInt16LE(int16, offset);
      offset += 2;
    }
  }
  return buf;
}

function decodeWavInt16Mono(wav: Buffer): Int16Array {
  expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
  const formatTag = wav.readUInt16LE(20);
  const channels = wav.readUInt16LE(22);
  let pos = 12;
  while (pos + 8 <= wav.length) {
    const chunkId = wav.subarray(pos, pos + 4).toString("ascii");
    const chunkSize = wav.readUInt32LE(pos + 4);
    if (chunkId === "data") {
      const start = pos + 8;
      if (formatTag === 3) {
        const frames = Math.floor(chunkSize / (4 * channels));
        const out = new Int16Array(frames);
        for (let i = 0; i < frames; i += 1) {
          const v = Math.max(-1, Math.min(1, wav.readFloatLE(start + i * 4 * channels)));
          out[i] = Math.round(v * 32767);
        }
        return out;
      }
      const frames = Math.floor(chunkSize / (2 * channels));
      const out = new Int16Array(frames);
      for (let i = 0; i < frames; i += 1) {
        out[i] = wav.readInt16LE(start + i * 2 * channels);
      }
      return out;
    }
    pos += 8 + chunkSize + (chunkSize % 2);
  }
  throw new Error("Missing WAV data chunk");
}

function regularClicks(startSec: number, endSec: number, stepSec: number): number[] {
  const out: number[] = [];
  for (let t = startSec; t < endSec - 1e-6; t += stepSec) {
    out.push(Number(t.toFixed(6)));
  }
  return out;
}

function buildSeededV2JournalNdjson(options: {
  songId: string;
  audioPath: string;
  audioSha256: string;
  durationSec: number;
  sampleRateHz?: number;
  beatsSec?: readonly number[];
  ready?: boolean;
}): string {
  const sr = options.sampleRateHz ?? 22050;
  const durUs = Math.round(options.durationSec * 1_000_000);
  const header: JournalHeaderLine = {
    format: TEMPO_JOURNAL_FORMAT,
    version: TEMPO_JOURNAL_VERSION,
    type: "header",
    songId: options.songId,
    audioPath: options.audioPath,
    audio: {
      audioHash: options.audioSha256,
      sampleRateHz: sr,
      sampleCount: Math.round(options.durationSec * sr),
      durationUs: durUs,
    },
  };
  const binding = toAudioBinding(header)!;
  const session = createSongKernelSession({ audio: binding });
  session.applyDraft({
    beats: (options.beatsSec ?? []).map((sec) => ({
      atUs: us(Math.round(sec * 1_000_000)),
    })),
  });
  for (const sec of options.beatsSec ?? []) {
    session.placeBeat({
      id: entityId("beat", `seed_${Math.round(sec * 1000)}`),
      atUs: us(Math.round(sec * 1_000_000)),
      intent: "observe",
    });
  }
  const journal = session.getJournal();
  session.dispose();

  let seq = 0;
  const lines: PersistedJournalLine[] = [
    header,
    ...journal.map(
      (entry): JournalRecordLine => ({
        format: TEMPO_JOURNAL_FORMAT,
        version: TEMPO_JOURNAL_VERSION,
        seq: ++seq,
        entry,
      }),
    ),
    ...(options.ready !== undefined
      ? ([
          {
            format: TEMPO_JOURNAL_FORMAT,
            version: TEMPO_JOURNAL_VERSION,
            seq: ++seq,
            meta: { ready: options.ready },
          },
        ] satisfies JournalRecordLine[])
      : []),
  ];
  return serializeJournalNdjson(lines);
}

async function createTestHarness(workspaceDir?: string, extraOptions?: TempoServiceOptions) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lens-tempo-test-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));

  const wsDir = workspaceDir ?? join(root, "workspace");
  await mkdir(wsDir, { recursive: true });

  const middleware = createTempoMiddleware({
    workspaceDir: wsDir,
    ...extraOptions,
    env: {
      ...process.env,
      TEMPO_ANALYZER_BACKEND: "dsp",
      ...extraOptions?.env,
    },
  });
  cleanups.push(() => middleware.service.close());

  const server = createServer((req, res) => {
    middleware(req, res, () => {
      res.writeHead(404);
      res.end("Not found");
    });
  });

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  cleanups.push(() => {
    server.closeAllConnections?.();
    return new Promise<void>((done) => server.close(() => done()));
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const origin = `http://127.0.0.1:${port}`;

  async function apiJson<T = Record<string, unknown>>(
    path: string,
    init?: RequestInit,
  ): Promise<T> {
    const res = await fetch(`${origin}${path}`, {
      ...init,
      headers: {
        "X-Beatmap-Lens-Local": "1",
        ...(init?.body && typeof init.body === "string"
          ? { "Content-Type": "application/json" }
          : {}),
        ...init?.headers,
      },
    });
    const payload = (await res.json()) as T & { error?: string };
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${payload.error ?? JSON.stringify(payload)}`);
    }
    return payload;
  }

  return { root, wsDir, origin, service: middleware.service, apiJson };
}

describe("Tempo v2 backend (.ensomi-tempo/, ensomi@v2 KernelSession, SoundPrototypeEngine seam, Multi-Corpus)", () => {
  it("discovers top-level audio files, ignores dotfiles, and supports external non-copying import (with titles) plus binary/multipart upload", {
    timeout: 15_000,
  }, async () => {
    const { root, wsDir, origin, apiJson } = await createTestHarness();
    await writeFile(
      join(wsDir, "02-beta.wav"),
      buildSyntheticWav({ durationSec: 4, clickTimesSec: regularClicks(0.5, 3.6, 0.5) }),
    );
    await writeFile(
      join(wsDir, "01-alpha.wav"),
      buildSyntheticWav({ durationSec: 4, clickTimesSec: regularClicks(0.4, 3.6, 0.5) }),
    );
    await writeFile(join(wsDir, ".hidden.wav"), Buffer.from("ignored"));
    await writeFile(join(wsDir, "notes.txt"), "ignored");

    const initial = await apiJson<{
      workspaceDir: string;
      activeSongId: string | null;
      songs: TempoSongSummary[];
    }>("/api/tempo/workspace");

    expect(initial.workspaceDir).toBe(await realpath(wsDir));
    expect(initial.songs.map((s) => s.fileName)).toEqual(["01-alpha.wav", "02-beta.wav"]);
    expect(initial.activeSongId).toBe(initial.songs[0]?.songId);
    expect(existsSync(join(wsDir, ".ensomi-tempo", "workspace.json"))).toBe(false);

    const extDir = join(root, "external");
    await mkdir(extDir, { recursive: true });
    const extAudio = join(extDir, "audio.wav");
    await writeFile(
      extAudio,
      buildSyntheticWav({ durationSec: 4, clickTimesSec: regularClicks(0.5, 3.5, 0.5) }),
    );

    const imported = await apiJson<{
      songs: TempoSongSummary[];
      importedSongIds: string[];
      activeSongId: string;
    }>("/api/tempo/workspace/import", {
      method: "POST",
      body: JSON.stringify({
        paths: [extAudio],
        copyIntoWorkspace: false,
        titles: { [extAudio]: "Camellia — Crystallized" },
      }),
    });
    expect(existsSync(join(wsDir, ".ensomi-tempo", "workspace.json"))).toBe(true);
    expect(existsSync(join(wsDir, "audio.wav"))).toBe(false);
    expect(imported.importedSongIds).toHaveLength(1);
    expect(imported.activeSongId).toBe(imported.importedSongIds[0]);
    const importedSummary = imported.songs.find((s) => s.songId === imported.importedSongIds[0]);
    expect(importedSummary?.title).toBe("Camellia — Crystallized");

    const uploadBytes = buildSyntheticWav({
      durationSec: 3,
      clickTimesSec: regularClicks(0.5, 2.6, 0.5),
    });
    const binUpload = await apiJson<{
      songId: string;
      song: TempoSongSummary;
      songs: TempoSongSummary[];
    }>("/api/tempo/workspace/import-upload?name=04-uploaded%20track.wav", {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: new Uint8Array(uploadBytes),
    });
    expect(binUpload.song.fileName).toBe("04-uploaded track.wav");
    expect(existsSync(join(wsDir, "04-uploaded track.wav"))).toBe(true);
    expect(binUpload.songs).toHaveLength(4);

    const form = new FormData();
    form.append(
      "files",
      new File([new Uint8Array(uploadBytes)], "05-form-upload.wav", { type: "audio/wav" }),
    );
    const formRes = await fetch(`${origin}/api/tempo/workspace/import-upload`, {
      method: "POST",
      headers: { "X-Beatmap-Lens-Local": "1" },
      body: form,
    });
    expect(formRes.ok).toBe(true);
    const formBody = (await formRes.json()) as { songs: TempoSongSummary[]; songId: string };
    expect(formBody.songs).toHaveLength(5);
    expect(existsSync(join(wsDir, "05-form-upload.wav"))).toBe(true);
  });

  it("persists crash-safe v2 .jsonl journals, heals torn crash tails, gracefully archives legacy pre-v2 .jsonl traces, and supports atomic apply_unbeat_cue undo & redo", {
    timeout: 20_000,
  }, async () => {
    const { wsDir, service, apiJson } = await createTestHarness();
    await writeFile(
      join(wsDir, "pulse.wav"),
      buildSyntheticWav({ durationSec: 8, clickTimesSec: regularClicks(0.5, 7.6, 0.5) }),
    );

    const ws = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace");
    const songId = ws.songs[0]?.songId ?? "";
    expect(songId.length).toBeGreaterThan(0);

    // Seed a legacy v0.2 `.jsonl` file first to verify graceful archive/reset without crashing!
    const tracesDir = join(wsDir, ".ensomi-tempo", "traces");
    await mkdir(tracesDir, { recursive: true });
    const tracePath = join(tracesDir, `${songId}.jsonl`);
    await writeFile(
      tracePath,
      '{"schemaVersion":"0.2","seq":0,"id":"audio_bound_0","type":"audio_bound","payload":{"songId":"legacy"}}\n',
      "utf8",
    );

    // Read-only GET must NOT crash OR mutate disk on legacy v0.2 trace!
    const getLegacy = await apiJson<{ state: TempoSerializedState }>(`/api/tempo/songs/${songId}`);
    expect(getLegacy.state.beats).toEqual([]);
    expect(await readdir(tracesDir)).toEqual([`${songId}.jsonl`]);

    // Mutating POST /open archives the legacy pre-v2 file to `.legacy-v1-*.bak` and initializes clean v2 session!
    const opened = await apiJson<{
      song: TempoSongSummary;
      state: TempoSerializedState;
      canUndo: boolean;
    }>(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });

    expect(opened.song.analyzed).toBe(true);
    expect(opened.canUndo).toBe(false);
    expect(opened.state.beats.length).toBeGreaterThan(8);
    const afterArchiveFiles = await readdir(tracesDir);
    expect(afterArchiveFiles.some((f) => f.includes(".legacy-v1-") && f.endsWith(".bak"))).toBe(
      true,
    );

    const targetBeat = opened.state.beats[2];
    expect(targetBeat).toBeDefined();
    const beatCountBefore = opened.state.beats.length;

    // Apply atomic `apply_unbeat_cue` right on `targetBeat.timeSec`: converts nearby beat to Unbeat!
    const afterUnbeat = await apiJson<{
      state: TempoSerializedState;
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "apply_unbeat_cue",
        id: "unbeat:user_1",
        timeSec: targetBeat?.timeSec ?? 1.5,
        captureRadiusSec: 0.06,
      }),
    });
    expect(afterUnbeat.state.unbeats).toHaveLength(1);
    expect(afterUnbeat.state.beats.length).toBe(beatCountBefore - 1);

    // Single-step undo restores BOTH the captured draft beat AND removes the Unbeat!
    const afterUndo = await apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/edit`,
      {
        method: "POST",
        body: JSON.stringify({ action: "undo" }),
      },
    );
    expect(afterUndo.state.unbeats).toHaveLength(0);
    expect(afterUndo.state.beats.length).toBe(beatCountBefore);

    // Redo re-applies the unbeat cue cleanly!
    const afterRedo = await apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/edit`,
      {
        method: "POST",
        body: JSON.stringify({ action: "redo" }),
      },
    );
    expect(afterRedo.state.unbeats).toHaveLength(1);
    expect(afterRedo.state.beats.length).toBe(beatCountBefore - 1);

    // Fire 6 concurrent edits to verify serialized mutex `.jsonl` persistence without interleaving.
    await Promise.all(
      [0, 1, 2, 3, 4, 5].map((idx) =>
        apiJson(`/api/tempo/songs/${songId}/edit`, {
          method: "POST",
          body: JSON.stringify({
            op: "upsert_sound",
            sound: {
              id: `sound:user_sound_${idx}`,
              timeSec: 0.25 + idx * 0.2,
              strength: 0.8,
              family: "percussion",
              role: "transient_attack",
              source: "user",
            },
          }),
        }),
      ),
    );

    const preCloseRaw = await readFile(tracePath, "utf8");
    expect(preCloseRaw.endsWith("\n")).toBe(true);
    const inspectedBefore = inspectJournalContent(preCloseRaw, false);
    expect(inspectedBefore.legacyIncompatible).toBe(false);
    expect(inspectedBefore.header?.version).toBe(2);
    const expectedLastSeq = inspectedBefore.lastSeq;
    const expectedSoundCount = foldKernelJournal(
      toAudioBinding(inspectedBefore.header)!,
      inspectedBefore.entries,
    ).sounds.size;

    // Simulate a torn unterminated crash line at the tail of `.jsonl`, then reopen in a fresh service!
    await service.close();
    await appendFile(tracePath, '{"format":"ensomi-tempo-journal","version":2,"seq":999,"entry":');

    const second = await createTestHarness(wsDir);
    const reopened = await second.apiJson<{
      state: TempoSerializedState;
    }>(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });

    expect(reopened.state.lastSeq).toBe(expectedLastSeq);
    expect(reopened.state.unbeats).toHaveLength(1);
    expect(reopened.state.sounds.length).toBe(expectedSoundCount);
  });

  it("maintains 3-layer isolation (snaps writes zero .jsonl lines and never aborts recompute), Segment split/move/merge/keep, Range 206 audio, and exports", {
    timeout: 20_000,
  }, async () => {
    const { wsDir, origin, apiJson } = await createTestHarness();
    await writeFile(
      join(wsDir, "structure.wav"),
      buildSyntheticWav({
        durationSec: 10,
        clickTimesSec: regularClicks(0.5, 9.6, 0.5),
        channels: 2,
        toneHz: 330,
      }),
    );

    const ws = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace");
    const songId = ws.songs[0]?.songId ?? "";
    const opened = await apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );

    const firstSeg = opened.state.segments[0];
    expect(firstSeg).toBeDefined();

    // Segment split -> move boundary -> keep -> merge roundtrip using v2 boundary/segment aliases.
    const splitRes = await apiJson<{
      state: TempoSerializedState;
      songSummary: TempoSongSummary;
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        ops: [
          {
            op: "split_segment",
            segmentId: firstSeg?.id ?? "segment:0",
            newSegmentId: "segment:user_right",
            timeSec: 4.0,
          },
          {
            op: "move_segment_boundary",
            leftSegmentId: firstSeg?.id ?? "segment:0",
            rightSegmentId: "segment:user_right",
            timeSec: 4.5,
          },
          {
            op: "set_segment_keep",
            segmentId: firstSeg?.id ?? "segment:0",
            kept: true,
          },
        ],
      }),
    });
    expect(splitRes.songSummary.keptSegmentCount).toBe(1);
    expect(splitRes.state.segments[0]?.t1).toBeCloseTo(4.5, 4);
    expect(splitRes.state.segments[0]?.kept).toBe(true);
    const splitLeftId = splitRes.state.segments[0]?.id ?? "";
    const splitRightId = splitRes.state.segments[1]?.id ?? "";

    // Shift unlocked beats in [4.5, 10) slightly off-grid so progression recompute proposes an offer.
    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "shift_beats",
        range: { t0: 4.6, t1: 9.8 },
        deltaSec: 0.055,
        source: "draft",
      }),
    });

    const tracePath = join(wsDir, ".ensomi-tempo", "traces", `${songId}.jsonl`);
    const traceBeforeSnaps = await readFile(tracePath, "utf8");

    const snapOnly = await apiJson<{
      status: string;
      candidates: Array<{ role: string; deltaMs: number; label: string }>;
    }>(`/api/tempo/songs/${songId}/snaps`, {
      method: "POST",
      body: JSON.stringify({ timeSec: 1.01, windowSec: 0.12 }),
    });
    expect(snapOnly.status).toBe("ok");
    expect(snapOnly.candidates.length).toBeGreaterThanOrEqual(1);
    const traceAfterSnaps = await readFile(tracePath, "utf8");
    expect(traceAfterSnaps).toBe(traceBeforeSnaps);

    // Enable hold-offers (`Alt`-audition hold), then fire recompute AND concurrent snaps simultaneously!
    await apiJson(`/api/tempo/songs/${songId}/hold-offers`, {
      method: "POST",
      body: JSON.stringify({ hold: true }),
    });

    const [recompHeld, concurrentSnap] = await Promise.all([
      apiJson<{
        status: string;
        offers: Array<{ id: string; status: string }>;
        holdingOffers: boolean;
      }>(`/api/tempo/songs/${songId}/recompute`, {
        method: "POST",
        body: JSON.stringify({ scope: { t0: 4.5, t1: 10.0 }, reason: "Realign second section" }),
      }),
      apiJson<{ status: string; candidates: unknown[] }>(`/api/tempo/songs/${songId}/snaps`, {
        method: "POST",
        body: JSON.stringify({ timeSec: 5.01, windowSec: 0.12 }),
      }),
    ]);

    expect(concurrentSnap.status).toBe("ok");
    expect(recompHeld.status).toBe("held");
    expect(recompHeld.holdingOffers).toBe(true);
    expect(recompHeld.offers.length).toBeGreaterThanOrEqual(1);

    const released = await apiJson<{
      flushed: boolean;
      offers: Array<{ id: string }>;
    }>(`/api/tempo/songs/${songId}/hold-offers`, {
      method: "POST",
      body: JSON.stringify({ hold: false }),
    });
    expect(released.flushed).toBe(true);
    const offerId = released.offers[0]?.id ?? "";
    expect(offerId.length).toBeGreaterThan(0);

    const accepted = await apiJson<{ ok: boolean }>(
      `/api/tempo/songs/${songId}/offers/${encodeURIComponent(offerId)}/accept`,
      { method: "POST", body: "{}" },
    );
    expect(accepted.ok).toBe(true);

    // Merge the two segments back and verify contiguity.
    const merged = await apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/edit`,
      {
        method: "POST",
        body: JSON.stringify({
          op: "merge_segments",
          leftSegmentId: splitLeftId,
          rightSegmentId: splitRightId,
        }),
      },
    );
    expect(merged.state.segments[0]?.t0).toBe(0);

    // HTTP Range 206 Partial Content check on `/audio` + stereo `audition` WAV check.
    const rangeRes = await fetch(`${origin}/api/tempo/songs/${songId}/audio`, {
      headers: { Range: "bytes=0-63" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(rangeRes.headers.get("content-range")).toMatch(/^bytes 0-63\/\d+$/);
    expect((await rangeRes.arrayBuffer()).byteLength).toBe(64);

    const auditionRes = await fetch(
      `${origin}/api/tempo/songs/${songId}/audition?t0=1.0&t1=2.5&filter=percussive`,
    );
    expect(auditionRes.status).toBe(200);
    expect(auditionRes.headers.get("content-type")).toBe("audio/wav");
    const wavBytes = Buffer.from(await auditionRes.arrayBuffer());
    expect(wavBytes.subarray(0, 4).toString("ascii")).toBe("RIFF");

    // Export `.osu` `[TimingPoints]`, `.jsonl`, and WAV `clip`.
    const osuExp = await apiJson<{ format: string; content: string }>(
      `/api/tempo/songs/${songId}/export`,
      { method: "POST", body: JSON.stringify({ format: "osu" }) },
    );
    expect(osuExp.content).toContain("[TimingPoints]");

    const jsonlExp = await apiJson<{ format: string; content: string; eventCount: number }>(
      `/api/tempo/songs/${songId}/export`,
      { method: "POST", body: JSON.stringify({ format: "jsonl" }) },
    );
    expect(jsonlExp.eventCount).toBeGreaterThan(2);
    expect(inspectJournalContent(jsonlExp.content, false).records).toHaveLength(
      jsonlExp.eventCount,
    );

    const clipExp = await apiJson<{ format: string; clipPath: string; downloadUrl: string }>(
      `/api/tempo/songs/${songId}/export`,
      {
        method: "POST",
        body: JSON.stringify({ format: "clip", t0: 0.5, t1: 2.0, filter: "harmonic" }),
      },
    );
    expect(existsSync(clipExp.clipPath)).toBe(true);
    const clipDownload = await fetch(`${origin}${clipExp.downloadUrl}`);
    expect(clipDownload.status).toBe(200);
    await clipDownload.arrayBuffer();

    const readyRes = await apiJson<{ songSummary: TempoSongSummary }>(
      `/api/tempo/songs/${songId}/edit`,
      {
        method: "POST",
        body: JSON.stringify({ action: "ready", ready: true }),
      },
    );
    expect(readyRes.songSummary.ready).toBe(true);
  });

  it("indexes multi-corpus folders (hard-songs + osu! beatmapset directories) with zero disk writes and supports 1-click non-copying import", {
    timeout: 15_000,
  }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lens-tempo-corpus-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const hardDir = join(root, "hard-songs");
    const osu0Dir = join(root, "dataset-0");
    const taikoDir = join(root, "dataset-taiko");
    const setA = join(osu0Dir, "10001 Camellia - Ghost");
    const setB = join(taikoDir, "20002 Laur - Sound Chimera");
    await mkdir(hardDir, { recursive: true });
    await mkdir(setA, { recursive: true });
    await mkdir(setB, { recursive: true });

    const sampleWav = buildSyntheticWav({ durationSec: 3, clickTimesSec: [0.5, 1.5, 2.5] });
    await writeFile(join(hardDir, "01 - Lime - Campanella.wav"), sampleWav);
    await writeFile(join(setA, "audio.wav"), sampleWav);
    await writeFile(
      join(setA, "Camellia - Ghost (MapperA) [Insane].osu"),
      [
        "osu file format v14",
        "[General]",
        "AudioFilename: audio.wav",
        "[Metadata]",
        "Title:GHOST",
        "Artist:Camellia",
        "Creator:MapperA",
      ].join("\n"),
    );
    await writeFile(join(setB, "track.wav"), sampleWav);
    await writeFile(
      join(setB, "Laur - Sound Chimera (TaikoMaster) [Oni].osu"),
      [
        "osu file format v14",
        "[General]",
        "AudioFilename: track.wav",
        "[Metadata]",
        "Title:Sound Chimera",
        "Artist:Laur",
        "Creator:TaikoMaster",
      ].join("\n"),
    );

    const { wsDir, apiJson } = await createTestHarness(join(root, "ws"), {
      corpusRoots: [
        { source: "hard-songs", sourceLabel: "Hard Songs", dir: hardDir },
        { source: "mania-4k", sourceLabel: "Mania", dir: osu0Dir },
        { source: "std-taiko", sourceLabel: "Std / Taiko", dir: taikoDir },
      ],
    });

    const allCorpus = await apiJson<CorpusSearchResponse>("/api/tempo/corpus?limit=40");
    expect(allCorpus.totalIndexed).toBe(3);
    expect(allCorpus.items.map((it) => it.displayTitle)).toEqual(
      expect.arrayContaining(["Lime — Campanella", "Camellia — Ghost", "Laur — Sound Chimera"]),
    );

    const filtered = await apiJson<CorpusSearchResponse>(
      "/api/tempo/corpus?q=taikomaster&source=std-taiko",
    );
    expect(filtered.totalMatched).toBe(1);
    expect(filtered.items[0]?.displayTitle).toBe("Laur — Sound Chimera");

    // Zero files created in corpus directories!
    expect(await readdir(setB)).toHaveLength(2);

    // 1-click non-copying import into workspace preserves human displayTitle and does NOT copy audio!
    const targetItem = filtered.items[0]!;
    const imported = await apiJson<{ songs: TempoSongSummary[]; activeSongId: string }>(
      "/api/tempo/workspace/import",
      {
        method: "POST",
        body: JSON.stringify({
          paths: [targetItem.audioPath],
          copyIntoWorkspace: false,
          titles: { [targetItem.audioPath]: targetItem.displayTitle },
        }),
      },
    );
    expect(imported.songs).toHaveLength(1);
    expect(imported.songs[0]?.title).toBe("Laur — Sound Chimera");
    expect((await readdir(wsDir)).filter((f) => f !== ".ensomi-tempo")).toEqual([]);
  });

  it("supports Sound-Source Guessing (#2): synchronous ReadStamp staleness, 3-layer OfferProposal/Group/Offer, Solo+Residual==Mix WAV audition, Peel, Split Layers (batch & single voice accept), [start,end] Refit, and Unified Snap Key (/snap-bar)", {
    timeout: 25_000,
  }, async () => {
    const { wsDir, origin, service, apiJson } = await createTestHarness();
    await writeFile(
      join(wsDir, "layered-synth.wav"),
      buildSyntheticWav({
        durationSec: 6,
        clickTimesSec: [1.0, 2.0, 3.0, 4.0, 5.0],
        chordHz: [261.63, 392.0, 587.33],
      }),
    );

    const ws = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace");
    const songId = ws.songs[0]?.songId ?? "";
    await apiJson(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });

    // 1. Click-to-guess at 2.0 s -> returns 3-layer sound proposal with versions 1..K!
    const guess1 = await apiJson<{
      proposalId: string | null;
      state: TempoSerializedState;
    }>(`/api/tempo/songs/${songId}/sounds/guess`, {
      method: "POST",
      body: JSON.stringify({ clickSec: 2.0 }),
    });
    expect(guess1.proposalId).toBeTruthy();
    const prop1 = guess1.state.soundProposal;
    expect(prop1).not.toBeNull();
    expect(prop1?.proposalId).toBe(guess1.proposalId);
    expect(prop1!.versions.length).toBeGreaterThanOrEqual(2);
    const v1 = prop1!.versions[0]!;
    expect(v1.actionable).toBe(true);

    // 2. Zero-disk-write Sound Audition WAV (`solo`, `residual`, `mix`) preserves exact phase coherence
    // (`solo == alpha * (mix - residual)` with audibility-floor gain `alpha >= 1`) and zero margin leakage!
    const [soloRes, resiRes, mixRes] = await Promise.all([
      fetch(
        `${origin}/api/tempo/songs/${songId}/sound-audition?candidateId=${encodeURIComponent(v1.auditionCandidateId)}&mode=solo`,
      ),
      fetch(
        `${origin}/api/tempo/songs/${songId}/sound-audition?candidateId=${encodeURIComponent(v1.auditionCandidateId)}&mode=residual`,
      ),
      fetch(
        `${origin}/api/tempo/songs/${songId}/sound-audition?candidateId=${encodeURIComponent(v1.auditionCandidateId)}&mode=mix`,
      ),
    ]);
    expect(soloRes.status).toBe(200);
    expect(resiRes.status).toBe(200);
    expect(mixRes.status).toBe(200);
    const sliceStartUs = Number(soloRes.headers.get("x-slice-start-us"));
    const soundStartUs = Number(soloRes.headers.get("x-sound-start-us"));
    const soundEndUs = Number(soloRes.headers.get("x-sound-end-us"));
    const audSr = Number(soloRes.headers.get("x-sample-rate-hz")) || 44_100;
    expect(soundEndUs).toBeGreaterThan(soundStartUs);
    const soloPcm = decodeWavInt16Mono(Buffer.from(await soloRes.arrayBuffer()));
    const resiPcm = decodeWavInt16Mono(Buffer.from(await resiRes.arrayBuffer()));
    const mixPcm = decodeWavInt16Mono(Buffer.from(await mixRes.arrayBuffer()));
    expect(soloPcm.length).toBe(mixPcm.length);
    expect(resiPcm.length).toBe(mixPcm.length);

    const leadFrames = Math.max(
      0,
      Math.floor(((soundStartUs - sliceStartUs) * audSr) / 1_000_000) - 8,
    );
    let maxLeadDiff = 0;
    for (let i = 0; i < leadFrames; i += 1) {
      expect(Math.abs(soloPcm[i]!)).toBeLessThanOrEqual(2);
      const d = Math.abs(soloPcm[i]! + resiPcm[i]! - mixPcm[i]!);
      if (d > maxLeadDiff) maxLeadDiff = d;
    }
    expect(maxLeadDiff).toBeLessThanOrEqual(3);

    let dotNum = 0;
    let dotDen = 0;
    for (let i = 0; i < mixPcm.length; i += 1) {
      const rawSolo = mixPcm[i]! - resiPcm[i]!;
      dotNum += soloPcm[i]! * rawSolo;
      dotDen += rawSolo * rawSolo;
    }
    const alpha = dotDen > 0 ? dotNum / dotDen : 1;
    expect(alpha).toBeGreaterThanOrEqual(0.98);
    expect(alpha).toBeLessThanOrEqual(8.1);
    let maxPhaseDiff = 0;
    for (let i = 0; i < mixPcm.length; i += 1) {
      const rawSolo = mixPcm[i]! - resiPcm[i]!;
      const diff = Math.abs(soloPcm[i]! - alpha * rawSolo);
      if (diff > maxPhaseDiff) maxPhaseDiff = diff;
    }
    expect(maxPhaseDiff).toBeLessThanOrEqual(5);

    // 3. Synchronous ReadStamp check: placing an overlapping user Sound inside guess1's window marks versions STALE!
    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "place_sound",
        id: "sound:overlap_check",
        timeSec: 2.01,
        label: "Manual hit",
      }),
    });
    const afterOverlap = await apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}`,
    );
    const staleProp = afterOverlap.state.soundProposal;
    expect(staleProp?.versions.every((ver) => ver.status === "stale" && !ver.actionable)).toBe(
      true,
    );

    // Remove temporary manual sound so we can test Peel -> Split Layers -> Refit -> Accept cleanly.
    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "undo" }),
    });

    // 4. Peel (`mode: "peel_residual"` with `rejectedCandidateIds`) subtracts dominant layer!
    const peeled = await apiJson<{
      proposalId: string | null;
      state: TempoSerializedState;
    }>(`/api/tempo/songs/${songId}/sounds/guess`, {
      method: "POST",
      body: JSON.stringify({
        clickSec: 3.0,
        mode: "peel_residual",
        rejectedCandidateIds: [v1.auditionCandidateId],
      }),
    });
    const peeledProp = peeled.state.soundProposal!;
    expect(peeledProp.rejectedCandidateIds).toContain(v1.auditionCandidateId);
    expect(peeledProp.versions.length).toBeGreaterThanOrEqual(1);

    // 5. Split Layers (`mode: "split_sublayers"`) produces `chord_split` multi-voice group; test batch accept!
    const targetForSplit = peeledProp.versions[0]!;
    const splitSub = await apiJson<{
      proposalId: string | null;
      state: TempoSerializedState;
    }>(`/api/tempo/songs/${songId}/sounds/guess`, {
      method: "POST",
      body: JSON.stringify({
        clickSec: 3.0,
        mode: "split_sublayers",
        parentCandidateId: targetForSplit.auditionCandidateId,
      }),
    });
    const splitProp = splitSub.state.soundProposal!;
    const chordGroup =
      splitProp.versions.find((ver) => ver.items.length > 1) ?? splitProp.versions[0]!;
    expect(chordGroup.canBatchAccept).toBe(true);

    // Refit candidate preview `[startUs, endUs]` before accepting!
    const refitCand = await apiJson<{
      refit: { startUs: number; endUs: number; auditionCandidateId: string; groupId?: string };
      state: TempoSerializedState;
    }>(`/api/tempo/songs/${songId}/sounds/refit`, {
      method: "POST",
      body: JSON.stringify({
        groupId: chordGroup.groupId,
        startUs: 2_960_000,
        endUs: 3_180_000,
      }),
    });
    expect(refitCand.refit.startUs).toBe(2_960_000);
    expect(refitCand.refit.endUs).toBe(3_180_000);
    const refittedGroup =
      refitCand.state.soundProposal!.versions.find(
        (ver) => ver.versionIndex === chordGroup.versionIndex,
      ) ?? refitCand.state.soundProposal!.versions[0]!;

    // Unified Snap on candidate_start bar BEFORE accepting!
    const candSnap = await apiJson<{
      snapped: boolean;
      atUs: number;
      state: TempoSerializedState;
    }>(`/api/tempo/songs/${songId}/snap-bar`, {
      method: "POST",
      body: JSON.stringify({
        kind: "candidate_start",
        groupId: refittedGroup.groupId,
        startUs: 2_985_000,
        endUs: 3_180_000,
        maxDistanceUs: 120_000,
      }),
    });
    expect(typeof candSnap.snapped).toBe("boolean");
    const activeGroupToAccept =
      candSnap.state.soundProposal!.versions.find(
        (ver) => ver.versionIndex === refittedGroup.versionIndex,
      ) ?? candSnap.state.soundProposal!.versions[0]!;

    // Batch-accept all voices in `activeGroupToAccept.includedOfferIds`!
    const soundsBeforeAccept = splitSub.state.sounds.length;
    const batchAccept = await apiJson<{ ok: boolean; state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/offers/accept`,
      {
        method: "POST",
        body: JSON.stringify({ offerIds: activeGroupToAccept.includedOfferIds }),
      },
    );
    expect(batchAccept.ok).toBe(true);
    expect(batchAccept.state.sounds.length).toBe(
      soundsBeforeAccept + activeGroupToAccept.includedOfferIds.length,
    );

    // Pick one newly accepted Sound, refit its `[startUs, endUs]` span, and test cold-daemon re-materialization!
    const acceptedSound = batchAccept.state.sounds.at(-1)!;
    const refitSound = await apiJson<{
      refit: { startUs: number; endUs: number };
      state: TempoSerializedState;
    }>(`/api/tempo/songs/${songId}/sounds/refit`, {
      method: "POST",
      body: JSON.stringify({
        soundId: acceptedSound.id,
        startUs: 2_990_000,
        endUs: 3_240_000,
      }),
    });
    const updatedSound = refitSound.state.sounds.find((s) => s.id === acceptedSound.id)!;
    expect(updatedSound.startUs).toBe(2_990_000);
    expect(updatedSound.endUs).toBe(3_240_000);

    // Unified Snap Key (`/snap-bar`) across `sound_start`, `boundary`, and `beat`!
    const snapSoundStart = await apiJson<{ snapped: boolean; state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/snap-bar`,
      {
        method: "POST",
        body: JSON.stringify({
          kind: "sound_start",
          id: acceptedSound.id,
          maxDistanceUs: 120_000,
        }),
      },
    );
    expect(snapSoundStart.snapped).toBe(true);

    const splitForSnap = await apiJson<{
      state: TempoSerializedState;
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "place_boundary",
        timeSec: 1.985,
      }),
    });
    const bndId = splitForSnap.state.boundaries.find((b) => Math.abs(b.timeSec - 1.985) < 0.01)!.id;
    const snapBoundary = await apiJson<{ snapped: boolean; atUs: number }>(
      `/api/tempo/songs/${songId}/snap-bar`,
      {
        method: "POST",
        body: JSON.stringify({ kind: "boundary", id: bndId, maxDistanceUs: 120_000 }),
      },
    );
    expect(snapBoundary.snapped).toBe(true);

    const beatForSnap = await apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/edit`,
      {
        method: "POST",
        body: JSON.stringify({
          op: "upsert_beat",
          beat: { id: "beat:snap_me", timeSec: 4.018, source: "user", intent: "observe" },
        }),
      },
    );
    expect(beatForSnap.state.beats.some((b) => b.id === "beat:snap_me")).toBe(true);
    const snapBeat = await apiJson<{ snapped: boolean; atUs: number }>(
      `/api/tempo/songs/${songId}/snap-bar`,
      {
        method: "POST",
        body: JSON.stringify({ kind: "beat", id: "beat:snap_me", maxDistanceUs: 120_000 }),
      },
    );
    expect(snapBeat.snapped).toBe(true);

    // Restart service cold and verify accepted Sound still renders Solo WAV via cold re-materialization!
    await service.close();
    const reopenedHarness = await createTestHarness(wsDir);
    await reopenedHarness.apiJson(`/api/tempo/songs/${songId}/open`, {
      method: "POST",
      body: "{}",
    });
    const coldSoundWav = await fetch(
      `${reopenedHarness.origin}/api/tempo/songs/${songId}/sound-audition?soundId=${encodeURIComponent(acceptedSound.id)}&mode=solo`,
    );
    expect(coldSoundWav.status).toBe(200);
    expect(
      Buffer.from(await coldSoundWav.arrayBuffer())
        .subarray(0, 4)
        .toString("ascii"),
    ).toBe("RIFF");
  });

  it("runs standalone tempo-server.ts under plain Node with --dir auto-redirect to /tempo", {
    timeout: 15_000,
  }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lens-tempo-cli-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const distDir = join(root, "dist");
    const wsDir = join(root, "songs");
    await mkdir(join(distDir, "assets"), { recursive: true });
    await mkdir(wsDir, { recursive: true });
    await writeFile(join(distDir, "index.html"), "<!doctype html><title>Tempo Inspector</title>");
    await writeFile(join(distDir, "assets", "index.js"), "export {};");
    await writeFile(
      join(wsDir, "track-a.wav"),
      buildSyntheticWav({ durationSec: 3, clickTimesSec: [0.5, 1.0, 1.5, 2.0, 2.5] }),
    );

    const inProc = await startTempoServer({
      dir: wsDir,
      port: 0,
      staticRoot: distDir,
      env: { ...process.env, TEMPO_ANALYZER_BACKEND: "dsp" },
    });
    cleanups.push(inProc.close);
    expect(inProc.summary).toContain("1 song");

    const child = spawn(
      process.execPath,
      [tempoServerScript, "--dir", wsDir, "--port", "0", "--static", distDir],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, TEMPO_ANALYZER_BACKEND: "dsp" },
      },
    );
    cleanups.push(async () => {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((done) => child.once("exit", () => done()));
      }
    });

    const printedUrl = await new Promise<string>((resolveUrl, reject) => {
      const rl = createInterface({ input: child.stdout });
      const errChunks: string[] = [];
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => errChunks.push(d));
      child.once("exit", (code) => {
        reject(new Error(`tempo-server exited early (${code}): ${errChunks.join("")}`));
      });
      rl.on("line", (line) => {
        const match = /^Tempo workspace:\s+(http:\/\/\S+)/.exec(line.trim());
        if (match?.[1]) {
          rl.close();
          resolveUrl(match[1]);
        }
      });
    });

    const parsed = new URL(printedUrl);
    expect(parsed.pathname).toBe("/tempo");
    expect(parsed.searchParams.get("dir")).toBe(wsDir);

    const rootRedirect = await fetch(`${parsed.origin}/`, { redirect: "manual" });
    expect(rootRedirect.status).toBe(302);
    expect(rootRedirect.headers.get("location")).toContain("/tempo?dir=");

    const htmlRes = await fetch(`${parsed.origin}/tempo`);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain("Tempo Inspector");

    const wsRes = await fetch(`${parsed.origin}/api/tempo/workspace`);
    expect(wsRes.status).toBe(200);
    const wsBody = (await wsRes.json()) as { songs: TempoSongSummary[] };
    expect(wsBody.songs).toHaveLength(1);
  });

  it("serializes SongSessionHost.flushTrace() across append failures so zero journal records are ever skipped", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lens-tempo-flush-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const tracePath = join(root, "song-flush.jsonl");

    const header: JournalHeaderLine = {
      format: TEMPO_JOURNAL_FORMAT,
      version: TEMPO_JOURNAL_VERSION,
      type: "header",
      songId: "song-flush",
      audio: {
        audioHash: "sha256:flush",
        sampleRateHz: 22050,
        sampleCount: 220500,
        durationUs: 10_000_000,
      },
    };
    const audio = toAudioBinding(header)!;
    const session = createKernelSession({ audio });
    cleanups.push(async () => session.dispose());

    let failNextAppend = false;
    const realTraceWriter = createTempoMiddleware().service.store.traceWriter;
    const faultWriter = {
      append: async (path: string, lines: Parameters<TraceWriter["append"]>[1]) => {
        if (failNextAppend) {
          failNextAppend = false;
          throw new Error("Simulated transient ENOSPC write failure");
        }
        return await realTraceWriter.append(path, lines);
      },
      readJournal: (path: string) => realTraceWriter.readJournal(path),
    } as unknown as TraceWriter;

    const host = new SongSessionHost({
      songId: "song-flush",
      tracePath,
      header,
      session,
      persistedHeader: false,
      persistedRecordCount: 0,
      traceWriter: faultWriter,
    });

    session.placeBeat({ id: entityId("beat", "b_0"), atUs: us(1_000_000), intent: "observe" });
    await host.flushTrace();

    // Edit #1 fails to append; Edit #2 succeeds and MUST persist both [seq 2, seq 3]!
    failNextAppend = true;
    session.placeBeat({ id: entityId("beat", "b_1"), atUs: us(2_000_000), intent: "observe" });
    await expect(host.flushTrace()).rejects.toThrow("Simulated transient ENOSPC write failure");

    session.placeBeat({ id: entityId("beat", "b_2"), atUs: us(3_000_000), intent: "observe" });
    await host.flushTrace();

    const loaded = await realTraceWriter.readJournal(tracePath);
    expect(loaded.records.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(Array.from(foldKernelJournal(audio, loaded.entries).beats.keys()).sort()).toEqual([
      "b_0",
      "b_1",
      "b_2",
    ]);
  });

  it("preserves chronological Redo across .jsonl reopen, clears Redo on branch edits, and projects free_pulse red lines", {
    timeout: 15_000,
  }, async () => {
    const { wsDir, service, apiJson } = await createTestHarness();
    await writeFile(
      join(wsDir, "redo-reopen.wav"),
      buildSyntheticWav({ durationSec: 6, clickTimesSec: [] }),
    );

    const ws = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace");
    const songId = ws.songs[0]?.songId ?? "";
    const opened = await apiJson<{
      state: TempoSerializedState;
      canUndo: boolean;
      canRedo: boolean;
    }>(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });
    expect(opened.canUndo).toBe(false);
    expect(opened.canRedo).toBe(false);

    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "upsert_beat",
        beat: { id: "beat:beat_a", timeSec: 1.0, source: "user" },
      }),
    });
    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "upsert_beat",
        beat: { id: "beat:beat_b", timeSec: 1.5, source: "user" },
      }),
    });

    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "undo" }),
    });
    const afterTwoUndos = await apiJson<{
      state: TempoSerializedState;
      canUndo: boolean;
      canRedo: boolean;
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "undo" }),
    });
    expect(afterTwoUndos.canUndo).toBe(false);
    expect(afterTwoUndos.canRedo).toBe(true);

    const afterFirstRedo = await apiJson<{
      state: TempoSerializedState;
      canUndo: boolean;
      canRedo: boolean;
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "redo" }),
    });
    expect(afterFirstRedo.state.beats.some((b) => b.id === "beat:beat_a")).toBe(true);
    expect(afterFirstRedo.state.beats.some((b) => b.id === "beat:beat_b")).toBe(false);
    expect(afterFirstRedo.canRedo).toBe(true);

    await service.close();
    const reopenedHarness = await createTestHarness(wsDir);
    const reopened = await reopenedHarness.apiJson<{
      state: TempoSerializedState;
      canUndo: boolean;
      canRedo: boolean;
    }>(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });
    expect(reopened.canUndo).toBe(true);
    expect(reopened.canRedo).toBe(true);

    const afterSecondRedo = await reopenedHarness.apiJson<{
      state: TempoSerializedState;
      canUndo: boolean;
      canRedo: boolean;
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "redo" }),
    });
    expect(afterSecondRedo.state.beats.some((b) => b.id === "beat:beat_a")).toBe(true);
    expect(afterSecondRedo.state.beats.some((b) => b.id === "beat:beat_b")).toBe(true);
    expect(afterSecondRedo.canRedo).toBe(false);

    await reopenedHarness.apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "undo" }),
    });
    const seg0Id = reopened.state.segments[0]?.id ?? "segment:0";
    const afterBranchEdit = await reopenedHarness.apiJson<{
      canRedo: boolean;
      redLineProjection: { redLines: Array<{ kind: string }> };
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        ops: [
          { op: "set_segment_regime", segmentId: seg0Id, regime: "auto", source: "user" },
          { op: "upsert_beat", beat: { id: "beat:c1", timeSec: 2.0, source: "user" } },
          { op: "upsert_beat", beat: { id: "beat:c2", timeSec: 2.42, source: "user" } },
          { op: "upsert_beat", beat: { id: "beat:c3", timeSec: 2.95, source: "user" } },
          { op: "set_range_free", t0: 1.8, t1: 3.2, free: true, source: "user" },
        ],
      }),
    });
    expect(afterBranchEdit.canRedo).toBe(false);
    expect(afterBranchEdit.redLineProjection.redLines.some((rl) => rl.kind === "free_pulse")).toBe(
      true,
    );

    await reopenedHarness.service.close();
    const thirdHarness = await createTestHarness(wsDir);
    const thirdOpen = await thirdHarness.apiJson<{ canRedo: boolean }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(thirdOpen.canRedo).toBe(false);
  });

  it("handles concurrent same-name imports atomically, preserves custom stateDir on upload, rotates stale traces when audio changes, and blocks symlinks & invalid songIds", {
    timeout: 20_000,
  }, async () => {
    const { root, wsDir, origin, service, apiJson } = await createTestHarness();
    const customStateDir = join(root, "custom-state");
    await mkdir(customStateDir, { recursive: true });

    await apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDir, stateDir: customStateDir }),
    });
    expect(service.store.currentStateDir).toBe(await realpath(customStateDir));

    const wavA = buildSyntheticWav({ durationSec: 3, clickTimesSec: [0.5, 1.0, 1.5, 2.0, 2.5] });
    await Promise.all(
      [0, 1, 2, 3].map(() =>
        apiJson("/api/tempo/workspace/import-upload?name=dup.wav", {
          method: "POST",
          headers: { "Content-Type": "audio/wav" },
          body: new Uint8Array(wavA),
        }),
      ),
    );

    expect(service.store.currentStateDir).toBe(await realpath(customStateDir));
    const afterConcurrent = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace");
    expect(new Set(afterConcurrent.songs.map((s) => s.fileName))).toEqual(
      new Set(["dup.wav", "dup-2.wav", "dup-3.wav", "dup-4.wav"]),
    );
    for (const s of afterConcurrent.songs) {
      expect(s.audioSizeBytes).toBe(wavA.byteLength);
      expect(s.audioSha256Sample).toMatch(/^[0-9a-f]{64}$/);
    }

    const badIdRes = await fetch(`${origin}/api/tempo/songs/${encodeURIComponent("../escape")}`, {
      headers: { "X-Beatmap-Lens-Local": "1" },
    });
    expect(badIdRes.status).toBe(400);

    const firstSong = afterConcurrent.songs.find((s) => s.fileName === "dup.wav");
    expect(firstSong).toBeDefined();
    const songId = firstSong?.songId ?? "";
    const openV1 = await apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(openV1.state.durationSec).toBeCloseTo(3, 1);

    const wavB = buildSyntheticWav({
      durationSec: 72,
      clickTimesSec: regularClicks(0.5, 12.0, 0.5),
    });
    await writeFile(join(wsDir, "dup.wav"), wavB);

    const openV2 = await apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(openV2.state.durationSec).toBeCloseTo(72, 1);
    const traceFiles = await readdir(join(customStateDir, "traces"));
    expect(
      traceFiles.some((f) => f.startsWith(`${songId}.jsonl.superseded-`) && f.endsWith(".bak")),
    ).toBe(true);

    const audRes = await fetch(
      `${origin}/api/tempo/songs/${songId}/audition?t0=10.0002&t1=70.0002&filter=mix`,
    );
    expect(audRes.status).toBe(200);
    expect(audRes.headers.get("x-audition-start-sample")).toBe(String(Math.round(10.0002 * 22050)));
    expect(audRes.headers.get("x-audition-end-sample")).toBe(String(Math.round(70.0002 * 22050)));
    expect(audRes.headers.get("x-audition-sample-rate")).toBe("22050");
    await audRes.arrayBuffer();

    expect(existsSync(join(customStateDir, ".cache"))).toBe(false);

    const secretWav = join(root, "outside-secret.wav");
    await writeFile(secretWav, wavA);
    await symlink(secretWav, join(customStateDir, "clips", "escape.wav"));
    const escapeClipRes = await fetch(`${origin}/api/tempo/songs/${songId}/clips/escape.wav`);
    expect(escapeClipRes.status).toBe(403);
  });

  it("enforces loopback + x-beatmap-lens-local: 1 on wildcard bind, sanitizes internal IDs from errors, caps Host LRU, and handles daemon EPIPE cleanly", {
    timeout: 15_000,
  }, async () => {
    const fakeRemoteReq = {
      method: "GET",
      headers: { host: "192.168.1.50:4179" },
      socket: { remoteAddress: "192.168.1.99" },
    } as unknown as IncomingMessage;
    expect(() =>
      assertTempoLocalRequest(
        fakeRemoteReq,
        new URL("http://192.168.1.50:4179/api/tempo/workspace"),
        { allowedHost: "0.0.0.0" },
        false,
      ),
    ).toThrow(/same-origin local/);

    expect(() =>
      assertTempoLocalRequest(
        fakeRemoteReq,
        new URL("http://192.168.1.50:4179/api/tempo/workspace"),
        { allowedHost: "0.0.0.0", allowRemote: true },
        false,
      ),
    ).not.toThrow();
    expect(() =>
      assertTempoLocalRequest(
        fakeRemoteReq,
        new URL("http://192.168.1.50:4179/api/tempo/workspace/open"),
        { allowedHost: "0.0.0.0", allowRemote: true },
        true,
      ),
    ).toThrow();

    const { wsDir, origin, service, apiJson } = await createTestHarness(undefined, {
      maxActiveHosts: 2,
    });
    for (const i of [1, 2, 3]) {
      await writeFile(
        join(wsDir, `song-${i}.wav`),
        buildSyntheticWav({ durationSec: 2, clickTimesSec: [0.5, 1.0, 1.5] }),
      );
    }

    const noHeaderPost = await fetch(`${origin}/api/tempo/workspace/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dir: wsDir }),
    });
    expect(noHeaderPost.status).toBe(403);

    const scrubbed = sanitizeTempoErrorMessage(
      new Error(
        'Cannot mutate "seg_0" or sound:e1 or cand_abc123 or beat b_s14_01 or span_99 or sk:deadbeef1234 or offer_g1_s2_1',
      ),
    );
    expect(scrubbed).not.toContain("seg_0");
    expect(scrubbed).not.toContain("sound:e1");
    expect(scrubbed).not.toContain("cand_abc123");
    expect(scrubbed).not.toContain("b_s14_01");
    expect(scrubbed).not.toContain("span_99");
    expect(scrubbed).not.toContain("sk:deadbeef");
    expect(scrubbed).not.toContain("offer_g1");

    const ws = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace");
    expect(ws.songs).toHaveLength(3);
    for (const s of ws.songs) {
      await apiJson(`/api/tempo/songs/${s.songId}/open`, { method: "POST", body: "{}" });
    }
    expect(service.activeHostCount).toBeLessThanOrEqual(2);

    const errHttp = await fetch(`${origin}/api/tempo/songs/${ws.songs[0]?.songId}/edit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Beatmap-Lens-Local": "1",
      },
      body: JSON.stringify({
        op: "merge_segments",
        leftSegmentId: "seg_missing_internal_1",
        rightSegmentId: "seg_missing_internal_2",
      }),
    });
    expect(errHttp.status).toBe(400);
    const errJson = (await errHttp.json()) as { error: string };
    expect(errJson.error).not.toContain("seg_missing_internal_1");
    expect(errJson.error).not.toContain("seg_missing_internal_2");

    const abortCtrl = new AbortController();
    const abortedFetch = fetch(`${origin}/api/tempo/songs/${ws.songs[0]?.songId}/snaps`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Beatmap-Lens-Local": "1",
      },
      body: JSON.stringify({ timeSec: 0.5 }),
      signal: abortCtrl.signal,
    });
    abortCtrl.abort();
    await expect(abortedFetch).rejects.toThrow();

    const daemonClient = new TempoDaemonClient({
      env: { ...process.env, TEMPO_ANALYZER_BACKEND: "dsp" },
    });
    const pong = await daemonClient.request<{ pong: boolean }>("ping", {});
    expect(pong.pong).toBe(true);
    await daemonClient.close();
    await expect(daemonClient.request("ping", {})).rejects.toThrow(/closed/);
    void ({} as ServerResponse);
  });

  it("closes concurrent openSongSession vs. edit race and protects opening host from LRU eviction", {
    timeout: 20_000,
  }, async () => {
    const { wsDir, service, apiJson } = await createTestHarness(undefined, {
      maxActiveHosts: 1,
    });
    await writeFile(
      join(wsDir, "race-open.wav"),
      buildSyntheticWav({ durationSec: 6, clickTimesSec: [1.0, 2.0, 3.0, 4.0, 5.0] }),
    );
    await writeFile(
      join(wsDir, "other-song.wav"),
      buildSyntheticWav({ durationSec: 4, clickTimesSec: [1.0, 2.0, 3.0] }),
    );

    const ws = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace");
    const targetSong = ws.songs.find((s) => s.fileName === "race-open.wav");
    const otherSong = ws.songs.find((s) => s.fileName === "other-song.wav");
    const songId = targetSong?.songId ?? "";
    const otherSongId = otherSong?.songId ?? "";

    const origPrepare = service.daemon.prepare.bind(service.daemon);
    let releasePrepare = () => {};
    const prepareGate = new Promise<void>((r) => {
      releasePrepare = r;
    });
    let notifyPrepareStarted = () => {};
    const prepareStarted = new Promise<void>((r) => {
      notifyPrepareStarted = r;
    });
    let gatedOnce = false;
    service.daemon.prepare = async (audioPath, sig, opts) => {
      if (!gatedOnce && audioPath.endsWith("race-open.wav")) {
        gatedOnce = true;
        notifyPrepareStarted();
        await prepareGate;
      }
      return await origPrepare(audioPath, sig, opts);
    };

    const openPromise = apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    await prepareStarted;

    await apiJson(`/api/tempo/songs/${otherSongId}`);

    const editMidOpen = await apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/edit`,
      {
        method: "POST",
        body: JSON.stringify({
          op: "upsert_beat",
          beat: { id: "beat:mid_open_2s", timeSec: 2.0, source: "user" },
        }),
      },
    );
    expect(
      editMidOpen.state.beats.some((b) => b.id === "beat:mid_open_2s" && b.timeSec === 2),
    ).toBe(true);

    releasePrepare();
    const openResult = await openPromise;
    expect(openResult.state.audio?.songId).toBe(songId);
    expect(openResult.state.durationSec).toBeCloseTo(6, 1);
    expect(openResult.state.beats.some((b) => b.id === "beat:mid_open_2s" && b.timeSec === 2)).toBe(
      true,
    );

    const tracePath = service.store.tracePathFor(songId);
    const loaded = await service.store.traceWriter.readJournal(tracePath);
    const replayed = foldKernelJournal(loaded.audio!, loaded.entries);
    expect(usToSec(replayed.beats.get(entityId("beat", "beat:mid_open_2s"))!.atUs)).toBe(2.0);
  });

  it("evicts stale SongSessionHost on trace rotation (10s->60s and same-size middle-byte edit) and recovers nextStateDir traces", {
    timeout: 25_000,
  }, async () => {
    const { root, wsDir, service, apiJson } = await createTestHarness();
    const trackPath = join(wsDir, "replaceable.wav");
    await writeFile(
      trackPath,
      buildSyntheticWav({ durationSec: 10, clickTimesSec: regularClicks(0.5, 9.5, 1.0) }),
    );

    const ws1 = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace");
    const songId = ws1.songs[0]?.songId ?? "";
    await apiJson(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });
    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "upsert_beat",
        beat: { id: "beat:v1", timeSec: 1.25, source: "user" },
      }),
    });

    await writeFile(
      trackPath,
      buildSyntheticWav({ durationSec: 60, clickTimesSec: regularClicks(0.5, 12.0, 0.5) }),
    );
    await apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDir }),
    });
    const open60 = await apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(open60.state.durationSec).toBeCloseTo(60, 1);
    expect(open60.state.beats.some((b) => b.id === "beat:v1")).toBe(false);

    const firstBeatId = open60.state.beats[0]?.id;
    if (firstBeatId) {
      await apiJson(`/api/tempo/songs/${songId}/edit`, {
        method: "POST",
        body: JSON.stringify({ op: "move_beat", id: firstBeatId, timeSec: 0.55, source: "user" }),
      });
    } else {
      await apiJson(`/api/tempo/songs/${songId}/edit`, {
        method: "POST",
        body: JSON.stringify({
          op: "upsert_beat",
          beat: { id: "beat:60_u", timeSec: 0.55, source: "user" },
        }),
      });
    }

    await service.close();
    const freshHarness = await createTestHarness(wsDir);
    await freshHarness.apiJson("/api/tempo/workspace");
    const reopened60 = await freshHarness.apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(reopened60.state.durationSec).toBeCloseTo(60, 1);
    expect(reopened60.state.beats.some((b) => Math.abs(b.timeSec - 0.55) < 1e-4)).toBe(true);

    const raw60 = Buffer.from(await readFile(trackPath));
    expect(raw60.byteLength).toBeGreaterThan(200_000);
    const midIdx = Math.floor(raw60.byteLength / 2);
    raw60[midIdx] = ((raw60[midIdx] ?? 0) ^ 0xff) & 0xff;
    await writeFile(trackPath, raw60);

    await freshHarness.apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDir }),
    });
    const afterMidEdit = await freshHarness.apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(afterMidEdit.state.beats.some((b) => Math.abs(b.timeSec - 0.55) < 1e-4)).toBe(false);

    const wsDirB = join(root, "ws-b-recovery");
    await mkdir(wsDirB, { recursive: true });
    await writeFile(
      join(wsDirB, "recover.wav"),
      buildSyntheticWav({ durationSec: 4, clickTimesSec: [1.0, 2.0, 3.0] }),
    );
    const openedB1 = await freshHarness.apiJson<{ songs: TempoSongSummary[] }>(
      "/api/tempo/workspace/open",
      { method: "POST", body: JSON.stringify({ dir: wsDirB }) },
    );
    const songBId = openedB1.songs[0]?.songId ?? "";
    await freshHarness.apiJson(`/api/tempo/songs/${songBId}/open`, {
      method: "POST",
      body: "{}",
    });
    await freshHarness.apiJson(`/api/tempo/songs/${songBId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "ready", ready: true }),
    });
    await freshHarness.apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDir }),
    });
    await rm(join(wsDirB, ".ensomi-tempo", "workspace.json"), { force: true });
    const recoveredB = await freshHarness.apiJson<{ songs: TempoSongSummary[] }>(
      "/api/tempo/workspace/open",
      { method: "POST", body: JSON.stringify({ dir: wsDirB }) },
    );
    expect(recoveredB.songs[0]?.ready).toBe(true);
  });

  it("scopes songId by workspace realpath, enforces 409 X-Tempo-Workspace-Dir, checks realpath extensions, keeps GET read-only, restricts remote mutations, maps KernelError codes without leaking custom IDs, and deduplicates daemon close()", {
    timeout: 20_000,
  }, async () => {
    const { root, origin, service, apiJson } = await createTestHarness();
    const folderA = join(root, "folder-a");
    const folderB = join(root, "folder-b");
    await mkdir(folderA, { recursive: true });
    await mkdir(folderB, { recursive: true });

    const sharedWav = buildSyntheticWav({ durationSec: 3, clickTimesSec: [0.5, 1.5, 2.5] });
    await writeFile(join(folderA, "song.wav"), sharedWav);
    await writeFile(join(folderB, "song.wav"), sharedWav);

    const secretTxt = join(root, "notes.txt");
    await writeFile(secretTxt, "not an audio file");
    await symlink(secretTxt, join(folderA, "trick.wav"));

    const wsA = await apiJson<{ workspaceDir: string; songs: TempoSongSummary[] }>(
      "/api/tempo/workspace/open",
      { method: "POST", body: JSON.stringify({ dir: folderA }) },
    );
    expect(wsA.songs.map((s) => s.fileName)).toEqual(["song.wav"]);
    const songIdA = wsA.songs[0]?.songId ?? "";

    const badImport = await fetch(`${origin}/api/tempo/workspace/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Beatmap-Lens-Local": "1" },
      body: JSON.stringify({ paths: [join(folderA, "trick.wav")] }),
    });
    expect(badImport.status).toBe(400);

    const wsB = await apiJson<{ workspaceDir: string; songs: TempoSongSummary[] }>(
      "/api/tempo/workspace/open",
      { method: "POST", body: JSON.stringify({ dir: folderB }) },
    );
    const songIdB = wsB.songs[0]?.songId ?? "";
    expect(songIdB).not.toBe(songIdA);

    const conflictEdit = await fetch(`${origin}/api/tempo/songs/${songIdB}/open`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Beatmap-Lens-Local": "1",
        "X-Tempo-Workspace-Dir": encodeURIComponent(wsA.workspaceDir),
      },
      body: "{}",
    });
    expect(conflictEdit.status).toBe(409);
    const conflictBody = (await conflictEdit.json()) as { error: string };
    expect(conflictBody.error).toContain("Active workspace changed in another tab");

    const conflictUpload = await fetch(
      `${origin}/api/tempo/workspace/import-upload?name=extra.wav`,
      {
        method: "POST",
        headers: {
          "Content-Type": "audio/wav",
          "X-Beatmap-Lens-Local": "1",
          "X-Tempo-Workspace-Dir": encodeURIComponent(wsA.workspaceDir),
        },
        body: new Uint8Array(sharedWav),
      },
    );
    expect(conflictUpload.status).toBe(409);

    const okOpenB = await fetch(`${origin}/api/tempo/songs/${songIdB}/open`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Beatmap-Lens-Local": "1",
        "X-Tempo-Workspace-Dir": encodeURIComponent(wsB.workspaceDir),
      },
      body: "{}",
    });
    expect(okOpenB.status).toBe(200);
    await okOpenB.json();

    const manifestPathB = join(wsB.workspaceDir, ".ensomi-tempo", "workspace.json");
    const rawBeforeGet = await readFile(manifestPathB, "utf8");
    const getRes = await fetch(`${origin}/api/tempo/songs/${songIdB}`);
    expect(getRes.status).toBe(200);
    await getRes.json();
    const rawAfterGet = await readFile(manifestPathB, "utf8");
    expect(rawAfterGet).toBe(rawBeforeGet);

    const remoteMutReq = {
      method: "POST",
      headers: {
        host: "192.168.1.50:4179",
        "content-type": "application/json",
        "x-beatmap-lens-local": "1",
      },
      socket: { remoteAddress: "192.168.1.99" },
    } as unknown as IncomingMessage;
    expect(() =>
      assertTempoLocalRequest(
        remoteMutReq,
        new URL("http://192.168.1.50:4179/api/tempo/workspace/open"),
        { allowedHost: "0.0.0.0", allowRemote: true },
        true,
      ),
    ).toThrow(/same-origin local/);
    expect(() =>
      assertTempoLocalRequest(
        remoteMutReq,
        new URL("http://192.168.1.50:4179/api/tempo/workspace/open"),
        { allowedHost: "0.0.0.0", allowRemote: true, allowRemoteMutations: true },
        true,
      ),
    ).not.toThrow();

    // Custom caller IDs like "introChorus" NEVER leak in KernelError HTTP responses!
    const customIdErrRes = await fetch(`${origin}/api/tempo/songs/${songIdB}/edit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Beatmap-Lens-Local": "1",
      },
      body: JSON.stringify({
        op: "set_segment_keep",
        segmentId: "introChorus",
        kept: true,
      }),
    });
    expect(customIdErrRes.status).toBe(400);
    const customIdErrBody = (await customIdErrRes.json()) as { error: string };
    expect(customIdErrBody.error).not.toContain("introChorus");

    const dClient = new TempoDaemonClient({
      env: { ...process.env, TEMPO_ANALYZER_BACKEND: "dsp" },
    });
    await dClient.request("ping", {});
    await Promise.all([dClient.close(), dClient.close()]);

    const dBroken = new TempoDaemonClient({
      env: { ...process.env, TEMPO_ANALYZER_BACKEND: "dsp" },
    });
    await dBroken.request("ping", {});
    const internalChild = (
      dBroken as unknown as { child: { stdin: { emit: (ev: string, err: Error) => void } } }
    ).child;
    const inflightReq = dBroken.request("prepare", { audioPath: join(folderB, "song.wav") });
    internalChild.stdin.emit("error", new Error("Simulated EPIPE"));
    await expect(inflightReq).rejects.toThrow(/stdin write failed|exited/);
    await dBroken.close();
    await service.close();
  });

  it("re-verifies workspace identity after streaming body read and inside getOrLoadHost (409 Conflict, zero cross-workspace bleed)", {
    timeout: 20_000,
  }, async () => {
    const { root, origin, service, apiJson } = await createTestHarness();
    const { request: httpRequest } = await import("node:http");

    const wsDirA = join(root, "stream-ws-a");
    const wsDirB = join(root, "stream-ws-b");
    await mkdir(join(wsDirA, ".ensomi-tempo"), { recursive: true });
    await mkdir(join(wsDirB, ".ensomi-tempo"), { recursive: true });

    const wavBytes = buildSyntheticWav({ durationSec: 4, clickTimesSec: [1.0, 2.0, 3.0] });
    const audioA = join(wsDirA, "shared.wav");
    const audioB = join(wsDirB, "shared.wav");
    await writeFile(audioA, wavBytes);
    await writeFile(audioB, wavBytes);

    const fpA = await computeAudioFingerprint(audioA);
    const fpB = await computeAudioFingerprint(audioB);
    const sharedSongId = "shared-legacy12";

    for (const [dir, audioPath, fp] of [
      [wsDirA, audioA, fpA],
      [wsDirB, audioB, fpB],
    ] as const) {
      await writeFile(
        join(dir, ".ensomi-tempo", "workspace.json"),
        JSON.stringify({
          schemaVersion: 1,
          workspaceDir: dir,
          activeSongId: sharedSongId,
          songs: [
            {
              songId: sharedSongId,
              title: "shared",
              fileName: "shared.wav",
              audioPath,
              audioSizeBytes: fp.audioSizeBytes,
              audioSha256: fp.audioSha256,
              audioSha256Sample: fp.audioSha256Sample,
              durationSec: 4,
              analyzed: false,
              segmentCount: 0,
              keptSegmentCount: 0,
              inboxCount: 0,
              highestPriority: null,
              ready: false,
              updatedAtMs: 1000,
            },
          ],
        }),
      );
    }

    const openedA = await apiJson<{ workspaceDir: string }>("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDirA }),
    });
    await apiJson(`/api/tempo/songs/${sharedSongId}/open`, { method: "POST", body: "{}" });

    const sendSplitEditWhileSwitching = (includeWorkspaceHeader: boolean) =>
      new Promise<{ statusCode: number; body: Record<string, unknown> }>(
        (resolveReq, rejectReq) => {
          const parsedOrigin = new URL(origin);
          const req = httpRequest(
            {
              hostname: parsedOrigin.hostname,
              port: Number(parsedOrigin.port),
              path: `/api/tempo/songs/${sharedSongId}/edit`,
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Beatmap-Lens-Local": "1",
                ...(includeWorkspaceHeader
                  ? { "X-Tempo-Workspace-Dir": encodeURIComponent(openedA.workspaceDir) }
                  : {}),
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () => {
                resolveReq({
                  statusCode: res.statusCode ?? 0,
                  body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
                    string,
                    unknown
                  >,
                });
              });
            },
          );
          req.on("error", rejectReq);
          req.write('{"op":"upsert_beat",', "utf8", () => {
            void (async () => {
              await new Promise((r) => setTimeout(r, 25));
              await apiJson("/api/tempo/workspace/open", {
                method: "POST",
                body: JSON.stringify({ dir: wsDirB }),
              });
              req.end('"beat":{"id":"beat:cross_ws_leak","timeSec":1.5,"source":"user"}}', "utf8");
            })().catch(rejectReq);
          });
        },
      );

    const resWithHdr = await sendSplitEditWhileSwitching(true);
    expect(resWithHdr.statusCode).toBe(409);
    expect(resWithHdr.body.name).toBe("ConflictError");

    await apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDirA }),
    });
    const resWithoutHdr = await sendSplitEditWhileSwitching(false);
    expect(resWithoutHdr.statusCode).toBe(409);
    expect(resWithoutHdr.body.name).toBe("ConflictError");

    const tracePathB = join(wsDirB, ".ensomi-tempo", "traces", `${sharedSongId}.jsonl`);
    expect(existsSync(tracePathB)).toBe(false);
    const getB = await apiJson<{ state: TempoSerializedState }>(`/api/tempo/songs/${sharedSongId}`);
    expect(getB.state.beats.some((b) => b.id === "beat:cross_ws_leak")).toBe(false);
    await service.close();
  });

  it("performs strictly ZERO disk writes on GET /api/tempo/* across cold folders and torn .jsonl tails, and renders GET /audition strictly in memory with 12-entry LRU cache", {
    timeout: 25_000,
  }, async () => {
    expect(MAX_AUDITION_CACHE_ENTRIES).toBe(12);
    const { root, wsDir: coldDir, origin, service, apiJson } = await createTestHarness();
    const wavBytes = buildSyntheticWav({
      durationSec: 16,
      clickTimesSec: regularClicks(0.5, 15.5, 1.0),
      channels: 2,
    });
    await writeFile(join(coldDir, "cold-track.wav"), wavBytes);
    expect(existsSync(join(coldDir, ".ensomi-tempo"))).toBe(false);

    const origRender = service.daemon.renderAudition.bind(service.daemon);
    let renderCalls = 0;
    const seenOutputPaths: Array<string | undefined> = [];
    (service.daemon as { renderAudition: unknown }).renderAudition = (
      params: { outputPath?: string | undefined },
      sig?: AbortSignal,
    ) => {
      renderCalls += 1;
      seenOutputPaths.push(params.outputPath);
      return origRender(params as never, sig);
    };

    const coldWs = (await (await fetch(`${origin}/api/tempo/workspace`)).json()) as {
      songs: TempoSongSummary[];
    };
    const coldSongId = coldWs.songs[0]?.songId ?? "";
    expect(coldSongId.length).toBeGreaterThan(0);

    expect((await fetch(`${origin}/api/tempo/songs/${coldSongId}`)).status).toBe(200);
    expect((await fetch(`${origin}/api/tempo/songs/${coldSongId}/audio`)).status).toBe(200);

    const fullAud = await fetch(
      `${origin}/api/tempo/songs/${coldSongId}/audition?t0=0.5&t1=1.5&filter=mix`,
    );
    expect(fullAud.status).toBe(200);
    const fullWav = Buffer.from(await fullAud.arrayBuffer());
    expect(fullWav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(renderCalls).toBe(1);
    expect(seenOutputPaths).toEqual([undefined]);

    // Repeat GET + Range 206 + HEAD hit in-memory LRU cache with zero daemon calls!
    const rangeAud = await fetch(
      `${origin}/api/tempo/songs/${coldSongId}/audition?t0=0.5&t1=1.5&filter=mix`,
      { headers: { Range: "bytes=0-43" } },
    );
    expect(rangeAud.status).toBe(206);
    expect(Buffer.from(await rangeAud.arrayBuffer()).byteLength).toBe(44);
    expect(renderCalls).toBe(1);

    expect(existsSync(join(coldDir, ".ensomi-tempo"))).toBe(false);
    expect(await readdir(coldDir)).toEqual(["cold-track.wav"]);

    // Open workspace and exercise 13 distinct slices to verify LRU cap = 12 & zero `.cache` dir!
    await apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: coldDir }),
    });
    const stateDir = service.store.currentStateDir as string;
    for (let i = 1; i <= 11; i += 1) {
      const r = await fetch(
        `${origin}/api/tempo/songs/${coldSongId}/audition?t0=${i}&t1=${i + 0.5}&filter=mix`,
      );
      expect(r.status).toBe(200);
      await r.arrayBuffer();
    }
    expect(renderCalls).toBe(12);

    await (
      await fetch(`${origin}/api/tempo/songs/${coldSongId}/audition?t0=0.5&t1=1.5&filter=mix`)
    ).arrayBuffer();
    expect(renderCalls).toBe(12);

    await (
      await fetch(`${origin}/api/tempo/songs/${coldSongId}/audition?t0=12&t1=12.5&filter=mix`)
    ).arrayBuffer();
    expect(renderCalls).toBe(13);

    await (
      await fetch(`${origin}/api/tempo/songs/${coldSongId}/audition?t0=0.5&t1=1.5&filter=mix`)
    ).arrayBuffer();
    expect(renderCalls).toBe(13);

    await (
      await fetch(`${origin}/api/tempo/songs/${coldSongId}/audition?t0=1&t1=1.5&filter=mix`)
    ).arrayBuffer();
    expect(renderCalls).toBe(14);
    expect(existsSync(join(stateDir, ".cache"))).toBe(false);

    // Torn `.jsonl` tail read-only GET check:
    const tornDir = join(root, "torn-ws");
    await mkdir(tornDir, { recursive: true });
    await writeFile(join(tornDir, "torn.wav"), wavBytes);

    const initHarness = await createTestHarness(tornDir);
    const openedWs = await initHarness.apiJson<{ songs: TempoSongSummary[] }>(
      "/api/tempo/workspace/open",
      { method: "POST", body: JSON.stringify({ dir: tornDir }) },
    );
    const tornSongId = openedWs.songs[0]?.songId ?? "";
    await initHarness.apiJson(`/api/tempo/songs/${tornSongId}/open`, {
      method: "POST",
      body: "{}",
    });
    await initHarness.apiJson(`/api/tempo/songs/${tornSongId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "upsert_beat",
        beat: { id: "beat:before_tear", timeSec: 1.23, source: "user" },
      }),
    });
    await initHarness.service.close();

    const manifestPath = join(tornDir, ".ensomi-tempo", "workspace.json");
    const tracePath = join(tornDir, ".ensomi-tempo", "traces", `${tornSongId}.jsonl`);
    await appendFile(
      tracePath,
      '{"format":"ensomi-tempo-journal","version":2,"seq":777,"entry":{"unterminated',
    );
    const manifestBytesBefore = await readFile(manifestPath);
    const traceBytesBefore = await readFile(tracePath);

    const readOnlyHarness = await createTestHarness(tornDir);
    expect((await fetch(`${readOnlyHarness.origin}/api/tempo/workspace`)).status).toBe(200);
    const getSongRes = await fetch(`${readOnlyHarness.origin}/api/tempo/songs/${tornSongId}`);
    expect(getSongRes.status).toBe(200);
    const getSongBody = (await getSongRes.json()) as { state: TempoSerializedState };
    expect(getSongBody.state.beats.some((b) => b.id === "beat:before_tear")).toBe(true);

    expect(Buffer.compare(await readFile(manifestPath), manifestBytesBefore)).toBe(0);
    expect(Buffer.compare(await readFile(tracePath), traceBytesBefore)).toBe(0);
  });

  it("smoothly upgrades legacy audioSha256Sample manifests and checks exact <newSongId>.jsonl / <legacyRealpathSongId>.jsonl before alias stem filtering", {
    timeout: 20_000,
  }, async () => {
    const { root, apiJson } = await createTestHarness();

    const legacyDir = join(root, "legacy-sample-ws");
    await mkdir(join(legacyDir, ".ensomi-tempo", "traces"), { recursive: true });
    const legacyWavPath = join(legacyDir, "anthem.wav");
    await writeFile(
      legacyWavPath,
      buildSyntheticWav({ durationSec: 8, clickTimesSec: regularClicks(0.5, 7.5, 1.0) }),
    );
    const canonicalLegacyDir = await realpath(legacyDir);
    const canonicalLegacyWav = await realpath(legacyWavPath);
    const legacySampleFp = await computeLegacySampledFingerprint(canonicalLegacyWav);
    const fullFp = await computeAudioFingerprint(canonicalLegacyWav);
    expect(legacySampleFp.audioSha256Sample).not.toBe(fullFp.audioSha256);

    const legacySongId = deriveLegacySongId(canonicalLegacyDir, canonicalLegacyWav);
    const legacyTracePath = join(legacyDir, ".ensomi-tempo", "traces", `${legacySongId}.jsonl`);

    await writeFile(
      legacyTracePath,
      buildSeededV2JournalNdjson({
        songId: legacySongId,
        audioPath: canonicalLegacyWav,
        audioSha256: fullFp.audioSha256,
        durationSec: 8,
        beatsSec: [1.0],
        ready: true,
      }),
      "utf8",
    );

    await writeFile(
      join(legacyDir, ".ensomi-tempo", "workspace.json"),
      JSON.stringify({
        schemaVersion: 1,
        workspaceDir: canonicalLegacyDir,
        activeSongId: legacySongId,
        songs: [
          {
            songId: legacySongId,
            title: "anthem",
            fileName: "anthem.wav",
            audioPath: canonicalLegacyWav,
            audioSizeBytes: legacySampleFp.audioSizeBytes,
            audioSha256Sample: legacySampleFp.audioSha256Sample,
            durationSec: 8,
            analyzed: true,
            segmentCount: 1,
            keptSegmentCount: 0,
            inboxCount: 0,
            highestPriority: null,
            ready: true,
            updatedAtMs: 12345,
          },
        ],
      }),
    );

    const upgradedWs = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: legacyDir }),
    });
    const upgradedSong = upgradedWs.songs[0];
    expect(upgradedSong?.songId).toBe(legacySongId);
    expect(upgradedSong?.ready).toBe(true);
    expect(upgradedSong?.audioSha256).toBe(fullFp.audioSha256);
    expect(await readdir(join(legacyDir, ".ensomi-tempo", "traces"))).toEqual([
      `${legacySongId}.jsonl`,
    ]);

    // Manifest-missing recovery with symlink `alias.wav -> original.wav`:
    const sharedSourceDir = join(root, "canonical-sources");
    await mkdir(sharedSourceDir, { recursive: true });
    const originalWav = join(sharedSourceDir, "original.wav");
    await writeFile(
      originalWav,
      buildSyntheticWav({ durationSec: 6, clickTimesSec: [1.0, 2.0, 3.0, 4.0, 5.0] }),
    );
    const canonicalOriginal = await realpath(originalWav);
    const origFp = await computeAudioFingerprint(canonicalOriginal);

    const wsNewSym = join(root, "ws-symlink-new-id");
    await mkdir(join(wsNewSym, ".ensomi-tempo", "traces"), { recursive: true });
    await symlink(canonicalOriginal, join(wsNewSym, "alias.wav"));
    const canonicalWsNew = await realpath(wsNewSym);
    const newRealpathId = deriveSongId(canonicalWsNew, canonicalOriginal);

    await writeFile(
      join(wsNewSym, ".ensomi-tempo", "traces", `${newRealpathId}.jsonl`),
      buildSeededV2JournalNdjson({
        songId: newRealpathId,
        audioPath: canonicalOriginal,
        audioSha256: origFp.audioSha256,
        durationSec: 6,
        beatsSec: [1.0],
        ready: true,
      }),
      "utf8",
    );
    await writeFile(
      join(wsNewSym, ".ensomi-tempo", "traces", "alias-11111111.jsonl"),
      buildSeededV2JournalNdjson({
        songId: "alias-11111111",
        audioPath: canonicalOriginal,
        audioSha256: origFp.audioSha256,
        durationSec: 6,
        ready: false,
      }),
      "utf8",
    );

    const recoveredNew = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsNewSym }),
    });
    expect(recoveredNew.songs.length).toBe(1);
    expect(recoveredNew.songs[0]?.songId).toBe(newRealpathId);
    expect(recoveredNew.songs[0]?.ready).toBe(true);
  });

  it("re-checks expectedStateDir & expectedWorkspaceDir inside store lock for importUploadedStream, importUploadedBuffer, importPaths, and updateSongFromState", {
    timeout: 20_000,
  }, async () => {
    const { root, origin, service, apiJson } = await createTestHarness();
    const { request: httpRequest } = await import("node:http");

    const wsA = join(root, "guard-ws-a");
    const wsB = join(root, "guard-ws-b");
    const extDir = join(root, "guard-external");
    await mkdir(wsA, { recursive: true });
    await mkdir(wsB, { recursive: true });
    await mkdir(extDir, { recursive: true });

    const wavBytes = buildSyntheticWav({ durationSec: 3, clickTimesSec: [0.5, 1.5, 2.5] });
    await writeFile(join(wsA, "seed-a.wav"), wavBytes);
    await writeFile(join(wsB, "seed-b.wav"), wavBytes);
    const extWav = join(extDir, "copied-ext.wav");
    await writeFile(extWav, wavBytes);

    await apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsA }),
    });
    const targetA = service.store.captureTarget();

    const midStreamUpload = await new Promise<{
      statusCode: number;
      body: Record<string, unknown>;
    }>((resolveReq, rejectReq) => {
      const parsedOrigin = new URL(origin);
      const req = httpRequest(
        {
          hostname: parsedOrigin.hostname,
          port: Number(parsedOrigin.port),
          path: "/api/tempo/workspace/upload?name=midstream.wav",
          method: "POST",
          headers: {
            "Content-Type": "audio/wav",
            "X-Beatmap-Lens-Local": "1",
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            resolveReq({
              statusCode: res.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
            });
          });
        },
      );
      req.on("error", rejectReq);
      const half = Math.floor(wavBytes.length / 2);
      req.write(wavBytes.subarray(0, half), () => {
        void (async () => {
          await new Promise((r) => setTimeout(r, 25));
          await apiJson("/api/tempo/workspace/open", {
            method: "POST",
            body: JSON.stringify({ dir: wsB }),
          });
          req.end(wavBytes.subarray(half));
        })().catch(rejectReq);
      });
    });
    expect(midStreamUpload.statusCode).toBe(409);
    expect(midStreamUpload.body.name).toBe("ConflictError");
    expect((await readdir(wsA)).filter((f) => f !== ".ensomi-tempo")).toEqual(["seed-a.wav"]);
    expect((await readdir(wsB)).filter((f) => f !== ".ensomi-tempo")).toEqual(["seed-b.wav"]);

    await expect(
      service.store.importUploadedBuffer("buffer-race.wav", wavBytes, {
        target: targetA,
        expectedStateDir: targetA.stateDir,
        expectedWorkspaceDir: targetA.workspaceDir,
      }),
    ).rejects.toMatchObject({ name: "ConflictError" });

    await expect(
      service.store.importPaths({
        paths: [extWav],
        copyIntoWorkspace: true,
        target: targetA,
        expectedStateDir: targetA.stateDir,
        expectedWorkspaceDir: targetA.workspaceDir,
      }),
    ).rejects.toMatchObject({ name: "ConflictError" });

    const fpB = await computeAudioFingerprint(join(wsB, "seed-b.wav"));
    const canonicalWsB = await realpath(wsB);
    await writeFile(
      join(wsB, ".ensomi-tempo", "workspace.json"),
      JSON.stringify({
        schemaVersion: 1,
        workspaceDir: canonicalWsB,
        activeSongId: "shared-guard-song",
        songs: [
          {
            songId: "shared-guard-song",
            title: "seed-b",
            fileName: "seed-b.wav",
            audioPath: await realpath(join(wsB, "seed-b.wav")),
            audioSizeBytes: fpB.audioSizeBytes,
            audioSha256: fpB.audioSha256,
            audioSha256Sample: fpB.audioSha256Sample,
            durationSec: 3,
            analyzed: false,
            segmentCount: 0,
            keptSegmentCount: 0,
            inboxCount: 0,
            highestPriority: null,
            ready: false,
            updatedAtMs: 1000,
          },
        ],
      }),
    );
    await apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsB }),
    });
    const fakeSessionA = createKernelSession({
      audio: {
        audioHash: fpB.audioSha256,
        sampleRateHz: 22050,
        sampleCount: sampleIndex(66150),
        durationUs: us(3_000_000),
      },
    });
    cleanups.push(async () => fakeSessionA.dispose());

    await expect(
      service.store.updateSongFromState(
        "shared-guard-song",
        fakeSessionA.getState(),
        true,
        undefined,
        {
          expectedStateDir: targetA.stateDir,
          expectedWorkspaceDir: targetA.workspaceDir,
        },
      ),
    ).rejects.toMatchObject({ name: "ConflictError" });
    expect(service.store.getSong("shared-guard-song").ready).toBe(false);
  });

  it("curates <= 4 semantic bar snaps (>= 15 ms spacing), resolves worktree .venv Python, and supports Two-Phase Sound workflow (other_source + reconstruct + synth WAV)", {
    timeout: 25_000,
  }, async () => {
    // 1. Worktree `.venv` Python resolution (`<gitCommonDirParent>/.venv/bin/python` with `torch`)
    const fakeRoot = await realpath(await mkdtemp(join(tmpdir(), "lens-worktree-py-")));
    cleanups.push(() => rm(fakeRoot, { recursive: true, force: true }));
    const mainRepo = join(fakeRoot, "main-repo");
    const wtGitDir = join(mainRepo, ".git", "worktrees", "wt-alpha");
    const wtDir = join(fakeRoot, "worktrees", "wt-alpha");
    const mainPy = join(mainRepo, ".venv", "bin", "python");
    await mkdir(wtGitDir, { recursive: true });
    await mkdir(wtDir, { recursive: true });
    await mkdir(join(mainRepo, ".venv", "bin"), { recursive: true });
    await writeFile(join(mainRepo, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await writeFile(join(wtGitDir, "commondir"), "../..\n", "utf8");
    await writeFile(join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");
    await writeFile(mainPy, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(mainPy, 0o755);

    expect(resolveGitCommonRepoRoot(wtDir)).toBe(mainRepo);
    expect(
      resolvePythonCommand(
        { ENSOMI_MODEL_DIR: join(fakeRoot, "missing-model") },
        { repoRoot: wtDir },
      ).command,
    ).toBe(mainPy);

    // 2. Curated semantic snap options (`<= 2` before + `<= 2` after, `>= 15 ms` spacing, start vs end roles)
    const denseLandmarks = [
      { role: "transient_attack" as const, atUs: us(1_960_000), confidence: 0.85 },
      { role: "transient_attack" as const, atUs: us(1_982_000), confidence: 0.91 },
      { role: "p_center" as const, atUs: us(1_991_000), confidence: 0.89 },
      { role: "release" as const, atUs: us(1_995_000), confidence: 0.99 },
      { role: "transient_attack" as const, atUs: us(2_004_000), confidence: 0.95 },
      { role: "harmonic_change" as const, atUs: us(2_010_000), confidence: 0.93 },
      { role: "harmonic_change" as const, atUs: us(2_024_000), confidence: 0.88 },
      { role: "transient_attack" as const, atUs: us(2_048_000), confidence: 0.82 },
    ];
    const startCurated = curateSemanticSnapOptions(denseLandmarks, 2_000_000, {
      targetKind: "sound_start",
      startUs: 2_000_000,
      endUs: 2_300_000,
    });
    expect(startCurated.length).toBeLessThanOrEqual(4);
    expect(startCurated.filter((c) => c.deltaMs < 0).length).toBeLessThanOrEqual(2);
    expect(startCurated.filter((c) => c.deltaMs >= 0).length).toBeLessThanOrEqual(2);
    expect(startCurated.every((c) => c.role !== "release")).toBe(true);
    for (let i = 0; i < startCurated.length; i += 1) {
      for (let j = i + 1; j < startCurated.length; j += 1) {
        expect(Math.abs(startCurated[i]!.atUs - startCurated[j]!.atUs)).toBeGreaterThanOrEqual(
          15_000,
        );
      }
    }

    const endLandmarks = [
      { role: "release" as const, atUs: us(1_995_000), confidence: 0.95 },
      { role: "p_center" as const, atUs: us(2_285_000), confidence: 0.92 },
      { role: "release" as const, atUs: us(2_276_000), confidence: 0.9 },
      { role: "transient_attack" as const, atUs: us(2_312_000), confidence: 0.91 },
    ];
    const endCurated = curateSemanticSnapOptions(endLandmarks, 2_300_000, {
      targetKind: "sound_end",
      startUs: 2_000_000,
      endUs: 2_300_000,
    });
    expect(endCurated.every((c) => c.atUs > 2_010_000 && c.role !== "p_center")).toBe(true);
    expect(endCurated.map((c) => c.label)).toEqual(["Decay end", "Next transient"]);

    // 3. End-to-end HTTP endpoints: `/snaps`, explicit `/snap-bar`, `other_source`, `/sounds/reconstruct`, & `mode=synth|span`
    const { root, origin, apiJson } = await createTestHarness();
    const wsDir = join(root, "ws-two-phase");
    await mkdir(wsDir, { recursive: true });
    await writeFile(
      join(wsDir, "two-phase.wav"),
      buildSyntheticWav({
        durationSec: 5,
        sampleRate: 44_100,
        clickTimesSec: [1.0, 2.0, 3.0, 4.0],
      }),
    );

    const openedWs = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDir }),
    });
    const songId = openedWs.songs[0]!.songId;
    await apiJson(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });

    const snapsRes = await apiJson<{ candidates: Array<{ atUs: number; deltaMs: number }> }>(
      `/api/tempo/songs/${songId}/snaps`,
      {
        method: "POST",
        body: JSON.stringify({
          timeSec: 2.012,
          targetKind: "sound_start",
          startUs: 2_012_000,
          endUs: 2_280_000,
        }),
      },
    );
    expect(snapsRes.candidates.length).toBeLessThanOrEqual(4);

    const guessRes = await apiJson<{ state: TempoSerializedState }>(
      `/api/tempo/songs/${songId}/sounds/guess`,
      {
        method: "POST",
        body: JSON.stringify({ clickSec: 2.0 }),
      },
    );
    const prop = guessRes.state.soundProposal!;
    expect(prop.versions.every((v) => v.kind !== "residual_complement")).toBe(true);
    expect(
      prop.versions.every(
        (v) =>
          v.sourceRole === "percussive" ||
          v.sourceRole === "bass" ||
          v.sourceRole === "harmony" ||
          v.sourceRole === "vocal_lead",
      ),
    ).toBe(true);

    // Explicit inline chip click on `candidate_end`
    const explicitSnap = await apiJson<{
      snapped: boolean;
      atUs: number;
      state: TempoSerializedState;
    }>(`/api/tempo/songs/${songId}/snap-bar`, {
      method: "POST",
      body: JSON.stringify({
        kind: "candidate_end",
        groupId: prop.versions[0]!.groupId,
        startUs: prop.versions[0]!.startUs,
        endUs: prop.versions[0]!.endUs,
        candidate: {
          id: "chip_end_1",
          role: "release",
          atUs: 2_315_000,
          targetSec: 2.315,
          deltaMs: 25,
          confidence: 0.92,
          label: "Decay end",
        },
      }),
    });
    expect(explicitSnap.snapped).toBe(true);
    expect(explicitSnap.atUs).toBe(2_315_000);

    // Phase 2: Reconstruct Pattern (Synth) on candidate group, then fetch 32-bit float `synth` and `span` WAVs
    const activeGroup = explicitSnap.state.soundProposal!.versions[0]!;
    const reconCand = await apiJson<{
      reconstruct: { auditionCandidateId: string; hasSynthPattern: boolean };
      state: TempoSerializedState;
    }>(`/api/tempo/songs/${songId}/sounds/reconstruct`, {
      method: "POST",
      body: JSON.stringify({
        groupId: activeGroup.groupId,
      }),
    });
    expect(reconCand.reconstruct.hasSynthPattern).toBe(true);
    expect(reconCand.state.soundProposal!.versions[0]?.hasSynthPattern).toBe(true);

    const [synthRes, spanRes] = await Promise.all([
      fetch(
        `${origin}/api/tempo/songs/${songId}/sound-audition?candidateId=${encodeURIComponent(reconCand.reconstruct.auditionCandidateId)}&mode=synth`,
      ),
      fetch(
        `${origin}/api/tempo/songs/${songId}/sound-audition?candidateId=${encodeURIComponent(reconCand.reconstruct.auditionCandidateId)}&mode=span`,
      ),
    ]);
    expect(synthRes.status).toBe(200);
    expect(spanRes.status).toBe(200);
    const synthBuf = Buffer.from(await synthRes.arrayBuffer());
    expect(synthBuf.readUInt16LE(20)).toBe(3); // 32-bit IEEE float RIFF WAV
    expect(synthBuf.readUInt32LE(24)).toBe(44_100); // Native sample rate preserved
    const synthPcm = decodeWavInt16Mono(synthBuf);
    expect(synthPcm.some((v) => Math.abs(v) > 200)).toBe(true);
  });
});
