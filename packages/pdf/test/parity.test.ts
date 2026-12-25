/**
 * GUARD (issue #22): the PDF exporter must reproduce the layout engine's geometry, not merely
 * re-derive something that looks plausible.
 *
 * The architecture exists so that `@opub/layout` is the single source of text geometry: the SVG
 * canvas and this exporter both place glyphs from `LayoutLine` numbers and neither re-measures.
 * Until now that was a claim guarded only by a static "no breaker" check (`no-linebreak.test.ts`)
 * — a structural guard that says nothing about where ink actually lands. This file rasterises the
 * produced PDF with pdf.js at 72 dpi and checks the pixels against the `LayoutResult`:
 *
 *   1. every `LayoutLine` produces a box `[x, baselineY - ascent .. baselineY + descent, widthPt]`
 *      that contains ink (a line that renders blank, or at the wrong place, fails);
 *   2. ink outside the union of those boxes (expanded by {@link BOX_TOLERANCE_PX}) is under a small
 *      pixel budget (a line that renders shifted, scaled or wrapped differently fails);
 *   3. each line's glyph *bodies* end on its baseline ({@link BASELINE_TOLERANCE_PX}), which is the
 *      only check that can see a vertical shift smaller than the box's own ascent slack;
 *   4. every run's first and last glyph ink sits at that run's own `x` and `x + widthPt`, so a word
 *      that moves inside an otherwise correct line fails (the line-extrema check cannot see it).
 *
 * Tolerances — and why they are these numbers:
 *
 *   - `RASTER_SCALE = 1` is exactly 72 dpi, so one device pixel is one point and a box derived in
 *     points can be compared to pixels with no scaling arithmetic in between.
 *   - `INK_COVERAGE = 32` (of 255) counts a pixel as ink only when it is at least ~12.5 % covered.
 *     PDF rasterisers antialias glyph edges, so every real glyph body is surrounded by a one-pixel
 *     fringe of 1-20 % coverage; ignoring that fringe keeps "ink" meaning the glyph, not its halo.
 *   - `BOX_TOLERANCE_PX = 1` covers only the half-pixel phase between a box edge computed in
 *     floating-point points and the pixel grid plus the first antialias pixel. It used to be 2,
 *     which — on top of a typographic ascent that is itself 2 pt taller than any glyph ink — made
 *     adjacent 18 pt line boxes overlap vertically (`88.56 > 87.98`) and let the union absorb a
 *     line shifted by 3 pt. One pixel keeps every box disjoint at the fixture's line height.
 *   - Ascent/descent are the face's own typographic metrics, read exactly: Inter's hhea and OS/2
 *     typo values are 1984/-494 on a 2048 em, i.e. 0.96875 / 0.24121 em. The earlier 0.97 / 0.245
 *     rounded both outwards, adding slack above and below every line; the exact numbers are used
 *     instead. `LAYOUT_CONTRACT.md` says the *renderer* may not re-measure, and a parity gate is a
 *     consumer, so these come from the font program, not from the exporter.
 *
 * A failure writes a diff PNG (stray ink in red, expected boxes in blue) to
 * `packages/pdf/test/__artifacts__/` and puts the path in the assertion message. The directory is
 * gitignored: artifacts are evidence, not source.
 *
 * Rasterising needs a canvas implementation. `@napi-rs/canvas` is a devDependency of this package
 * (prebuilt binary, Linux and Windows). If it cannot be imported, the tests that need pixels say
 * so in their name and fail — a skipped gate must not look like a passed gate.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

import { PDFDict, PDFDocument, PDFName, PDFRef } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type AssetEntry, type Document } from "@opub/core";
import { layoutDocument, type LayoutLine, type LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportBookletPdf, exportNupPdf, exportToPdf } from "../src/index.js";

import { letterDoc, loadTestRegistry, readFontBinary } from "./helpers.js";
import { coverageAt, rasterisePage, type Raster } from "./raster.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ARTIFACT_DIR = path.join(here, "__artifacts__");
const FONT_OPTIONS = { loadFont: readFontBinary } as const;

// ---------------------------------------------------------------------------------------------
// Parity parameters (see the file header for the reasoning behind each number)
// ---------------------------------------------------------------------------------------------

/** Minimum coverage (of 255) for a pixel to count as ink rather than antialias fringe. */
const INK_COVERAGE = 32;

/** Slack around an expected box, in pixels: half-pixel phase plus one antialias pixel. */
const BOX_TOLERANCE_PX = 1;

