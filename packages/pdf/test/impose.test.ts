/**
 * Tests for saddle-stitch imposition.
 *
 * `imposeBooklet` is checked as pure arithmetic (the acceptance sequence plus 4/6/12-page cases).
 * `exportBookletPdf` is checked against its produced bytes and an independent reader
 * (pdfjs-dist): sheet count and swapped MediaBox, which logical page lands in which half (via
 * extracted text and its x position), that padded halves stay empty, and byte-for-byte
 * determinism.
 */
import { createHash } from "node:crypto";

import { PDFDocument } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportBookletPdf, imposeBooklet } from "../src/index.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** US Letter booklet sheet: page dimensions swapped. */
const SHEET_WIDTH_PT = 792;
const SHEET_HEIGHT_PT = 612;
/** Half the sheet on the x axis, with the default zero margin/gutter. */
const HALF_WIDTH_PT = SHEET_WIDTH_PT / 2;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A Letter document whose pages each carry a unique "Page N" label. */
function pagedDoc(pageCount: number): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "booklet-doc",
    title: "Booklet test",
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
    stories: Object.fromEntries(
      Array.from({ length: pageCount }, (_unused, index) => [
        `s${index}`,
        {
          id: `s${index}`,
          paragraphs: [
            {
              id: `p${index}`,
              lineHeight: 1.5,
              runs: [{ text: `Page${index + 1}`, fontSizePt: 12 }],
            },
          ],
        },
      ]),
    ),
    masterPages: {},
    pages: Array.from({ length: pageCount }, (_unused, index) => ({
      id: `pg${index}`,
      objects: [
        {
          id: `tf${index}`,
          type: "text",
          x: 72,
          y: 72,
          width: 468,
          height: 648,
          storyId: `s${index}`,
        },
      ],
    })),
    assets: {},
  });
}

interface ExtractedItem {
  readonly str: string;
  readonly x: number;
}

async function extractTextItems(bytes: Uint8Array, pageNumber: number): Promise<ExtractedItem[]> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const items: ExtractedItem[] = [];
    for (const item of content.items) {
      if ("str" in item && item.str.length > 0) {
        items.push({ str: item.str, x: item.transform[4] as number });
      }
    }
    return items;
  } finally {
    await task.destroy();
  }
}

describe("imposeBooklet", () => {
  it("returns the saddle-stitch print order for 8 pages", () => {
    expect(imposeBooklet(8)).toEqual([
      [8, 1],
      [2, 7],
      [6, 3],
      [4, 5],
    ]);
  });

  it("handles 4 and 12 pages", () => {
    expect(imposeBooklet(4)).toEqual([
      [4, 1],
      [2, 3],
    ]);
    expect(imposeBooklet(12)).toEqual([
      [12, 1],
      [2, 11],
      [10, 3],
      [4, 9],
      [8, 5],
      [6, 7],
    ]);
  });

  it("pads 6 pages to 8 with blank (0) entries", () => {
    expect(imposeBooklet(6)).toEqual([
      [0, 1],
      [2, 0],
      [6, 3],
      [4, 5],
    ]);
  });

  it("returns no sheets for an empty document", () => {
    expect(imposeBooklet(0)).toEqual([]);
  });

  it("rejects a non-integer or negative page count", () => {
    expect(() => imposeBooklet(1.5)).toThrow(RangeError);
    expect(() => imposeBooklet(-4)).toThrow(RangeError);
  });
});

