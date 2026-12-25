/**
 * A drop cap (#265) must reach the exported PDF exactly where `@opub/layout` put it.
 *
 * The cap is not a document object and the exporter has no drop-cap branch: the engine emits the
 * opening glyph as an ordinary `LayoutLine` carrying its own resolved point size, and the exporter
 * paints that line through the same run path as body text. That is a claim about the *output*, so
 * this file checks the produced PDF in two independent ways:
 *
 *   1. text extraction (pdfjs-dist) finds the bold cap glyph at the cap line's `x` and baseline,
 *      and the first body line at the indented `x` the layout reports;
 *   2. rasterising page 1 at 72 dpi (one device pixel per point) measures the cap's actual ink: its
 *      glyph bodies end on the cap baseline, its ink height is the three line heights the engine
 *      sized it for, and the first three body lines start at the indent — with line 4 back at the
 *      column margin.
 *
 * Every expected number is read from `LayoutResult`; nothing here re-measures a font. Sizing the
 * cap from a width, or letting the exporter re-derive its own indent, fails these assertions.
 *
 * The cap is authored as its own bold run ("D") followed by the body text, so the decorative glyph
 * is genuinely bold while the paragraph stays regular — and the layout engine still takes the
 * first visible code point of the paragraph.
 */
import { createHash } from "node:crypto";

import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument, type FrameLayout, type LayoutLine } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";
import { coverageAt, rasterisePage, type Raster } from "./raster.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

const PAGE_HEIGHT_PT = 792;
const BODY_SIZE_PT = 12;
const LINE_HEIGHT = 1.5;
/** The paragraph's pitch, points: the unit the cap is sized in. */
const PITCH_PT = LINE_HEIGHT * BODY_SIZE_PT;
/** The body face's typographic ascent/descent as fractions of the size (Inter's hhea). */
const ASCENT_EM = 1984 / 2048;
const DESCENT_EM = 494 / 2048;
/** A pixel counts as ink at >= ~12.5% coverage, as in the parity gate. */
const INK_COVERAGE = 32;

const COPY =
  "rop caps are an old typographic flourish that tells the reader where a chapter begins, " +
  "gives the page a handsome opening, and quietly claims the first lines of the paragraph as " +
  "the headline's own space before the sentence settles back into the body measure.";

/** One 3-line drop cap in the top content box, the decorative "D" authored bold. */
function dropCapDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-dropcap",
    title: "Drop cap PDF parity",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: PAGE_HEIGHT_PT,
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
            dropCapLines: 3,
            lineHeight: LINE_HEIGHT,
            runs: [
              { text: "D", fontSizePt: BODY_SIZE_PT, fontWeight: 700 },
              { text: COPY, fontSizePt: BODY_SIZE_PT },
            ],
          },
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg0",
        objects: [{ id: "tf0", type: "text", x: 72, y: 72, width: 468, height: 648, storyId: "s" }],
      },
    ],
    assets: {},
  });
}

interface ExtractedItem {
  readonly str: string;
  readonly x: number;
  /** Baseline in PDF space, points from the bottom of the page. */
  readonly y: number;
  readonly height: number;
}

/** Reads the positioned text items of the page with pdfjs-dist, an independent PDF reader. */
async function extractTextItems(bytes: Uint8Array): Promise<ExtractedItem[]> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();
    return content.items.flatMap((item) =>
      "str" in item && item.str.length > 0
        ? [
            {
              str: item.str,
              x: item.transform[4] as number,
              y: item.transform[5] as number,
              height: item.height as number,
            },
          ]
        : [],
    );
  } finally {
    await task.destroy();
  }
}

interface InkBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly count: number;
}

/** Ink bounding box inside a column/row window, in raster pixels (1 px = 1 pt at scale 1). */
function inkBounds(raster: Raster, x0: number, y0: number, x1: number, y1: number): InkBounds {
  const left = Math.max(0, Math.floor(x0));
  const top = Math.max(0, Math.floor(y0));
  const right = Math.min(raster.width - 1, Math.ceil(x1));
  const bottom = Math.min(raster.height - 1, Math.ceil(y1));
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let count = 0;
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      if (coverageAt(raster, x, y) < INK_COVERAGE) continue;
      count += 1;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  return { minX, maxX, minY, maxY, count };
}

