/**
 * Bleed expansion, crop marks and registration marks.
 *
 * Two layers of assertion:
 *
 *   1. **Pure geometry** — `resolveMarkGeometry` / `cropMarkSegments` / `registrationMarkSegments`
 *      produce exact numbers; every segment is inside the MediaBox and outside the TrimBox.
 *   2. **Produced PDF** — an independent reader (pdf-lib) confirms the MediaBox and TrimBox, pdfjs
 *      confirms the content is offset by the bleed (text-item transform), and two exports are
 *      byte-identical.
 */
import { createHash } from "node:crypto";

import { PDFDocument } from "pdf-lib";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import type { FontRegistry } from "@opub/templates";
import { layoutDocument, type LayoutResult } from "@opub/layout";

import {
  CROP_MARK_GAP_PT,
  CROP_MARK_LENGTH_PT,
  CROP_MARK_ROOM_PT,
  cropMarkSegments,
  DEFAULT_BLEED_PT,
  registrationMarkSegments,
  resolveMarkGeometry,
  type MarkSegment,
  type PdfRect,
} from "../src/index.js";
import { exportToPdf } from "../src/index.js";

import { letterDoc, loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const TRIM_W = 612;
const TRIM_H = 792;

function trimRect(geometry: ReturnType<typeof resolveMarkGeometry>): PdfRect {
  return geometry.trimBox;
}

function isStrictlyOutside(point: { x: number; y: number }, rect: PdfRect): boolean {
  return (
    point.x < rect.x ||
    point.x > rect.x + rect.width ||
    point.y < rect.y ||
    point.y > rect.y + rect.height
  );
}

function isInside(point: { x: number; y: number }, rect: PdfRect): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

/** Every sampled point of the segment: both endpoints and the midpoint. */
function segmentSamples(segment: MarkSegment): { x: number; y: number }[] {
  return [
    { x: segment.x0, y: segment.y0 },
    { x: segment.x1, y: segment.y1 },
    { x: (segment.x0 + segment.x1) / 2, y: (segment.y0 + segment.y1) / 2 },
  ];
}

interface ExtractedTextItem {
  readonly str: string;
  readonly transform: readonly number[];
}

/** Counts stroked path operations on page 1 — i.e. how many line segments the export painted. */
async function countStrokedSegments(bytes: Uint8Array): Promise<number> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const ops = await page.getOperatorList();
    return ops.fnArray.filter((fn) => fn === OPS.constructPath).length;
  } finally {
    await task.destroy();
  }
}

async function extractTextItems(bytes: Uint8Array, pageNumber = 1): Promise<ExtractedTextItem[]> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const out: ExtractedTextItem[] = [];
    for (const item of content.items) {
      if ("str" in item && item.str.length > 0) {
        out.push({ str: item.str, transform: [...item.transform] });
      }
    }
    return out;
  } finally {
    await task.destroy();
  }
}

