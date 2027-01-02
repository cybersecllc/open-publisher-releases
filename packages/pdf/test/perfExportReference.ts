/**
 * The PDF export guard's calibration reference: a tiny but **real** `exportToPdf` call.
 *
 * The layout guard's reference (`packages/templates/test/perfReference.ts`) is a shaping corpus, and
 * that is right for layout — layout spends its time in fontkit/harfbuzz. It is the wrong reference
 * for the export guard: `exportToPdf` spends its time in pdf-lib (font subsetting/embedding and
 * stream compression), which does not scale with shaping throughput. CI proved the mismatch: the
 * shaping corpus put the runner at **1.8x** the dev host (reference 103.7 ms there vs 57.8 ms here)
 * while the same export measured **4.3x** slower (7715.3 ms vs ~1810 ms), so the guard normalised a
 * 4000 ms budget by 1.8x and failed on a machine that was not exporting any slower *per unit of
 * work* — it was paying pdf-lib's cost on a slower CPU.
 *
 * So this reference reproduces the guarded shape instead of a proxy for it: one US-Letter page with
 * four short paragraphs (four runs), laid out once outside the timed window, and exported through
 * `exportToPdf` with the same `loadFont` path the real export uses. Font subsetting/embedding and
 * stream compression therefore run on every pass, exactly as they dominate the guarded export.
 *
 * It is deterministic — the fixture is generated from fixed strings and `exportToPdf` writes a fixed
 * timestamp — and it touches the disk only through `loadFont`, same as the guarded export. No
 * timers, no network, no `Math.random`.
 *
 * ## The honest factor and the clamp
 *
 * Splitting the CI cost by subsystem (shaping 1.8x, pdf-lib 4.3x) means a reference that is mostly
 * pdf-lib should land near 4.3x on that runner. The export guard therefore uses its **own** ceiling,
 * `EXPORT_FACTOR_MAX = 5.0` (approved decision, 2026-12-22), so the factor reports the host ratio the
 * representative reference actually measures instead of capping it at the layout guard's 3.0. The
 * layout clamp stays at 3.0: its shaping reference only reports ~2.6–2.7x on the same runner, and
 * raising that ceiling would only widen how much of a shaping regression the factor can absorb.
 *
 * Note the trade-off: because this reference calls `exportToPdf`, a change that slows the exporter
 * also slows the reference, and the factor can absorb such a regression up to `EXPORT_FACTOR_MAX`.
 * That is bounded and documented in the development repository's shared-host-perf-guards page; a pdf-lib-only reference
 * (no `@opub/pdf` code) would avoid the absorption while still tracking pdf-lib's cost.
 */
import { parseDocument, type Document } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import type { FontBinaryLoader, FontRegistry } from "@opub/templates";

import { FACTOR_MIN } from "../../templates/test/perfReference.js";
import { exportToPdf } from "../src/index.js";

/** Timed passes over the tiny export; the fastest is kept so a stalled first pass cannot inflate it. */
export const EXPORT_REFERENCE_PASSES = 3;

/**
 * CPU ms this machine burns on one reference pass (one tiny `exportToPdf`), measured with
 * `process.threadCpuUsage()` as the fastest of 3 passes after one warm-up export.
 *
 * Recorded on the dev host — Intel Core Processor (Haswell, no TSX), 8 cores, Node 22.22.1, Linux —
 * on 2026-12-22. Re-measure by running the export guard and reading the `reference` field of its
 * calibration line; update this constant, the host and the date together.
 */
export const EXPORT_REFERENCE_CPU_MS = 74.7;

/** Machine and date {@link EXPORT_REFERENCE_CPU_MS} came from. Printed when a guard fails. */
export const EXPORT_REFERENCE_HOST =
  "Intel Core Processor (Haswell, no TSX) · 8 cores · Node 22.22.1";

/** ISO date {@link EXPORT_REFERENCE_CPU_MS} was measured on. */
export const EXPORT_REFERENCE_MEASURED_ON = "2026-12-22";

/**
 * A fixed one-page document with four short paragraphs — four text runs, ~60 words — so the export
 * exercises page building, one font subset and one content-stream compression, the operations that
 * dominate the guarded export, without paying for 16 pages per calibration pass.
 */
function referenceDocument(): Document {
  const paragraphs = [
    "Council approves riverside park campaign work begins spring.",
    "Plan keeps boathouse footbridge bank residents comment month.",
    "Town hall post committee budget volunteers weekend market.",
    "Library school bridge garden trust meeting public draft.",
  ];
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-export-reference",
    title: "PDF export calibration reference",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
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
    stories: {
      s: {
        id: "s",
        paragraphs: paragraphs.map((text, index) => ({
          id: `p-${index}`,
          styleId: "body",
          runs: [{ text }],
        })),
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg-0",
        objects: [
          { id: "tf-0", type: "text", x: 54, y: 54, width: 504, height: 684, storyId: "s" },
        ],
      },
    ],
    assets: {},
  });
}

