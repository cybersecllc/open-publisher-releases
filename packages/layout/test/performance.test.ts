/**
 * GUARD: laying out a 16-page, ~5,000-word newsletter must cost less than 50 ms of **CPU time** for
 * the fastest of 7 timed runs (after one warm-up), with a 500 ms wall-clock ceiling on the median.
 *
 * The budget is a product decision, not a benchmark: the editor re-runs layout while the user types
 * and drags frames, so a full-document pass that costs more than a frame budget makes every
 * interaction feel sticky. The number is deliberately not widened here — if a change pushes it over,
 * the change is the problem.
 *
 * ## Why the assertion is CPU time, not wall time
 *
 * Wall time is the engine's cost plus whatever the scheduler did to us: on a shared host the same
 * code measured 21–23 ms idle and 50.97 / 65.75 / 93.8 ms while other jobs were running. CPU time
 * is only the time the process was actually running, so a busy machine cannot fail the guard. Both
 * are printed; the budget is asserted against the fastest CPU sample, and wall stays visible for
 * humans because contention only ever *adds* wall time.
 *
 * What CPU time does **not** cover: an engine that blocks on I/O (a file read, a lock, a child
 * process) burns almost no CPU while it waits, so a regression of that shape would pass here. The
 * median wall time is therefore still ceilinged at 500 ms as the backstop for exactly that case.
 *
 * ## Why a calibration factor, and why the budget is still 50 ms
 *
 * CPU time removes scheduler noise, but it does not remove host *speed*: the same code that runs in
 * ~22 ms here costs 59.567 ms on the CI runner (run 50978049283), because the runner's CPU is
 * slower — not because the engine got worse. A fixed millisecond budget cannot be portable across
 * two machines of different speed, so before the timed runs the child executes a fixed reference
 * workload (16 sentences shaped through `FontRegistry.measure`, i.e. the same fontkit path the
 * engine measures text with) and reports its cost in CPU ms. The test divides the timed result by
 * `factor = clamp(reference / REFERENCE_CPU_MS, 1, 3)` — a measure of how much slower this host is
 * than the machine the reference was recorded on.
 *
 * The budget stays at 50 ms: the factor only normalises host speed. A real engine regression raises
 * the timed layout but *not* the reference (which never calls `layoutDocument`), so
 * `fastestCpu / factor` still crosses 50 and the guard still fails. The upper clamp is what keeps
 * that true on a pathological host — see its comment in `perfReference.ts`.
 *
 * ## Shape of the measurement
 *
 *   - every timed run lays out a **fresh clone** of the document with one word perturbed, so a
 *     `WeakMap<Document, LayoutResult>` cache (or any content-addressed memo) never hits, and each
 *     run pays the full engine cost;
 *   - the child returns the frames, lines and runs it actually produced; the test asserts
 *     `frames.length === PAGE_COUNT` and a non-trivial line run count, so an empty stub that only
 *     returns `{ frames: [], warnings: [] }` fails on shape rather than on speed;
 *   - the document is generated in code, so the input is identical on every host.
 */
import { spawnSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";

import { FONTS_DIR } from "./helpers.js";
import { emitLayoutRuntime } from "./transpile.js";

const PAGE_COUNT = 16;
const WORDS_PER_PAGE = 313; // 16 × 313 ≈ 5,000 words
const RUNS = 7;
const BUDGET_MS = 50;

/**
 * Median wall-time ceiling, asserted beside the CPU budget. CPU time cannot see a blocking
 * regression (I/O, a lock) because a waiting thread is not using the CPU; wall time can, but it also
 * tracks host contention. The median is therefore generous — enough to survive a busy shared host,
 * not enough to hide a doubled or blocking layout pass.
 */
const MEDIAN_CEILING_MS = 500;

/** A small fixed vocabulary, so the document is realistic prose rather than one repeated word. */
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

/** Deterministic word source: a 32-bit LCG, so every host lays out the same document. */
function makeWords(count: number): string[] {
  let state = 0x2545f491;
  const words: string[] = [];
  for (let index = 0; index < count; index += 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    words.push(VOCABULARY[state % VOCABULARY.length] as string);
  }
  return words;
}

/** Sixteen pages, one framed story each, body copy at 12 pt on a 1.2 line height. */
function buildDocument(): Document {
  const pageSetup = {
    widthPt: 612,
    heightPt: 792,
    facingPages: true,
    margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    bleedPt: 0,
    columns: { count: 1, gutterPt: 12 },
  };

  const stories: Record<string, unknown> = {};
  const pages: unknown[] = [];

  for (let page = 0; page < PAGE_COUNT; page += 1) {
    const words = makeWords(WORDS_PER_PAGE);
    const paragraphs = [];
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
      objects: [
        {
          id: `tf-${page}`,
          type: "text",
          x: 54,
          y: 54,
          width: 504,
          height: 684,
          storyId,
        },
      ],
    });
  }

  return parseDocument({
    schemaVersion: 1,
    id: "perf",
    title: "Performance newsletter",
    displayUnit: "pt",
    pageSetup,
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

const here = path.dirname(fileURLToPath(import.meta.url));
const workDir = path.join(here, ".tmp-perf");

/**
 * Measured in a dedicated single-threaded process, not inside the vitest worker.
 *
 * `process.cpuUsage()` is process-wide: it sums every thread the process owns, including V8's
 * parallel GC and compiler threads, so the number can exceed wall time and drifts with GC
 * scheduling rather than with the engine (observed: 37–59 ms of "CPU" for 22–25 ms of wall on
 * unchanged code). `process.threadCpuUsage()` reads the calling thread only, and a bare `node`
 * child does all of the layout on one thread — so that number is the engine's serial cost.
 */
const CHILD = `
import { readFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { layoutDocument } from "./layout.js";
import { loadFontRegistry } from "./fontRegistry.js";
import { BUNDLED_FONTS } from "./fonts.js";
import {
  calibrationFactor,
  describeCalibration,
  measureReferenceCpuMs,
  REFERENCE_CPU_MS,
} from "./perfReference.js";

const [docPath, fontsDir, runsArg] = process.argv.slice(2);
const runs = Number(runsArg);
const source = JSON.parse(await readFile(docPath, "utf8"));
const registry = await loadFontRegistry(BUNDLED_FONTS, async (file) =>
  new Uint8Array(await readFile(path.join(fontsDir, file))),
);

/**
 * A fresh document object per run: structuredClone gives every run a new identity, so a cache keyed
 * on the document object cannot answer, and the perturbation makes the content differ too.
 */
function cloneForRun(run) {
  const doc = structuredClone(source);
  const storyIds = Object.keys(doc.stories);
  const story = doc.stories[storyIds[0]];
  const paragraph = story.paragraphs[0];
  const firstRun = paragraph.runs[0];
  const words = firstRun.text.split(" ");
  words[0] = words[0] + String(run % 10);
  firstRun.text = words.join(" ");
  return doc;
}

function statsOf(result) {
  let lines = 0;
  let textRuns = 0;
  for (const frame of result.frames) {
    lines += frame.lines.length;
    for (const line of frame.lines) textRuns += line.runs.length;
  }
  return { frames: result.frames.length, lines, runs: textRuns };
}

/** Milliseconds of CPU burned on this thread between two process.threadCpuUsage() snapshots. */
const threadCpuUsage =
  typeof process.threadCpuUsage === "function"
    ? process.threadCpuUsage.bind(process)
    : () => {
        throw new Error("this guard needs Node >= 22.10 for process.threadCpuUsage()");
      };

function threadCpuMs(before) {
  const delta = threadCpuUsage(before);
  return (delta.user + delta.system) / 1000;
}

layoutDocument(cloneForRun(-1), registry); // warm-up on a clone too

// Host-speed calibration: a fixed shaping corpus, unrelated to layoutDocument, gives the factor the
// test divides by. It runs before the timed passes so the timed runs still dominate the child's life.
const referenceMs = measureReferenceCpuMs(registry);
const factor = calibrationFactor(referenceMs);

const samples = [];
for (let run = 0; run < runs; run += 1) {
  const doc = cloneForRun(run);
  // Snapshot CPU first, then the clock: the clock read may itself be the only contended step, and a
  // CPU window that starts earlier can only include more of the engine's work, never less.
  const cpuBefore = process.threadCpuUsage();
  const started = performance.now();
  const result = layoutDocument(doc, registry);
  const wall = performance.now() - started;
  const cpu = threadCpuMs(cpuBefore);
  samples.push({ wall, cpu, ...statsOf(result) });
}

process.stdout.write(
  JSON.stringify({
    referenceMs,
    factor,
    referenceNote: describeCalibration(referenceMs, factor),
    referenceTargetMs: REFERENCE_CPU_MS,
    samples,
  }),
);
`;

async function emitChildProgram(): Promise<string> {
  await emitLayoutRuntime(workDir);
  const childPath = path.join(workDir, "child.mjs");
  await writeFile(childPath, CHILD, "utf8");
  return childPath;
}

describe("performance guard", () => {
  let doc: Document;

  beforeAll(async () => {
    doc = buildDocument();
    // Clear a scratch dir a cancelled earlier run left behind before writing into it.
    await rm(workDir, { recursive: true, force: true });
    await mkdir(workDir, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    // Keep the machine-readable line last so it is easy to find in CI logs.
    console.log(`perf-host: ${os.cpus()[0]?.model ?? "unknown"} (${os.cpus().length} cores)`);
    await rm(workDir, { recursive: true, force: true });
  });

  it(`lays out 16 pages / ~5,000 words: fastest CPU of ${RUNS} under ${BUDGET_MS} ms, median wall under ${MEDIAN_CEILING_MS} ms`, async () => {
    const docPath = path.join(workDir, "document.json");
    await writeFile(docPath, JSON.stringify(doc), "utf8");
    const childPath = await emitChildProgram();

    const child = spawnSync(process.execPath, [childPath, docPath, FONTS_DIR, String(RUNS)], {
      cwd: workDir,
      encoding: "utf8",
      timeout: 120_000,
    });

    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
    const json = JSON.parse(child.stdout) as {
      referenceMs: number;
      factor: number;
      referenceNote: string;
      referenceTargetMs: number;
      samples: { wall: number; cpu: number; frames: number; lines: number; runs: number }[];
    };
    expect(json.samples).toHaveLength(RUNS);

    // A missing or nonsense calibration would silently normalise nothing (factor 1) or everything
    // (factor 3), so the reported factor is checked against the documented clamp before use.
    expect(json.referenceMs).toBeGreaterThan(0);
    expect(json.factor).toBeGreaterThanOrEqual(1);
    expect(json.factor).toBeLessThanOrEqual(3);

    // Every timed run is a fresh clone of the document, so a cache cannot answer and the engine
    // must really produce the page tree. An empty stub fails here, not in the timing assertion.
    for (const sample of json.samples) {
      expect(sample.frames).toBe(PAGE_COUNT);
      expect(sample.lines).toBeGreaterThan(PAGE_COUNT * 10);
      expect(sample.runs).toBeGreaterThan(sample.lines);
    }

    const cpu = json.samples.map((sample) => sample.cpu);
    const wall = json.samples.map((sample) => sample.wall);
    const fastestCpu = Math.min(...cpu);
    const fastestWall = Math.min(...wall);
    const medianWall = median(wall);
    const lines = Math.min(...json.samples.map((sample) => sample.lines));
    const normalisedCpu = fastestCpu / json.factor;
    const cpuModel = os.cpus()[0]?.model ?? "unknown";
    console.log(json.referenceNote);
    console.log(
      `layout perf: fastest cpu ${fastestCpu.toFixed(2)} ms / wall ${fastestWall.toFixed(2)} ms · ` +
        `median wall ${medianWall.toFixed(2)} ms over ${RUNS} runs ` +
        `(max wall ${Math.max(...wall).toFixed(2)}) ` +
        `for ${PAGE_COUNT} pages / ~${PAGE_COUNT * WORDS_PER_PAGE} words / ${lines} lines ` +
        `on ${cpuModel} · load1 ${os.loadavg()[0]?.toFixed(1)}`,
    );
    console.log(
      `layout perf budget: raw cpu ${fastestCpu.toFixed(2)} ms ÷ factor ${json.factor.toFixed(3)} ` +
        `= ${normalisedCpu.toFixed(2)} ms normalised vs ${BUDGET_MS} ms budget`,
    );

    // The budget is asserted against the FASTEST CPU sample, normalised by the host-speed factor.
    // CPU time is what the engine actually spent, so a busy shared host (the same code has been
    // observed at 21 ms idle and 50.97 / 65.75 / 93.8 ms under other jobs' load) cannot fail the
    // guard. The factor covers a host whose CPU is simply slower (the CI runner measured 59.567 ms
    // on run 50978049283 for this same code) without widening the 50 ms budget: a real regression
    // raises the timed layout but not the reference corpus, so `fastestCpu / factor` still fails.
    //
    // The median wall ceiling stays as the backstop CPU time cannot provide: an engine that blocks
    // on I/O or a lock waits without burning CPU, so only wall time moves.
    expect(normalisedCpu).toBeLessThan(BUDGET_MS);
    expect(medianWall).toBeLessThan(MEDIAN_CEILING_MS);
  }, 180_000);
});
