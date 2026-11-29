import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as ensomi from "ensomi";
import {
  createKernelSession,
  DagScheduler,
  foldKernelJournal,
  ReactiveKernelStore,
  rangeUs,
  resolveBarSnap,
  sampleIndex,
  secToUs,
  us,
  usToSec,
} from "ensomi";
import { describe, expect, it } from "vitest";

const stageAudioDir = fileURLToPath(new URL(".", import.meta.url));
const boundaryTestFile = "module-boundary.test.ts";

function extractModuleSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const staticImportExport = /(?:from|import)\s+["']([^"']+)["']/g;
  const dynamicImport = /import\(\s*["']([^"']+)["']\s*\)/g;
  const urlConstructor = /new\s+URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;
  for (const pattern of [staticImportExport, dynamicImport, urlConstructor]) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) specifiers.push(match[1]);
    }
  }
  return specifiers;
}

describe("stage-audio module boundary", () => {
  it("keeps stage-audio free of timing, annotation, tempo, draft, and ensomi imports", async () => {
    const entries = (await readdir(stageAudioDir)).filter(
      (name) => name.endsWith(".ts") || name.endsWith(".vue"),
    );
    expect(entries).toEqual(
      expect.arrayContaining([
        "audio-engine.ts",
        "clock.ts",
        "display.ts",
        "edge-auto-scroll.ts",
        "index.ts",
        "input.ts",
        "pcm.ts",
        "playhead-layer.ts",
        "spectrogram.ts",
        "spectrogram.worker.ts",
        "time-view.ts",
        "transport.ts",
        "waveform.ts",
      ]),
    );

    const forbiddenSiblingPattern =
      /(?:^|\/)(?:timing|annotation|tempo|draft)(?:\/|$)|^\.\.\/|^ensomi(?:\/|$)/;

    for (const name of entries) {
      const source = await readFile(join(stageAudioDir, name), "utf8");
      const specifiers = extractModuleSpecifiers(source);

      if (name === boundaryTestFile) {
        // Even this boundary test never reaches into sibling Inspector feature folders.
        for (const specifier of specifiers) {
          expect(specifier, `${name}: ${specifier}`).not.toMatch(
            /(?:^|\/)(?:timing|annotation|tempo|draft)(?:\/|$)|^\.\.\//,
          );
        }
        continue;
      }

      for (const specifier of specifiers) {
        expect(specifier, `${name}: ${specifier}`).not.toMatch(forbiddenSiblingPattern);
        if (!name.endsWith(".test.ts")) {
          // Every non-test stage-audio module only imports local ./stage-audio siblings.
          expect(specifier.startsWith("./"), `${name}: ${specifier}`).toBe(true);
        }
      }
    }
  });

  it("resolves the hardened ensomi v2 kernel contract cleanly in TypeScript and Vitest", () => {
    expect(Object.keys(ensomi)).toHaveLength(66);
    expect(typeof ensomi.resolveSemanticBarSnaps).toBe("function");
    expect(typeof ensomi.dedupSoundAnchors).toBe("function");
    expect(typeof ensomi.sanitizeSoundAnchors).toBe("function");
    expect(typeof DagScheduler).toBe("function");
    expect(typeof ReactiveKernelStore).toBe("function");
    expect(usToSec(secToUs(1.25))).toBeCloseTo(1.25, 6);

    const audio = {
      audioHash: "sha256:test-audio-v2",
      sampleRateHz: 48_000,
      sampleCount: sampleIndex(576_000),
      durationUs: us(12_000_000),
    };
    const session = createKernelSession({ audio });
    session.applyDraft({
      beats: [{ atUs: us(500_000) }, { atUs: us(1_000_000) }],
      boundaries: [{ atUs: us(6_000_000) }],
    });
    expect(session.getState().segments).toHaveLength(2);

    const placed = session.placeBeat({ atUs: us(1_500_000), intent: "clamp" });
    expect(session.getState().beats.get(placed.id)?.intent).toBe("clamp");

    const snap = resolveBarSnap(
      session.getState(),
      { kind: "beat", id: placed.id },
      {
        maxDistanceUs: us(120_000),
        candidates: [
          {
            atUs: us(1_508_000),
            role: "transient_attack",
            confidence: 0.9,
          },
        ],
      },
    );
    expect(snap?.atUs).toBe(us(1_508_000));

    const keptSeg = session.getState().segments[0];
    if (!keptSeg) throw new Error("Expected initial segment");
    session.keep({ kind: "segment", segmentId: keptSeg.id });
    expect(session.getState().segments[0]?.approval).toBeDefined();

    const folded = foldKernelJournal(audio, session.getJournal());
    expect(folded.nextTxId).toBe(session.getState().nextTxId);
    expect(rangeUs(us(1_000_000), us(2_000_000)).endUs).toBe(us(2_000_000));
  });
});