describe("exportBookletPdf", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("writes one landscape sheet per two sides with swapped dimensions", async () => {
    const doc = pagedDoc(8);
    const bytes = await exportBookletPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes);

    expect(pdf.getPageCount()).toBe(imposeBooklet(8).length);
    expect(pdf.getPageCount()).toBe(4);
    for (const page of pdf.getPages()) {
      expect(page.getMediaBox()).toEqual({
        x: 0,
        y: 0,
        width: SHEET_WIDTH_PT,
        height: SHEET_HEIGHT_PT,
      });
    }
  });

  it("places the right logical page in each half of every sheet", async () => {
    const doc = pagedDoc(8);
    const layout = layoutDocument(doc, registry);
    const bytes = await exportBookletPdf(doc, layout, FONT_OPTIONS);

    const sides = imposeBooklet(8);
    for (const [index, pair] of sides.entries()) {
      const items = await extractTextItems(bytes, index + 1);
      const halves: (string | null)[] = [null, null];
      for (const item of items) {
        const side = item.x < HALF_WIDTH_PT ? 0 : 1;
        expect(
          halves[side],
          `unexpected extra text "${item.str}" on sheet ${index + 1}`,
        ).toBeNull();
        halves[side] = item.str;
      }
      const expected = pair.map((pageNumber) => (pageNumber === 0 ? null : `Page${pageNumber}`));
      expect(halves).toEqual(expected);
    }
  });

  it("leaves padded halves blank and never duplicates real content", async () => {
    const doc = pagedDoc(6);
    const layout = layoutDocument(doc, registry);
    const bytes = await exportBookletPdf(doc, layout, FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes);

    expect(pdf.getPageCount()).toBe(4);

    const sides = imposeBooklet(6);
    const seen: string[] = [];
    for (const [index, pair] of sides.entries()) {
      const items = await extractTextItems(bytes, index + 1);
      const left = items.filter((item) => item.x < HALF_WIDTH_PT).map((item) => item.str);
      const right = items.filter((item) => item.x >= HALF_WIDTH_PT).map((item) => item.str);

      expect(left).toEqual(pair[0] === 0 ? [] : [`Page${pair[0]}`]);
      expect(right).toEqual(pair[1] === 0 ? [] : [`Page${pair[1]}`]);
      seen.push(...left, ...right);
    }
    expect(seen.sort()).toEqual(
      Array.from({ length: 6 }, (_unused, index) => `Page${index + 1}`).sort(),
    );
  });

  it("is byte-identical for the same input", async () => {
    const doc = pagedDoc(8);
    const layout = layoutDocument(doc, registry);

    const first = await exportBookletPdf(doc, layout, FONT_OPTIONS);
    const second = await exportBookletPdf(doc, layout, FONT_OPTIONS);
    expect(second).toEqual(first);
    expect(sha256(second)).toBe(sha256(first));

    const third = await exportBookletPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    expect(sha256(third)).toBe(sha256(first));
  });

  it("honours margin and gutter options without losing the mapping", async () => {
    const doc = pagedDoc(8);
    const layout = layoutDocument(doc, registry);
    const marginPt = 18;
    const gutterPt = 36;
    const bytes = await exportBookletPdf(doc, layout, { ...FONT_OPTIONS, marginPt, gutterPt });

    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPages()[0]?.getMediaBox()).toEqual({
      x: 0,
      y: 0,
      width: SHEET_WIDTH_PT,
      height: SHEET_HEIGHT_PT,
    });

    // Slots start after the margin and the gutter: page 8 on the left, page 1 on the right.
    const firstSheet = await extractTextItems(bytes, 1);
    const leftEdgePt = marginPt;
    const rightEdgePt = marginPt + (SHEET_WIDTH_PT - 2 * marginPt - gutterPt) / 2 + gutterPt;
    expect(firstSheet).toHaveLength(2);
    expect(firstSheet[0]?.str).toBe("Page8");
    expect(firstSheet[0]?.x as number).toBeGreaterThan(leftEdgePt);
    expect(firstSheet[0]?.x as number).toBeLessThan(rightEdgePt);
    expect(firstSheet[1]?.str).toBe("Page1");
    expect(firstSheet[1]?.x as number).toBeGreaterThan(rightEdgePt);
  });

  it("sizes each sheet from the bled page it actually embeds", async () => {
    // With bleed the exported page's MediaBox is wider and taller than `pageSetup`; the sheet must
    // grow with it (still swapped) or the half is too narrow and the page overflows the gutter.
    const doc = pagedDoc(4);
    const layout = layoutDocument(doc, registry);
    const bleedPt = 9;
    const bytes = await exportBookletPdf(doc, layout, {
      ...FONT_OPTIONS,
      bleedPt,
      marks: { bleed: true },
    });
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    const embeddedWidthPt = 612 + 2 * bleedPt;
    const embeddedHeightPt = 792 + 2 * bleedPt;
    for (const sheet of pdf.getPages()) {
      expect(sheet.getMediaBox()).toEqual({
        x: 0,
        y: 0,
        width: embeddedHeightPt,
        height: embeddedWidthPt,
      });
    }
  });

  it("rejects a negative margin", async () => {
    const doc = pagedDoc(4);
    const layout = layoutDocument(doc, registry);
    await expect(exportBookletPdf(doc, layout, { ...FONT_OPTIONS, marginPt: -1 })).rejects.toThrow(
      RangeError,
    );
  });
});
