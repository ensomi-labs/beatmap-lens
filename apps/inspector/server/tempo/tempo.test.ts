import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  appendFile,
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
import {
  foldTrace,
  parseTraceNdjson,
  ScriptedMockProvider,
  SessionController,
  serializeState,
} from "ensomi";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertTempoLocalRequest,
  computeAudioFingerprint,
  computeLegacySampledFingerprint,
  createTempoMiddleware,
  deriveLegacySongId,
  deriveSongId,
  MAX_AUDITION_CACHE_ENTRIES,
  SongSessionHost,
  sanitizeTempoErrorMessage,
  TempoDaemonClient,
  type TempoServiceOptions,
  type TempoSongSummary,
  type TraceWriter,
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
}): Buffer {
  const sr = options.sampleRate ?? 22050;
  const channels = options.channels ?? 1;
  const frames = Math.max(1, Math.round(options.durationSec * sr));
  const samples = new Float64Array(frames);

  if (options.toneHz) {
    for (let i = 0; i < frames; i += 1) {
      samples[i] = 0.08 * Math.sin((2 * Math.PI * options.toneHz * i) / sr);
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
      samples[start + k] = (samples[start + k] ?? 0) + 0.55 * env * osc;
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
    const val = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const int16 = Math.round(val * 32767);
    for (let c = 0; c < channels; c += 1) {
      buf.writeInt16LE(int16, offset);
      offset += 2;
    }
  }
  return buf;
}

function regularClicks(startSec: number, endSec: number, stepSec: number): number[] {
  const out: number[] = [];
  for (let t = startSec; t < endSec - 1e-6; t += stepSec) {
    out.push(Number(t.toFixed(6)));
  }
  return out;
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

describe("Tempo backend (.ensomi-tempo/ workspace, warm daemon, SessionController API)", () => {
  it("discovers top-level audio files, ignores dotfiles, and supports both local path and binary/multipart upload Import", {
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
    // GET /api/tempo/workspace is strictly read-only and writes zero files/directories on disk!
    expect(existsSync(join(wsDir, ".ensomi-tempo", "workspace.json"))).toBe(false);

    // External local path import (linked without duplicating file when copyIntoWorkspace is false).
    const extDir = join(root, "external");
    await mkdir(extDir, { recursive: true });
    const extAudio = join(extDir, "03-external.wav");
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
      body: JSON.stringify({ paths: [extAudio] }),
    });
    expect(existsSync(join(wsDir, ".ensomi-tempo", "workspace.json"))).toBe(true);
    expect(imported.importedSongIds).toHaveLength(1);
    expect(imported.activeSongId).toBe(imported.importedSongIds[0]);
    expect(imported.songs.map((s) => s.fileName)).toEqual([
      "01-alpha.wav",
      "02-beta.wav",
      "03-external.wav",
    ]);

    // Binary stream browser upload (`POST /api/tempo/workspace/import-upload?name=...`).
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

    // Multipart FormData upload (`<input type="file" multiple>`).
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

  it("persists crash-safe .jsonl traces, heals torn crash tails on reopen, and supports single-step apply_unbeat_cue undo & redo", {
    timeout: 15_000,
  }, async () => {
    const { wsDir, service, apiJson } = await createTestHarness();
    await writeFile(
      join(wsDir, "pulse.wav"),
      buildSyntheticWav({ durationSec: 8, clickTimesSec: regularClicks(0.5, 7.6, 0.5) }),
    );

    const ws = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace");
    const songId = ws.songs[0]?.songId ?? "";
    expect(songId.length).toBeGreaterThan(0);

    const opened = await apiJson<{
      song: TempoSongSummary;
      state: ReturnType<typeof serializeState>;
    }>(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });

    expect(opened.song.analyzed).toBe(true);
    expect(opened.state.beats.length).toBeGreaterThan(8);
    const targetBeat = opened.state.beats[2];
    expect(targetBeat).toBeDefined();
    const beatCountBefore = opened.state.beats.length;

    // Apply atomic `apply_unbeat_cue` right on `targetBeat.timeSec`: removes nearby draft beat AND adds UnbeatCue!
    const afterUnbeat = await apiJson<{
      state: ReturnType<typeof serializeState>;
      event: { id: string };
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "apply_unbeat_cue",
        id: "unbeat_user_1",
        timeSec: targetBeat?.timeSec ?? 1.5,
        captureRadiusSec: 0.06,
      }),
    });
    expect(afterUnbeat.state.unbeats).toHaveLength(1);
    expect(afterUnbeat.state.beats.length).toBe(beatCountBefore - 1);

    // Single-step undo restores BOTH the captured draft beat AND removes the UnbeatCue!
    const afterUndo = await apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${songId}/edit`,
      {
        method: "POST",
        body: JSON.stringify({ action: "undo" }),
      },
    );
    expect(afterUndo.state.unbeats).toHaveLength(0);
    expect(afterUndo.state.beats.length).toBe(beatCountBefore);

    // Redo re-applies the unbeat cue cleanly!
    const afterRedo = await apiJson<{ state: ReturnType<typeof serializeState> }>(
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
              id: `user_sound_${idx}`,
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

    const tracePath = join(wsDir, ".ensomi-tempo", "traces", `${songId}.jsonl`);
    const preCloseRaw = await readFile(tracePath, "utf8");
    expect(preCloseRaw.endsWith("\n")).toBe(true);
    const parsedEvents = parseTraceNdjson(preCloseRaw);
    const expectedFolded = serializeState(foldTrace(parsedEvents));

    // Simulate a torn unterminated crash line at the tail of `.jsonl`, then reopen in a fresh service!
    await service.close();
    await appendFile(tracePath, '{"schemaVersion":"0.2","seq":999,"id":"torn_partial');

    const second = await createTestHarness(wsDir);
    const reopened = await second.apiJson<{
      state: ReturnType<typeof serializeState>;
    }>(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });

    expect(reopened.state.lastSeq).toBe(expectedFolded.lastSeq);
    expect(reopened.state.beats).toEqual(expectedFolded.beats);
    expect(reopened.state.unbeats).toEqual(expectedFolded.unbeats);
    expect(reopened.state.sounds.length).toBe(expectedFolded.sounds.length);
  });

  it("maintains 3-layer isolation (snaps writes zero .jsonl lines and never aborts recompute), Segment split/move/merge/keep, Range 206 audio, and exports", {
    timeout: 15_000,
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
    const opened = await apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );

    const firstSeg = opened.state.segments[0];
    expect(firstSeg).toBeDefined();

    // Segment split -> move boundary -> keep -> merge roundtrip.
    const splitRes = await apiJson<{
      state: ReturnType<typeof serializeState>;
      songSummary: TempoSongSummary;
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        ops: [
          {
            op: "split_segment",
            segmentId: firstSeg?.id ?? "seg_0",
            newSegmentId: "seg_user_right",
            timeSec: 4.0,
          },
          {
            op: "move_segment_boundary",
            leftSegmentId: firstSeg?.id ?? "seg_0",
            rightSegmentId: "seg_user_right",
            timeSec: 4.5,
          },
          {
            op: "set_segment_keep",
            segmentId: firstSeg?.id ?? "seg_0",
            kept: true,
          },
        ],
      }),
    });
    expect(splitRes.songSummary.keptSegmentCount).toBe(1);
    expect(splitRes.state.segments[0]?.t1).toBe(4.5);
    expect(splitRes.state.segments[0]?.kept).toBe(true);

    // Shift unlocked beats in [4.5, 10) slightly off-grid so recompute has a clear correction to propose.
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

    // Run snaps alone first: verify ZERO `.jsonl` lines appended!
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

    // Release hold -> flushes held offers into state & `.jsonl`!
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

    // Accept surfaced offer cleanly!
    const accepted = await apiJson<{ ok: boolean }>(
      `/api/tempo/songs/${songId}/offers/${offerId}/accept`,
      { method: "POST", body: "{}" },
    );
    expect(accepted.ok).toBe(true);

    // Merge the two segments back and verify contiguity.
    const merged = await apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${songId}/edit`,
      {
        method: "POST",
        body: JSON.stringify({
          op: "merge_segments",
          leftSegmentId: firstSeg?.id ?? "seg_0",
          rightSegmentId: "seg_user_right",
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

    // Export `.osu`, `.jsonl`, and WAV `clip`.
    const osuExp = await apiJson<{ format: string; content: string }>(
      `/api/tempo/songs/${songId}/export`,
      { method: "POST", body: JSON.stringify({ format: "osu" }) },
    );
    expect(osuExp.content).toContain("[TimingPoints]");

    const jsonlExp = await apiJson<{ format: string; content: string; eventCount: number }>(
      `/api/tempo/songs/${songId}/export`,
      { method: "POST", body: JSON.stringify({ format: "jsonl" }) },
    );
    expect(jsonlExp.eventCount).toBeGreaterThan(4);
    expect(parseTraceNdjson(jsonlExp.content)).toHaveLength(jsonlExp.eventCount);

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

    // Mark session ready and verify workspace summary reflects ready === true.
    const readyRes = await apiJson<{ songSummary: TempoSongSummary }>(
      `/api/tempo/songs/${songId}/edit`,
      {
        method: "POST",
        body: JSON.stringify({ action: "ready", ready: true }),
      },
    );
    expect(readyRes.songSummary.ready).toBe(true);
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

    // Programmatic check + plain Node subprocess CLI check.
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

  it("serializes SongSessionHost.flushTrace() across append failures so zero trace events are ever skipped", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lens-tempo-flush-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const tracePath = join(root, "song-flush.jsonl");

    const controller = new SessionController({
      provider: new ScriptedMockProvider(),
      durationSec: 10,
    });
    cleanups.push(async () => controller.close());

    // Event 0 (`seq: 0`): initial edit persisted on disk before fault injection.
    controller.applyEdit({
      op: "upsert_beat",
      beat: { id: "b_0", timeSec: 1.0, source: "user" },
    });

    let failNextAppend = false;
    const realTraceWriter = createTempoMiddleware().service.store.traceWriter;
    const faultWriter = {
      append: async (path: string, events: Parameters<TraceWriter["append"]>[1]) => {
        if (failNextAppend) {
          failNextAppend = false;
          throw new Error("Simulated transient ENOSPC write failure");
        }
        return await realTraceWriter.append(path, events);
      },
      read: (path: string) => realTraceWriter.read(path),
    } as unknown as TraceWriter;

    const host = new SongSessionHost({
      songId: "song-flush",
      tracePath,
      controller,
      persistedCount: 0,
      traceWriter: faultWriter,
    });

    await host.flushTrace();

    // Edit #1 (`seq: 1`) fails to append; Edit #2 (`seq: 2`) succeeds and MUST persist both [1, 2]!
    failNextAppend = true;
    controller.applyEdit({
      op: "upsert_beat",
      beat: { id: "b_1", timeSec: 2.0, source: "user" },
    });
    await expect(host.flushTrace()).rejects.toThrow("Simulated transient ENOSPC write failure");

    controller.applyEdit({
      op: "upsert_beat",
      beat: { id: "b_2", timeSec: 3.0, source: "user" },
    });
    await host.flushTrace();

    const persisted = await realTraceWriter.read(tracePath);
    expect(persisted.map((ev) => ev.seq)).toEqual([0, 1, 2]);
    expect(Array.from(foldTrace(persisted).beats.keys()).sort()).toEqual(["b_0", "b_1", "b_2"]);
  });

  it("preserves chronological Redo across .jsonl reopen, clears Redo on branch edits, and passes spans into projectRedLines", {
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
      state: ReturnType<typeof serializeState>;
      canUndo: boolean;
      canRedo: boolean;
    }>(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });
    expect(opened.canUndo).toBe(false);
    expect(opened.canRedo).toBe(false);

    // Add beat A and beat B -> undo both -> redo A -> close & reopen -> redo again -> BOTH A and B!
    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "upsert_beat",
        beat: { id: "beat_a", timeSec: 1.0, source: "user" },
      }),
    });
    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "upsert_beat",
        beat: { id: "beat_b", timeSec: 1.5, source: "user" },
      }),
    });

    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "undo" }),
    });
    const afterTwoUndos = await apiJson<{
      state: ReturnType<typeof serializeState>;
      canUndo: boolean;
      canRedo: boolean;
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "undo" }),
    });
    expect(afterTwoUndos.canUndo).toBe(false);
    expect(afterTwoUndos.canRedo).toBe(true);

    const afterFirstRedo = await apiJson<{
      state: ReturnType<typeof serializeState>;
      canUndo: boolean;
      canRedo: boolean;
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "redo" }),
    });
    expect(afterFirstRedo.state.beats.some((b) => b.id === "beat_a")).toBe(true);
    expect(afterFirstRedo.state.beats.some((b) => b.id === "beat_b")).toBe(false);
    expect(afterFirstRedo.canRedo).toBe(true);

    // Close & reopen from `.jsonl` on disk!
    await service.close();
    const reopenedHarness = await createTestHarness(wsDir);
    const reopened = await reopenedHarness.apiJson<{
      state: ReturnType<typeof serializeState>;
      canUndo: boolean;
      canRedo: boolean;
    }>(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });
    expect(reopened.canUndo).toBe(true);
    expect(reopened.canRedo).toBe(true);

    // Second redo after reopen MUST restore beat_b (producing BOTH A and B, never zero beats)!
    const afterSecondRedo = await reopenedHarness.apiJson<{
      state: ReturnType<typeof serializeState>;
      canUndo: boolean;
      canRedo: boolean;
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "redo" }),
    });
    expect(afterSecondRedo.state.beats.some((b) => b.id === "beat_a")).toBe(true);
    expect(afterSecondRedo.state.beats.some((b) => b.id === "beat_b")).toBe(true);
    expect(afterSecondRedo.canRedo).toBe(false);

    // Undo beat_b, then apply a new branch edit (set_range_free + rubato beats) -> clears canRedo across reopen
    // AND verifies { spans } is passed to projectRedLines!
    await reopenedHarness.apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "undo" }),
    });
    const seg0Id = reopened.state.segments[0]?.id ?? "seg_0";
    const afterBranchEdit = await reopenedHarness.apiJson<{
      canRedo: boolean;
      redLineProjection: { redLines: Array<{ kind: string }> };
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        ops: [
          { op: "set_segment_regime", segmentId: seg0Id, regime: "auto", source: "user" },
          { op: "upsert_beat", beat: { id: "beat_c1", timeSec: 2.0, source: "user" } },
          { op: "upsert_beat", beat: { id: "beat_c2", timeSec: 2.42, source: "user" } },
          { op: "upsert_beat", beat: { id: "beat_c3", timeSec: 2.95, source: "user" } },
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

    // Open workspace with explicit custom `stateDir`
    await apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDir, stateDir: customStateDir }),
    });
    expect(service.store.currentStateDir).toBe(await realpath(customStateDir));

    // Fire 4 concurrent uploads with the EXACT SAME filename ("dup.wav") and NO ?dir= query!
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

    // Custom stateDir MUST remain preserved, and all 4 uploads MUST get distinct non-clobbered files!
    expect(service.store.currentStateDir).toBe(await realpath(customStateDir));
    const afterConcurrent = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace");
    expect(new Set(afterConcurrent.songs.map((s) => s.fileName))).toEqual(
      new Set(["dup.wav", "dup-2.wav", "dup-3.wav", "dup-4.wav"]),
    );
    for (const s of afterConcurrent.songs) {
      expect(s.audioSizeBytes).toBe(wavA.byteLength);
      expect(s.audioSha256Sample).toMatch(/^[0-9a-f]{64}$/);
    }

    // Invalid songId traversal or malformed ID -> HTTP 400!
    const badIdRes = await fetch(`${origin}/api/tempo/songs/${encodeURIComponent("../escape")}`, {
      headers: { "X-Beatmap-Lens-Local": "1" },
    });
    expect(badIdRes.status).toBe(400);

    // Open `dup.wav` so `.jsonl` trace is recorded, then replace `dup.wav` with longer 72s audio!
    const firstSong = afterConcurrent.songs.find((s) => s.fileName === "dup.wav");
    expect(firstSong).toBeDefined();
    const songId = firstSong?.songId ?? "";
    const openV1 = await apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(openV1.state.durationSec).toBeCloseTo(3, 1);

    const wavB = buildSyntheticWav({
      durationSec: 72,
      clickTimesSec: regularClicks(0.5, 12.0, 0.5),
    });
    await writeFile(join(wsDir, "dup.wav"), wavB);

    // Reopening songId detects audio fingerprint mismatch, rotates old `.jsonl` to `.superseded-*.bak`, and analyzes wavB!
    const openV2 = await apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(openV2.state.durationSec).toBeCloseTo(72, 1);
    const traceFiles = await readdir(join(customStateDir, "traces"));
    expect(
      traceFiles.some((f) => f.startsWith(`${songId}.jsonl.superseded-`) && f.endsWith(".bak")),
    ).toBe(true);

    // Exact-sample 60s float-boundary audition `[10.0002, 70.0002)` (`70.0002 - 10.0002 = 60.00000000000001`)!
    const audRes = await fetch(
      `${origin}/api/tempo/songs/${songId}/audition?t0=10.0002&t1=70.0002&filter=mix`,
    );
    expect(audRes.status).toBe(200);
    expect(audRes.headers.get("x-audition-start-sample")).toBe(String(Math.round(10.0002 * 22050)));
    expect(audRes.headers.get("x-audition-end-sample")).toBe(String(Math.round(70.0002 * 22050)));
    expect(audRes.headers.get("x-audition-sample-rate")).toBe("22050");
    await audRes.arrayBuffer();

    expect(existsSync(join(customStateDir, ".cache"))).toBe(false);

    // Symlink inside `clips/` escaping `stateDir` MUST be rejected with 403!
    const secretWav = join(root, "outside-secret.wav");
    await writeFile(secretWav, wavA);
    await symlink(secretWav, join(customStateDir, "clips", "escape.wav"));
    const escapeClipRes = await fetch(`${origin}/api/tempo/songs/${songId}/clips/escape.wav`);
    expect(escapeClipRes.status).toBe(403);
  });

  it("enforces loopback + x-beatmap-lens-local: 1 on wildcard bind, sanitizes internal IDs from errors, caps Host LRU, and handles daemon EPIPE cleanly", {
    timeout: 15_000,
  }, async () => {
    // 1. Wildcard `allowedHost: "0.0.0.0"` WITHOUT `allowRemote: true` rejects non-loopback remote sockets & hostnames!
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

    // With explicit `allowRemote: true`, remote socket is permitted for GET, while POST without header still fails!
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

    // 2. Missing `x-beatmap-lens-local: 1` on `application/json` POST is rejected with 403!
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

    // 3. Sanitized error messages strip internal entity/offer/semantic tokens!
    const scrubbed = sanitizeTempoErrorMessage(
      new Error(
        'Cannot mutate "seg_0" or beat b_s14_01 or span_99 or sk:deadbeef1234 or offer_g1_s2_1',
      ),
    );
    expect(scrubbed).not.toContain("seg_0");
    expect(scrubbed).not.toContain("b_s14_01");
    expect(scrubbed).not.toContain("span_99");
    expect(scrubbed).not.toContain("sk:deadbeef");
    expect(scrubbed).not.toContain("offer_g1");
    expect(
      sanitizeTempoErrorMessage({
        message: "Plain conflict message",
        stack: "at /secret/path.ts:1",
      }),
    ).toBe("Plain conflict message");
    expect(sanitizeTempoErrorMessage({ stack: "at /secret/path.ts:1" })).toBe("Request failed.");

    // Verify over HTTP too: invalid edit referencing internal IDs never echoes them back!
    const ws = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace");
    expect(ws.songs).toHaveLength(3);
    for (const s of ws.songs) {
      await apiJson(`/api/tempo/songs/${s.songId}/open`, { method: "POST", body: "{}" });
    }
    // Bounded Host LRU (`maxActiveHosts: 2`) evicted the oldest idle host cleanly!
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

    // 4. Early disconnect abort before/during `open` resolves cleanly without crashing.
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

    // 5. TempoDaemonClient handles broken pipe / sudden child kill & awaits exit on close().
    const daemonClient = new TempoDaemonClient({
      env: { ...process.env, TEMPO_ANALYZER_BACKEND: "dsp" },
    });
    const pong = await daemonClient.request<{ pong: boolean }>("ping", {});
    expect(pong.pong).toBe(true);
    await daemonClient.close();
    await expect(daemonClient.request("ping", {})).rejects.toThrow(/closed/);
    void ({} as ServerResponse);
  });

  it("[Stage 7] closes concurrent openSongSession vs. edit race and protects opening host from LRU eviction", {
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
    expect(targetSong).toBeDefined();
    expect(otherSong).toBeDefined();
    const songId = targetSong?.songId ?? "";
    const otherSongId = otherSong?.songId ?? "";

    // Gate daemon.prepare for race-open.wav so we can submit an edit mid-prepare!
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
    service.daemon.prepare = async (audioPath, sig) => {
      if (!gatedOnce && audioPath.endsWith("race-open.wav")) {
        gatedOnce = true;
        notifyPrepareStarted();
        await prepareGate;
      }
      return await origPrepare(audioPath, sig);
    };

    const openPromise = apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    await prepareStarted;

    // 1. Trigger another host load under maxActiveHosts=1 while songId has openingCount > 0:
    //    the mid-open host MUST NOT be closed by LRU eviction!
    await apiJson(`/api/tempo/songs/${otherSongId}`);

    // 2. Submit POST .../edit adding a beat at 2.0 s while daemon.prepare is STILL paused!
    const editMidOpen = await apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${songId}/edit`,
      {
        method: "POST",
        body: JSON.stringify({
          op: "upsert_beat",
          beat: { id: "beat_mid_open_2s", timeSec: 2.0, source: "user" },
        }),
      },
    );
    expect(
      editMidOpen.state.beats.some((b) => b.id === "beat_mid_open_2s" && b.timeSec === 2),
    ).toBe(true);

    // 3. Release daemon.prepare: openSongSession MUST bind audio without running draft_loaded(replace: true)!
    releasePrepare?.();
    const openResult = await openPromise;
    expect(openResult.state.audio?.songId).toBe(songId);
    expect(openResult.state.durationSec).toBeCloseTo(6, 1);
    expect(openResult.state.beats.some((b) => b.id === "beat_mid_open_2s" && b.timeSec === 2)).toBe(
      true,
    );

    // 4. Verify persisted .jsonl trace replays identically with beat at 2.0 s!
    const tracePath = service.store.tracePathFor(songId);
    const persistedEvents = await service.store.traceWriter.read(tracePath);
    const replayed = foldTrace(persistedEvents);
    expect(replayed.beats.get("beat_mid_open_2s")?.timeSec).toBe(2.0);
    expect(replayed.durationSec).toBeCloseTo(6, 1);
  });

  it("[Stage 7] evicts stale SongSessionHost on trace rotation (10s->60s and same-size middle-byte edit) and recovers nextStateDir traces", {
    timeout: 25_000,
  }, async () => {
    const { root, wsDir, service, apiJson } = await createTestHarness();
    const trackPath = join(wsDir, "replaceable.wav");
    await writeFile(
      trackPath,
      buildSyntheticWav({ durationSec: 10, clickTimesSec: regularClicks(0.5, 9.5, 1.0) }),
    );

    // 1. Open 10s source & edit a beat
    const ws1 = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace");
    const songId = ws1.songs[0]?.songId ?? "";
    await apiJson(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });
    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "upsert_beat",
        beat: { id: "beat_v1", timeSec: 1.25, source: "user" },
      }),
    });

    // 2. Replace 10s source with 60s source -> reopen workspace -> open song -> move/add beat -> reopen in fresh service!
    await writeFile(
      trackPath,
      buildSyntheticWav({ durationSec: 60, clickTimesSec: regularClicks(0.5, 12.0, 0.5) }),
    );
    await apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDir }),
    });
    const open60 = await apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(open60.state.durationSec).toBeCloseTo(60, 1);
    expect(open60.state.beats.some((b) => b.id === "beat_v1")).toBe(false);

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
          beat: { id: "beat_60_u", timeSec: 0.55, source: "user" },
        }),
      });
    }

    // Fresh service reopen: .jsonl MUST start at seq: 0 with audio_bound for the 60s recording!
    await service.close();
    const freshHarness = await createTestHarness(wsDir);
    await freshHarness.apiJson("/api/tempo/workspace");
    const traceEvents60 = await freshHarness.service.store.traceWriter.read(
      freshHarness.service.store.tracePathFor(songId),
    );
    expect(traceEvents60[0]?.seq).toBe(0);
    expect(traceEvents60[0]?.type).toBe("audio_bound");
    const reopened60 = await freshHarness.apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(reopened60.state.durationSec).toBeCloseTo(60, 1);
    expect(reopened60.state.beats.some((b) => Math.abs(b.timeSec - 0.55) < 1e-4)).toBe(true);

    // 3. Same-size middle-byte overwrite (> 128 KB so old 64KB head/tail sample would have missed it!):
    const raw60 = Buffer.from(await readFile(trackPath));
    expect(raw60.byteLength).toBeGreaterThan(200_000);
    const midIdx = Math.floor(raw60.byteLength / 2);
    raw60[midIdx] = ((raw60[midIdx] ?? 0) ^ 0xff) & 0xff;
    await writeFile(trackPath, raw60);

    await freshHarness.apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDir }),
    });
    const afterMidEdit = await freshHarness.apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(afterMidEdit.state.beats.some((b) => Math.abs(b.timeSec - 0.55) < 1e-4)).toBe(false);
    const traceAfterMid = await freshHarness.service.store.traceWriter.read(
      freshHarness.service.store.tracePathFor(songId),
    );
    expect(traceAfterMid[0]?.seq).toBe(0);
    expect(traceAfterMid[0]?.type).toBe("audio_bound");

    // 4. Switching from Workspace A to Workspace B where Workspace B has traces/ without workspace.json
    //    validates against nextStateDir (never failing against Workspace A's stateDir)!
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
    await freshHarness.apiJson(`/api/tempo/songs/${songBId}/open`, { method: "POST", body: "{}" });
    await freshHarness.apiJson(`/api/tempo/songs/${songBId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "ready", ready: true }),
    });
    // Switch back to wsDir, delete wsDirB's workspace.json while keeping traces/, then switch to wsDirB!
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

  it("[Stage 7] scopes songId by workspace realpath, enforces 409 X-Tempo-Workspace-Dir, checks realpath extensions, keeps GET read-only, restricts remote mutations, maps all EnsomiError codes, and deduplicates daemon close()", {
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

    // 1. Canonical realpath extension check: symlink named trick.wav -> notes.txt MUST be ignored/rejected!
    const secretTxt = join(root, "notes.txt");
    await writeFile(secretTxt, "not an audio file");
    await symlink(secretTxt, join(folderA, "trick.wav"));

    const wsA = await apiJson<{ workspaceDir: string; songs: TempoSongSummary[] }>(
      "/api/tempo/workspace/open",
      { method: "POST", body: JSON.stringify({ dir: folderA }) },
    );
    expect(wsA.songs.map((s) => s.fileName)).toEqual(["song.wav"]);
    const songIdA = wsA.songs[0]?.songId ?? "";

    // Importing trick.wav directly also fails canonical realpath extension check!
    const badImport = await fetch(`${origin}/api/tempo/workspace/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Beatmap-Lens-Local": "1" },
      body: JSON.stringify({ paths: [join(folderA, "trick.wav")] }),
    });
    expect(badImport.status).toBe(400);

    // 2. folderB/song.wav MUST receive a distinct workspace-scoped songId!
    const wsB = await apiJson<{ workspaceDir: string; songs: TempoSongSummary[] }>(
      "/api/tempo/workspace/open",
      { method: "POST", body: JSON.stringify({ dir: folderB }) },
    );
    const songIdB = wsB.songs[0]?.songId ?? "";
    expect(songIdB).not.toBe(songIdA);

    // 3. Multi-tab X-Tempo-Workspace-Dir guard: stale Tab A header -> 409 Conflict!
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

    // Matching X-Tempo-Workspace-Dir succeeds cleanly!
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

    const okOpenInputAliasB = await fetch(`${origin}/api/tempo/songs/${songIdB}/open`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Beatmap-Lens-Local": "1",
        "X-Tempo-Workspace-Dir": encodeURIComponent(folderB),
      },
      body: "{}",
    });
    expect(okOpenInputAliasB.status).toBe(200);
    await okOpenInputAliasB.json();

    // 4. GET /api/tempo/songs/:songId is strictly read-only on workspace.json!
    const manifestPathB = join(wsB.workspaceDir, ".ensomi-tempo", "workspace.json");
    const rawBeforeGet = await readFile(manifestPathB, "utf8");
    const getRes = await fetch(`${origin}/api/tempo/songs/${songIdB}`);
    expect(getRes.status).toBe(200);
    await getRes.json();
    const rawAfterGet = await readFile(manifestPathB, "utf8");
    expect(rawAfterGet).toBe(rawBeforeGet);

    // 5. allowRemote: true WITHOUT allowRemoteMutations: true blocks remote POST even with header!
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

    // 6. Custom caller IDs like "introChorus" NEVER leak in EnsomiError HTTP responses!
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
    expect(customIdErrBody.error).toBe("Invalid section edit for the current song boundaries.");

    // 7. Concurrent daemon.close() shares closingPromise and stdin error rejects pending RPCs immediately!
    const dClient = new TempoDaemonClient({
      env: { ...process.env, TEMPO_ANALYZER_BACKEND: "dsp" },
    });
    await dClient.request("ping", {});
    const pClose1 = dClient.close();
    const pClose2 = dClient.close();
    await Promise.all([pClose1, pClose2]);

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

  it("[Stage 9 #1] re-verifies workspace identity after streaming body read and inside getOrLoadHost (409 Conflict, zero cross-workspace bleed)", {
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

    // Both workspaces persist the SAME legacy songId ("shared-legacy12") in workspace.json!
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

    // Helper to stream a POST body in 2 halves while switching workspace mid-stream!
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
          // Write first half of JSON body so server entershandleInternal & awaits readJsonBody(request)!
          req.write('{"op":"upsert_beat",', "utf8", () => {
            void (async () => {
              await new Promise((r) => setTimeout(r, 25));
              // Switch active workspace to wsDirB mid-body-stream!
              await apiJson("/api/tempo/workspace/open", {
                method: "POST",
                body: JSON.stringify({ dir: wsDirB }),
              });
              req.end('"beat":{"id":"beat_cross_ws_leak","timeSec":1.5,"source":"user"}}', "utf8");
            })().catch(rejectReq);
          });
        },
      );

    // 1. With X-Tempo-Workspace-Dir header -> 409 Conflict after body finishes streaming!
    const resWithHdr = await sendSplitEditWhileSwitching(true);
    expect(resWithHdr.statusCode).toBe(409);
    expect(resWithHdr.body.name).toBe("ConflictError");

    // 2. Switch back to wsDirA, then stream WITHOUT X-Tempo-Workspace-Dir header -> STILL 409 Conflict!
    await apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDirA }),
    });
    const resWithoutHdr = await sendSplitEditWhileSwitching(false);
    expect(resWithoutHdr.statusCode).toBe(409);
    expect(resWithoutHdr.body.name).toBe("ConflictError");

    // Verify Workspace B's trace was NEVER created or polluted with `beat_cross_ws_leak`!
    const tracePathB = join(wsDirB, ".ensomi-tempo", "traces", `${sharedSongId}.jsonl`);
    expect(existsSync(tracePathB)).toBe(false);
    const getB = await apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${sharedSongId}`,
    );
    expect(getB.state.beats.some((b) => b.id === "beat_cross_ws_leak")).toBe(false);
    await service.close();
  });

  it("[Stage 9 #2] blocks in-flight SongSessionHost writes after trace rotation and forwards audioSha256 to daemon", {
    timeout: 20_000,
  }, async () => {
    const { wsDir, origin, service, apiJson } = await createTestHarness();
    const audioPath = join(wsDir, "rotatable.wav");
    const wavV1 = buildSyntheticWav({ durationSec: 4, clickTimesSec: [1.0, 2.0, 3.0] });
    const wavV2 = buildSyntheticWav({
      durationSec: 12,
      clickTimesSec: regularClicks(0.5, 11.5, 1.0),
    });
    await writeFile(audioPath, wavV1);

    const fpV1 = await computeAudioFingerprint(audioPath);
    const ws1 = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDir }),
    });
    const songId = ws1.songs[0]?.songId ?? "";

    // Gate daemon.prepare on wavV1 and capture forwarded audioSha256!
    const origPrepare = service.daemon.prepare.bind(service.daemon);
    const seenPrepareShas: Array<string | undefined> = [];
    let releaseV1Prepare = () => {};
    const v1PrepareGate = new Promise<void>((r) => {
      releaseV1Prepare = r;
    });
    let notifyV1PrepareStarted = () => {};
    const v1PrepareStarted = new Promise<void>((r) => {
      notifyV1PrepareStarted = r;
    });
    let interceptedOnce = false;
    service.daemon.prepare = async (p, sig, opts) => {
      seenPrepareShas.push(opts?.audioSha256);
      if (!interceptedOnce) {
        interceptedOnce = true;
        notifyV1PrepareStarted();
        await v1PrepareGate;
        // Return v1 metadata even though disk now has v2, simulating an in-flight v1 prepare finishing late!
        return {
          audioPath: p,
          durationSec: 4,
          sampleRate: 22050,
          channels: 1,
          providerKind: "rule",
        };
      }
      return await origPrepare(p, sig, opts);
    };

    const inflightOpenRes = fetch(`${origin}/api/tempo/songs/${songId}/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Beatmap-Lens-Local": "1" },
      body: "{}",
    });
    await v1PrepareStarted;
    expect(seenPrepareShas[0]).toBe(fpV1.audioSha256);

    // Replace audio on disk with wavV2 (12s) and rescan workspace -> rotates trace & marks old host disposed!
    await writeFile(audioPath, wavV2);
    const fpV2 = await computeAudioFingerprint(audioPath);
    await apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDir }),
    });

    // Release the stale v1 prepare: MUST abort with 409 Conflict and write ZERO bytes to tracePath!
    releaseV1Prepare();
    const staleOpenHttp = await inflightOpenRes;
    expect(staleOpenHttp.status).toBe(409);
    await staleOpenHttp.json();

    const tracePath = service.store.tracePathFor(songId);
    expect(existsSync(tracePath)).toBe(false);

    // Now open v2 cleanly: forwards fpV2.audioSha256 and records clean seq:0 audio_bound for 12s!
    const cleanOpenV2 = await apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${songId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(seenPrepareShas).toContain(fpV2.audioSha256);
    expect(cleanOpenV2.state.durationSec).toBeCloseTo(12, 1);
    const persisted = await service.store.traceWriter.read(tracePath);
    expect(persisted[0]?.seq).toBe(0);
    expect(persisted[0]?.type).toBe("audio_bound");
    expect((persisted[0]?.payload as { durationSec?: number })?.durationSec).toBeCloseTo(12, 1);
  });

  it("[Stage 9 #3] performs strictly ZERO disk writes on GET /api/tempo/* across cold folders and torn .jsonl tails", {
    timeout: 20_000,
  }, async () => {
    // 1. Cold uninitialized folder (NO .ensomi-tempo directory on disk):
    const { root, wsDir: coldDir, origin } = await createTestHarness();
    const wavBytes = buildSyntheticWav({ durationSec: 3, clickTimesSec: [0.5, 1.5, 2.5] });
    await writeFile(join(coldDir, "cold-track.wav"), wavBytes);
    expect(existsSync(join(coldDir, ".ensomi-tempo"))).toBe(false);

    const coldWsRes = await fetch(`${origin}/api/tempo/workspace`);
    expect(coldWsRes.status).toBe(200);
    const coldWs = (await coldWsRes.json()) as { songs: TempoSongSummary[] };
    const coldSongId = coldWs.songs[0]?.songId ?? "";
    expect(coldSongId.length).toBeGreaterThan(0);

    const coldSongRes = await fetch(`${origin}/api/tempo/songs/${coldSongId}`);
    expect(coldSongRes.status).toBe(200);
    await coldSongRes.json();

    const coldAudioRes = await fetch(`${origin}/api/tempo/songs/${coldSongId}/audio`);
    expect(coldAudioRes.status).toBe(200);
    await coldAudioRes.arrayBuffer();

    const coldAuditionRes = await fetch(
      `${origin}/api/tempo/songs/${coldSongId}/audition?t0=0.2&t1=1.2&filter=mix`,
    );
    expect(coldAuditionRes.status).toBe(200);
    await coldAuditionRes.arrayBuffer();

    // Verify coldDir still has ZERO .ensomi-tempo directory or extra files!
    expect(existsSync(join(coldDir, ".ensomi-tempo"))).toBe(false);
    expect(await readdir(coldDir)).toEqual(["cold-track.wav"]);

    // 2. Open initialized folder with a torn trailing line in `<songId>.jsonl`:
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
        beat: { id: "beat_before_tear", timeSec: 1.23, source: "user" },
      }),
    });
    await initHarness.service.close();

    const manifestPath = join(tornDir, ".ensomi-tempo", "workspace.json");
    const tracePath = join(tornDir, ".ensomi-tempo", "traces", `${tornSongId}.jsonl`);
    await appendFile(tracePath, '{"schemaVersion":"0.2","seq":777,"id":"unterminated_torn_tail');

    const manifestBytesBefore = await readFile(manifestPath);
    const traceBytesBefore = await readFile(tracePath);

    // Mount a fresh cold service on tornDir and issue GET /workspace and GET /songs/:songId!
    const readOnlyHarness = await createTestHarness(tornDir);
    const getWsRes = await fetch(`${readOnlyHarness.origin}/api/tempo/workspace`);
    expect(getWsRes.status).toBe(200);
    await getWsRes.json();

    const getSongRes = await fetch(`${readOnlyHarness.origin}/api/tempo/songs/${tornSongId}`);
    expect(getSongRes.status).toBe(200);
    const getSongBody = (await getSongRes.json()) as { state: ReturnType<typeof serializeState> };
    expect(getSongBody.state.beats.some((b) => b.id === "beat_before_tear")).toBe(true);

    // Both workspace.json AND torn .jsonl bytes on disk MUST remain 100% untouched!
    expect(Buffer.compare(await readFile(manifestPath), manifestBytesBefore)).toBe(0);
    expect(Buffer.compare(await readFile(tracePath), traceBytesBefore)).toBe(0);

    // Subsequent mutating POST /edit heals the torn tail and appends cleanly!
    const postEdit = await readOnlyHarness.apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${tornSongId}/edit`,
      {
        method: "POST",
        body: JSON.stringify({
          op: "upsert_beat",
          beat: { id: "beat_after_heal", timeSec: 2.34, source: "user" },
        }),
      },
    );
    expect(postEdit.state.beats.some((b) => b.id === "beat_before_tear")).toBe(true);
    expect(postEdit.state.beats.some((b) => b.id === "beat_after_heal")).toBe(true);
    const healedRaw = await readFile(tracePath, "utf8");
    expect(healedRaw.endsWith("\n")).toBe(true);
    expect(healedRaw).not.toContain("unterminated_torn_tail");
  });

  it("[Stage 9 #4] smoothly upgrades legacy audioSha256Sample without rotating valid traces and recovers unique legacy <slug>-*.jsonl traces", {
    timeout: 20_000,
  }, async () => {
    const { root, apiJson } = await createTestHarness();

    // 1. Legacy manifest with `audioSha256Sample` ONLY (no `audioSha256`) + valid trace + `ready: true`!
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

    const seedCtrl = new SessionController({ provider: new ScriptedMockProvider() });
    await seedCtrl.bindAudio({ songId: legacySongId, durationSec: 8, sampleRate: 22050 });
    seedCtrl.loadDraft({ beats: [{ id: "b_legacy_1", timeSec: 1.0, source: "user" }] });
    seedCtrl.markReady("verified in legacy schema");
    await writeFile(legacyTracePath, seedCtrl.exportNdjson(), "utf8");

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
    expect(upgradedSong?.analyzed).toBe(true);
    expect(upgradedSong?.audioSha256).toBe(fullFp.audioSha256);

    // Zero `.superseded-*.bak` files created, and opening the song preserves `b_legacy_1` & `ready: true`!
    const traceDirFiles = await readdir(join(legacyDir, ".ensomi-tempo", "traces"));
    expect(traceDirFiles).toEqual([`${legacySongId}.jsonl`]);

    const openedUpgraded = await apiJson<{ state: ReturnType<typeof serializeState> }>(
      `/api/tempo/songs/${legacySongId}/open`,
      { method: "POST", body: "{}" },
    );
    expect(openedUpgraded.state.ready).toBe(true);
    expect(openedUpgraded.state.beats.some((b) => b.id === "b_legacy_1")).toBe(true);

    // 2. Delete `workspace.json` while keeping the legacy `<slug>-<legacyHash>.jsonl` trace!
    await rm(join(legacyDir, ".ensomi-tempo", "workspace.json"), { force: true });
    const recoveredWs = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: legacyDir }),
    });
    expect(recoveredWs.songs[0]?.songId).toBe(legacySongId);
    expect(recoveredWs.songs[0]?.ready).toBe(true);
    expect(recoveredWs.songs[0]?.analyzed).toBe(true);
  });

  it("[Stage 11 #2] serializes trace rotation inside TraceWriter mutex and aborts queued flushes via assertValid before appendFile", {
    timeout: 20_000,
  }, async () => {
    const { wsDir, service, apiJson } = await createTestHarness();
    const audioPath = join(wsDir, "mutex-rot.wav");
    const wavV1 = buildSyntheticWav({ durationSec: 4, clickTimesSec: [1.0, 2.0, 3.0] });
    const wavV2 = buildSyntheticWav({ durationSec: 8, clickTimesSec: [0.5, 1.5, 2.5, 3.5] });
    await writeFile(audioPath, wavV1);

    const ws = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: wsDir }),
    });
    const song = ws.songs[0] as TempoSongSummary;
    const songId = song.songId;
    const stateDir = service.store.currentStateDir as string;
    const tracePath = service.store.tracePathFor(songId);

    // Create a host bound to wavV1 and flush initial seq:0 edit.
    const ctrl = new SessionController({
      provider: new ScriptedMockProvider(),
      durationSec: 4,
    });
    cleanups.push(async () => ctrl.close());
    const hostV1 = new SongSessionHost({
      songId,
      boundStateDir: stateDir,
      boundWorkspaceDir: wsDir,
      tracePath,
      boundAudioSha256: song.audioSha256,
      boundTraceEpoch: service.store.traceEpochFor(songId),
      store: service.store,
      controller: ctrl,
      persistedCount: 0,
      traceWriter: service.store.traceWriter,
    });
    ctrl.applyEdit({ op: "upsert_beat", beat: { id: "b_v1_ok", timeSec: 1.0, source: "user" } });
    await hostV1.flushTrace();
    expect(existsSync(tracePath)).toBe(true);

    // Hold TraceWriter's per-tracePath mutex busy with a blocker op, queue a stale hostV1 flush,
    // AND rotate the trace via verifySongAudioFreshness while queued!
    let releaseMutex = () => {};
    const mutexGate = new Promise<void>((r) => {
      releaseMutex = r;
    });
    const blockingCtrl = new SessionController({
      provider: new ScriptedMockProvider(),
      initialEvents: ctrl.getState().events,
    });
    cleanups.push(async () => blockingCtrl.close());
    blockingCtrl.applyEdit({
      op: "upsert_beat",
      beat: { id: "b_v1_inflight", timeSec: 2.0, source: "user" },
    });
    const blockingDelta = blockingCtrl.getState().events.slice(1);

    let enteredBlocker = () => {};
    const blockerEntered = new Promise<void>((r) => {
      enteredBlocker = r;
    });
    const tailsMap = (
      service.store.traceWriter as unknown as { tails: Map<string, Promise<unknown>> }
    ).tails;
    const lockKey = tracePath;
    const gatePromise = Promise.resolve().then(async () => {
      enteredBlocker();
      await mutexGate;
    });
    tailsMap.set(lockKey, gatePromise);

    await blockerEntered;

    // Queue a valid pre-rotation append, then rotate, then a stale hostV1 flush!
    const preRotAppend = service.store.traceWriter.append(tracePath, blockingDelta, {
      expectedStateDir: stateDir,
    });

    // Stage stale event on hostV1 and start flushTrace() BEFORE rotation bumps traceEpoch,
    // so flushTrace() enters traceWriter.append and waits on the per-file mutex!
    ctrl.applyEdit({
      op: "upsert_beat",
      beat: { id: "b_v1_stale_after_rot", timeSec: 3.0, source: "user" },
    });
    const queuedStaleFlush = hostV1.flushTrace();

    // Now overwrite audio with wavV2 and trigger rotation (bumps epoch + queues traceWriter.rotate)!
    await writeFile(audioPath, wavV2);
    const rotPromise = service.store.verifySongAudioFreshness(songId);

    // Wait a tick so verifySongAudioFreshness bumps epoch and queues rotate behind queuedStaleFlush (or vice versa),
    // AND also queue a post-rotation append with hostV1's assertValid AFTER rotate in the mutex!
    await new Promise((r) => setTimeout(r, 20));
    const postRotAppend = service.store.traceWriter.append(tracePath, blockingDelta, {
      expectedStateDir: stateDir,
      assertValid: () => hostV1.assertValidBeforeWrite(),
    });

    releaseMutex();

    await preRotAppend;
    await expect(queuedStaleFlush).rejects.toMatchObject({ name: "ConflictError" });
    const rotResult = await rotPromise;
    expect(rotResult.rotated).toBe(true);
    expect(rotResult.backupPath).toBeDefined();
    await expect(postRotAppend).rejects.toMatchObject({ name: "ConflictError" });

    // Critical invariant: `<songId>.jsonl` MUST NOT exist after rotation, and backup has zero stale post-rotation events!
    expect(existsSync(tracePath)).toBe(false);
    const backupEvents = parseTraceNdjson(await readFile(rotResult.backupPath as string, "utf8"));
    expect(backupEvents.map((e) => e.seq)).toEqual([0, 1]);
    expect(foldTrace(backupEvents).beats.has("b_v1_stale_after_rot")).toBe(false);
  });

  it("[Stage 11 #3] defers traceEpoch on persist:false scans, ignores stale .jsonl on GET /songs/:songId without caching a host, and advances epoch + rotates on first mutating POST", {
    timeout: 20_000,
  }, async () => {
    const { root, origin, service, apiJson } = await createTestHarness();
    const deferredDir = join(root, "deferred-rot-ws");
    await mkdir(deferredDir, { recursive: true });
    const audioPath = join(deferredDir, "deferred.wav");
    const wavV1 = buildSyntheticWav({ durationSec: 4, clickTimesSec: [1.0, 2.0, 3.0] });
    const wavV2 = buildSyntheticWav({ durationSec: 9, clickTimesSec: [0.5, 1.5, 2.5, 3.5] });
    await writeFile(audioPath, wavV1);

    const openedV1 = await apiJson<{ songs: TempoSongSummary[] }>("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: deferredDir }),
    });
    const songId = openedV1.songs[0]?.songId ?? "";
    await apiJson(`/api/tempo/songs/${songId}/open`, { method: "POST", body: "{}" });
    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "upsert_beat",
        beat: { id: "beat_stale_v1", timeSec: 1.5, source: "user" },
      }),
    });
    await apiJson(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({ action: "ready", ready: true }),
    });

    expect(service.store.traceEpochFor(songId)).toBe(0);
    expect(service.activeHostCount).toBe(1);
    const tracesDir = join(deferredDir, ".ensomi-tempo", "traces");

    // Overwrite audio with wavV2 on disk, then run read-only `GET /api/tempo/workspace?dir=...` (`persist: false`)!
    await writeFile(audioPath, wavV2);
    const getWs = await apiJson<{ songs: TempoSongSummary[] }>(
      `/api/tempo/workspace?dir=${encodeURIComponent(deferredDir)}`,
    );
    expect(service.store.traceEpochFor(songId)).toBe(0);
    expect(getWs.songs[0]?.pendingTraceRotation).toBe(true);
    expect(getWs.songs[0]?.ready).toBe(false);
    expect(getWs.songs[0]?.analyzed).toBe(false);
    expect(await readdir(tracesDir)).toEqual([`${songId}.jsonl`]);

    // Also verify on a cold read-only service that GET /songs/:songId ignores stale .jsonl AND caches ZERO hosts!
    const coldReadHarness = await createTestHarness(deferredDir);
    const coldWsRes = await fetch(`${coldReadHarness.origin}/api/tempo/workspace`);
    expect(coldWsRes.status).toBe(200);
    const coldWsBody = (await coldWsRes.json()) as { songs: TempoSongSummary[] };
    expect(coldWsBody.songs[0]?.pendingTraceRotation).toBe(true);
    expect(coldReadHarness.service.store.traceEpochFor(songId)).toBe(0);

    const coldSongRes = await fetch(`${coldReadHarness.origin}/api/tempo/songs/${songId}`);
    expect(coldSongRes.status).toBe(200);
    const coldSongBody = (await coldSongRes.json()) as {
      song: TempoSongSummary;
      state: ReturnType<typeof serializeState>;
    };
    expect(coldSongBody.state.beats).toEqual([]);
    expect(coldSongBody.state.ready).toBe(false);
    expect(coldSongBody.song.ready).toBe(false);
    expect(coldReadHarness.service.activeHostCount).toBe(0);
    expect(coldReadHarness.service.store.traceEpochFor(songId)).toBe(0);
    expect(await readdir(tracesDir)).toEqual([`${songId}.jsonl`]);

    // Also verify GET /songs/:songId on `service` (which STILL has the prior v1 host in `hosts`!) ignores stale v1!
    const liveGetSongRes = await fetch(`${origin}/api/tempo/songs/${songId}`);
    expect(liveGetSongRes.status).toBe(200);
    const liveGetSongBody = (await liveGetSongRes.json()) as {
      state: ReturnType<typeof serializeState>;
    };
    expect(liveGetSongBody.state.beats).toEqual([]);
    expect(liveGetSongBody.state.ready).toBe(false);
    expect(service.store.traceEpochFor(songId)).toBe(0);
    expect(await readdir(tracesDir)).toEqual([`${songId}.jsonl`]);

    // Now execute the first mutating POST (`/edit`): MUST advance traceEpoch to 1, invalidate prior host,
    // rotate stale `<songId>.jsonl` -> `.superseded-*.bak`, and write ONLY the fresh v2 edit!
    const postMut = await apiJson<{
      song: TempoSongSummary;
      state: ReturnType<typeof serializeState>;
    }>(`/api/tempo/songs/${songId}/edit`, {
      method: "POST",
      body: JSON.stringify({
        op: "upsert_beat",
        beat: { id: "beat_fresh_v2", timeSec: 2.25, source: "user" },
      }),
    });
    expect(service.store.traceEpochFor(songId)).toBe(1);
    expect(service.store.getSong(songId).pendingTraceRotation).toBeUndefined();
    expect(postMut.state.beats.map((b) => b.id)).toEqual(["beat_fresh_v2"]);
    expect(postMut.state.ready).toBe(false);

    const filesAfterPost = await readdir(tracesDir);
    expect(filesAfterPost.some((f) => f === `${songId}.jsonl`)).toBe(true);
    expect(
      filesAfterPost.some((f) => f.startsWith(`${songId}.jsonl.superseded-`) && f.endsWith(".bak")),
    ).toBe(true);
    const freshEvents = await service.store.traceWriter.read(join(tracesDir, `${songId}.jsonl`));
    expect(freshEvents.length).toBe(1);
    expect(foldTrace(freshEvents).beats.has("beat_stale_v1")).toBe(false);
    expect(foldTrace(freshEvents).beats.has("beat_fresh_v2")).toBe(true);
  });

  it("[Stage 11 #4] re-checks expectedStateDir & expectedWorkspaceDir inside store lock for importUploadedStream, importUploadedBuffer, importPaths, and updateSongFromState", {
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

    // 1. Mid-stream workspace switch during binary `POST /api/tempo/workspace/upload?name=midstream.wav`:
    //    must unlink temp file, NOT publish `midstream.wav` into wsA or wsB, and return 409 Conflict!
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

    // 2. `importUploadedBuffer` rejected with ConflictError & unlinks temp file if workspace mismatches inside lock!
    await expect(
      service.store.importUploadedBuffer("buffer-race.wav", wavBytes, {
        target: targetA,
        expectedStateDir: targetA.stateDir,
        expectedWorkspaceDir: targetA.workspaceDir,
      }),
    ).rejects.toMatchObject({ name: "ConflictError" });
    expect((await readdir(wsA)).filter((f) => f !== ".ensomi-tempo")).toEqual(["seed-a.wav"]);

    // 3. `importPaths` with `copyIntoWorkspace: true` rejected with ConflictError & zero copied files when workspace switched!
    await expect(
      service.store.importPaths({
        paths: [extWav],
        copyIntoWorkspace: true,
        target: targetA,
        expectedStateDir: targetA.stateDir,
        expectedWorkspaceDir: targetA.workspaceDir,
      }),
    ).rejects.toMatchObject({ name: "ConflictError" });
    expect((await readdir(wsA)).filter((f) => f !== ".ensomi-tempo")).toEqual(["seed-a.wav"]);

    // 4. `updateSongFromState` with shared songId across workspaces rejects with ConflictError instead of mutating wsB!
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
    const fakeCtrlA = new SessionController({
      provider: new ScriptedMockProvider(),
      durationSec: 3,
    });
    fakeCtrlA.markReady("ready in A");
    cleanups.push(async () => fakeCtrlA.close());

    await expect(
      service.store.updateSongFromState("shared-guard-song", fakeCtrlA.getState(), undefined, {
        expectedStateDir: targetA.stateDir,
        expectedWorkspaceDir: targetA.workspaceDir,
      }),
    ).rejects.toMatchObject({ name: "ConflictError" });
    expect(service.store.getSong("shared-guard-song").ready).toBe(false);
  });

  it("[Stage 11 #5] renders GET /audition strictly in memory with 12-entry LRU cache (zero disk writes) while POST /export clip writes to clips/", {
    timeout: 25_000,
  }, async () => {
    expect(MAX_AUDITION_CACHE_ENTRIES).toBe(12);
    const { root, wsDir: coldDir, origin, service, apiJson } = await createTestHarness();
    const wavBytes = buildSyntheticWav({
      durationSec: 16,
      clickTimesSec: regularClicks(0.5, 15.5, 1.0),
      channels: 2,
    });
    await writeFile(join(coldDir, "audition-mem.wav"), wavBytes);

    const tmpBefore = new Set(
      (await readdir(tmpdir())).filter((n) => n.startsWith("ensomi-audition-")),
    );

    // 1. Cold workspace GET /audition + Range 206 + HEAD -> ZERO disk files/dirs created!
    const coldWs = (await (await fetch(`${origin}/api/tempo/workspace`)).json()) as {
      songs: TempoSongSummary[];
    };
    const songId = coldWs.songs[0]?.songId ?? "";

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

    const fullAud = await fetch(
      `${origin}/api/tempo/songs/${songId}/audition?t0=0.5&t1=1.5&filter=mix`,
    );
    expect(fullAud.status).toBe(200);
    const fullWav = Buffer.from(await fullAud.arrayBuffer());
    expect(fullWav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(renderCalls).toBe(1);
    expect(seenOutputPaths).toEqual([undefined]);

    // Repeat GET + Range 206 + HEAD hit in-memory LRU cache with zero daemon calls!
    const rangeAud = await fetch(
      `${origin}/api/tempo/songs/${songId}/audition?t0=0.5&t1=1.5&filter=mix`,
      { headers: { Range: "bytes=0-43" } },
    );
    expect(rangeAud.status).toBe(206);
    expect(Buffer.from(await rangeAud.arrayBuffer()).byteLength).toBe(44);

    const headAud = await fetch(
      `${origin}/api/tempo/songs/${songId}/audition?t0=0.5&t1=1.5&filter=mix`,
      { method: "HEAD" },
    );
    expect(headAud.status).toBe(200);
    expect(headAud.headers.get("content-length")).toBe(String(fullWav.byteLength));
    expect(renderCalls).toBe(1);

    expect(existsSync(join(coldDir, ".ensomi-tempo"))).toBe(false);
    expect(await readdir(coldDir)).toEqual(["audition-mem.wav"]);
    const tmpAfterCold = (await readdir(tmpdir())).filter(
      (n) => n.startsWith("ensomi-audition-") && !tmpBefore.has(n),
    );
    expect(tmpAfterCold).toEqual([]);

    // 2. Open workspace (`persist: true`) and exercise 13 distinct slices to verify LRU cap = 12 & zero `.cache` dir!
    await apiJson("/api/tempo/workspace/open", {
      method: "POST",
      body: JSON.stringify({ dir: coldDir }),
    });
    const stateDir = service.store.currentStateDir as string;

    // Slice 0 (`[0.5, 1.5)`) is already cached (#1). Render slices 1..11 (11 more -> total 12 entries).
    for (let i = 1; i <= 11; i += 1) {
      const r = await fetch(
        `${origin}/api/tempo/songs/${songId}/audition?t0=${i}&t1=${i + 0.5}&filter=mix`,
      );
      expect(r.status).toBe(200);
      await r.arrayBuffer();
    }
    expect(renderCalls).toBe(12);

    // Touch slice 0 (`[0.5, 1.5)`) so slice 1 (`[1, 1.5)`) becomes least-recently-used, then render slice 12!
    await (
      await fetch(`${origin}/api/tempo/songs/${songId}/audition?t0=0.5&t1=1.5&filter=mix`)
    ).arrayBuffer();
    expect(renderCalls).toBe(12);

    await (
      await fetch(`${origin}/api/tempo/songs/${songId}/audition?t0=12&t1=12.5&filter=mix`)
    ).arrayBuffer();
    expect(renderCalls).toBe(13);

    // Slice 0 is STILL cached (no new render), whereas evicted slice 1 re-renders!
    await (
      await fetch(`${origin}/api/tempo/songs/${songId}/audition?t0=0.5&t1=1.5&filter=mix`)
    ).arrayBuffer();
    expect(renderCalls).toBe(13);

    await (
      await fetch(`${origin}/api/tempo/songs/${songId}/audition?t0=1&t1=1.5&filter=mix`)
    ).arrayBuffer();
    expect(renderCalls).toBe(14);

    // Zero `.cache`, `.wav`, or `.meta.json` created inside `.ensomi-tempo` by GET /audition!
    expect(existsSync(join(stateDir, ".cache"))).toBe(false);
    expect(await readdir(join(stateDir, "clips"))).toEqual([]);

    // 3. POST /export with `format: "clip"` continues writing `.wav` to `.ensomi-tempo/clips/`!
    const clipExport = await apiJson<{ clipPath: string; fileName: string }>(
      `/api/tempo/songs/${songId}/export`,
      {
        method: "POST",
        body: JSON.stringify({ format: "clip", t0: 0.5, t1: 1.5, filter: "mix" }),
      },
    );
    expect(existsSync(clipExport.clipPath)).toBe(true);
    expect(await readdir(join(stateDir, "clips"))).toEqual([clipExport.fileName]);
    void root;
  });

  it("[Stage 11 #6] checks exact <newSongId>.jsonl and <legacyRealpathSongId>.jsonl before alias stem filtering in manifest-missing recovery", {
    timeout: 20_000,
  }, async () => {
    const { root, apiJson } = await createTestHarness();
    const sharedSourceDir = join(root, "canonical-sources");
    await mkdir(sharedSourceDir, { recursive: true });
    const originalWav = join(sharedSourceDir, "original.wav");
    await writeFile(
      originalWav,
      buildSyntheticWav({ durationSec: 6, clickTimesSec: [1.0, 2.0, 3.0, 4.0, 5.0] }),
    );
    const canonicalOriginal = await realpath(originalWav);

    // 1. Symlink `alias.wav -> original.wav` with `<legacyRealpathSongId>.jsonl` (`original-<sha256_8>.jsonl`)
    //    PLUS an unrelated `alias-00000000.jsonl` distraction in `traces/`, and NO `workspace.json`!
    const wsLegacySym = join(root, "ws-symlink-legacy-id");
    await mkdir(join(wsLegacySym, ".ensomi-tempo", "traces"), { recursive: true });
    await symlink(canonicalOriginal, join(wsLegacySym, "alias.wav"));
    const canonicalWsLegacy = await realpath(wsLegacySym);
    const legacyRealpathId = deriveLegacySongId(canonicalWsLegacy, canonicalOriginal);
    expect(legacyRealpathId.startsWith("original-")).toBe(true);

    const realpathCtrl = new SessionController({ provider: new ScriptedMockProvider() });
    await realpathCtrl.bindAudio({ songId: legacyRealpathId, durationSec: 6, sampleRate: 22050 });
    realpathCtrl.loadDraft({
      beats: [{ id: "b_from_realpath_legacy", timeSec: 1.0, source: "user" }],
    });
    realpathCtrl.markReady("verified via realpath legacy id");
    await writeFile(
      join(wsLegacySym, ".ensomi-tempo", "traces", `${legacyRealpathId}.jsonl`),
      realpathCtrl.exportNdjson(),
      "utf8",
    );

    const distractionCtrl = new SessionController({ provider: new ScriptedMockProvider() });
    await distractionCtrl.bindAudio({
      songId: "alias-00000000",
      durationSec: 6,
      sampleRate: 22050,
    });
    await writeFile(
      join(wsLegacySym, ".ensomi-tempo", "traces", "alias-00000000.jsonl"),
      distractionCtrl.exportNdjson(),
      "utf8",
    );

    const recoveredLegacy = await apiJson<{ songs: TempoSongSummary[] }>(
      "/api/tempo/workspace/open",
      {
        method: "POST",
        body: JSON.stringify({ dir: wsLegacySym }),
      },
    );
    expect(recoveredLegacy.songs.length).toBe(1);
    expect(recoveredLegacy.songs[0]?.songId).toBe(legacyRealpathId);
    expect(recoveredLegacy.songs[0]?.ready).toBe(true);
    expect(recoveredLegacy.songs[0]?.analyzed).toBe(true);

    // 2. Symlink `alias.wav -> original.wav` with `<newSongId>.jsonl` (`original-<sha1_8>.jsonl`)
    //    PLUS `alias-11111111.jsonl` in `traces/`, and NO `workspace.json`!
    const wsNewSym = join(root, "ws-symlink-new-id");
    await mkdir(join(wsNewSym, ".ensomi-tempo", "traces"), { recursive: true });
    await symlink(canonicalOriginal, join(wsNewSym, "alias.wav"));
    const canonicalWsNew = await realpath(wsNewSym);
    const newRealpathId = deriveSongId(canonicalWsNew, canonicalOriginal);
    expect(newRealpathId.startsWith("original-")).toBe(true);

    const newIdCtrl = new SessionController({ provider: new ScriptedMockProvider() });
    await newIdCtrl.bindAudio({ songId: newRealpathId, durationSec: 6, sampleRate: 22050 });
    newIdCtrl.markReady("verified via new realpath id");
    await writeFile(
      join(wsNewSym, ".ensomi-tempo", "traces", `${newRealpathId}.jsonl`),
      newIdCtrl.exportNdjson(),
      "utf8",
    );
    await writeFile(
      join(wsNewSym, ".ensomi-tempo", "traces", "alias-11111111.jsonl"),
      distractionCtrl.exportNdjson(),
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
});
