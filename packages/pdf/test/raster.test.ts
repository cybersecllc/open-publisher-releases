/**
 * GUARD (issue #39): raster export must be pixel-exact and must not re-flow.
 *
 * The acceptance numbers are taken literally from the issue: a US Letter page is 612 × 792 at
 * 72 dpi and 2550 × 3300 at 300 dpi, because the MediaBox is 612 × 792 pt and
 * `px = round(pt · dpi/72)`. The second gate is subtler: the same `LayoutResult`, exported once,
 * rasterised at all four resolutions, must show the same text geometry scaled — a rasteriser that
 * quietly re-laid anything out would move ink in points, not just in pixels.
 *
 * Measurements use the parity gate's own helpers (`coverageAt`, and the same ink threshold), so
 * "where the text is" means the same thing here as it does for the PDF/SVG parity gate. Ink
 * positions are compared in *points* (`px / (dpi/72)`), which is the only unit in which 72, 96, 150
 * and 300 dpi renders are comparable.
 *
 * Non-skippable: if `@napi-rs/canvas` cannot be imported every test here fails with
 * `NoCanvasError` (and `raster-no-canvas.test.ts` pins that error's name and message). A raster
 * gate that did not run must never look like one that passed.
 */
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

import { createCanvas, loadImage } from "@napi-rs/canvas";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type AssetEntry, type Document } from "@opub/core";
import { layoutDocument, type LayoutLine, type LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "@opub/pdf";
import { rasterisePdf, RasterOptionError, type RasterDpi, type RasterPage } from "@opub/pdf/raster";
import { letterDoc, loadTestRegistry, readFontBinary } from "./helpers.js";
import { coverageAt, type Raster } from "./raster.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** Coverage (of 255) that counts a pixel as ink, identical to the parity gate's threshold. */
const INK_COVERAGE = 32;

/** Inter's typographic ascent/descent on a 2048-unit em, exactly as parity.test.ts reads them. */
const ASCENT_EM = 1984 / 2048;
const DESCENT_EM = 494 / 2048;

/** The fixture's font size; the line band is derived from it. */
const FONT_SIZE_PT = 12;

/**
 * How far, in points, glyph ink may sit outside `[run.x, run.x + widthPt]`.
 *
 * Glyph ink is not bounded by the advance box (side bearings, round-letter overshoot) — the parity
 * gate measured up to ~4.85 pt. 6 pt covers it at every dpi without accepting a line that moved by
 * a word. One extra device pixel absorbs pixel phase at the higher resolutions.
 */
const WORD_EDGE_TOLERANCE_PT = 6;

/** Slack, in points, for comparing the same line's ink position across resolutions. */
const CROSS_DPI_TOLERANCE_PT = 1.5;

const DPI_SCALES: readonly RasterDpi[] = [72, 96, 150, 300] as const;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Reads `IHDR` width/height straight out of a PNG, so the assertion covers the encoded file. */
function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (const [index, byte] of signature.entries()) expect(bytes[index]).toBe(byte);
  const header = Buffer.from(bytes.subarray(12, 29));
  expect(header.subarray(0, 4).toString("latin1")).toBe("IHDR");
  return { width: header.readUInt32BE(4), height: header.readUInt32BE(8) };
}

/** Decodes an encoded PNG/JPEG back to pixels — the assertion runs on the delivered bytes. */
async function decode(image: Uint8Array): Promise<Raster> {
  const loaded = await loadImage(Buffer.from(image));
  const canvas = createCanvas(loaded.width, loaded.height);
  const context = canvas.getContext("2d");
  context.drawImage(loaded, 0, 0);
  const { data } = context.getImageData(0, 0, loaded.width, loaded.height);
  return { width: loaded.width, height: loaded.height, data };
}

interface InkExtents {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly count: number;
}

/**
 * Ink extent of one `LayoutLine` in pixels, measured in that line's scaled band across the full
 * page width.
 *
 * The column scan is deliberately the whole page: clamping it to the expected extent would hide
 * the shift the assertion exists to catch.
 */
