/**
 * GUARD (issue #651, M11.1): the 100-page performance envelope.
 *
 * Four measurements on the committed, deterministic 100-page fixture (`tests/perf/document100.ts`):
 *
 *   1. cold layout of the whole document (`layoutDocument` on a fresh clone);
 *   2. post-edit layout of the whole document — there is NO incremental single-page relayout path
 *      in `@opub/layout`: `layoutDocument` recomputes every page on every call, and that is what
 *      the editor's command path actually does after an edit (`apps/web/src/editing/textEdit.ts`
 *      and the one-slot `layoutCache`), so this measures the real post-edit pass rather than a
 *      path that does not exist;
 *   3. PDF export end to end (`exportToPdf` over the laid-out document with all 8 PNG assets);
 *   4. `.opub` parse from bytes (`deserializeOpub`: unzip, JSON, zod parse, invariants, asset
 *      digests).
 *
 * This file lives in the ISOLATED perf lane: CI excludes it from the parallel unit run and runs it
 * in its own `--no-file-parallelism` step, exactly like the layout and export perf guards. A
 * budget measured under 20+ vitest workers measures the runner, not the engine.
 *
 * ## Instrument and derivation
 *
 * Every measurement asserts **thread CPU time** (`process.threadCpuUsage()`), the fastest of
 * several warm runs, normalised for host speed with the same calibration model as the existing
 * guards (the development repository's shared-host-perf-guards page): layout and parse divide by the shaping-corpus
 * factor (`clamp(reference / 57.8, 1, 3)`), PDF export divides by the representative export
 * factor (`clamp(reference / 74.7, 1, 5)`). The budgets were derived on 2026-12-27 on the
 * reference host (Intel Core Processor (Haswell, no TSX) · 8 cores · Node 22.22.1, load ~1.5) from
 * a measured baseline with >= 3x headroom (see each BUDGET constant). Measured ms, normalised ms
 * and budget are printed on every run — before the assertion trips — so headroom is visible.
 */
import { deserializeOpub } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import { exportToPdf } from "@opub/pdf";
import { describe, expect, it } from "vitest";

import {
  EXPORT_FACTOR_MAX,
  describeExportCalibration,
  exportCalibrationFactor,
  measureExportReferenceCpuMs,
} from "../../packages/pdf/test/perfExportReference.js";
import { loadTestRegistry, readFontBinary } from "../../packages/pdf/test/helpers.js";
import {
  describeCalibration,
  FACTOR_MAX,
  measureReferenceCpuMs,
  calibrationFactor,
} from "../../packages/templates/test/perfReference.js";

import { buildDocument100, buildOpub100, countFixture, editOneParagraph } from "./document100.js";

// Verify the fixture really contains the shape the budgets describe (also catches a builder that
// silently thinned out before a timing assertion is reached).
const COLD_RUNS = 5;
const EDIT_RUNS = 5;
const PARSE_RUNS = 5;
const EXPORT_RUNS = 3;

/**
 * Budgets derived from the measured baseline on the reference host, 2026-12-27 (Intel Core
 * Processor (Haswell, no TSX), 8 cores, Node 22.22.1), fastest of the timed runs after warm-up:
 *
 *   cold layout   baseline 552.0 ms  × 3 = 1656 ms  -> 1800 ms (3.26x headroom)
 *   post-edit     baseline 518.0 ms  × 3 = 1554 ms  -> 1700 ms (3.28x headroom)
 *   .opub parse   baseline  40.4 ms  × 3 =  121 ms  ->  150 ms (3.71x headroom)
 *   PDF export    baseline 9990.0 ms × 3 = 29970 ms -> 32000 ms (3.20x headroom)
 *
 * These are NEW budgets; no existing budget is widened. If a future change needs more room, fix
 * the regression or raise the input-side headroom deliberately and record the new baseline here.
 */
export const COLD_LAYOUT_BUDGET_MS = 1800;
export const EDIT_RELAYOUT_BUDGET_MS = 1700;
export const OPUB_PARSE_BUDGET_MS = 150;
export const PDF_EXPORT_BUDGET_MS = 32_000;

