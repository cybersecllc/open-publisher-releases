/**
 * Tests for N-up tiled sheet output.
 *
 * `nupLayout` is checked as pure arithmetic: tile size and positions for the 10-up business-card
 * sheet, the margin/gutter equations, cut marks between and around tiles, and the rejection cases.
 * `exportNupPdf` is checked against its bytes and an independent reader (pdfjs-dist): sheet count
 * and MediaBox, one copy of the page per tile at the tile's position, page cycling across sheets,
 * that the cut marks actually reach the page content stream, and byte-for-byte determinism.
 */
import { createHash } from "node:crypto";

import { PDFDocument } from "pdf-lib";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportNupPdf, nupLayout, type NupLayout } from "../src/index.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** US Letter sheet for the 10-up business-card case. */
const SHEET_WIDTH_PT = 612;
const SHEET_HEIGHT_PT = 792;
const MARGIN_PT = 12;
const GUTTER_PT = 12;

/** 2 columns × 5 rows on Letter with 12 pt margin/gutter: every tile is exactly 288 × 144 pt. */
const TEN_UP = {
  rows: 5,
  cols: 2,
  sheetWidthPt: SHEET_WIDTH_PT,
  sheetHeightPt: SHEET_HEIGHT_PT,
  marginPt: MARGIN_PT,
  gutterPt: GUTTER_PT,
} as const;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A Letter document whose pages each carry a unique "Page N" label. */
function pagedDoc(pageCount: number): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "nup-doc",
    title: "N-up test",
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
  readonly y: number;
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
        items.push({
          str: item.str,
          x: item.transform[4] as number,
          y: item.transform[5] as number,
        });
      }
    }
    return items;
  } finally {
    await task.destroy();
  }
}

async function countPathOperators(bytes: Uint8Array, pageNumber: number): Promise<number> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(pageNumber);
    const operators = await page.getOperatorList();
    return operators.fnArray.filter((fn) => fn === OPS.constructPath).length;
  } finally {
    await task.destroy();
  }
}

/** The layout's tiles in PDF space, in row-major order. */
function pdfTiles(
  layout: NupLayout,
): { index: number; x: number; y: number; width: number; height: number }[] {
  return layout.tiles.map((tile) => ({
    index: tile.index,
    x: tile.x,
    // Top-left tile space → PDF bottom-left space.
    y: layout.sheetHeightPt - (tile.y + tile.height),
    width: tile.width,
    height: tile.height,
  }));
}

/** Groups extracted text by the tile whose rectangle contains the glyph origin. */
function groupByTile(layout: NupLayout, items: readonly ExtractedItem[]): Map<number, string[]> {
  const tiles = pdfTiles(layout);
  const byTile = new Map<number, string[]>();
  for (const item of items) {
    const tile = tiles.find(
      (candidate) =>
        item.x >= candidate.x &&
        item.x <= candidate.x + candidate.width &&
        item.y >= candidate.y &&
        item.y <= candidate.y + candidate.height,
    );
    if (tile === undefined) {
      throw new Error(`text "${item.str}" at ${item.x},${item.y} fell outside every tile`);
    }
    const bucket = byTile.get(tile.index) ?? [];
    bucket.push(item.str);
    byTile.set(tile.index, bucket);
  }
  return byTile;
}

