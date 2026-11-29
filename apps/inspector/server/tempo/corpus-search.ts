import { existsSync } from "node:fs";
import { open, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { isSupportedAudioFileName } from "./workspace-store.ts";

export type CorpusSourceId = "hard-songs" | "mania-4k" | "std-taiko" | "custom";

export interface CorpusRootConfig {
  dir: string;
  source: CorpusSourceId;
  sourceLabel: string;
}

export interface CorpusTrackItem {
  id: string;
  title: string;
  artist: string;
  creator: string;
  displayTitle: string;
  audioPath: string;
  source: CorpusSourceId;
  sourceLabel: string;
}

export interface CorpusSearchResponse {
  query: string;
  source: string;
  totalMatched: number;
  totalIndexed: number;
  items: CorpusTrackItem[];
}

const OSU_FILENAME_RE = /^(.*?) - (.*?) \(([^()]*)\) \[.*\]\.osu$/i;
const AUDIO_FILENAME_LINE_RE = /^AudioFilename:\s*(.+)$/im;
const HITSOUND_STEM_RE =
  /^(?:(?:normal|soft|drum|nightcore|taiko)-(?:hit|slider|spin)|applause|combobreak|failsound|sectionpass|sectionfail|count\d|go|ready)/i;
const COMPRESSED_AUDIO_EXTS = new Set([".mp3", ".ogg", ".opus", ".m4a", ".flac"]);

export function defaultCorpusRoots(env: NodeJS.ProcessEnv = process.env): CorpusRootConfig[] {
  const customEnv = env.TEMPO_CORPUS_DIRS?.trim();
  if (customEnv) {
    return customEnv
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((dir) => ({
        dir: resolve(dir),
        source: "custom" as const,
        sourceLabel: basename(dir) || "Corpus",
      }));
  }
  const home = homedir();
  const modelDir = env.ENSOMI_MODEL_DIR ?? join(home, "ensomi", "ensomi-model");
  return [
    {
      dir: join(home, "Downloads", "hard-songs"),
      source: "hard-songs",
      sourceLabel: "Hard Songs",
    },
    {
      dir: join(modelDir, "dataset", "0"),
      source: "mania-4k",
      sourceLabel: "Mania",
    },
    {
      dir: join(modelDir, "dataset", "std-taiko"),
      source: "std-taiko",
      sourceLabel: "Std / Taiko",
    },
  ];
}

function isLikelyHitsoundFile(fileName: string): boolean {
  const stem = basename(fileName, extname(fileName));
  return HITSOUND_STEM_RE.test(stem);
}

async function readOsuAudioFilename(osuPath: string): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(osuPath, "r");
    const buf = Buffer.allocUnsafe(1536);
    const { bytesRead } = await fh.read(buf, 0, 1536, 0);
    const head = buf.subarray(0, bytesRead).toString("utf8");
    const m = AUDIO_FILENAME_LINE_RE.exec(head);
    const candidate = m?.[1]?.trim();
    return candidate && candidate.length > 0 ? candidate : null;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function indexBeatmapSetFolder(
  setDir: string,
  setId: string,
  files: readonly string[],
  root: CorpusRootConfig,
): Promise<(CorpusTrackItem & { searchLower: string }) | null> {
  const osuFiles = files.filter((f) => f.toLowerCase().endsWith(".osu"));
  const audioCandidates = files.filter(
    (f) => isSupportedAudioFileName(f) && !isLikelyHitsoundFile(f),
  );
  if (audioCandidates.length === 0) {
    // Fallback if song audio happened to match a generic name
    const allAudio = files.filter((f) => isSupportedAudioFileName(f));
    if (allAudio.length === 0) return null;
    audioCandidates.push(...allAudio);
  }

  let chosenAudio: string | undefined;
  const compressed = audioCandidates.filter((f) =>
    COMPRESSED_AUDIO_EXTS.has(extname(f).toLowerCase()),
  );
  if (compressed.length === 1) {
    chosenAudio = compressed[0];
  } else if (osuFiles[0]) {
    const declared = await readOsuAudioFilename(join(setDir, osuFiles[0]));
    if (declared) {
      const exact = files.find((f) => f.toLowerCase() === declared.toLowerCase());
      if (exact && isSupportedAudioFileName(exact)) {
        chosenAudio = exact;
      }
    }
  }
  if (!chosenAudio) {
    const exactAudioStem = compressed.find(
      (f) => basename(f, extname(f)).toLowerCase() === "audio",
    );
    chosenAudio = exactAudioStem ?? compressed[0] ?? audioCandidates[0];
  }
  if (!chosenAudio) return null;

  let artist = "";
  let title = "";
  let creator = "";

  for (const osuName of osuFiles) {
    const match = OSU_FILENAME_RE.exec(osuName);
    if (match) {
      artist = (match[1] ?? "").trim();
      title = (match[2] ?? "").trim();
      creator = (match[3] ?? "").trim();
      break;
    }
  }

  if (!title && files.includes("metadata.json")) {
    try {
      const raw = JSON.parse(await readFile(join(setDir, "metadata.json"), "utf8")) as {
        artist?: string;
        title?: string;
        creator?: string;
      };
      artist = (raw.artist ?? "").trim();
      title = (raw.title ?? "").trim();
      creator = (raw.creator ?? "").trim();
    } catch {}
  }

  if (!title) {
    const fallbackStem = basename(chosenAudio, extname(chosenAudio));
    title = fallbackStem.toLowerCase() === "audio" ? `Track ${setId}` : fallbackStem;
  }

  const displayTitle = artist ? `${artist} — ${title}` : title;
  const audioPath = join(setDir, chosenAudio);
  const searchLower = `${artist} ${title} ${creator} ${displayTitle} ${chosenAudio}`.toLowerCase();

  return {
    id: `${root.source}:${setId}`,
    title,
    artist,
    creator,
    displayTitle,
    audioPath,
    source: root.source,
    sourceLabel: root.sourceLabel,
    searchLower,
  };
}

/**
 * Lazy, zero-disk-write in-memory corpus search index across `hard-songs` and
 * `ensomi-model/dataset/{0,std-taiko}` (~10,400+ beatmapsets indexed in ~150 ms).
 */
export class TempoCorpusIndex {
  private readonly roots: readonly CorpusRootConfig[];
  private indexed: Array<CorpusTrackItem & { searchLower: string }> | null = null;
  private indexPromise: Promise<Array<CorpusTrackItem & { searchLower: string }>> | null = null;

  constructor(roots?: readonly CorpusRootConfig[], env?: NodeJS.ProcessEnv) {
    this.roots = roots ?? defaultCorpusRoots(env);
  }

  private async buildIndex(): Promise<Array<CorpusTrackItem & { searchLower: string }>> {
    const results: Array<CorpusTrackItem & { searchLower: string }> = [];

    for (const root of this.roots) {
      if (!existsSync(root.dir)) continue;
      let entries: import("node:fs").Dirent<string>[];
      try {
        entries = await readdir(root.dir, { withFileTypes: true, encoding: "utf8" });
      } catch {
        continue;
      }

      const topAudioFiles = entries
        .filter(
          (e) =>
            !e.name.startsWith(".") &&
            (e.isFile() || e.isSymbolicLink()) &&
            isSupportedAudioFileName(e.name),
        )
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" }));

      for (const fileName of topAudioFiles) {
        const stem = basename(fileName, extname(fileName));
        let artist = "";
        let title = stem;
        const dashSplit = stem.replace(/^\d+\s*-\s*/, "").split(" - ");
        if (dashSplit.length >= 2) {
          artist = (dashSplit[0] ?? "").trim();
          title = dashSplit.slice(1).join(" - ").trim();
        }
        const displayTitle = artist ? `${artist} — ${title}` : stem;
        const audioPath = join(root.dir, fileName);
        results.push({
          id: `${root.source}:${fileName}`,
          title,
          artist,
          creator: "",
          displayTitle,
          audioPath,
          source: root.source,
          sourceLabel: root.sourceLabel,
          searchLower: `${stem} ${displayTitle}`.toLowerCase(),
        });
      }

      const subDirs = entries
        .filter((e) => !e.name.startsWith(".") && e.name !== ".ensomi-tempo" && e.isDirectory())
        .map((e) => e.name);

      const BATCH_SIZE = 128;
      for (let i = 0; i < subDirs.length; i += BATCH_SIZE) {
        const batch = subDirs.slice(i, i + BATCH_SIZE);
        const mapped = await Promise.all(
          batch.map(async (dirName) => {
            const setDir = join(root.dir, dirName);
            let subFiles: string[];
            try {
              subFiles = await readdir(setDir);
            } catch {
              return null;
            }
            if (subFiles.length === 0) return null;
            return await indexBeatmapSetFolder(setDir, dirName, subFiles, root);
          }),
        );
        for (const item of mapped) {
          if (item) results.push(item);
        }
      }
    }

    results.sort(
      (a, b) =>
        (a.source === "hard-songs" ? 0 : 1) - (b.source === "hard-songs" ? 0 : 1) ||
        a.displayTitle.localeCompare(b.displayTitle, "en", { numeric: true, sensitivity: "base" }),
    );
    return results;
  }

  async ensureIndexed(): Promise<ReadonlyArray<CorpusTrackItem & { searchLower: string }>> {
    if (this.indexed) return this.indexed;
    if (!this.indexPromise) {
      this.indexPromise = this.buildIndex()
        .then((items) => {
          this.indexed = items;
          return items;
        })
        .finally(() => {
          this.indexPromise = null;
        });
    }
    return await this.indexPromise;
  }

  async search(options?: {
    q?: string | undefined;
    source?: string | undefined;
    limit?: number | undefined;
  }): Promise<CorpusSearchResponse> {
    const all = await this.ensureIndexed();
    const rawQuery = (options?.q ?? "").trim();
    const sourceFilter = (options?.source ?? "all").trim();
    const limit = Math.min(100, Math.max(1, Math.trunc(options?.limit ?? 40)));
    const tokens = rawQuery
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);

    const matched: Array<{ item: CorpusTrackItem; rank: number }> = [];
    const fullLower = rawQuery.toLowerCase();

    for (const entry of all) {
      if (sourceFilter && sourceFilter !== "all" && entry.source !== sourceFilter) {
        continue;
      }
      if (tokens.length > 0 && !tokens.every((tok) => entry.searchLower.includes(tok))) {
        continue;
      }
      let rank = 3;
      if (fullLower.length > 0) {
        const titleLower = entry.title.toLowerCase();
        const artistLower = entry.artist.toLowerCase();
        const dispLower = entry.displayTitle.toLowerCase();
        if (titleLower === fullLower || dispLower === fullLower) rank = 0;
        else if (
          titleLower.startsWith(fullLower) ||
          artistLower.startsWith(fullLower) ||
          dispLower.startsWith(fullLower)
        ) {
          rank = 1;
        } else if (titleLower.includes(fullLower) || artistLower.includes(fullLower)) {
          rank = 2;
        }
      } else if (entry.source === "hard-songs") {
        rank = 0;
      }

      const { searchLower: _s, ...clean } = entry;
      matched.push({ item: clean, rank });
    }

    if (fullLower.length > 0) {
      matched.sort(
        (a, b) =>
          a.rank - b.rank ||
          a.item.displayTitle.localeCompare(b.item.displayTitle, "en", {
            numeric: true,
            sensitivity: "base",
          }),
      );
    }

    return {
      query: rawQuery,
      source: sourceFilter || "all",
      totalMatched: matched.length,
      totalIndexed: all.length,
      items: matched.slice(0, limit).map((m) => m.item),
    };
  }
}
