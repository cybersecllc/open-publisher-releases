/**
 * Unit tests for the export dialog's sheet-preview model (#262).
 *
 * The point of `previewModel.ts` is that the miniature shows the imposition `@opub/pdf` will
 * actually perform, so these tests pin the pairings: the 4-, 6- and 8-page booklets and the N-up
 * grids are read straight off {@link buildSheetPreview} and compared with what `imposeBooklet` /
 * `exportNupPdf` do. A preview that drifts from the exporter is the failure this file exists for.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { imposeBooklet, nupLayout } from "@opub/pdf";

import { ExportSheetPreview } from "../../apps/web/src/components/ExportSheetPreview.js";
import {
  buildSheetPreview,
  PREVIEW_MAX_TILES,
  previewPageCount,
  type PreviewInput,
  type PreviewSlot,
} from "../../apps/web/src/export/previewModel.js";
import { expectedPageCount } from "../../apps/web/src/export/request.js";

/** US Letter trim, the size every exporter test uses. */
const PAGE_WIDTH_PT = 612;
const PAGE_HEIGHT_PT = 792;

function booklet(pageCount: number) {
  return buildSheetPreview({
    pageCount,
    mode: "booklet",
    pageWidthPt: PAGE_WIDTH_PT,
    pageHeightPt: PAGE_HEIGHT_PT,
    bleed: false,
    crop: false,
  });
}

function nup(pageCount: number, rows: number, cols: number) {
  return buildSheetPreview({
    pageCount,
    mode: "nup",
    rows,
    cols,
    pageWidthPt: PAGE_WIDTH_PT,
    pageHeightPt: PAGE_HEIGHT_PT,
    bleed: false,
    crop: false,
  });
}

function pageNumbers(slots: readonly PreviewSlot[]): number[] {
  return slots.map((slot) => slot.pageNumber);
}

describe("previewModel: booklet imposition", () => {
  it("puts a 4-page booklet on two sheets, outer [4 | 1] then inner [2 | 3]", () => {
    const model = booklet(4);
    expect(model.sheetCount).toBe(2);
    expect(model.sheets.map((sheet) => pageNumbers(sheet.slots))).toEqual([
      [4, 1],
      [2, 3],
    ]);
    expect(model.sheets.map((sheet) => sheet.caption)).toEqual([
      "Sheet 1 · front",
      "Sheet 2 · back",
    ]);
  });

  it("pads a 6-page booklet to 8 slots and leaves the padded halves blank", () => {
    const model = booklet(6);
    // imposeBooklet(6) = [[8, 1], [2, 7], [6, 3], [4, 5]] with 8 and 7 beyond the page count.
    expect(model.sheetCount).toBe(4);
    expect(model.sheets.map((sheet) => pageNumbers(sheet.slots))).toEqual([
      [0, 1],
      [2, 0],
    ]);
    expect(pageNumbers(model.sheets.flatMap((sheet) => sheet.slots))).toEqual([0, 1, 2, 0]);
  });

  it("walks an 8-page booklet in the exporter's print order", () => {
    const model = booklet(8);
    expect(model.sheetCount).toBe(4);
    expect(model.sheets.map((sheet) => pageNumbers(sheet.slots))).toEqual([
      [8, 1],
      [2, 7],
    ]);
  });

  it("agrees with imposeBooklet for every drawn sheet", () => {
    for (const pageCount of [1, 2, 3, 4, 5, 6, 7, 8, 9, 12]) {
      const sides = imposeBooklet(pageCount);
      const model = booklet(pageCount);
      expect(model.sheetCount).toBe(sides.length);
      // The dialog draws two sheets unless asked otherwise; ask for all of them here.
      const all = buildSheetPreview({
        pageCount,
        mode: "booklet",
        pageWidthPt: PAGE_WIDTH_PT,
        pageHeightPt: PAGE_HEIGHT_PT,
        bleed: false,
        crop: false,
        maxSheets: sides.length,
      });
      expect(all.sheets.map((sheet) => pageNumbers(sheet.slots))).toEqual(
        sides.map((pair) => [...pair]),
      );
      // Every sheet in the output is drawn when asked, and each is captioned front/back.
      expect(all.sheets.map((sheet) => sheet.caption)).toEqual(
        sides.map((_pair, index) => `Sheet ${index + 1} · ${index % 2 === 0 ? "front" : "back"}`),
      );
    }
  });

  it("swaps the sheet dimensions, halves the slots and adds the centre fold", () => {
    const sheet = booklet(4).sheets[0];
    expect(sheet).toBeDefined();
    if (sheet === undefined) return;
    // 612 × 792 pt trim imposes onto 792 × 612 pt landscape sheets.
    expect(sheet.widthPt).toBe(PAGE_HEIGHT_PT);
    expect(sheet.heightPt).toBe(PAGE_WIDTH_PT);
    expect(sheet.folds).toEqual([{ x0: 0.5, y0: 0, x1: 0.5, y1: 1 }]);
    const left = sheet.slots[0];
    const right = sheet.slots[1];
    expect(left).toBeDefined();
    expect(right).toBeDefined();
    if (left === undefined || right === undefined) return;
    // Each half is exactly half the sheet; the page sits centred inside its half.
    expect(left.rect.x).toBeGreaterThanOrEqual(0);
    expect(left.rect.x + left.rect.width).toBeLessThanOrEqual(0.5);
    expect(right.rect.x).toBeGreaterThanOrEqual(0.5);
    expect(right.rect.x + right.rect.width).toBeLessThanOrEqual(1);
    // Uniform scale, portrait page kept upright inside a landscape sheet.
    const leftAspect = (left.rect.width * sheet.widthPt) / (left.rect.height * sheet.heightPt);
    expect(leftAspect).toBeCloseTo(PAGE_WIDTH_PT / PAGE_HEIGHT_PT, 10);
  });

  it("matches expectedPageCount's sheet count for a booklet", () => {
    for (const pageCount of [1, 2, 3, 4, 5, 8, 13]) {
      expect(booklet(pageCount).sheetCount).toBe(
        expectedPageCount({
          mode: "booklet",
          pageRangeText: "all",
          pageIndices: Array.from({ length: pageCount }, (_unused, index) => index),
          marks: { bleed: false, crop: false, registration: false },
          bleedPt: 9,
          imageQuality: "print",
          fileName: "document-booklet.pdf",
        }),
      );
    }
  });
});