function threadCpuMs(before: NodeJS.CpuUsage): number {
  const usage = process.threadCpuUsage;
  if (typeof usage !== "function") {
    throw new Error("this guard needs Node >= 22.10 for process.threadCpuUsage()");
  }
  const delta = usage.call(process, before);
  return (delta.user + delta.system) / 1000;
}

function snapshot(): NodeJS.CpuUsage {
  const usage = process.threadCpuUsage;
  if (typeof usage !== "function") {
    throw new Error("this guard needs Node >= 22.10 for process.threadCpuUsage()");
  }
  return usage.call(process);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
    : (sorted[middle] as number);
}

/** Formats the measured-vs-budget line and carries the same numbers into the failure message. */
function report(
  label: string,
  rawCpuMs: number,
  factor: number,
  budgetMs: number,
  extra: string,
): { normalised: number; message: string } {
  const normalised = rawCpuMs / factor;
  const headroom = budgetMs / Math.max(normalised, 1e-9);
  const message =
    `${label}: raw cpu ${rawCpuMs.toFixed(2)} ms ÷ factor ${factor.toFixed(3)} = ` +
    `${normalised.toFixed(2)} ms normalised vs ${budgetMs} ms budget ` +
    `(${headroom.toFixed(2)}x headroom) ${extra}`;
  console.log(message);
  return { normalised, message };
}