describe("nupLayout", () => {
  it("is exactly 288 × 144 pt per tile for the 2 × 5 Letter business-card sheet", () => {
    const layout = nupLayout(TEN_UP);
    expect(layout.rows).toBe(5);
    expect(layout.cols).toBe(2);
    expect(layout.tileWidthPt).toBe(288);
    expect(layout.tileHeightPt).toBe(144);
  });

  it("lays out ten tiles row-major at the margin/gutter offsets", () => {
    const layout = nupLayout(TEN_UP);
    expect(layout.tiles).toHaveLength(10);
    expect(layout.tiles.map((tile) => [tile.row, tile.col, tile.x, tile.y])).toEqual([
      [0, 0, 12, 12],
      [0, 1, 312, 12],
      [1, 0, 12, 168],
      [1, 1, 312, 168],
      [2, 0, 12, 324],
      [2, 1, 312, 324],
      [3, 0, 12, 480],
      [3, 1, 312, 480],
      [4, 0, 12, 636],
      [4, 1, 312, 636],
    ]);
  });

  it("uses the documented margin and gutter equations", () => {
    const layout = nupLayout(TEN_UP);
    // Columns: 2·288 + 1·12 = 588 = 612 - 2·12. Rows: 5·144 + 4·12 = 768 = 792 - 2·12.
    expect(layout.cols * layout.tileWidthPt + (layout.cols - 1) * GUTTER_PT).toBe(
      SHEET_WIDTH_PT - 2 * MARGIN_PT,
    );
    expect(layout.rows * layout.tileHeightPt + (layout.rows - 1) * GUTTER_PT).toBe(
      SHEET_HEIGHT_PT - 2 * MARGIN_PT,
    );

    const [first, second] = layout.tiles;
    expect(first?.x).toBe(MARGIN_PT);
    expect(second?.x).toBe(MARGIN_PT + layout.tileWidthPt + GUTTER_PT);
    // Adjacent tiles are separated by the gutter, not merely touching.
    expect((second?.x as number) - ((first?.x as number) + layout.tileWidthPt)).toBe(GUTTER_PT);
    const last = layout.tiles.at(-1);
    expect((last?.x as number) + layout.tileWidthPt).toBe(SHEET_WIDTH_PT - MARGIN_PT);
    expect((last?.y as number) + layout.tileHeightPt).toBe(SHEET_HEIGHT_PT - MARGIN_PT);
  });

  it("honours a non-default grid and distances", () => {
    const layout = nupLayout({
      rows: 2,
      cols: 3,
      sheetWidthPt: 612,
      sheetHeightPt: 792,
      marginPt: 18,
      gutterPt: 6,
    });
    expect(layout.tileWidthPt).toBe(188);
    expect(layout.tileHeightPt).toBe(375);
    expect(layout.tiles).toHaveLength(6);
    expect(layout.tiles[1]?.x).toBe(18 + 188 + 6);
    expect(layout.tiles[3]?.y).toBe(18 + 375 + 6);
  });

  it("draws eight cut segments per tile, all inside the sheet", () => {
    const layout = nupLayout(TEN_UP);
    expect(layout.cutMarks).toHaveLength(10 * 8);
    for (const segment of layout.cutMarks) {
      for (const value of [segment.x0, segment.x1]) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(SHEET_WIDTH_PT);
      }
      for (const value of [segment.y0, segment.y1]) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(SHEET_HEIGHT_PT);
      }
    }
  });

  it("puts ticks in both sides of every interior gutter", () => {
    const layout = nupLayout(TEN_UP);
    // Vertical gutter between column 0 (right edge 300) and column 1 (left edge 312), at the top
    // tile row's top edge (y = 12): each neighbour contributes a 7 pt arm, 2 pt clear of its edge.
    expect(layout.cutMarks).toContainEqual({ x0: 302, y0: 12, x1: 309, y1: 12 });
    expect(layout.cutMarks).toContainEqual({ x0: 310, y0: 12, x1: 303, y1: 12 });

    // Horizontal gutter between row 0 (bottom edge 156) and row 1 (top edge 168), at x = 12.
    expect(layout.cutMarks).toContainEqual({ x0: 12, y0: 158, x1: 12, y1: 165 });
    expect(layout.cutMarks).toContainEqual({ x0: 12, y0: 166, x1: 12, y1: 159 });
  });

  it("never draws a cut mark through a tile", () => {
    const layout = nupLayout(TEN_UP);
    for (const segment of layout.cutMarks) {
      const horizontal = segment.y0 === segment.y1;
      for (const tile of layout.tiles) {
        if (horizontal) {
          const withinY = segment.y0 > tile.y && segment.y0 < tile.y + tile.height;
          const overlapX =
            Math.min(segment.x0, segment.x1) < tile.x + tile.width &&
            Math.max(segment.x0, segment.x1) > tile.x;
          expect(withinY && overlapX, `horizontal mark through tile ${tile.index}`).toBe(false);
        } else {
          const withinX = segment.x0 > tile.x && segment.x0 < tile.x + tile.width;
          const overlapY =
            Math.min(segment.y0, segment.y1) < tile.y + tile.height &&
            Math.max(segment.y0, segment.y1) > tile.y;
          expect(withinX && overlapY, `vertical mark through tile ${tile.index}`).toBe(false);
        }
      }
    }
  });

  it("clamps arms to a gutter narrower than gap + length", () => {
    const layout = nupLayout({ ...TEN_UP, gutterPt: 4 });
    // 4 pt gutter: (612 - 24 - 4) / 2 = 292 pt tiles, so the first tile's right edge is at 304.
    expect(layout.tileWidthPt).toBe(292);
    const shortArm = layout.cutMarks.find(
      (segment) => segment.y0 === segment.y1 && segment.y0 === 12 && segment.x0 === 306,
    );
    expect(shortArm).toEqual({ x0: 306, y0: 12, x1: 308, y1: 12 });
  });

  it("drops interior arms entirely when the gutter is zero", () => {
    const layout = nupLayout({ ...TEN_UP, gutterPt: 0 });
    // Tiles touch, so horizontal arms exist only in the outer margins.
    const rightEdge = SHEET_WIDTH_PT - MARGIN_PT;
    for (const segment of layout.cutMarks) {
      if (segment.y0 !== segment.y1) continue;
      const inLeftMargin = Math.max(segment.x0, segment.x1) <= MARGIN_PT - 2;
      const inRightMargin = Math.min(segment.x0, segment.x1) >= rightEdge + 2;
      expect(inLeftMargin || inRightMargin).toBe(true);
    }
  });

  it("rejects impossible grids and distances", () => {
    expect(() => nupLayout({ ...TEN_UP, rows: 0 })).toThrow(RangeError);
    expect(() => nupLayout({ ...TEN_UP, cols: 1.5 })).toThrow(RangeError);
    expect(() => nupLayout({ ...TEN_UP, sheetWidthPt: 0 })).toThrow(RangeError);
    expect(() => nupLayout({ ...TEN_UP, sheetHeightPt: -1 })).toThrow(RangeError);
    expect(() => nupLayout({ ...TEN_UP, marginPt: -1 })).toThrow(RangeError);
    expect(() => nupLayout({ ...TEN_UP, gutterPt: -1 })).toThrow(RangeError);
    // A margin that eats the whole sheet leaves no tile.
    expect(() => nupLayout({ ...TEN_UP, marginPt: 400 })).toThrow(RangeError);
  });
});