/**
 * Ink pixels allowed outside the expanded boxes.
 *
 * This used to be 24, which was enough to absorb the stray rows a line shifted by 5 pt left behind
 * in the gap above it — the budget was paying for the very failure the gate exists to catch. With
 * disjoint boxes the unperturbed fixture leaves 0 stray pixels; 4 is room for one antialiased
 * corner pixel on a different rasteriser, not for a shifted line.
 */
const MAX_STRAY_INK_PX = 4;

/** A line box must hold at least this much ink; an empty/blank line fails. */
const MIN_INK_PER_BOX = 8;

/**
 * Ascent / descent as a fraction of the font size, exactly as the bundled Inter face declares them
 * (hhea and OS/2 sTypo*: 1984 / -494 on a 2048-unit em). These are the *typographic* line box, not
 * the ink extent: glyph ink reaches ~0.80 em above the baseline, so ~1.6 pt of ascent is headroom
 * that no shift smaller than that can escape. {@link BASELINE_TOLERANCE_PX} exists for exactly that
 * reason and is the check that catches sub-em vertical shifts.
 */
const ASCENT_EM = 1984 / 2048;
const DESCENT_EM = 494 / 2048;

/**
 * How far, in pixels, the bottom row of a line's glyph bodies may sit from the line's baseline.
 *
 * Non-descending glyphs end *on* the baseline; only `p g y j q` ink goes below it. A line moved by
 * even 2 pt therefore has a body-bottom row 2 px away from `baselineY`. One pixel absorbs the
 * rounding of a fractional baseline (`83.625` → row `83`).
 */
const BASELINE_TOLERANCE_PX = 1;

/**
 * A row counts as part of the glyph bodies while it holds at least this share of the line's busiest
 * row. It filters out descender tails and round-letter overshoot, which carry a handful of pixels,
 * without needing to know which glyphs the line contains.
 */
const BODY_ROW_FRACTION = 0.25;

/** A line's busiest row must hold this much ink before the body-bottom test means anything. */
const MIN_BODY_INK_PX = 3;

/** How far a run's edge ink may sit from the run's `x` / `x + widthPt`, in pixels. */
// Glyph ink is not bounded by the advance box: side bearings can be negative and round glyphs
// overshoot, so a word's outermost ink sits up to ~5 px outside [x, x+widthPt] at these sizes
// (measured: 4.53 px right of "Riverside", 4.85 px left of "park"). 6 px covers that; a word that
// actually slides inside its line moves its ink by >= 10 pt, which still fails decisively.
const WORD_EDGE_TOLERANCE_PX = 6;

/** Width, in pixels, of the strip at each end of a run that must carry ink. */
const WORD_EDGE_STRIP_PX = 4;

/** The face the fixture text uses; also the size the ascent/descent estimate is applied to. */
const FIXTURE_FONT_SIZE_PT = 12;

// ---------------------------------------------------------------------------------------------
// Rasteriser (shared with the object-ink guard)
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// Expected geometry, derived from the LayoutResult alone
// ---------------------------------------------------------------------------------------------

interface Box {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/**
 * The contract's line box for one `LayoutLine`, in page points (= raster pixels at scale 1),
 * expanded by {@link BOX_TOLERANCE_PX}. Top-left origin, +y down, exactly as the contract states.
 */
function lineBox(line: LayoutLine, fontSizePt = FIXTURE_FONT_SIZE_PT): Box {
  return {
    x0: line.x - BOX_TOLERANCE_PX,
    y0: line.baselineY - fontSizePt * ASCENT_EM - BOX_TOLERANCE_PX,
    x1: line.x + line.widthPt + BOX_TOLERANCE_PX,
    y1: line.baselineY + fontSizePt * DESCENT_EM + BOX_TOLERANCE_PX,
  };
}

function contains(box: Box, x: number, y: number): boolean {
  return x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1;
}

function inkInBox(raster: Raster, box: Box): number {
  let count = 0;
  const x0 = Math.max(0, Math.floor(box.x0));
  const y0 = Math.max(0, Math.floor(box.y0));
  const x1 = Math.min(raster.width - 1, Math.ceil(box.x1));
  const y1 = Math.min(raster.height - 1, Math.ceil(box.y1));
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (coverageAt(raster, x, y) >= INK_COVERAGE) count += 1;
    }
  }
  return count;
}