function lineInk(raster: Raster, line: LayoutLine, scale: number): InkExtents {
  const top = Math.max(0, Math.floor((line.baselineY - FONT_SIZE_PT * ASCENT_EM) * scale));
  const bottom = Math.min(
    raster.height - 1,
    Math.ceil((line.baselineY + FONT_SIZE_PT * DESCENT_EM) * scale),
  );
  let left = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  let count = 0;
  for (let y = top; y <= bottom; y += 1) {
    for (let x = 0; x < raster.width; x += 1) {
      if (coverageAt(raster, x, y) < INK_COVERAGE) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      first = Math.min(first, y);
      last = Math.max(last, y);
      count += 1;
    }
  }
  return { left, right, top: first, bottom: last, count };
}

function expectedLineSpanPt(line: LayoutLine): { left: number; right: number } {
  return {
    left: Math.min(...line.runs.map((run) => run.x)),
    right: Math.max(...line.runs.map((run) => run.x + run.widthPt)),
  };
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function textDoc(): Document {
  return letterDoc({
    paragraphs: [
      { id: "p1", text: "Riverside park campaign begins in spring" },
      { id: "p2", text: "Jogging quickly past the yawning greyhound" },
    ],
  });
}

// A deterministic PNG encoder — the photo fixture's source pixels, not its subject.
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
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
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

/**
 * A 468×576 noisy photo-like PNG — one grain sample per output pixel of the page image. Noise
 * matters twice over: a flat colour compresses to nothing in PNG, and a *small* source upscaled
 * onto the page turns into a smooth gradient that PNG filters compress beautifully.
 */
function makePhotoPng(): { bytes: Uint8Array; width: number; height: number } {
  const width = 468;
  const height = 576;
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour
  const raw = new Uint8Array(height * (1 + width * 3));
  // Deterministic LCG: smooth gradient plus fine grain, the shape a real photo has.
  let state = 0x2545f491;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      const grain = Math.round(next() * 80) - 40;
      const clamp = (value: number): number => Math.max(0, Math.min(255, value));
      const index = rowStart + 1 + x * 3;
      raw[index] = clamp(Math.round((x / width) * 200) + grain);
      raw[index + 1] = clamp(Math.round((y / height) * 180) + grain);
      raw[index + 2] = clamp(140 + grain);
    }
  }
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return {
    width,
    height,
    bytes: concatBytes(
      signature,
      pngChunk("IHDR", header),
      pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
      pngChunk("IEND", new Uint8Array()),
    ),
  };
}

const PHOTO = makePhotoPng();
const PHOTO_ASSET: AssetEntry = {
  id: "photo",
  filename: "photo.png",
  mimeType: "image/png",
  widthPx: PHOTO.width,
  heightPx: PHOTO.height,
  sha256: sha256(PHOTO.bytes),
};

/** A page that is half photographic ink, at the top of a US Letter sheet. */
function photoDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-raster-photo",
    title: "Raster photo fixture",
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
      s: { id: "s", paragraphs: [{ id: "p1", runs: [{ text: "Photo", fontSizePt: 12 }] }] },
    },
    masterPages: {},
    pages: [
      {
        id: "pg0",
        objects: [
          {
            id: "img0",
            type: "image",
            x: 72,
            y: 72,
            width: 468,
            height: 576,
            assetId: "photo",
            fit: "stretch",
          },
        ],
      },
    ],
    assets: { photo: PHOTO_ASSET },
  });
}

// ---------------------------------------------------------------------------------------------
// Fixtures under test
// ---------------------------------------------------------------------------------------------

