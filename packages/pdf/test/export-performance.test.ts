/**
 * GUARD (issue #22): the export path stays within a **CPU-time** budget on a realistic newsletter.
 *
 * This file is deliberately separate from `parity.test.ts` and is excluded from the parallel unit
 * run in both CI workflows — it runs as its own `--no-file-parallelism` step, exactly like
 * `packages/layout/test/performance.test.ts`.
 *
 * Why CPU time and not wall time: wall time is the export plus scheduler delay. On this shared rig
 * the same code exported in ~2.2 s on a quiet box and was measured at 4.06 s / 4.47 s against the
 * 4000 ms budget while other jobs ran — the exporter never changed. The budget is asserted against
 * the fastest of five warm runs (JIT, font subsetting and pdf-lib object caches warm) measured with
 * `process.threadCpuUsage()`, which counts only time this thread spent running.
 *
 * What CPU time does NOT cover: the exporter reads font files through `FONT_OPTIONS.loadFont`, and a
 * regression that waited on I/O, a lock or a child process would burn almost no CPU. The median wall
 * time is therefore still ceilinged (at 1.75x the budget) as the backstop for that shape.
 *
 * A real CPU regression — a second font subset per page, an image re-embedded per page, O(n²) object
 * walking — raises both numbers.
 *
 * ## Why a calibration factor, and why the budget is still 4000 ms
 *
 * CI proved that CPU time alone is not portable. On run 50977986337 this same export measured
 * `fastest cpu 7147.2 ms / wall 7585.6 ms` against the 4000 ms budget, while the dev host measures
 * ~1.8 s. The runner is not contended in the way wall time would suggest — CPU time cannot be
 * inflated by other processes merely being scheduled — it is simply slower, and a fixed millisecond
 * budget cannot be portable across two machines of different speed.
 *
 * So before the timed exports this test runs a fixed reference workload: one tiny but **real**
 * `exportToPdf` of a one-page, four-run document (`perfExportReference.ts`), which drives the same
 * page building, font subsetting/embedding and stream compression that dominate the guarded export.
 * It divides the timed result by
 * `factor = clamp(reference / EXPORT_REFERENCE_CPU_MS, 1, 3)`. The budget stays 4000 ms: the factor
 * only normalises *host speed*. A real exporter regression raises the timed run; it also raises the
 * reference export, which caps what the factor can explain about it (bounded by `FACTOR_MAX` — see
 * the limits in the development repository's shared-host-perf-guards page). A regression in code the reference does not
 * touch lands entirely on `fastestCpu / factor`.
 *
 * Why not the shaping corpus the layout guard uses: it measures fontkit/harfbuzz throughput, and that
 * does not scale like pdf-lib. On the PR #101 CI run the shaping corpus put the runner at 1.8x the
 * dev host while this export was 4.3x slower (7715.3 / 1810 ms) — the reference did not exercise the
 * subsystem being guarded, so the factor was far too small and the guard failed on an unchanged
 * exporter. The layout guard keeps the shaping corpus: layout *is* shaping, and that reference
 * scales correctly there (52.56 ms here vs 59.567 ms on CI). See the development repository's shared-host-perf-guards page.
 */