/** Ink pixels that fall in no box: the parity failure this gate is looking for. */
function strayInk(
  raster: Raster,
  boxes: readonly Box[],
): { count: number; points: [number, number][] } {
  const points: [number, number][] = [];
  for (let y = 0; y < raster.height; y += 1) {
    for (let x = 0; x < raster.width; x += 1) {
      if (coverageAt(raster, x, y) < INK_COVERAGE) continue;
      if (boxes.some((box) => contains(box, x, y))) continue;
      points.push([x, y]);
    }
  }
  return { count: points.length, points };
}

/** Ink pixels on one raster row inside a column window, and the first/last column of them. */
function rowInk(
  raster: Raster,
  y: number,
  x0: number,
  x1: number,
): { count: number; min: number; max: number } {
  let count = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  const from = Math.max(0, Math.floor(x0));
  const to = Math.min(raster.width - 1, Math.ceil(x1));
  for (let x = from; x <= to; x += 1) {
    if (coverageAt(raster, x, y) < INK_COVERAGE) continue;
    count += 1;
    min = Math.min(min, x);
    max = Math.max(max, x);
  }
  return { count, min, max };
}

/** Vertical extent of a line's full typographic box in pixel rows (unexpanded). */
function lineBand(
  line: LayoutLine,
  fontSizePt = FIXTURE_FONT_SIZE_PT,
): { top: number; bottom: number } {
  return {
    top: Math.max(0, Math.floor(line.baselineY - fontSizePt * ASCENT_EM)),
    bottom: Math.floor(line.baselineY + fontSizePt * DESCENT_EM),
  };
}

/** Horizontal window of a line's runs, in pixels, with no slack. */
function lineRunsWindow(line: LayoutLine): { left: number; right: number } {
  return {
    left: Math.min(...line.runs.map((run) => run.x)),
    right: Math.max(...line.runs.map((run) => run.x + run.widthPt)),
  };
}

/**
 * The bottom row of a line's glyph *bodies* — the last row holding a substantial share of the
 * line's busiest row.
 *
 * Glyph bodies rest on the baseline; only descender tails and round-letter overshoot go below it,
 * and both carry a handful of pixels against the tens of pixels a row of stems holds. Thresholding
 * at {@link BODY_ROW_FRACTION} of the busiest row therefore finds the baseline without knowing
 * which characters the line contains — which is what lets this gate see a 2 pt vertical shift that
 * fits comfortably inside the typographic line box.
 *
 * Returns `undefined` when the line has no ink at all (the blank-line test owns that failure).
 */
function bodyBottomRow(raster: Raster, line: LayoutLine): number | undefined {
  const band = lineBand(line);
  const window = lineRunsWindow(line);
  const counts: number[] = [];
  for (let y = band.top; y <= band.bottom; y += 1) {
    counts.push(rowInk(raster, y, window.left - 1, window.right + 1).count);
  }
  const peak = Math.max(0, ...counts);
  if (peak < MIN_BODY_INK_PX) return undefined;
  const threshold = Math.max(MIN_BODY_INK_PX, peak * BODY_ROW_FRACTION);
  for (let index = counts.length - 1; index >= 0; index -= 1) {
    if ((counts[index] as number) >= threshold) return band.top + index;
  }
  return undefined;
}

/**
 * One run's ink edges measured inside that run's own cell, plus whether each end carries ink.
 *
 * The cell is the run's box split at the midpoint to each neighbour, so a word can never borrow a
 * neighbour's ink to satisfy the assertion: with ~3 pt of inter-word space a ±N px window around
 * one run always includes the glyph beside it. The midpoint split puts each pixel with the word it
 * is closer to; a word that slides inside its line leaves its cell empty, which fails.
 */
function wordEdges(
  raster: Raster,
  line: LayoutLine,
  runIndex: number,
): { left: number; right: number; leftInked: boolean; rightInked: boolean } {
  const run = line.runs[runIndex] as LayoutLine["runs"][number];
  const previous = line.runs[runIndex - 1];
  const next = line.runs[runIndex + 1];
  const band = lineBand(line);
  const left = run.x;
  const right = run.x + run.widthPt;
  // Midpoint to each neighbour (or a few pixels of own space at the line ends).
  const winLeft =
    previous === undefined
      ? left - WORD_EDGE_TOLERANCE_PX
      : (previous.x + previous.widthPt + left) / 2;
  const winRight = next === undefined ? right + WORD_EDGE_TOLERANCE_PX : (right + next.x) / 2;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let leftInked = false;
  let rightInked = false;
  for (let y = band.top; y <= band.bottom; y += 1) {
    const row = rowInk(raster, y, winLeft, winRight);
    if (row.count === 0) continue;
    min = Math.min(min, row.min);
    max = Math.max(max, row.max);
    if (row.min <= left + WORD_EDGE_STRIP_PX) leftInked = true;
    if (row.max >= right - WORD_EDGE_STRIP_PX) rightInked = true;
  }
  return { left: min, right: max, leftInked, rightInked };
}