describe("100-page performance envelope (isolated perf lane)", () => {
  it("measures cold layout, post-edit relayout, .opub parse and PDF export within budget", async () => {
    const registry = await loadTestRegistry();
    const base = buildDocument100();
    const counts = countFixture(base);
    const expectedFrames = counts.textFrames;

    // Warm-up layout (JIT, font caches) outside every timed window.
    const warm = layoutDocument(base, registry);
    expect(warm.frames).toHaveLength(expectedFrames);
    expect(warm.tables).toHaveLength(counts.tables);

    // Host-speed calibration for layout and parse: the shaping corpus.
    const referenceMs = measureReferenceCpuMs(registry);
    const layoutFactor = calibrationFactor(referenceMs);
    console.log(describeCalibration(referenceMs, layoutFactor));
    expect(referenceMs).toBeGreaterThan(0);
    expect(layoutFactor).toBeGreaterThanOrEqual(1);
    expect(layoutFactor).toBeLessThanOrEqual(FACTOR_MAX);

    // 1. Cold layout of the whole document: fresh clone per run, so no identity-keyed cache hits.
    const coldCpu: number[] = [];
    const coldWall: number[] = [];
    for (let run = 0; run < COLD_RUNS; run += 1) {
      const doc = structuredClone(base) as typeof base;
      const started = performance.now();
      const before = snapshot();
      const result = layoutDocument(doc, registry);
      const cpu = threadCpuMs(before);
      coldWall.push(performance.now() - started);
      coldCpu.push(cpu);
      expect(result.frames).toHaveLength(expectedFrames);
      expect(result.tables).toHaveLength(counts.tables);
    }
    const coldFastest = Math.min(...coldCpu);
    const cold = report(
      "100-page cold layout",
      coldFastest,
      layoutFactor,
      COLD_LAYOUT_BUDGET_MS,
      `(fastest of ${COLD_RUNS}; wall fastest ${Math.min(...coldWall).toFixed(1)} ms, ` +
        `median ${median(coldWall).toFixed(1)} ms; ${expectedFrames} frames, ${counts.tables} tables)`,
    );

    // 2. Post-edit relayout: NO incremental single-page path exists — layoutDocument recomputes
    // the whole document, which is exactly what the editor does after a text edit. The edit is
    // applied outside the timed window; only the relayout is timed.
    const editCpu: number[] = [];
    const editWall: number[] = [];
    for (let run = 0; run < EDIT_RUNS; run += 1) {
      const edited = editOneParagraph(base, 50 + run);
      const started = performance.now();
      const before = snapshot();
      const result = layoutDocument(edited, registry);
      const cpu = threadCpuMs(before);
      editWall.push(performance.now() - started);
      editCpu.push(cpu);
      expect(result.frames).toHaveLength(expectedFrames);
    }
    const editFastest = Math.min(...editCpu);
    const edit = report(
      "100-page post-edit full relayout (no incremental path — layoutDocument recomputes all pages)",
      editFastest,
      layoutFactor,
      EDIT_RELAYOUT_BUDGET_MS,
      `(fastest of ${EDIT_RUNS}; wall fastest ${Math.min(...editWall).toFixed(1)} ms, ` +
        `median ${median(editWall).toFixed(1)} ms)`,
    );

    // 4. .opub parse from bytes (kept before the slow export so both run even if export fails).
    const { bytes } = buildOpub100();
    const parsedWarm = deserializeOpub(bytes);
    expect(parsedWarm.document.pages).toHaveLength(counts.pages);
    expect(Object.keys(parsedWarm.assets)).toHaveLength(8);
    const parseCpu: number[] = [];
    const parseWall: number[] = [];
    for (let run = 0; run < PARSE_RUNS; run += 1) {
      const started = performance.now();
      const before = snapshot();
      const parsed = deserializeOpub(bytes);
      const cpu = threadCpuMs(before);
      parseWall.push(performance.now() - started);
      parseCpu.push(cpu);
      expect(parsed.document.pages).toHaveLength(counts.pages);
    }
    const parseFastest = Math.min(...parseCpu);
    const parsed = report(
      ".opub parse from bytes",
      parseFastest,
      layoutFactor,
      OPUB_PARSE_BUDGET_MS,
      `(fastest of ${PARSE_RUNS}; wall fastest ${Math.min(...parseWall).toFixed(1)} ms, ` +
        `median ${median(parseWall).toFixed(1)} ms; ${bytes.length} bytes)`,
    );

    // 3. PDF export end to end, including all 8 embedded PNG assets. Layout happens once outside
    // the timed window (this is the exporter's budget, not the engine's).
    const layout: LayoutResult = layoutDocument(base, registry);
    const { assets } = buildOpub100();
    const exportOptions = { loadFont: readFontBinary, images: assets } as const;
    const pdfWarm = await exportToPdf(base, layout, exportOptions);
    expect(pdfWarm.length).toBeGreaterThan(100_000);

    const exportReferenceMs = await measureExportReferenceCpuMs({
      registry,
      loadFont: readFontBinary,
    });
    const exportFactor = exportCalibrationFactor(exportReferenceMs);
    console.log(describeExportCalibration(exportReferenceMs, exportFactor));
    expect(exportReferenceMs).toBeGreaterThan(0);
    expect(exportFactor).toBeGreaterThanOrEqual(1);
    expect(exportFactor).toBeLessThanOrEqual(EXPORT_FACTOR_MAX);

    const exportCpu: number[] = [];
    const exportWall: number[] = [];
    for (let run = 0; run < EXPORT_RUNS; run += 1) {
      const started = performance.now();
      const before = snapshot();
      const pdf = await exportToPdf(base, layout, exportOptions);
      const cpu = threadCpuMs(before);
      exportWall.push(performance.now() - started);
      exportCpu.push(cpu);
      expect(pdf).toHaveLength(pdfWarm.length);
    }
    const exportFastest = Math.min(...exportCpu);
    const exported = report(
      "100-page PDF export end to end",
      exportFastest,
      exportFactor,
      PDF_EXPORT_BUDGET_MS,
      `(fastest of ${EXPORT_RUNS}; wall fastest ${Math.min(...exportWall).toFixed(1)} ms, ` +
        `median ${median(exportWall).toFixed(1)} ms; ${pdfWarm.length} bytes)`,
    );

    // Assertions last: every measurement has already been printed with its headroom.
    expect(cold.normalised, cold.message).toBeLessThan(COLD_LAYOUT_BUDGET_MS);
    expect(edit.normalised, edit.message).toBeLessThan(EDIT_RELAYOUT_BUDGET_MS);
    expect(parsed.normalised, parsed.message).toBeLessThan(OPUB_PARSE_BUDGET_MS);
    expect(exported.normalised, exported.message).toBeLessThan(PDF_EXPORT_BUDGET_MS);
  }, 240_000);
});