/** Thread CPU ms between two `process.threadCpuUsage()` snapshots. */
function threadCpuMs(before: NodeJS.CpuUsage): number {
  const delta = process.threadCpuUsage!(before);
  return (delta.user + delta.system) / 1000;
}

export interface ExportReferenceOptions {
  readonly registry: FontRegistry;
  readonly loadFont: FontBinaryLoader;
  readonly passes?: number;
}

/**
 * Runs the reference export and returns the fastest pass's CPU ms.
 *
 * The fixture is laid out once, before timing: layout is the *other* guard's concern, and paying for
 * it here would put shaping back into the export factor through the back door.
 */
export async function measureExportReferenceCpuMs(
  options: ExportReferenceOptions,
): Promise<number> {
  const { registry, loadFont, passes = EXPORT_REFERENCE_PASSES } = options;
  const doc = referenceDocument();
  const layout: LayoutResult = layoutDocument(doc, registry);
  const runPass = async (): Promise<number> => {
    const before = process.threadCpuUsage!();
    const pdf = await exportToPdf(doc, layout, { loadFont });
    // Keep the result observable so a stub export cannot pass as a calibration.
    if (pdf.length === 0) throw new Error("reference export produced an empty PDF");
    return threadCpuMs(before);
  };

  await runPass(); // warm-up: JIT, pdf-lib object caches, font bytes
  let fastest = Number.POSITIVE_INFINITY;
  for (let pass = 0; pass < passes; pass += 1) fastest = Math.min(fastest, await runPass());
  return fastest;
}

/**
 * Upper clamp for the export guard, approved to 5.0 on 2026-12-22. The representative reference
 * measures the CI runner at ~4.3x, so 3.0 capped the honest host ratio; 5.0 clears it with headroom
 * while still refusing to excuse a host (or regression) more than 5x the reference. The layout guard
 * keeps 3.0 (`FACTOR_MAX`), because its shaping reference only reports ~2.6–2.7x on that runner.
 */
export const EXPORT_FACTOR_MAX = 5.0;

/**
 * Raw `measured / EXPORT_REFERENCE_CPU_MS` before clamping. Printed beside the clamped factor so a
 * CI log shows both the host ratio the reference measured and the ceiling that was applied to it.
 */
export function exportRawFactor(measuredCpuMs: number): number {
  if (!Number.isFinite(measuredCpuMs) || measuredCpuMs <= 0) return FACTOR_MIN;
  // Rounded before clamping so REFERENCE * MAX / REFERENCE does not land on a float just below the
  // boundary and report "not clamped" at the exact cap.
  return Math.round((measuredCpuMs / EXPORT_REFERENCE_CPU_MS) * 1e6) / 1e6;
}

/**
 * `measured / EXPORT_REFERENCE_CPU_MS`, clamped to [FACTOR_MIN, EXPORT_FACTOR_MAX] — the same
 * arithmetic as `calibrationFactor`, against the export reference instead of the shaping corpus.
 */
export function exportCalibrationFactor(measuredCpuMs: number): number {
  const raw = exportRawFactor(measuredCpuMs);
  if (raw <= FACTOR_MIN) return FACTOR_MIN;
  if (raw >= EXPORT_FACTOR_MAX) return EXPORT_FACTOR_MAX;
  return raw;
}

/**
 * One line for a CI log: the reference cost, the raw host ratio, the clamped factor applied and the
 * clamp bounds. The guard prints raw CPU, normalised CPU and the budget on the following line.
 */
export function describeExportCalibration(measuredCpuMs: number, factor: number): string {
  const raw = exportRawFactor(measuredCpuMs);
  const clamped = raw > EXPORT_FACTOR_MAX ? " (clamped)" : "";
  return (
    `calibration (export reference): reference ${measuredCpuMs.toFixed(2)} ms vs ` +
    `${EXPORT_REFERENCE_CPU_MS} ms recorded ${EXPORT_REFERENCE_MEASURED_ON} on ` +
    `${EXPORT_REFERENCE_HOST} → raw factor ${raw.toFixed(3)}x → clamped factor ` +
    `${factor.toFixed(3)}x${clamped} (clamp ${FACTOR_MIN}-${EXPORT_FACTOR_MAX})`
  );
}