describe("mark geometry", () => {
  it("expands the MediaBox and places the TrimBox when bleed is on", () => {
    const geometry = resolveMarkGeometry(TRIM_W, TRIM_H, DEFAULT_BLEED_PT, { bleed: true });
    expect(geometry.bleedPt).toBe(9);
    expect(geometry.mediaBox).toEqual({ x: 0, y: 0, width: 630, height: 810 });
    expect(geometry.trimBox).toEqual({ x: 9, y: 9, width: TRIM_W, height: TRIM_H });
    expect(geometry.offsetXPt).toBe(9);
    expect(geometry.offsetYPt).toBe(9);
  });

  it("leaves the MediaBox at trim size when bleed is off", () => {
    const geometry = resolveMarkGeometry(TRIM_W, TRIM_H, DEFAULT_BLEED_PT, {});
    expect(geometry.bleedPt).toBe(0);
    expect(geometry.mediaBox).toEqual({ x: 0, y: 0, width: TRIM_W, height: TRIM_H });
    expect(geometry.trimBox).toEqual({ x: 0, y: 0, width: TRIM_W, height: TRIM_H });
  });

  it("honours a custom bleedPt", () => {
    const geometry = resolveMarkGeometry(TRIM_W, TRIM_H, 12, { bleed: true });
    expect(geometry.mediaBox).toEqual({ x: 0, y: 0, width: 636, height: 816 });
    expect(geometry.trimBox).toEqual({ x: 12, y: 12, width: TRIM_W, height: TRIM_H });
  });

  it("draws the eight crop segments at the exact corner numbers", () => {
    const geometry = resolveMarkGeometry(TRIM_W, TRIM_H, DEFAULT_BLEED_PT, {
      bleed: true,
      crop: true,
    });
    expect(cropMarkSegments(geometry)).toEqual([
      // Bottom-left.
      { x0: 0, y0: 9, x1: 7, y1: 9 },
      { x0: 9, y0: 0, x1: 9, y1: 7 },
      // Bottom-right.
      { x0: 623, y0: 9, x1: 630, y1: 9 },
      { x0: 621, y0: 0, x1: 621, y1: 7 },
      // Top-left.
      { x0: 0, y0: 801, x1: 7, y1: 801 },
      { x0: 9, y0: 803, x1: 9, y1: 810 },
      // Top-right.
      { x0: 623, y0: 801, x1: 630, y1: 801 },
      { x0: 621, y0: 803, x1: 621, y1: 810 },
    ]);

    // At the default bleed the crop room exactly fills the band: the gap+length equals 9 pt.
    expect(CROP_MARK_GAP_PT + CROP_MARK_LENGTH_PT).toBe(CROP_MARK_ROOM_PT);
    expect(CROP_MARK_ROOM_PT).toBe(DEFAULT_BLEED_PT);
  });

  it("draws registration crosshairs at the four edge centres", () => {
    const geometry = resolveMarkGeometry(TRIM_W, TRIM_H, DEFAULT_BLEED_PT, {
      bleed: true,
      registration: true,
    });
    expect(registrationMarkSegments(geometry)).toEqual([
      // Left edge centre (4.5, 405).
      { x0: 2.5, y0: 405, x1: 6.5, y1: 405 },
      { x0: 4.5, y0: 403, x1: 4.5, y1: 407 },
      // Right edge centre (625.5, 405).
      { x0: 623.5, y0: 405, x1: 627.5, y1: 405 },
      { x0: 625.5, y0: 403, x1: 625.5, y1: 407 },
      // Bottom edge centre (315, 4.5).
      { x0: 313, y0: 4.5, x1: 317, y1: 4.5 },
      { x0: 315, y0: 2.5, x1: 315, y1: 6.5 },
      // Top edge centre (315, 805.5).
      { x0: 313, y0: 805.5, x1: 317, y1: 805.5 },
      { x0: 315, y0: 803.5, x1: 315, y1: 807.5 },
    ]);
  });

  it("returns no segments when there is no bleed band", () => {
    const geometry = resolveMarkGeometry(TRIM_W, TRIM_H, DEFAULT_BLEED_PT, {});
    expect(cropMarkSegments(geometry)).toEqual([]);
    expect(registrationMarkSegments(geometry)).toEqual([]);
  });

  it("keeps every mark outside the trim box and inside the MediaBox", () => {
    for (const bleed of [9, 12, 18]) {
      const geometry = resolveMarkGeometry(TRIM_W, TRIM_H, bleed, {
        bleed: true,
        crop: true,
        registration: true,
      });
      const trim = trimRect(geometry);
      const segments = [...cropMarkSegments(geometry), ...registrationMarkSegments(geometry)];
      expect(segments.length).toBeGreaterThan(0);
      for (const segment of segments) {
        for (const point of segmentSamples(segment)) {
          expect(isStrictlyOutside(point, trim), `point ${JSON.stringify(point)} in trim`).toBe(
            true,
          );
          expect(
            isInside(point, geometry.mediaBox),
            `point ${JSON.stringify(point)} off sheet`,
          ).toBe(true);
        }
      }
    }
  });

  it("refuses marks that cannot fit the bleed band", () => {
    expect(() => resolveMarkGeometry(TRIM_W, TRIM_H, 9, { crop: true })).toThrow(
      /require marks\.bleed = true/,
    );
    expect(() => resolveMarkGeometry(TRIM_W, TRIM_H, 3, { bleed: true, crop: true })).toThrow(
      /crop marks need bleedPt >= 9/,
    );
  });
});