// ---------------------------------------------------------------------------------------------
// Failure artifacts: a PNG with stray ink in red and expected boxes in blue
// ---------------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, data.length);
  const typeBytes = new TextEncoder().encode(type);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(concatBytes(typeBytes, data)));
  return concatBytes(length, typeBytes, data, crc);
}

/** Encodes an RGB raster as a deterministic PNG (one `IHDR` + one `IDAT` + `IEND`). */
function encodePng(width: number, height: number, rgb: Uint8Array): Uint8Array {
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: truecolour
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0; // filter: none
    raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), rowStart + 1);
  }
  return concatBytes(
    signature,
    pngChunk("IHDR", header),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array()),
  );
}

/**
 * Writes the raster with expected boxes (blue) and stray ink (red). Returns the artifact path so
 * an assertion message can point at it.
 */
async function writeDiffArtifact(
  name: string,
  raster: Raster,
  boxes: readonly Box[],
  stray: readonly [number, number][],
): Promise<string> {
  const rgb = new Uint8Array(raster.width * raster.height * 3);
  for (let y = 0; y < raster.height; y += 1) {
    for (let x = 0; x < raster.width; x += 1) {
      const coverage = coverageAt(raster, x, y);
      const value = 255 - Math.round((coverage * 200) / 255); // faint grey, so boxes stay legible
      const index = (y * raster.width + x) * 3;
      rgb[index] = value;
      rgb[index + 1] = value;
      rgb[index + 2] = value;
    }
  }
  const plot = (x: number, y: number, [r, g, b]: [number, number, number]): void => {
    if (x < 0 || y < 0 || x >= raster.width || y >= raster.height) return;
    const index = (y * raster.width + x) * 3;
    rgb[index] = r;
    rgb[index + 1] = g;
    rgb[index + 2] = b;
  };
  for (const box of boxes) {
    for (let x = Math.floor(box.x0); x <= Math.ceil(box.x1); x += 1) {
      plot(x, Math.floor(box.y0), [0, 64, 255]);
      plot(x, Math.ceil(box.y1), [0, 64, 255]);
    }
    for (let y = Math.floor(box.y0); y <= Math.ceil(box.y1); y += 1) {
      plot(Math.floor(box.x0), y, [0, 64, 255]);
      plot(Math.ceil(box.x1), y, [0, 64, 255]);
    }
  }
  for (const [x, y] of stray) {
    plot(x, y, [220, 0, 0]);
    plot(x + 1, y, [220, 0, 0]);
    plot(x, y + 1, [220, 0, 0]);
  }
  await mkdir(ARTIFACT_DIR, { recursive: true });
  const artifactPath = path.join(ARTIFACT_DIR, `${name}.png`);
  await writeFile(artifactPath, encodePng(raster.width, raster.height, rgb));
  return artifactPath;
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** Two lines of prose (ascenders, descenders and a justified-free break) in the top content box. */
function textOnlyDoc(): Document {
  return letterDoc({
    paragraphs: [
      { id: "p1", text: "Riverside park campaign begins in spring" },
      { id: "p2", text: "Jogging quickly past the yawning greyhound" },
    ],
  });
}

const IMAGE_ASSET: AssetEntry = {
  id: "swatch",
  filename: "swatch.png",
  mimeType: "image/png",
  widthPx: 2,
  heightPx: 2,
  sha256: "b".repeat(64),
};

/** A 2×2 RGB PNG of one colour — the same deterministic encoder the object tests use. */
function makePng(red: number, green: number, blue: number): Uint8Array {
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, 2);
  view.setUint32(4, 2);
  header[8] = 8;
  header[9] = 2; // truecolour
  const pixel = [red, green, blue];
  const raw = new Uint8Array(2 * (1 + 2 * 3));
  for (let row = 0; row < 2; row += 1) {
    const base = row * 7;
    raw[base] = 0;
    for (let column = 0; column < 2; column += 1) {
      raw.set(pixel, base + 1 + column * 3);
    }
  }
  return concatBytes(
    signature,
    pngChunk("IHDR", header),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array()),
  );
}