describe("previewModel: N-up grids", () => {
  it("fills a 2 × 2 grid row-major and cycles pages onto the second sheet", () => {
    const model = nup(5, 2, 2);
    expect(model.sheetCount).toBe(2);
    expect(model.sheets.map((sheet) => pageNumbers(sheet.slots))).toEqual([
      [1, 2, 3, 4],
      [5, 1, 2, 3],
    ]);
  });

  it("repeats a one-page document across a 5 × 2 business-card sheet", () => {
    const model = nup(1, 5, 2);
    expect(model.sheetCount).toBe(1);
    expect(model.sheets).toHaveLength(1);
    const slots = model.sheets[0]?.slots ?? [];
    expect(pageNumbers(slots)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    // Every tile is a distinct row-major box of the same size, inside the sheet.
    expect(slots.map((slot) => slot.rect.y).slice(0, 4)).toEqual([
      slots[0]?.rect.y,
      slots[0]?.rect.y,
      slots[2]?.rect.y,
      slots[2]?.rect.y,
    ]);
    for (const slot of slots) {
      expect(slot.rect.x).toBeGreaterThan(0);
      expect(slot.rect.y).toBeGreaterThan(0);
      expect(slot.rect.x + slot.rect.width).toBeLessThan(1);
      expect(slot.rect.y + slot.rect.height).toBeLessThan(1);
    }
  });

  it("fills one 10-up sheet in reading order and matches nupLayout's tiles", () => {
    const model = nup(10, 5, 2);
    expect(model.sheetCount).toBe(1);
    const layout = nupLayout({
      rows: 5,
      cols: 2,
      sheetWidthPt: PAGE_WIDTH_PT,
      sheetHeightPt: PAGE_HEIGHT_PT,
    });
    expect(model.sheets[0]?.slots.length).toBe(layout.tiles.length);
    expect(pageNumbers(model.sheets[0]?.slots ?? [])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const firstTile = model.sheets[0]?.slots[0]?.rect;
    expect(firstTile).toBeDefined();
    if (firstTile === undefined) return;
    expect(firstTile.x).toBeCloseTo((layout.tiles[0]?.x ?? 0) / PAGE_WIDTH_PT, 12);
    expect(firstTile.width).toBeCloseTo(layout.tileWidthPt / PAGE_WIDTH_PT, 12);
    expect(firstTile.y).toBeCloseTo((layout.tiles[0]?.y ?? 0) / PAGE_HEIGHT_PT, 12);
  });

  it("draws the cut grid between tiles and the cut marks only with crop marks on", () => {
    const plain = nup(4, 2, 2);
    const sheet = plain.sheets[0];
    expect(sheet).toBeDefined();
    if (sheet === undefined) return;
    // One internal gutter each way.
    expect(sheet.grid).toHaveLength(2);
    expect(sheet.cuts).toEqual([]);

    const cropped = buildSheetPreview({
      pageCount: 4,
      mode: "nup",
      rows: 2,
      cols: 2,
      pageWidthPt: PAGE_WIDTH_PT,
      pageHeightPt: PAGE_HEIGHT_PT,
      bleed: true,
      crop: true,
    });
    expect(cropped.sheets[0]?.cuts.length).toBeGreaterThan(0);
    for (const cut of cropped.sheets[0]?.cuts ?? []) {
      expect(cut.x0).toBeGreaterThanOrEqual(0);
      expect(cut.x1).toBeLessThanOrEqual(1);
      expect(cut.y0).toBeGreaterThanOrEqual(0);
      expect(cut.y1).toBeLessThanOrEqual(1);
    }
  });

  it("matches expectedPageCount's sheet count for an N-up grid", () => {
    for (const pages of [1, 4, 5, 10, 11]) {
      expect(nup(pages, 5, 2).sheetCount).toBe(
        expectedPageCount({
          mode: "nup",
          pageRangeText: "all",
          pageIndices: Array.from({ length: pages }, (_unused, index) => index),
          marks: { bleed: false, crop: false, registration: false },
          bleedPt: 9,
          rows: 5,
          cols: 2,
          imageQuality: "print",
          fileName: "document-nup.pdf",
        }),
      );
    }
  });

  it("refuses a grid no press sheet could hold, or one the miniature could not draw", () => {
    expect(() => nup(1, 100, 100)).toThrow(/more than the preview's/);
    expect(PREVIEW_MAX_TILES).toBe(64);
    expect(() => nup(1, 60, 2)).toThrow(/more than the preview's/);
    expect(() => nup(1, 20, 20)).toThrow(RangeError);
  });
});

describe("previewModel: standard sheets and print marks", () => {
  it("draws one full-bleed page per sheet", () => {
    const model = buildSheetPreview({
      pageCount: 3,
      mode: "standard",
      pageWidthPt: PAGE_WIDTH_PT,
      pageHeightPt: PAGE_HEIGHT_PT,
      bleed: false,
      crop: false,
    });
    expect(model.sheetCount).toBe(3);
    expect(model.sheets.map((sheet) => pageNumbers(sheet.slots))).toEqual([[1], [2]]);
    expect(model.sheets[0]?.folds).toEqual([]);
    expect(model.sheets[0]?.bleed).toBeNull();
  });

  it("grows the sheet by the bleed on each side and insets the trim box", () => {
    const model = buildSheetPreview({
      pageCount: 1,
      mode: "standard",
      pageWidthPt: PAGE_WIDTH_PT,
      pageHeightPt: PAGE_HEIGHT_PT,
      bleed: true,
      crop: false,
      bleedPt: 9,
    });
    const sheet = model.sheets[0];
    expect(sheet).toBeDefined();
    if (sheet === undefined) return;
    expect(sheet.widthPt).toBe(PAGE_WIDTH_PT + 18);
    expect(sheet.heightPt).toBe(PAGE_HEIGHT_PT + 18);
    expect(sheet.trim.x).toBeCloseTo(9 / (PAGE_WIDTH_PT + 18), 12);
    expect(sheet.trim.width).toBeCloseTo(PAGE_WIDTH_PT / (PAGE_WIDTH_PT + 18), 12);
    expect(sheet.bleed).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  });

  it("insets a booklet's trim box too, because the imposed page carries the bleed", () => {
    const model = buildSheetPreview({
      pageCount: 4,
      mode: "booklet",
      pageWidthPt: PAGE_WIDTH_PT,
      pageHeightPt: PAGE_HEIGHT_PT,
      bleed: true,
      crop: true,
      bleedPt: 9,
    });
    const sheet = model.sheets[0];
    expect(sheet).toBeDefined();
    if (sheet === undefined) return;
    // The exported page is 630 × 810 pt, so the landscape sheet is 810 × 630 pt.
    expect(sheet.widthPt).toBe(PAGE_HEIGHT_PT + 18);
    expect(sheet.heightPt).toBe(PAGE_WIDTH_PT + 18);
    expect(sheet.trim.x).toBeCloseTo(9 / (PAGE_HEIGHT_PT + 18), 12);
  });

  it("returns nothing for a document with no pages", () => {
    const model = buildSheetPreview({
      pageCount: 0,
      mode: "booklet",
      pageWidthPt: PAGE_WIDTH_PT,
      pageHeightPt: PAGE_HEIGHT_PT,
      bleed: false,
      crop: false,
    });
    expect(model).toEqual({ mode: "booklet", pageCount: 0, sheetCount: 0, sheets: [] });
  });

  it("caps the drawn sheets at maxSheets while still reporting the total", () => {
    const model = buildSheetPreview({
      pageCount: 8,
      mode: "booklet",
      pageWidthPt: PAGE_WIDTH_PT,
      pageHeightPt: PAGE_HEIGHT_PT,
      bleed: false,
      crop: false,
      maxSheets: 2,
    });
    expect(model.sheetCount).toBe(4);
    expect(model.sheets).toHaveLength(2);
  });

  it("throws for a page with no size instead of drawing a degenerate sheet", () => {
    expect(() =>
      buildSheetPreview({
        pageCount: 1,
        mode: "standard",
        pageWidthPt: 0,
        pageHeightPt: PAGE_HEIGHT_PT,
        bleed: false,
        crop: false,
      }),
    ).toThrow(/pageWidthPt/);
  });

  it("previews the selected pages, and the document while a range is half-typed", () => {
    expect(previewPageCount("", 8)).toBe(8);
    expect(previewPageCount("all", 8)).toBe(8);
    expect(previewPageCount("1-3", 8)).toBe(3);
    expect(previewPageCount("2,4,6", 8)).toBe(3);
    // A range the dialog is about to reject still gets a diagram of the whole document.
    expect(previewPageCount("9-12", 8)).toBe(8);
    expect(previewPageCount("nonsense", 8)).toBe(8);
    expect(previewPageCount("all", 0)).toBe(0);
  });
});

describe("ExportSheetPreview: the rendered diagram follows the form", () => {
  function markup(input: PreviewInput): string {
    // No JSX in a `.ts` test file: the vitest include list is `*.test.ts`.
    return renderToStaticMarkup(createElement(ExportSheetPreview, { input }));
  }

  const letter = { pageWidthPt: PAGE_WIDTH_PT, pageHeightPt: PAGE_HEIGHT_PT };

  it("draws a 4-page booklet as [4 | 1] over [2 | 3] with a centre fold", () => {
    const html = markup({ pageCount: 4, mode: "booklet", ...letter, bleed: false, crop: false });
    // The aria-label is the diagram read out: sheet, caption and its slots in reading order.
    expect(html).toContain("Sheet 1 · front: 4 | 1");
    expect(html).toContain("Sheet 2 · back: 2 | 3");
    expect(html.match(/data-testid="export-sheet-preview-sheet"/g)).toHaveLength(2);
    // One fold line per booklet sheet, drawn with the amber dashed stroke.
    expect(html.match(/stroke="#fbbf24"/g)).toHaveLength(2);
  });

  it("re-renders for N-up: grid instead of fold, cut marks with crop on", () => {
    const plain = markup({
      pageCount: 5,
      mode: "nup",
      rows: 2,
      cols: 2,
      ...letter,
      bleed: false,
      crop: false,
    });
    expect(plain).toContain("Sheet 1 · 2 × 2: 1, 2, 3, 4");
    expect(plain).toContain("Sheet 2 · 2 × 2: 5, 1, 2, 3");
    expect(plain).not.toContain('stroke="#fbbf24"');
    expect(plain).not.toContain('stroke="#ef4444"');

    const cropped = markup({
      pageCount: 5,
      mode: "nup",
      rows: 2,
      cols: 2,
      ...letter,
      bleed: true,
      crop: true,
    });
    // Red trim and blue bleed outlines appear only with print marks on.
    expect(cropped).toContain('stroke="#ef4444"');
    expect(cropped).toContain('stroke="#3b82f6"');
    expect(cropped).toContain('stroke="#a3a3a3"');
  });

  it("explains a form the exporter would refuse rather than drawing nothing", () => {
    const html = markup({
      pageCount: 1,
      mode: "nup",
      rows: 100,
      cols: 100,
      ...letter,
      bleed: false,
      crop: false,
    });
    // react-dom/server escapes the apostrophe, so assert on the fragment before it.
    expect(html).toContain("more than the preview");
    expect(html).toContain("64 tiles");
  });
});