describe("exportNupPdf", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("prints one Letter sheet with ten copies of a single-page document", async () => {
    const doc = pagedDoc(1);
    const layoutResult = layoutDocument(doc, registry);
    const bytes = await exportNupPdf(doc, layoutResult, { ...FONT_OPTIONS, ...TEN_UP });

    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(1);
    expect(pdf.getPages()[0]?.getMediaBox()).toEqual({
      x: 0,
      y: 0,
      width: SHEET_WIDTH_PT,
      height: SHEET_HEIGHT_PT,
    });

    const layout = nupLayout(TEN_UP);
    const byTile = groupByTile(layout, await extractTextItems(bytes, 1));
    expect(byTile.size).toBe(10);
    for (let index = 0; index < 10; index += 1) {
      expect(byTile.get(index)).toEqual(["Page1"]);
    }
  });

  it("scales and centres the source page inside each tile", async () => {
    const doc = pagedDoc(1);
    const bytes = await exportNupPdf(doc, layoutDocument(doc, registry), {
      ...FONT_OPTIONS,
      ...TEN_UP,
    });

    const layout = nupLayout(TEN_UP);
    const items = await extractTextItems(bytes, 1);
    const tiles = pdfTiles(layout);
    for (const item of items) {
      const tile = tiles.find(
        (candidate) => item.x >= candidate.x && item.x <= candidate.x + candidate.width,
      );
      expect(tile).toBeDefined();
      const tileOf = tile as (typeof tiles)[number];
      // Uniform scale to fit: 792 pt tall page into a 144 pt tile, centred horizontally.
      const scale = Math.min(tileOf.width / 612, tileOf.height / 792);
      const scaledWidth = 612 * scale;
      const expectedOriginX = tileOf.x + (tileOf.width - scaledWidth) / 2;
      // The run starts at x = 72 pt in the source page; after scaling that is 72·scale.
      expect(item.x).toBeGreaterThan(expectedOriginX + 72 * scale - 0.01);
      expect(item.x).toBeLessThan(expectedOriginX + 72 * scale + 0.01);
    }
  });

  it("cycles pages row-major and starts a new sheet when the grid fills", async () => {
    const doc = pagedDoc(5);
    const grid = {
      rows: 2,
      cols: 2,
      sheetWidthPt: 612,
      sheetHeightPt: 792,
      marginPt: 12,
      gutterPt: 12,
    };
    const bytes = await exportNupPdf(doc, layoutDocument(doc, registry), {
      ...FONT_OPTIONS,
      ...grid,
    });

    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(Math.ceil(5 / 4));

    const layout = nupLayout(grid);
    const first = groupByTile(layout, await extractTextItems(bytes, 1));
    expect([0, 1, 2, 3].map((index) => first.get(index))).toEqual([
      ["Page1"],
      ["Page2"],
      ["Page3"],
      ["Page4"],
    ]);

    const second = groupByTile(layout, await extractTextItems(bytes, 2));
    expect([0, 1, 2, 3].map((index) => second.get(index))).toEqual([
      ["Page5"],
      ["Page1"],
      ["Page2"],
      ["Page3"],
    ]);
  });

  it("adds exactly one path per cut-mark segment", async () => {
    const doc = pagedDoc(1);
    const layoutResult = layoutDocument(doc, registry);
    const withMarks = await exportNupPdf(doc, layoutResult, { ...FONT_OPTIONS, ...TEN_UP });
    const withoutMarks = await exportNupPdf(doc, layoutResult, {
      ...FONT_OPTIONS,
      ...TEN_UP,
      cutMarks: false,
    });

    const layout = nupLayout(TEN_UP);
    const markedPaths = await countPathOperators(withMarks, 1);
    const plainPaths = await countPathOperators(withoutMarks, 1);
    expect(markedPaths - plainPaths).toBe(layout.cutMarks.length);
  });

  it("is byte-identical for the same input", async () => {
    const doc = pagedDoc(1);
    const layoutResult = layoutDocument(doc, registry);

    const first = await exportNupPdf(doc, layoutResult, { ...FONT_OPTIONS, ...TEN_UP });
    const second = await exportNupPdf(doc, layoutResult, { ...FONT_OPTIONS, ...TEN_UP });
    expect(second).toEqual(first);
    expect(sha256(second)).toBe(sha256(first));

    const third = await exportNupPdf(doc, layoutDocument(doc, registry), {
      ...FONT_OPTIONS,
      ...TEN_UP,
    });
    expect(sha256(third)).toBe(sha256(first));
  });

  it("rejects a negative margin", async () => {
    const doc = pagedDoc(1);
    await expect(
      exportNupPdf(doc, layoutDocument(doc, registry), {
        ...FONT_OPTIONS,
        ...TEN_UP,
        marginPt: -1,
      }),
    ).rejects.toThrow(RangeError);
  });
});