describe("exportToPdf marks", () => {
  let registry: FontRegistry;
  let doc: ReturnType<typeof letterDoc>;
  let layout: LayoutResult;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = letterDoc({ paragraphs: [{ id: "p1", text: "Hello" }] });
    layout = layoutDocument(doc, registry);
  });

  it("writes the expanded MediaBox and the TrimBox when bleed is on", async () => {
    const bytes = await exportToPdf(doc, layout, {
      ...FONT_OPTIONS,
      marks: { bleed: true },
    });
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    const page = pdf.getPage(0);
    expect(page.getMediaBox()).toEqual({ x: 0, y: 0, width: 630, height: 810 });
    expect(page.getTrimBox()).toEqual({ x: 9, y: 9, width: 612, height: 792 });
  });

  it("keeps the MediaBox at trim size and emits no TrimBox when bleed is off", async () => {
    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    const page = pdf.getPage(0);
    expect(page.getMediaBox()).toEqual({ x: 0, y: 0, width: 612, height: 792 });
    // pdf-lib falls back to the MediaBox when no /TrimBox is present.
    expect(page.getTrimBox()).toEqual({ x: 0, y: 0, width: 612, height: 792 });
  });

  it("offsets page content by the bleed (text-item transform)", async () => {
    const plain = await exportToPdf(doc, layout, FONT_OPTIONS);
    const bled = await exportToPdf(doc, layout, { ...FONT_OPTIONS, marks: { bleed: true } });

    const plainItems = await extractTextItems(plain);
    const bledItems = await extractTextItems(bled);
    expect(bledItems.map((item) => item.str)).toEqual(plainItems.map((item) => item.str));
    expect(bledItems).toHaveLength(1);

    const run = layout.frames[0]?.lines[0]?.runs[0];
    expect(run).toBeDefined();
    const line = layout.frames[0]?.lines[0];
    expect(line).toBeDefined();

    const plainItem = plainItems[0] as ExtractedTextItem;
    const bledItem = bledItems[0] as ExtractedTextItem;

    // x shifts right by the bleed.
    expect(plainItem.transform[4]).toBeCloseTo(run?.x as number, 4);
    expect(bledItem.transform[4]).toBeCloseTo((run?.x as number) + 9, 4);

    // The baseline flips from the trim height then moves up by the bleed.
    expect(plainItem.transform[5]).toBeCloseTo(792 - (line?.baselineY as number), 4);
    expect(bledItem.transform[5]).toBeCloseTo(792 - (line?.baselineY as number) + 9, 4);
  });

  it("paints registration marks only when requested", async () => {
    const none = await exportToPdf(doc, layout, { ...FONT_OPTIONS, marks: { bleed: true } });
    const registration = await exportToPdf(doc, layout, {
      ...FONT_OPTIONS,
      marks: { bleed: true, registration: true },
    });
    const both = await exportToPdf(doc, layout, {
      ...FONT_OPTIONS,
      marks: { bleed: true, crop: true, registration: true },
    });

    expect(await countStrokedSegments(none)).toBe(0);
    expect(await countStrokedSegments(registration)).toBe(8);
    expect(await countStrokedSegments(both)).toBe(16);
  });

  it("produces byte-identical output with marks enabled", async () => {
    const options = {
      ...FONT_OPTIONS,
      marks: { bleed: true, crop: true, registration: true },
    } as const;
    const first = await exportToPdf(doc, layout, options);
    const second = await exportToPdf(doc, layout, options);
    expect(second).toEqual(first);
    expect(sha256(second)).toBe(sha256(first));
  });
});