/** The vertical band a body line's glyph ink can occupy, in raster rows. */
function bodyLineBand(line: LayoutLine): { top: number; bottom: number } {
  return {
    top: Math.floor(line.baselineY - BODY_SIZE_PT * ASCENT_EM),
    bottom: Math.ceil(line.baselineY + BODY_SIZE_PT * DESCENT_EM),
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("exported PDF paints the drop cap where layout placed it (#265)", () => {
  let registry: FontRegistry;
  let doc: Document;
  let frame: FrameLayout;
  let cap: LayoutLine;
  let bodyLines: LayoutLine[];
  let bytes: Uint8Array;
  let raster: Raster;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = dropCapDoc();
    const layout = layoutDocument(doc, registry);
    frame = layout.frames[0] as FrameLayout;

    // Sanity: the fixture really took a cap, so the assertions below cannot pass vacuously.
    const capLine = frame.lines[0] as LayoutLine;
    expect(capLine.runs[0]?.text).toBe("D");
    expect(frame.lines.length).toBeGreaterThanOrEqual(5);
    cap = capLine;
    bodyLines = frame.lines.slice(1);

    bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    raster = await rasterisePage(bytes);
  }, 60_000);

  it("finds the bold cap glyph at the cap line's x and baseline", async () => {
    const items = await extractTextItems(bytes);
    const painted = items.find((item) => item.str.trim() === "D");
    expect(painted, "the PDF has no 'D' glyph").toBeDefined();

    expect(painted!.x).toBeCloseTo(cap.x, 1);
    // pdf.js reports the baseline in bottom-up PDF coordinates; layout's y grows downward.
    expect(painted!.y).toBeCloseTo(PAGE_HEIGHT_PT - cap.baselineY, 1);
    // It is set at the size layout resolved, not the body size.
    expect(painted!.height).toBeCloseTo(cap.runs[0]!.fontSizePt, 0);

    // The cap is one glyph, not a font change to the paragraph: body text keeps the body size.
    const body = items.find((item) => item.str.trim().startsWith("rop"));
    expect(body, "the PDF has no body line after the cap").toBeDefined();
    expect(body!.x).toBeCloseTo(bodyLines[0]!.x, 1);
    expect(body!.height).toBeCloseTo(BODY_SIZE_PT, 0);
  });

  it("sizes the cap's ink to three line heights, with its bodies on the baseline", async () => {
    // The cap's cell: from its left side bearing margin to just past its advance. The gap to the
    // body text is 0.08 em of the cap (~6 pt), so a +3 px window cannot borrow body ink.
    const bounds = inkBounds(
      raster,
      cap.x - 6,
      cap.baselineY - cap.runs[0]!.fontSizePt,
      cap.x + cap.runs[0]!.widthPt + 3,
      cap.baselineY + 3,
    );

    expect(bounds.count).toBeGreaterThan(200);
    // Glyph bodies rest on the baseline; the "D" has no descender. One raster row absorbs the
    // fractional baseline (143.9 → row 143).
    expect(Math.abs(bounds.maxY - cap.baselineY)).toBeLessThanOrEqual(1.5);
    // The cap height is exactly `dropCapLines` pitches, so the ink spans 3 × 18 pt.
    expect(Math.abs(bounds.maxY - bounds.minY - 3 * PITCH_PT)).toBeLessThanOrEqual(2);
    // The ink starts at the cap's own x and reaches (nearly) its measured advance.
    expect(bounds.minX).toBeGreaterThanOrEqual(cap.x - 4);
    expect(bounds.minX).toBeLessThanOrEqual(cap.x + 3);
    expect(bounds.maxX).toBeGreaterThanOrEqual(cap.x + cap.runs[0]!.widthPt - 6);
  });

  it("indents the painted body text of lines 1-3 by the cap's advance", async () => {
    for (const [index, line] of bodyLines.slice(0, 3).entries()) {
      const band = bodyLineBand(line);
      // Scan only right of the cap's column: the cap's own ink fills those columns, so the body's
      // first glyph is the leftmost ink beyond the cap's advance.
      const bounds = inkBounds(
        raster,
        cap.x + cap.runs[0]!.widthPt + 2,
        band.top,
        raster.width - 1,
        band.bottom,
      );
      expect(bounds.count, `body line ${index + 1} has no ink`).toBeGreaterThan(0);
      // The indent the engine reported is the indent the PDF paints: line.x = cap.x + indent.
      expect(bounds.minX).toBeGreaterThanOrEqual(line.x - 4);
      expect(bounds.minX).toBeLessThanOrEqual(line.x + 3);
      expect(line.x - cap.x).toBeGreaterThan(cap.runs[0]!.widthPt);
    }

    // Line 4 is past the cap: no ink left of the column's left margin.
    const fourth = bodyLines[3] as LayoutLine;
    const band = bodyLineBand(fourth);
    const marginInk = inkBounds(raster, 0, band.top, 72 + 3, band.bottom);
    expect(marginInk.count).toBeGreaterThan(0);
    expect(marginInk.minX).toBeGreaterThanOrEqual(72 - 3);
  });

  it("exports the drop-capped document byte-identically twice", async () => {
    const layout = layoutDocument(doc, registry);
    const first = await exportToPdf(doc, layout, FONT_OPTIONS);
    const second = await exportToPdf(doc, layout, FONT_OPTIONS);
    expect(sha256(second)).toBe(sha256(first));
  }, 60_000);
});