describe("rasterisePdf — pixel-exact page geometry", () => {
  let registry: FontRegistry;
  let doc: Document;
  let layout: LayoutResult;
  let pdf: Uint8Array;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = textDoc();
    layout = layoutDocument(doc, registry);
    pdf = await exportToPdf(doc, layout, FONT_OPTIONS);
  }, 60_000);

  it("renders US Letter at exactly 612 × 792 px at 72 dpi", async () => {
    const [page] = await rasterisePdf(pdf, { dpi: 72, format: "png" });
    expect(page).toBeDefined();
    const raster = page as RasterPage;
    expect(raster.widthPx).toBe(612);
    expect(raster.heightPx).toBe(792);
    // The encoded file, not just the returned numbers, carries those dimensions.
    expect(pngSize(raster.bytes)).toEqual({ width: 612, height: 792 });
  }, 60_000);

  it("renders US Letter at exactly 816 × 1056 px at 96 dpi", async () => {
    const [page] = await rasterisePdf(pdf, { dpi: 96, format: "png" });
    const raster = page as RasterPage;
    // 612 · 96/72 = 816 and 792 · 96/72 = 1056, both exact — the CSS pixel canvas, which is why
    // 96 dpi is the density a social page must be exported at to reach its advertised pixels.
    expect({ width: raster.widthPx, height: raster.heightPx }).toEqual({
      width: 816,
      height: 1056,
    });
    expect(pngSize(raster.bytes)).toEqual({ width: 816, height: 1056 });
  }, 60_000);

  it("renders US Letter at exactly 2550 × 3300 px at 300 dpi", async () => {
    const [page] = await rasterisePdf(pdf, { dpi: 300, format: "png" });
    const raster = page as RasterPage;
    expect(raster.widthPx).toBe(2550);
    expect(raster.heightPx).toBe(3300);
    expect(pngSize(raster.bytes)).toEqual({ width: 2550, height: 3300 });
    // 612 · 300/72 and 792 · 300/72 exactly — the integer arithmetic the issue specifies.
    expect(raster.widthPx).toBe((612 * 300) / 72);
    expect(raster.heightPx).toBe((792 * 300) / 72);
  }, 120_000);

  it("renders US Letter at exactly 1275 × 1650 px at 150 dpi", async () => {
    const [page] = await rasterisePdf(pdf, { dpi: 150, format: "png" });
    const raster = page as RasterPage;
    expect({ width: raster.widthPx, height: raster.heightPx }).toEqual({
      width: 1275,
      height: 1650,
    });
  }, 60_000);

  it("keeps one LayoutResult's text geometry at 72, 96, 150 and 300 dpi (no reflow)", async () => {
    // One layout, one PDF, four resolutions. Text positions are compared in points, so a
    // rasteriser that re-broke a line (or scaled from a cached 72 dpi bitmap) shows up here.
    const lines = layout.frames
      .flatMap((frame) => frame.lines)
      .filter((line) => line.runs.length > 0)
      .slice(0, 3);
    expect(lines.length).toBeGreaterThanOrEqual(2);

    const measured = new Map<RasterDpi, InkExtents[]>();
    for (const dpi of DPI_SCALES) {
      const [page] = await rasterisePdf(pdf, { dpi, format: "png" });
      const raster = await decode((page as RasterPage).bytes);
      expect(raster.width).toBe((page as RasterPage).widthPx);
      expect(raster.height).toBe((page as RasterPage).heightPx);

      const scale = dpi / 72;
      const extents = lines.map((line) => lineInk(raster, line, scale));
      for (const [index, ink] of extents.entries()) {
        const line = lines[index] as LayoutLine;
        const expected = expectedLineSpanPt(line);
        const tolerancePx = WORD_EDGE_TOLERANCE_PT * scale + 1;
        expect(ink.count, `line ${index} has no ink at ${dpi} dpi`).toBeGreaterThan(0);
        expect(
          Math.abs(ink.left - expected.left * scale),
          `line ${index} left ink at ${dpi} dpi: ${(ink.left / scale).toFixed(2)} pt vs ${expected.left.toFixed(2)} pt`,
        ).toBeLessThanOrEqual(tolerancePx);
        expect(
          Math.abs(ink.right - expected.right * scale),
          `line ${index} right ink at ${dpi} dpi: ${(ink.right / scale).toFixed(2)} pt vs ${expected.right.toFixed(2)} pt`,
        ).toBeLessThanOrEqual(tolerancePx);
      }
      measured.set(dpi, extents);
    }

    // Cross-resolution: the same line lands on the same points at every dpi, and the ink area
    // grows with the square of the resolution (a real re-render, not a stretched bitmap).
    const at72 = measured.get(72) as InkExtents[];
    for (const dpi of [150, 300] as const) {
      const scale = dpi / 72;
      const extents = measured.get(dpi) as InkExtents[];
      for (const [index, ink] of extents.entries()) {
        const reference = at72[index] as InkExtents;
        const line = lines[index] as LayoutLine;
        expect(
          Math.abs(ink.left / scale - reference.left),
          `line ${index} left ink drifts from 72 dpi: ${(ink.left / scale).toFixed(2)} pt vs ${reference.left.toFixed(2)} pt at ${dpi} dpi`,
        ).toBeLessThanOrEqual(CROSS_DPI_TOLERANCE_PT);
        expect(
          Math.abs(ink.right / scale - reference.right),
          `line ${index} right ink drifts from 72 dpi at ${dpi} dpi`,
        ).toBeLessThanOrEqual(CROSS_DPI_TOLERANCE_PT);
        // Vertical anchor: glyph bodies rest on the baseline, descenders reach at most the face's
        // descent below it — the same band the parity gate measures against.
        const bottomPt = ink.bottom / scale;
        expect(bottomPt).toBeGreaterThan(line.baselineY - 2);
        expect(bottomPt).toBeLessThan(line.baselineY + FONT_SIZE_PT * DESCENT_EM + 1.5);
        expect(ink.count).toBeGreaterThan(reference.count * 2);
      }
    }
  }, 180_000);
});

