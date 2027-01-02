/**
 * The **layout** guard's calibration reference
 * (`packages/layout/test/performance.test.ts`).
 *
 * A fixed millisecond budget is not portable: the same engine code measures ~22 ms for the layout on
 * the dev box and ~59.6 ms on the CI runner, because the runner is simply a slower CPU (CPU time
 * cannot be inflated by other processes being scheduled). So the guard first runs this reference
 * workload, which is unrelated to the code under test, and divides the timed result by
 *
 *     factor = clamp(measuredReferenceCpuMs / REFERENCE_CPU_MS, FACTOR_MIN, FACTOR_MAX)
 *
 * The corpus is a fixed set of strings shaped through `FontRegistry.measure`, i.e. the same
 * fontkit/harfbuzz layout path the layout engine measures text with. It is deterministic, allocates
 * the same objects on every host, and costs a few tens of milliseconds — long enough that a single
 * scheduler hiccup cannot swing it, short enough not to slow the suite.
 *
 * This is the right reference for layout because layout *is* shaping. It was the wrong reference for
 * the PDF export guard, which spends its time in pdf-lib and scales ~4.3x on the same runner where
 * shaping scales ~1.8x; that guard now has its own representative reference in
 * `packages/pdf/test/perfExportReference.ts`.
 *
 * Why this still catches a regression: line breaking and frame filling — where the layout budget is
 * actually spent — do not run here, so a regression in them raises `fastestCpu` without raising the
 * reference, and `fastestCpu / factor` still fails. The one thing the factor *can* absorb is a
 * regression confined to glyph shaping itself, and only up to FACTOR_MAX. See
 * the development repository's shared-host-perf-guards page.
 *
 * This module lives in `test/`, so vitest does not collect it as a suite, and it is transcribed
 * into the layout guard's child program alongside the layout sources.
 */
import type { FontFaceRef, FontRegistry } from "@opub/templates";

/** The body face every fixture resolves to: Inter 400 normal at 12 pt. */
export const REFERENCE_FACE: FontFaceRef = { family: "Inter", weight: 400, style: "normal" };

/** Body size the fixtures use; keeping it fixed keeps the shaped advance count fixed too. */
export const REFERENCE_SIZE_PT = 12;

/**
 * Timed passes over the corpus. Each pass is one `measure` per string; the fastest pass is kept so
 * a stalled first pass (JIT, glyph cache) cannot inflate the factor. One untimed warm-up pass runs
 * first for the same reason.
 */
export const REFERENCE_PASSES = 3;

/**
 * CPU ms this machine burns on one reference pass, measured with `process.threadCpuUsage()`.
 *
 * Measured on 2026-12-22 on the dev host — Intel Core Processor (Haswell, no TSX), 8 cores,
 * Node 22.22.1, Linux — as the fastest of 3 passes after one warm-up. The same corpus cost 47.9 ms
 * in a quiet bare `node` process and 57.8 ms in the layout guard's child while vitest was running
 * (clock/turbo state moves CPU time by ~20% even though contention cannot). The slower observation
 * is recorded deliberately: a reference that is too high makes the factor too low, which is the
 * strict direction — the guard asserts more of the budget, never less.
 *
 * To re-measure: run either guard once and read the `reference` field of its printed line.
 */
export const REFERENCE_CPU_MS = 57.8;

/** Machine and date the reference number above came from. Printed when a guard fails. */
export const REFERENCE_HOST = "Intel Core Processor (Haswell, no TSX) · 8 cores · Node 22.22.1";

/** ISO date `REFERENCE_CPU_MS` was measured on. */
export const REFERENCE_MEASURED_ON = "2026-12-22";

/**
 * Lower clamp. A host faster than the reference gets factor 1.0, not a discount: the budget is a
 * product decision ("a layout pass must fit in a frame", "an export must feel immediate"), so a
 * fast machine must not be allowed to hide a regression that a normal one would feel.
 */
export const FACTOR_MIN = 1.0;

/**
 * Upper clamp — the important half. The factor exists to normalise host *speed*, not to excuse a
 * regression. Without a cap, a pathologically slow (or loaded, or throttled) host could report
 * factor 10 and let a 10x engine regression through. The clamp is shared by both guards; it was set
 * at 3.0 when the export guard still used this shaping corpus (the runner was ~3.2x on the export
 * then). The export guard's representative reference now measures the runner at ~4.3x, so 3.0 binds
 * there — see the clamp question in the development repository's shared-host-perf-guards page; raising it is a policy call
 * recorded, not a change made silently here.
 *
 * A regression in the timed code scales `fastestCpu` but not this reference, so it is unaffected by
 * the clamp; only a machine that is genuinely ~3x slower than this host reaches the cap.
 */
export const FACTOR_MAX = 3.0;

/** Deterministic 32-bit LCG — the same corpus on every host, in every process. */
function nextState(state: number): number {
  return (state * 1664525 + 1013904223) >>> 0;
}