/** Text frame at the top, a filled+stroked rect below it, an image beside the rect. */
const MIXED_SHAPE = { x: 72, y: 200, width: 200, height: 80 };
const MIXED_IMAGE = { x: 320, y: 200, width: 120, height: 80 };
const MIXED_PNG = makePng(20, 140, 220);

function mixedDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-parity-mixed",
    title: "Parity mixed fixture",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      s: {
        id: "s",
        paragraphs: [
          {
            id: "p1",
            lineHeight: 1.5,
            runs: [{ text: "Filled shape and embedded image", fontSizePt: FIXTURE_FONT_SIZE_PT }],
          },
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg0",
        objects: [
          { id: "tf0", type: "text", x: 72, y: 72, width: 468, height: 100, storyId: "s" },
          {
            id: "rect0",
            type: "shape",
            shapeKind: "rect",
            ...MIXED_SHAPE,
            fillColor: "#1e88e5",
            strokeColor: "#0d2b45",
            strokeWidthPt: 3,
          },
          { id: "img0", type: "image", ...MIXED_IMAGE, assetId: "swatch", fit: "stretch" },
        ],
      },
    ],
    assets: { swatch: IMAGE_ASSET },
  });
}

// ---------------------------------------------------------------------------------------------
// Structural helper: the embedded font program
// ---------------------------------------------------------------------------------------------

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** True when the page's font resource carries a `FontFile2` (a real embedded TrueType subset). */
function hasEmbeddedFontProgram(pdf: PDFDocument, pageIndex = 0): boolean {
  const fonts = pdf.getPage(pageIndex).node.Resources()?.lookup(PDFName.of("Font"), PDFDict);
  if (!(fonts instanceof PDFDict)) return false;
  for (const key of fonts.keys()) {
    const value = fonts.lookup(key);
    const fontDict = value instanceof PDFRef ? pdf.context.lookup(value, PDFDict) : value;
    if (!(fontDict instanceof PDFDict)) continue;
    // Type0 fonts carry the descriptor on the descendant CID font; simple fonts carry it directly.
    let carrier = fontDict as PDFDict;
    const descendants = fontDict.lookup(PDFName.of("DescendantFonts"));
    if (descendants !== undefined) {
      const resolved =
        descendants instanceof PDFRef ? pdf.context.lookup(descendants) : descendants;
      const array = resolved as { asArray?: () => unknown[] };
      const first = typeof array.asArray === "function" ? array.asArray()[0] : undefined;
      const firstDict = first instanceof PDFRef ? pdf.context.lookup(first, PDFDict) : first;
      if (firstDict instanceof PDFDict) carrier = firstDict;
    }
    const descriptorValue = carrier.lookup(PDFName.of("FontDescriptor"));
    if (descriptorValue === undefined) continue;
    const descriptor =
      descriptorValue instanceof PDFRef
        ? pdf.context.lookup(descriptorValue, PDFDict)
        : descriptorValue;
    if (descriptor instanceof PDFDict && descriptor.has(PDFName.of("FontFile2"))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------------------------

describe("pdf parity gate — rasterised page vs LayoutResult", () => {
  let registry: FontRegistry;
  let doc: Document;
  let layout: LayoutResult;
  let bytes: Uint8Array;
  let raster: Raster;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = textOnlyDoc();
    layout = layoutDocument(doc, registry);
    bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    raster = await rasterisePage(bytes);
  }, 60_000);

  it("rasterises page 1 at 72 dpi with one pixel per point", () => {
    expect(raster.width).toBe(612);
    expect(raster.height).toBe(792);
    const inked = raster.data.reduce(
      (count: number, _value: number, index: number) =>
        index % 4 === 0 && (raster.data[index] as number) < 200 ? count + 1 : count,
      0,
    );
    // A blank raster would satisfy every "ink is where we expect it" assertion vacuously.
    expect(inked).toBeGreaterThan(500);
  });

  it("places the fixture's lines where the LayoutResult says", async () => {
    const boxes = layout.frames.flatMap((frame) => frame.lines).map((line) => lineBox(line));
    expect(boxes.length).toBeGreaterThanOrEqual(2);

    const empty: string[] = [];
    for (const [index, box] of boxes.entries()) {
      const ink = inkInBox(raster, box);
      if (ink < MIN_INK_PER_BOX) {
        empty.push(`line ${index} (${JSON.stringify(box)}) has ${ink} ink px`);
      }
    }
    if (empty.length > 0) {
      const artifact = await writeDiffArtifact("empty-line-boxes", raster, boxes, []);
      expect.fail(`expected every LayoutLine box to contain ink: ${empty.join("; ")}\n${artifact}`);
    }
  });

  it("lines every line's ink up with its runs horizontally", async () => {
    // The box test alone cannot see a small horizontal shift: a line box is as wide as the line, so
    // ink moved a few points still falls inside it. This pins the left and right ink edges to the
    // contract's own run geometry (which already carries the alignment offset and justification
    // stretch, so this works for a justified line too).
    const lines = layout.frames.flatMap((frame) => frame.lines);
    const drift: string[] = [];
    for (const [index, line] of lines.entries()) {
      if (line.runs.length === 0) continue;
      const left = Math.min(...line.runs.map((run) => run.x));
      const right = Math.max(...line.runs.map((run) => run.x + run.widthPt));
      // The row band is the line's own; the column scan is the FULL page width. Clamping the scan
      // to the expected extent would hide exactly the shift this assertion exists to catch: the
      // window would move with the expectation and always find ink at its own edge.
      const top = Math.max(0, Math.floor(line.baselineY - FIXTURE_FONT_SIZE_PT * ASCENT_EM));
      const bottom = Math.min(
        raster.height - 1,
        Math.ceil(line.baselineY + FIXTURE_FONT_SIZE_PT * DESCENT_EM),
      );
      let inkMin = Number.POSITIVE_INFINITY;
      let inkMax = Number.NEGATIVE_INFINITY;
      for (let y = top; y <= bottom; y += 1) {
        for (let x = 0; x < raster.width; x += 1) {
          if (coverageAt(raster, x, y) < INK_COVERAGE) continue;
          inkMin = Math.min(inkMin, x);
          inkMax = Math.max(inkMax, x);
        }
      }
      if (!Number.isFinite(inkMin)) {
        drift.push(`line ${index} has no ink at all`);
        continue;
      }
      // 3 px: one for the pixel phase, one for antialias fringe, one for the side bearing of the
      // first and last glyph. A re-wrapped or re-measured line misses by a word, not by 3 px.
      if (Math.abs(inkMin - left) > 3 || Math.abs(inkMax - right) > 3) {
        drift.push(
          `line ${index}: ink x [${inkMin}, ${inkMax}] vs runs [${left.toFixed(2)}, ${right.toFixed(2)}]`,
        );
      }
    }
    if (drift.length > 0) {
      const artifact = await writeDiffArtifact(
        "horizontal-drift",
        raster,
        lines.map((line) => lineBox(line)),
        [],
      );
      expect.fail(`ink does not line up with the runs: ${drift.join("; ")}\n${artifact}`);
    }
  });

  it("ends every line's glyph bodies on its baseline", async () => {
    // The box checks cannot see a small vertical shift: the typographic box reaches 0.969 em above
    // the baseline while real ink stops at ~0.80 em, so a line moved by 2-3 pt stays inside its own
    // box (and inside a neighbour's, while the boxes overlapped). Glyph bodies end *on* the
    // baseline, so the bottom of the substantial ink is an absolute anchor no shift can fake.
    const lines = layout.frames
      .flatMap((frame) => frame.lines)
      .filter((line) => line.runs.length > 0);
    const drift: string[] = [];
    for (const [index, line] of lines.entries()) {
      const bodyBottom = bodyBottomRow(raster, line);
      if (bodyBottom === undefined) {
        drift.push(`line ${index} has no glyph-body ink`);
        continue;
      }
      if (Math.abs(bodyBottom - line.baselineY) > BASELINE_TOLERANCE_PX) {
        drift.push(
          `line ${index}: glyph bodies end at row ${bodyBottom}, baseline is ${line.baselineY.toFixed(2)}`,
        );
      }
    }
    if (drift.length > 0) {
      const artifact = await writeDiffArtifact(
        "baseline-drift",
        raster,
        lines.map((line) => lineBox(line)),
        [],
      );
      expect.fail(`glyph bodies do not sit on their baselines: ${drift.join("; ")}\n${artifact}`);
    }
  });

  it("puts every word's leading and trailing ink at its run's edges", async () => {
    // Line extrema are blind to a word that slides inside its line: the leftmost and rightmost ink
    // are still the first and last words. Each run is measured in its own window instead, so a
    // 15 pt move of an interior word leaves the strip it vacated empty.
    const lines = layout.frames
      .flatMap((frame) => frame.lines)
      .filter((line) => line.runs.length > 0);
    const drift: string[] = [];
    for (const [index, line] of lines.entries()) {
      for (const [runIndex, run] of line.runs.entries()) {
        const edges = wordEdges(raster, line, runIndex);
        const right = run.x + run.widthPt;
        const where = `line ${index} run ${runIndex} (${JSON.stringify(run.text)})`;
        if (!edges.leftInked || !edges.rightInked) {
          drift.push(
            `${where}: no ink at [${run.x.toFixed(2)}, ${right.toFixed(2)}] ` +
              `(measured [${edges.left}, ${edges.right}])`,
          );
          continue;
        }
        if (
          Math.abs(edges.left - run.x) > WORD_EDGE_TOLERANCE_PX ||
          Math.abs(edges.right - right) > WORD_EDGE_TOLERANCE_PX
        ) {
          drift.push(
            `${where}: ink x [${edges.left}, ${edges.right}] vs run [${run.x.toFixed(2)}, ${right.toFixed(2)}]`,
          );
        }
      }
    }
    if (drift.length > 0) {
      const artifact = await writeDiffArtifact(
        "word-drift",
        raster,
        lines.map((line) => lineBox(line)),
        [],
      );
      expect.fail(`word ink is not at its run's edges: ${drift.join("; ")}\n${artifact}`);
    }
  });

  it("keeps the expected line boxes disjoint, so no box can absorb a neighbour's ink", async () => {
    // A guard on the guard: the box tests are only meaningful while the boxes are tight enough that
    // a line's ink cannot hide inside the next line's box. 18 pt of leading must hold both boxes.
    const lines = layout.frames.flatMap((frame) => frame.lines);
    for (let index = 1; index < lines.length; index += 1) {
      const previous = lineBox(lines[index - 1] as LayoutLine);
      const current = lineBox(lines[index] as LayoutLine);
      expect(
        current.y0,
        `line ${index} box starts at ${current.y0.toFixed(2)}, above line ${index - 1}'s box end ${previous.y1.toFixed(2)}`,
      ).toBeGreaterThan(previous.y1);
    }
  });

  it("paints no ink outside the union of the expected line boxes", async () => {
    const boxes = layout.frames.flatMap((frame) => frame.lines).map((line) => lineBox(line));
    const stray = strayInk(raster, boxes);
    if (stray.count >= MAX_STRAY_INK_PX) {
      const artifact = await writeDiffArtifact(
        "stray-ink",
        raster,
        boxes,
        stray.points.slice(0, 4000),
      );
      expect.fail(
        `${stray.count} ink px outside the union of ${boxes.length} LayoutLine boxes ` +
          `(budget ${MAX_STRAY_INK_PX}, tolerance +${BOX_TOLERANCE_PX} px, coverage >= ${INK_COVERAGE}/255)\n` +
          `first stray pixels: ${JSON.stringify(stray.points.slice(0, 10))}\ndiff: ${artifact}`,
      );
    }
    expect(stray.count).toBeLessThan(MAX_STRAY_INK_PX);
  });
});

describe("pdf parity gate — shape fill/stroke and embedded image survive rasterisation", () => {
  it("draws the shape and image ink at the object's declared geometry", async () => {
    const registry = await loadTestRegistry();
    const doc = mixedDoc();
    const layout = layoutDocument(doc, registry);
    const bytes = await exportToPdf(doc, layout, {
      ...FONT_OPTIONS,
      images: { swatch: MIXED_PNG },
    });
    const raster = await rasterisePage(bytes);

    // Text: the same parity assertion as the text-only fixture, on a page that also has objects.
    const boxes = layout.frames.flatMap((frame) => frame.lines).map((line) => lineBox(line));
    expect(boxes.length).toBeGreaterThanOrEqual(1);
    for (const box of boxes) expect(inkInBox(raster, box)).toBeGreaterThanOrEqual(MIN_INK_PER_BOX);

    // The shape's fill is saturated blue; the image is a different blue. Both must be painted
    // *inside* their declared rects, which is what "the object path renders at all" means.
    const inkIn = (rect: { x: number; y: number; width: number; height: number }): number =>
      inkInBox(raster, {
        x0: rect.x,
        y0: rect.y,
        x1: rect.x + rect.width,
        y1: rect.y + rect.height,
      });
    expect(inkIn(MIXED_SHAPE)).toBeGreaterThan(MIXED_SHAPE.width * MIXED_SHAPE.height * 0.5);
    expect(inkIn(MIXED_IMAGE)).toBeGreaterThan(MIXED_IMAGE.width * MIXED_IMAGE.height * 0.5);
  }, 60_000);
});

describe("pdf parity gate — structure", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  }, 30_000);

  it("writes one page per document page with the MediaBox in points", async () => {
    const doc = letterDoc({ paragraphs: [{ id: "p1", text: "Structural" }], pageCount: 3 });
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(3);
    for (const page of pdf.getPages()) {
      expect(page.getMediaBox()).toEqual({ x: 0, y: 0, width: 612, height: 792 });
    }
  });

  it("embeds the measured face as a FontFile2 program", async () => {
    const doc = textOnlyDoc();
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes);
    expect(hasEmbeddedFontProgram(pdf)).toBe(true);
  });

  it("keeps the no-breaker guard green: src never imports @opub/layout at runtime", async () => {
    // The parity gate is only meaningful while the exporter places glyphs instead of re-wrapping
    // them. `no-linebreak.test.ts` owns the full static guard; this re-checks its core claim from
    // the gate's own process, so a green parity run cannot coexist with a second layout engine.
    const srcDir = path.resolve(here, "..", "src");
    const files = (await readdir(srcDir)).filter((file) => file.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const code = await readFile(path.join(srcDir, file), "utf8");
      // One statement at a time: `[^;]` cannot run past the end of an import.
      const imports = [...code.matchAll(/\bimport\s+([^;]*?)\s+from\s+["']@opub\/layout["']/g)];
      for (const match of imports) {
        expect((match[1] as string).trim(), `${file} imports layout at runtime`).toMatch(/^type\b/);
      }
      expect(code, `${file} dynamically imports layout`).not.toMatch(
        /import\s*\(\s*["']@opub\/layout/,
      );
    }
  });
});

describe("pdf parity gate — determinism across export paths", () => {
  let registry: FontRegistry;
  let doc: Document;
  let layout: LayoutResult;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = letterDoc({
      paragraphs: [{ id: "p1", text: "Deterministic export" }],
      pageCount: 4,
    });
    layout = layoutDocument(doc, registry);
  }, 30_000);

  it("exports the plain path byte-identically twice", async () => {
    const first = await exportToPdf(doc, layout, FONT_OPTIONS);
    const second = await exportToPdf(doc, layout, FONT_OPTIONS);
    expect(sha256(second)).toBe(sha256(first));
  }, 30_000);

  it("exports the marks path byte-identically twice", async () => {
    const options = {
      ...FONT_OPTIONS,
      marks: { bleed: true, crop: true, registration: true },
    } as const;
    const first = await exportToPdf(doc, layout, options);
    const second = await exportToPdf(doc, layout, options);
    expect(sha256(second)).toBe(sha256(first));
  }, 30_000);

  it("exports the booklet path byte-identically twice", async () => {
    const first = await exportBookletPdf(doc, layout, FONT_OPTIONS);
    const second = await exportBookletPdf(doc, layout, FONT_OPTIONS);
    expect(sha256(second)).toBe(sha256(first));
  }, 30_000);

  it("exports the N-up path byte-identically twice", async () => {
    const first = await exportNupPdf(doc, layout, FONT_OPTIONS);
    const second = await exportNupPdf(doc, layout, FONT_OPTIONS);
    expect(sha256(second)).toBe(sha256(first));
  }, 30_000);

  it("keeps the four paths distinct (a shared serialiser is not hiding drift)", async () => {
    const digests = new Set(
      await Promise.all([
        exportToPdf(doc, layout, FONT_OPTIONS),
        exportToPdf(doc, layout, {
          ...FONT_OPTIONS,
          marks: { bleed: true, crop: true, registration: true },
        } as const),
        exportBookletPdf(doc, layout, FONT_OPTIONS),
        exportNupPdf(doc, layout, FONT_OPTIONS),
      ]).then((results) => results.map((bytes) => sha256(bytes))),
    );
    expect(digests.size).toBe(4);
  }, 60_000);
});
