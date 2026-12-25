/**
 * The export dialog's imposed-sheet preview model (#262).
 *
 * The dialog shows a miniature of the first one or two output sheets: which logical page lands in
 * which slot, where the booklet folds, where an N-up grid cuts, and — with print marks on — the
 * trim and bleed boxes. That diagram is *imposition*, never a second text layout: it carries page
 * numbers and rectangles, no text, no fonts, no measurement.
 *
 * The pairings are not computed here. {@link imposeBooklet} and {@link nupLayout} are `@opub/pdf`'s
 * exported imposition functions — the exact ones `exportBookletPdf` and `exportNupPdf` walk to
 * build their sheets — so the preview cannot disagree with the file it describes. This module only
 * turns their point geometry into fractions of the sheet for an SVG `viewBox` of `0 0 1 1`, and
 * repeats the exporter's bleed expansion (`MediaBox = trim + 2·bleed`) and booklet dimension swap
 * so the miniature has the shape the printed sheet will have.
 *
 * Everything here is pure arithmetic plus those imports, so `tests/unit/export-sheet-preview.test.ts`
 * can check the pairings in Node against the exporter's own suite's expectations.
 */
import {
  DEFAULT_BLEED_PT,
  imposeBooklet,
  NUP_DEFAULT_COLS,
  NUP_DEFAULT_GUTTER_PT,
  NUP_DEFAULT_MARGIN_PT,
  NUP_DEFAULT_ROWS,
  nupLayout,
} from "@opub/pdf";

import { parsePageRange, type ExportMode } from "./request.js";

/** How many sheets the preview draws unless the caller asks for fewer. */
export const PREVIEW_MAX_SHEETS = 2;

/**
 * Upper bound on tiles the preview will diagram. A `rows × cols` grid past this is a press sheet
 * the miniature could not show anyway, and the dialog's row/column inputs have no upper bound.
 */
export const PREVIEW_MAX_TILES = 64;