import { parseDocument, type Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import { describe, expect, it } from "vitest";

import { exportToPdf } from "../src/index.js";
import {
  EXPORT_FACTOR_MAX,
  describeExportCalibration,
  exportCalibrationFactor,
  measureExportReferenceCpuMs,
} from "./perfExportReference.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

describe("pdf parity gate — export performance", () => {
  it("exports a 16-page / ~5,000-word newsletter within the budget", async () => {
    const registry = await loadTestRegistry();
    const doc = newsletterDoc();
    const layout = layoutDocument(doc, registry);

    // One warm-up export (JIT, font subsetting caches, pdf-lib object creation) then 5 timed runs;
    // each timed run records both the CPU burned on this thread and the wall time it took.
    await exportToPdf(doc, layout, FONT_OPTIONS);

    // Host-speed calibration first: a tiny real export of a fixed one-page document, so the factor
    // tracks the pdf-lib cost (subsetting, embedding, compression) the guarded export pays, not just
    // font shaping. A regression in the exporter raises this too, which is why the clamp bounds it.
    const referenceMs = await measureExportReferenceCpuMs({ registry, loadFont: readFontBinary });
    const factor = exportCalibrationFactor(referenceMs);

    const cpuSamples: number[] = [];
    const wallSamples: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      const cpuBefore = process.threadCpuUsage();
      const started = performance.now();
      await exportToPdf(doc, layout, FONT_OPTIONS);
      const wall = performance.now() - started;
      const cpu = process.threadCpuUsage(cpuBefore);
      wallSamples.push(wall);
      cpuSamples.push((cpu.user + cpu.system) / 1000);
    }
    const fastestCpu = Math.min(...cpuSamples);
    const normalisedCpu = fastestCpu / factor;
    const fastestWall = Math.min(...wallSamples);
    const medianWall = median(wallSamples);
    const lines = layout.frames.reduce((sum, frame) => sum + frame.lines.length, 0);
    console.log(describeExportCalibration(referenceMs, factor));
    console.log(
      `pdf export perf: fastest cpu ${fastestCpu.toFixed(1)} ms / wall ${fastestWall.toFixed(1)} ms ` +
        `· median wall ${medianWall.toFixed(1)} ms · max wall ${Math.max(...wallSamples).toFixed(1)} ms ` +
        `over 5 runs for ${NEWSLETTER_PAGES} pages / ` +
        `~${NEWSLETTER_PAGES * NEWSLETTER_WORDS_PER_PAGE} words / ${lines} lines`,
    );
    console.log(
      `pdf export budget: raw cpu ${fastestCpu.toFixed(1)} ms ÷ factor ${factor.toFixed(3)} ` +
        `= ${normalisedCpu.toFixed(1)} ms normalised vs ${EXPORT_BUDGET_MS} ms budget`,
    );
    expect(lines).toBeGreaterThan(NEWSLETTER_PAGES * 10); // the fixture really laid out
    // Clamp sanity: factor 1 means "no calibration happened", the ceiling means "clamp hit", and
    // either way a silently broken reference must not pass as a trustworthy normalisation.
    expect(referenceMs).toBeGreaterThan(0);
    expect(factor).toBeGreaterThanOrEqual(1);
    expect(factor).toBeLessThanOrEqual(EXPORT_FACTOR_MAX);
    // The budget is asserted against CPU time normalised for host speed: scheduler delay on a shared
    // host cannot fail it, a slower runner's CPU is compensated (run 50977986337 measured 7147.2 ms
    // here with no exporter change), and a slower exporter still cannot hide — it raises this number
    // but not the reference corpus.
    expect(normalisedCpu).toBeLessThan(EXPORT_BUDGET_MS);
    // CPU time cannot see an export that blocks on I/O (the font reads go through `loadFont`), so
    // the median wall time keeps a looser ceiling — enough headroom for a shared runner's scheduler,
    // not enough for seconds of waiting or a doubled export.
    // Scale the wall backstop by the same host factor. Its job is to catch a regression that
    // BLOCKS (I/O, a lock, a child process) and so burns almost no CPU while wall explodes — it is
    // not meant to police scheduler contention. Fixed at 1.75x it failed main CI at 7103.86 ms
    // against 7000 on the contended rig while the CPU assertion (3335.8 normalised vs 4000) passed.
    expect(medianWall).toBeLessThan(EXPORT_BUDGET_MS * 1.75 * factor);
  }, 180_000);
});

// ---------------------------------------------------------------------------------------------
// Newsletter fixture + budget (see the constant's comment for how the number was measured)
// ---------------------------------------------------------------------------------------------

const NEWSLETTER_PAGES = 16;
const NEWSLETTER_WORDS_PER_PAGE = 313; // 16 × 313 ≈ 5,000 words
/**
 * Measured first on the build box: fastest of 5 warm exports = 1971 ms and 2024 ms on two runs for
 * 16 pages / 508 lines (≈125 ms per page, dominated by pdf-lib page building and the font subset),
 * so the budget below is 2x that. A passing run has headroom on a shared host while a real
 * regression (a second subset per page, an image re-embed per page, O(n²) object walking) fails the
 * build instead of living in a PR comment. Excludes layout: this is the exporter's budget, not the
 * engine's.
 */
const EXPORT_BUDGET_MS = 4000;

const VOCABULARY = [
  "council",
  "approves",
  "riverside",
  "park",
  "campaign",
  "work",
  "begins",
  "spring",
  "plan",
  "keeps",
  "boathouse",
  "footbridge",
  "bank",
  "residents",
  "comment",
  "month",
  "town",
  "hall",
  "post",
  "committee",
  "budget",
  "volunteers",
  "weekend",
  "market",
  "library",
  "school",
  "bridge",
  "garden",
  "trust",
  "meeting",
  "public",
  "draft",
] as const;

/** Deterministic 32-bit LCG, so every host exports the same document. */
function wordsFor(page: number, count: number): string {
  let state = (0x2545f491 ^ (page * 2654435761)) >>> 0;
  const words: string[] = [];
  for (let index = 0; index < count; index += 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    words.push(VOCABULARY[state % VOCABULARY.length] as string);
  }
  return words.join(" ");
}

/** Sixteen pages of justified body copy, ~5,000 words, one framed story per page. */
function newsletterDoc(): Document {
  const stories: Record<string, unknown> = {};
  const pages: unknown[] = [];
  for (let page = 0; page < NEWSLETTER_PAGES; page += 1) {
    const text = wordsFor(page, NEWSLETTER_WORDS_PER_PAGE);
    const words = text.split(" ");
    const paragraphs: unknown[] = [];
    for (let start = 0; start < words.length; start += 50) {
      paragraphs.push({
        id: `p-${page}-${start}`,
        styleId: "body",
        runs: [{ text: words.slice(start, start + 50).join(" ") }],
      });
    }
    const storyId = `s-${page}`;
    stories[storyId] = { id: storyId, paragraphs };
    pages.push({
      id: `pg-${page}`,
      objects: [{ id: `tf-${page}`, type: "text", x: 54, y: 54, width: 504, height: 684, storyId }],
    });
  }
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-export-perf",
    title: "PDF export performance newsletter",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: true,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: {
      paragraph: {
        body: { id: "body", name: "Body", align: "justify", lineHeight: 1.2, spaceAfterPt: 4 },
      },
      character: {},
    },
    stories,
    masterPages: {},
    pages,
    assets: {},
  });
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
    : (sorted[middle] as number);
}