describe("rasterisePdf — determinism and encoding", () => {
  let registry: FontRegistry;
  let pdf: Uint8Array;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    const doc = letterDoc({
      paragraphs: [{ id: "p1", text: "Deterministic raster" }],
      pageCount: 2,
    });
    pdf = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
  }, 60_000);

  it("returns byte-identical PNG bytes for identical input and options", async () => {
    const first = await rasterisePdf(pdf, { dpi: 72, format: "png" });
    const second = await rasterisePdf(pdf, { dpi: 72, format: "png" });
    expect(second.map((page) => sha256(page.bytes))).toEqual(
      first.map((page) => sha256(page.bytes)),
    );
  }, 60_000);

  it("returns byte-identical JPEG bytes for identical input and options", async () => {
    const options = { dpi: 150, format: "jpeg", quality: 85 } as const;
    const first = await rasterisePdf(pdf, options);
    const second = await rasterisePdf(pdf, options);
    expect(second.map((page) => sha256(page.bytes))).toEqual(
      first.map((page) => sha256(page.bytes)),
    );
  }, 60_000);

  it("rasterises only the requested pages, in ascending page order", async () => {
    const pages = await rasterisePdf(pdf, { dpi: 72, format: "png", pages: [1, 0] });
    expect(pages.map((page) => page.pageIndex)).toEqual([0, 1]);

    const only = await rasterisePdf(pdf, { dpi: 72, format: "png", pages: [1] });
    expect(only).toHaveLength(1);
    expect(only[0]?.pageIndex).toBe(1);
  }, 60_000);

  it("rejects an unsupported dpi with a named option error", async () => {
    await expect(rasterisePdf(pdf, { dpi: 75 as RasterDpi, format: "png" })).rejects.toBeInstanceOf(
      RasterOptionError,
    );
  });
});

describe("rasterisePdf — JPEG for photographic pages", () => {
  it("encodes a photo page at q85 to fewer bytes than the PNG", async () => {
    const registry = await loadTestRegistry();
    const doc = photoDoc();
    const pdf = await exportToPdf(doc, layoutDocument(doc, registry), {
      ...FONT_OPTIONS,
      images: { photo: PHOTO.bytes },
    });

    const [png] = await rasterisePdf(pdf, { dpi: 72, format: "png" });
    const [jpeg] = await rasterisePdf(pdf, { dpi: 72, format: "jpeg", quality: 85 });
    const pngPage = png as RasterPage;
    const jpegPage = jpeg as RasterPage;

    // Both are the same page, at the same size, in different encodings.
    expect({ width: jpegPage.widthPx, height: jpegPage.heightPx }).toEqual({
      width: pngPage.widthPx,
      height: pngPage.heightPx,
    });
    expect([...pngPage.bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect([jpegPage.bytes[0], jpegPage.bytes[1]]).toEqual([0xff, 0xd8]);

    expect(jpegPage.bytes.length).toBeLessThan(pngPage.bytes.length);
    // The margin proves the fixture really is photographic; a flat page would invert this.
    expect(jpegPage.bytes.length).toBeLessThan(pngPage.bytes.length * 0.5);
  }, 120_000);
});