const REFERENCE_VOCABULARY = [
  "council",
  "approves",
  "riverside",
  "park",
  "campaign",
  "begins",
  "spring",
  "boathouse",
  "footbridge",
  "residents",
  "comment",
  "committee",
  "volunteers",
  "weekend",
  "library",
  "bridge",
] as const;

/**
 * 16 sentences of 8–17 words, mixed case and punctuation, so the shaped text exercises kerning,
 * ligatures and spaces rather than one repeated word. A pass costs a few tens of milliseconds on the
 * reference host: long enough to swamp a scheduler tick, short enough not to lengthen the suite.
 * Built once at module load.
 */
export const REFERENCE_CORPUS: readonly string[] = buildCorpus();

function buildCorpus(): string[] {
  let state = 0x9e3779b9;
  const corpus: string[] = [];
  for (let sentence = 0; sentence < 16; sentence += 1) {
    state = nextState(state);
    const words = 8 + (state % 10);
    const parts: string[] = [];
    for (let word = 0; word < words; word += 1) {
      state = nextState(state);
      parts.push(REFERENCE_VOCABULARY[state % REFERENCE_VOCABULARY.length] as string);
      // Punctuation changes the glyph run (commas, full stops), which is exactly the kind of
      // shaping work the engine pays for in body copy.
      if (state % 7 === 0) parts[parts.length - 1] += ",";
      if (word === words - 1) parts[parts.length - 1] += ".";
      if (word === 0) parts[0] = parts[0]!.charAt(0).toUpperCase() + parts[0]!.slice(1);
    }
    corpus.push(parts.join(" "));
  }
  return corpus;
}

/** Thread CPU ms between two `process.threadCpuUsage()` snapshots. */
function threadCpuMs(before: NodeJS.CpuUsage): number {
  const delta = process.threadCpuUsage!(before);
  return (delta.user + delta.system) / 1000;
}

/**
 * Runs the reference workload and returns the fastest pass's CPU ms.
 *
 * Uses `process.threadCpuUsage()` for the same reason the guards do: process-wide `cpuUsage()`
 * counts V8's parallel GC/compiler threads, which drift with scheduling rather than with speed.
 */
export function measureReferenceCpuMs(registry: FontRegistry, passes = REFERENCE_PASSES): number {
  const runPass = (): number => {
    const before = process.threadCpuUsage!();
    let sink = 0;
    for (const sentence of REFERENCE_CORPUS) {
      sink += registry.measure(REFERENCE_FACE, sentence, REFERENCE_SIZE_PT).advanceWidthPt;
    }
    // Keep the result observable so the loop is not optimised away.
    if (!Number.isFinite(sink)) throw new Error("reference workload produced a non-finite advance");
    return threadCpuMs(before);
  };

  runPass(); // warm-up: JIT, font glyph cache
  let fastest = Number.POSITIVE_INFINITY;
  for (let pass = 0; pass < passes; pass += 1) fastest = Math.min(fastest, runPass());
  return fastest;
}

/**
 * `measured / reference`, clamped to [FACTOR_MIN, FACTOR_MAX].
 *
 * Non-finite measurements (a reference so fast it rounds to 0) fall back to FACTOR_MIN so the guard
 * asserts the stated budget rather than an arbitrarily normalised one.
 */
export function calibrationFactor(measuredCpuMs: number): number {
  if (!Number.isFinite(measuredCpuMs) || measuredCpuMs <= 0) return FACTOR_MIN;
  // Rounded to 6 decimals before clamping, then compared rather than Math.min/max: float division
  // makes REFERENCE_CPU_MS * 3 / REFERENCE_CPU_MS land on 2.9999999999999996, and a clamp that
  // reports "not clamped" at the exact boundary is a clamp a reader cannot trust. 1e-6 is far below
  // the precision a calibration factor can honestly claim.
  const raw = Math.round((measuredCpuMs / REFERENCE_CPU_MS) * 1e6) / 1e6;
  if (raw <= FACTOR_MIN) return FACTOR_MIN;
  if (raw >= FACTOR_MAX) return FACTOR_MAX;
  return raw;
}

/** One line a human can read in a CI log: what the host cost, and what it was allowed to cost. */
export function describeCalibration(measuredCpuMs: number, factor: number): string {
  const clamped = measuredCpuMs / REFERENCE_CPU_MS > FACTOR_MAX ? " (clamped)" : "";
  return (
    `calibration: reference ${measuredCpuMs.toFixed(2)} ms vs ${REFERENCE_CPU_MS} ms ` +
    `recorded ${REFERENCE_MEASURED_ON} on ${REFERENCE_HOST} ` +
    `→ factor ${factor.toFixed(3)}x${clamped} (clamp ${FACTOR_MIN}-${FACTOR_MAX})`
  );
}