/** A rectangle in fractions of the sheet, top-left origin, `+y` down like the page model. */
export interface PreviewRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A line in fractions of the sheet, top-left origin. */
export interface PreviewSegment {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** One page slot: a logical page number (1-based within the selection, `0` = blank) and its box. */
export interface PreviewSlot {
  readonly pageNumber: number;
  readonly rect: PreviewRect;
}

/** One output sheet, as the printer will see it. */
export interface PreviewSheet {
  /** 0-based sheet index in the output. */
  readonly index: number;
  /** What to caption the miniature: `Sheet 1 · front`, `Sheet 2 · back`, `Sheet 1 · 5 × 2`. */
  readonly caption: string;
  /** Sheet width in points (`MediaBox` width), including bleed when bleed is on. */
  readonly widthPt: number;
  /** Sheet height in points (`MediaBox` height), including bleed when bleed is on. */
  readonly heightPt: number;
  /** Page slots in reading order (booklet: left then right; N-up: row-major). */
  readonly slots: readonly PreviewSlot[];
  /** Fold lines: the booklet's centre fold. */
  readonly folds: readonly PreviewSegment[];
  /** Grid lines between N-up tiles. */
  readonly grid: readonly PreviewSegment[];
  /** Hairline cut marks, only when crop marks are on and the exporter draws them. */
  readonly cuts: readonly PreviewSegment[];
  /** The trim box in sheet fractions; equals the whole sheet when there is no bleed. */
  readonly trim: PreviewRect;
  /** The bleed box, when bleed is on; `null` otherwise. */
  readonly bleed: PreviewRect | null;
}

/** Everything a preview call needs. Points are canonical; nothing here converts units. */
export interface PreviewInput {
  /** Logical pages being exported, i.e. the selected pages, not the document's page count. */
  readonly pageCount: number;
  readonly mode: ExportMode;
  /** N-up tile rows; defaults to the exporter's {@link NUP_DEFAULT_ROWS}. */
  readonly rows?: number;
  /** N-up tile columns; defaults to the exporter's {@link NUP_DEFAULT_COLS}. */
  readonly cols?: number;
  /** Trim width in points, from the document's page setup. */
  readonly pageWidthPt: number;
  /** Trim height in points, from the document's page setup. */
  readonly pageHeightPt: number;
  /** Bleed is on: the sheet grows by `2 × bleedPt` and the content is inset by `bleedPt`. */
  readonly bleed: boolean;
  /** Crop marks are on: N-up cut marks are drawn. Crop implies bleed in `buildExportRequest`. */
  readonly crop: boolean;
  /** Bleed distance in points; defaults to the exporter's {@link DEFAULT_BLEED_PT}. */
  readonly bleedPt?: number;
  /** Sheets to draw; defaults to {@link PREVIEW_MAX_SHEETS}. */
  readonly maxSheets?: number;
}

/** The sheets to draw, plus the totals the dialog's caption needs. */
export interface PreviewModel {
  readonly mode: ExportMode;
  /** Logical pages being exported. */
  readonly pageCount: number;
  /** Total output sheets the export will produce (not just the ones drawn). */
  readonly sheetCount: number;
  /** The first `maxSheets` sheets, in print order. */
  readonly sheets: readonly PreviewSheet[];
}

/**
 * Builds the miniature for `input`, or throws a `RangeError` for a form the preview cannot draw
 * (a grid that leaves no room for a tile, more tiles than {@link PREVIEW_MAX_TILES}, a page with
 * no size). The dialog catches that and shows the exporter's complaint instead of a diagram —
 * the same reason `buildExportPlan` is allowed to throw.
 */
export function buildSheetPreview(input: PreviewInput): PreviewModel {
  const { pageCount, mode } = input;
  if (!Number.isInteger(pageCount) || pageCount < 0) {
    throw new RangeError(`buildSheetPreview needs a non-negative page count (got ${pageCount})`);
  }
  assertPositive("pageWidthPt", input.pageWidthPt);
  assertPositive("pageHeightPt", input.pageHeightPt);

  const bleedPt = input.bleed ? (input.bleedPt ?? DEFAULT_BLEED_PT) : 0;
  if (!Number.isFinite(bleedPt) || bleedPt < 0) {
    throw new RangeError(`buildSheetPreview needs a non-negative bleed (got ${bleedPt})`);
  }
  const maxSheets = Math.max(0, input.maxSheets ?? PREVIEW_MAX_SHEETS);

  if (pageCount === 0) {
    return { mode, pageCount: 0, sheetCount: 0, sheets: [] };
  }

  switch (mode) {
    case "standard":
      return standardPreview(input, bleedPt, maxSheets);
    case "booklet":
      return bookletPreview(input, bleedPt, maxSheets);
    case "nup":
      return nupPreview(input, bleedPt, maxSheets);
  }
}

/** One page per sheet: the sheet is the page, widened by bleed when bleed is on. */
function standardPreview(input: PreviewInput, bleedPt: number, maxSheets: number): PreviewModel {
  const pageWidthPt = input.pageWidthPt;
  const pageHeightPt = input.pageHeightPt;
  const sheetWidthPt = pageWidthPt + 2 * bleedPt;
  const sheetHeightPt = pageHeightPt + 2 * bleedPt;
  const sheets: PreviewSheet[] = [];
  for (let index = 0; index < Math.min(input.pageCount, maxSheets); index += 1) {
    sheets.push({
      index,
      caption: `Sheet ${index + 1}`,
      widthPt: sheetWidthPt,
      heightPt: sheetHeightPt,
      slots: [{ pageNumber: index + 1, rect: { x: 0, y: 0, width: 1, height: 1 } }],
      folds: [],
      grid: [],
      cuts: [],
      trim: insetRect(bleedPt, sheetWidthPt, sheetHeightPt),
      bleed: bleedPt > 0 ? { x: 0, y: 0, width: 1, height: 1 } : null,
    });
  }
  return { mode: "standard", pageCount: input.pageCount, sheetCount: input.pageCount, sheets };
}

/**
 * Saddle-stitch booklet: one `imposeBooklet` side per sheet, each holding two logical pages side by
 * side on a sheet whose dimensions are the page's, swapped. Padded positions stay blank (`0`).
 */
function bookletPreview(input: PreviewInput, bleedPt: number, maxSheets: number): PreviewModel {
  // The exporter imposes the *exported* page, whose MediaBox already carries the bleed.
  const pageWidthPt = input.pageWidthPt + 2 * bleedPt;
  const pageHeightPt = input.pageHeightPt + 2 * bleedPt;
  const sheetWidthPt = pageHeightPt;
  const sheetHeightPt = pageWidthPt;

  // `exportBookletPdf` with its default margin/gutter: each half is exactly half the sheet, and the
  // page is scaled uniformly to fit its half and centred in it (never rotated).
  const halfWidthPt = sheetWidthPt / 2;
  const scale = Math.min(halfWidthPt / pageWidthPt, sheetHeightPt / pageHeightPt);
  const slotWidthPt = pageWidthPt * scale;
  const slotHeightPt = pageHeightPt * scale;

  const sides = imposeBooklet(input.pageCount);
  const sheets: PreviewSheet[] = [];
  for (let index = 0; index < Math.min(sides.length, maxSheets); index += 1) {
    const pair = sides[index] ?? [];
    sheets.push({
      index,
      caption: `Sheet ${index + 1} · ${index % 2 === 0 ? "front" : "back"}`,
      widthPt: sheetWidthPt,
      heightPt: sheetHeightPt,
      slots: pair.map((pageNumber, side) => ({
        pageNumber,
        rect: {
          x: fraction((halfWidthPt - slotWidthPt) / 2 + side * halfWidthPt, sheetWidthPt),
          y: fraction((sheetHeightPt - slotHeightPt) / 2, sheetHeightPt),
          width: fraction(slotWidthPt, sheetWidthPt),
          height: fraction(slotHeightPt, sheetHeightPt),
        },
      })),
      folds: [{ x0: 0.5, y0: 0, x1: 0.5, y1: 1 }],
      grid: [],
      cuts: [],
      trim: insetRect(bleedPt, sheetWidthPt, sheetHeightPt),
      bleed: bleedPt > 0 ? { x: 0, y: 0, width: 1, height: 1 } : null,
    });
  }
  return { mode: "booklet", pageCount: input.pageCount, sheetCount: sides.length, sheets };
}

/**
 * N-up: `nupLayout`'s tile grid on the trim sheet, filled row-major across the whole job and
 * cycling the source pages — tile `k` of the job shows logical page `(k mod pageCount) + 1`.
 */
function nupPreview(input: PreviewInput, bleedPt: number, maxSheets: number): PreviewModel {
  const rows = input.rows ?? NUP_DEFAULT_ROWS;
  const cols = input.cols ?? NUP_DEFAULT_COLS;
  if (rows * cols > PREVIEW_MAX_TILES) {
    throw new RangeError(
      `A ${cols} × ${rows} grid is more than the preview's ${PREVIEW_MAX_TILES} tiles`,
    );
  }

  const layout = nupLayout({
    rows,
    cols,
    sheetWidthPt: input.pageWidthPt,
    sheetHeightPt: input.pageHeightPt,
    marginPt: NUP_DEFAULT_MARGIN_PT,
    gutterPt: NUP_DEFAULT_GUTTER_PT,
  });

  const tilesPerSheet = layout.tiles.length;
  const sheetCount = Math.ceil(input.pageCount / tilesPerSheet);
  const grid: PreviewSegment[] = [];
  for (let col = 1; col < cols; col += 1) {
    // The cut grid sits on the gutter centre, between two tiles.
    const x = fraction(
      layout.marginPt + col * layout.tileWidthPt + (col - 1 / 2) * layout.gutterPt,
      layout.sheetWidthPt,
    );
    grid.push({ x0: x, y0: 0, x1: x, y1: 1 });
  }
  for (let row = 1; row < rows; row += 1) {
    const y = fraction(
      layout.marginPt + row * layout.tileHeightPt + (row - 1 / 2) * layout.gutterPt,
      layout.sheetHeightPt,
    );
    grid.push({ x0: 0, y0: y, x1: 1, y1: y });
  }

  const cuts: PreviewSegment[] = input.crop
    ? layout.cutMarks.map((segment) => ({
        x0: fraction(segment.x0, layout.sheetWidthPt),
        y0: fraction(segment.y0, layout.sheetHeightPt),
        x1: fraction(segment.x1, layout.sheetWidthPt),
        y1: fraction(segment.y1, layout.sheetHeightPt),
      }))
    : [];

  const sheets: PreviewSheet[] = [];
  for (let index = 0; index < Math.min(sheetCount, maxSheets); index += 1) {
    sheets.push({
      index,
      caption: `Sheet ${index + 1} · ${rows} × ${cols}`,
      widthPt: layout.sheetWidthPt,
      heightPt: layout.sheetHeightPt,
      slots: layout.tiles.map((tile) => ({
        pageNumber: ((index * tilesPerSheet + tile.index) % input.pageCount) + 1,
        rect: {
          x: fraction(tile.x, layout.sheetWidthPt),
          y: fraction(tile.y, layout.sheetHeightPt),
          width: fraction(tile.width, layout.sheetWidthPt),
          height: fraction(tile.height, layout.sheetHeightPt),
        },
      })),
      folds: [],
      grid,
      cuts,
      // An N-up sheet *is* the trim size; only the tiled pages grow by the bleed.
      trim: { x: 0, y: 0, width: 1, height: 1 },
      bleed: bleedPt > 0 ? { x: 0, y: 0, width: 1, height: 1 } : null,
    });
  }
  return { mode: "nup", pageCount: input.pageCount, sheetCount, sheets };
}

/**
 * How many logical pages the preview should impose: the page range's selection, or the whole
 * document while the range is still being typed and cannot be parsed. The dialog shows its own
 * complaint for a bad range in the summary line; the preview simply keeps drawing the document.
 */
export function previewPageCount(pageRange: string, pageCount: number): number {
  if (!Number.isInteger(pageCount) || pageCount < 1) return 0;
  try {
    return parsePageRange(pageRange, pageCount).length;
  } catch {
    return pageCount;
  }
}

/** The trim box of a bleed-expanded sheet, in sheet fractions. */
function insetRect(bleedPt: number, sheetWidthPt: number, sheetHeightPt: number): PreviewRect {
  if (bleedPt <= 0) return { x: 0, y: 0, width: 1, height: 1 };
  return {
    x: fraction(bleedPt, sheetWidthPt),
    y: fraction(bleedPt, sheetHeightPt),
    width: fraction(sheetWidthPt - 2 * bleedPt, sheetWidthPt),
    height: fraction(sheetHeightPt - 2 * bleedPt, sheetHeightPt),
  };
}

function fraction(part: number, whole: number): number {
  return part / whole;
}

function assertPositive(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(
      `buildSheetPreview needs a finite, positive ${name} (got ${String(value)})`,
    );
  }
}
