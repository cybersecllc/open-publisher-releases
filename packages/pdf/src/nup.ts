/**
 * N-up tiled sheet output: repeat a page across a grid of identical tiles on a press sheet, with
 * cut marks in the gutters.
 *
 * {@link nupLayout} is pure arithmetic. Given a grid (`rows` × `cols`), the sheet size and the
 * margin/gutter distances it returns the tile rectangles and the cut-mark segments, all in the
 * document's **top-left** coordinate space (`+y` points down, like `LayoutResult` and
 * `PageSetup`). {@link exportNupPdf} embeds each source page once as a Form XObject
 * (`pdfDoc.embedPage`) and draws it into every tile, so tiling never re-renders text: every tile
 * carries the exact content stream and font subsets {@link exportToPdf} produced.
 *
 * # Geometry
 *
 * The sheet is divided into `cols` columns and `rows` rows of equal tiles:
 *
 *   `tileWidthPt  = (sheetWidthPt  - 2·marginPt - (cols - 1)·gutterPt) / cols`
 *   `tileHeightPt = (sheetHeightPt - 2·marginPt - (rows - 1)·gutterPt) / rows`
 *
 * Tile `(row, col)` has its top-left corner at
 * `(marginPt + col·(tileWidthPt + gutterPt), marginPt + row·(tileHeightPt + gutterPt))`.
 * With the defaults on US Letter (612 × 792 pt: margin 12, gutter 12, 5 rows × 2 columns) each
 * tile is exactly 288 × 144 pt — a 10-up business-card sheet.
 *
 * # Cut marks
 *
 * Each tile gets eight hairline segments: a horizontal and a vertical arm at every corner, running
 * **away from the tile** (`CROP_MARK_GAP_PT` clear of the edge, then `CROP_MARK_LENGTH_PT` long).
 * Between two tiles the arms of both neighbours point into the shared gutter, so a cut line reads
 * as a pair of collinear ticks either side of the gutter centre; at the sheet edges the arms fall
 * into the outer margin. Arms are clamped to the band that is actually available, so a gutter or
 * margin narrower than `gap + length` yields shorter ticks instead of marks crossing into a tile
 * or off the sheet. No segment ever enters a tile rectangle.
 *
 * # Page assignment
 *
 * Tiles are filled in **row-major** order (left→right, top→bottom) and source pages **cycle**:
 * tile `k` of the whole job (0-based, carrying on across sheets) shows logical page
 * `(k mod pageCount) + 1`. A one-page document therefore prints `rows × cols` copies on one sheet;
 * a ten-page document fills one 10-up sheet in reading order; five pages on a 2 × 2 grid produce
 * two sheets (`1 2 3 4`, then `5 1 2 3`). The rule is fixed, so output is deterministic.
 *
 * # Determinism
 *
 * The intermediate PDF is `exportToPdf` (fixed dates, fixed `/ID`, sorted font embedding); the
 * tiled document stamps the same fixed creation/modification date and trailer `/ID`, embeds pages
 * in source order, and walks tiles in the fixed row-major order. The same document, layout and
 * options serialise byte-identically.
 */
import { PDFDocument, PDFHexString, rgb, type PDFEmbeddedPage } from "pdf-lib";

import type { Document } from "@opub/core";
import type { LayoutResult } from "@opub/layout";

import { toPdfY } from "./coords.js";
import {
  CROP_MARK_GAP_PT,
  CROP_MARK_LENGTH_PT,
  MARK_STROKE_WIDTH_PT,
  type PdfRect,
} from "./marks.js";
import {
  exportToPdf,
  PDF_DOCUMENT_ID,
  PDF_EXPORT_TIMESTAMP_MS,
  type PdfExportOptions,
} from "./render.js";

/** Default number of tile rows: five, for the 10-up business-card sheet. */
export const NUP_DEFAULT_ROWS = 5;

/** Default number of tile columns: two, for the 10-up business-card sheet. */
export const NUP_DEFAULT_COLS = 2;

/** Default outer sheet margin: 12 pt (1/6 in), enough room for a cut mark. */
export const NUP_DEFAULT_MARGIN_PT = 12;

/** Default gutter between tiles: 12 pt, enough room for the ticks either side of a cut. */
export const NUP_DEFAULT_GUTTER_PT = 12;

const CUT_MARK_COLOR = rgb(0, 0, 0);

/** Grid and sheet geometry for {@link nupLayout}. Distances are points. */
export interface NupLayoutOptions {
  /** Number of tile rows down the sheet. Positive integer. */
  readonly rows: number;
  /** Number of tile columns across the sheet. Positive integer. */
  readonly cols: number;
  /** Sheet width in points (the MediaBox width). Positive. */
  readonly sheetWidthPt: number;
  /** Sheet height in points (the MediaBox height). Positive. */
  readonly sheetHeightPt: number;
  /** Outer margin on all four sheet edges. Defaults to {@link NUP_DEFAULT_MARGIN_PT}. */
  readonly marginPt?: number;
  /** Strip between adjacent tiles. Defaults to {@link NUP_DEFAULT_GUTTER_PT}. */
  readonly gutterPt?: number;
}

/** One tile of the grid, in top-left sheet space. `index` is row-major, 0-based. */
export interface NupTile extends PdfRect {
  readonly row: number;
  readonly col: number;
  readonly index: number;
}

/**
 * A cut-mark segment in top-left sheet space (`+y` down). The exporter flips it through
 * {@link toPdfY}; unlike {@link MarkSegment} these coordinates are not already in PDF user space.
 */
export interface NupCutSegment {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** The resolved grid for one sheet: tile size, every tile rectangle and every cut mark. */
export interface NupLayout {
  readonly rows: number;
  readonly cols: number;
  readonly sheetWidthPt: number;
  readonly sheetHeightPt: number;
  readonly marginPt: number;
  readonly gutterPt: number;
  readonly tileWidthPt: number;
  readonly tileHeightPt: number;
  /** Row-major: tile 0 is the top-left tile, the last tile is the bottom-right. */
  readonly tiles: readonly NupTile[];
  readonly cutMarks: readonly NupCutSegment[];
}

/** Options for {@link exportNupPdf}: every {@link exportToPdf} option plus the grid. */
export interface NupExportOptions extends PdfExportOptions {
  /** Tile rows. Defaults to {@link NUP_DEFAULT_ROWS}. */
  readonly rows?: number;
  /** Tile columns. Defaults to {@link NUP_DEFAULT_COLS}. */
  readonly cols?: number;
  /** Sheet width. Defaults to `doc.pageSetup.widthPt`. */
  readonly sheetWidthPt?: number;
  /** Sheet height. Defaults to `doc.pageSetup.heightPt`. */
  readonly sheetHeightPt?: number;
  /** Outer sheet margin. Defaults to {@link NUP_DEFAULT_MARGIN_PT}. */
  readonly marginPt?: number;
  /** Gutter between tiles. Defaults to {@link NUP_DEFAULT_GUTTER_PT}. */
  readonly gutterPt?: number;
  /** Draw the cut marks. Defaults to `true`; set `false` for an unmarked proof sheet. */
  readonly cutMarks?: boolean;
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer (got ${String(value)})`);
  }
}

function assertPositive(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite, positive number (got ${String(value)})`);
  }
}

function assertNonNegative(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite, non-negative number (got ${String(value)})`);
  }
}

/**
 * Resolves a tile grid and its cut marks. Pure: no I/O, no rendering.
 *
 * Throws a `RangeError` when the grid is not a positive integer rectangle, when a distance is
 * negative or non-finite, or when the margin and gutters leave no room for a tile.
 */
export function nupLayout(options: NupLayoutOptions): NupLayout {
  const { rows, cols, sheetWidthPt, sheetHeightPt } = options;
  const marginPt = options.marginPt ?? NUP_DEFAULT_MARGIN_PT;
  const gutterPt = options.gutterPt ?? NUP_DEFAULT_GUTTER_PT;

  assertPositiveInteger("rows", rows);
  assertPositiveInteger("cols", cols);
  assertPositive("sheetWidthPt", sheetWidthPt);
  assertPositive("sheetHeightPt", sheetHeightPt);
  assertNonNegative("marginPt", marginPt);
  assertNonNegative("gutterPt", gutterPt);

  const tileWidthPt = (sheetWidthPt - 2 * marginPt - (cols - 1) * gutterPt) / cols;
  const tileHeightPt = (sheetHeightPt - 2 * marginPt - (rows - 1) * gutterPt) / rows;
  if (!(tileWidthPt > 0) || !(tileHeightPt > 0)) {
    throw new RangeError(
      `A ${cols} x ${rows} grid leaves no room for a tile on ${sheetWidthPt} x ${sheetHeightPt} pt ` +
        `(marginPt=${marginPt}, gutterPt=${gutterPt})`,
    );
  }

  const tiles: NupTile[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      tiles.push({
        index: row * cols + col,
        row,
        col,
        x: marginPt + col * (tileWidthPt + gutterPt),
        y: marginPt + row * (tileHeightPt + gutterPt),
        width: tileWidthPt,
        height: tileHeightPt,
      });
    }
  }

  return {
    rows,
    cols,
    sheetWidthPt,
    sheetHeightPt,
    marginPt,
    gutterPt,
    tileWidthPt,
    tileHeightPt,
    tiles,
    cutMarks: cutMarkSegments(tiles, { rows, cols, marginPt, gutterPt }),
  };
}

function cutMarkSegments(
  tiles: readonly NupTile[],
  grid: { rows: number; cols: number; marginPt: number; gutterPt: number },
): NupCutSegment[] {
  const segments: NupCutSegment[] = [];

  for (const tile of tiles) {
    const left = tile.x;
    const right = tile.x + tile.width;
    const top = tile.y;
    const bottom = tile.y + tile.height;

    // A corner arm runs into the gutter on an interior edge, or into the margin at a sheet edge.
    const leftBand = tile.col === 0 ? grid.marginPt : grid.gutterPt;
    const rightBand = tile.col === grid.cols - 1 ? grid.marginPt : grid.gutterPt;
    const upBand = tile.row === 0 ? grid.marginPt : grid.gutterPt;
    const downBand = tile.row === grid.rows - 1 ? grid.marginPt : grid.gutterPt;

    const length = (band: number): number => Math.min(CROP_MARK_LENGTH_PT, band - CROP_MARK_GAP_PT);
    const horizontal = (x: number, y: number, arm: number, direction: 1 | -1): void => {
      if (!(arm > 0)) return;
      segments.push({
        x0: x + direction * CROP_MARK_GAP_PT,
        y0: y,
        x1: x + direction * (CROP_MARK_GAP_PT + arm),
        y1: y,
      });
    };
    const vertical = (x: number, y: number, arm: number, direction: 1 | -1): void => {
      if (!(arm > 0)) return;
      segments.push({
        x0: x,
        y0: y + direction * CROP_MARK_GAP_PT,
        x1: x,
        y1: y + direction * (CROP_MARK_GAP_PT + arm),
      });
    };

    // Top-left corner: arms left and up (up is -y in top-left space).
    horizontal(left, top, length(leftBand), -1);
    vertical(left, top, length(upBand), -1);
    // Top-right corner: arms right and up.
    horizontal(right, top, length(rightBand), 1);
    vertical(right, top, length(upBand), -1);
    // Bottom-left corner: arms left and down.
    horizontal(left, bottom, length(leftBand), -1);
    vertical(left, bottom, length(downBand), 1);
    // Bottom-right corner: arms right and down.
    horizontal(right, bottom, length(rightBand), 1);
    vertical(right, bottom, length(downBand), 1);
  }

  return segments;
}

/**
 * Exports `doc` as tiled N-up sheets: `rows × cols` identical tiles per sheet, filled row-major
 * with cycled source pages and cut marks between tiles.
 *
 * The sheet size defaults to the document page size, so a plain call tiles the page onto a same
 * size sheet; pass `sheetWidthPt`/`sheetHeightPt` to impose onto a larger press sheet. Each source
 * page is scaled uniformly to fit its tile and centred in it. The sheet count is
 * `ceil(pageCount / (rows · cols))`.
 */
export async function exportNupPdf(
  doc: Document,
  layoutResult: LayoutResult,
  options: NupExportOptions = {},
): Promise<Uint8Array> {
  const rows = options.rows ?? NUP_DEFAULT_ROWS;
  const cols = options.cols ?? NUP_DEFAULT_COLS;
  const sheetWidthPt = options.sheetWidthPt ?? doc.pageSetup.widthPt;
  const sheetHeightPt = options.sheetHeightPt ?? doc.pageSetup.heightPt;
  const marginPt = options.marginPt ?? NUP_DEFAULT_MARGIN_PT;
  const gutterPt = options.gutterPt ?? NUP_DEFAULT_GUTTER_PT;

  const layout = nupLayout({ rows, cols, sheetWidthPt, sheetHeightPt, marginPt, gutterPt });
  const pageCount = doc.pages.length;
  const tilesPerSheet = layout.tiles.length;
  const sheetCount = pageCount === 0 ? 0 : Math.ceil(pageCount / tilesPerSheet);

  // The intermediate PDF is a normal 1-up export; tiling embeds its pages as-is. Tagging is off
  // because `copyPages` drops the structure tree and would leave each copied page's
  // `/StructParents` pointing at a `/ParentTree` the imposed file does not have.
  const source = await PDFDocument.load(
    await exportToPdf(doc, layoutResult, { ...options, tagged: false }),
    {
      updateMetadata: false,
    },
  );
  const sourcePages = source.getPages();
  if (sourcePages.length !== pageCount) {
    throw new Error(
      `N-up source has ${sourcePages.length} page(s) but the document has ${pageCount}`,
    );
  }

  const nup = await PDFDocument.create();
  stampMetadata(nup, doc, options);

  const embeddedPages: { embedded: PDFEmbeddedPage; widthPt: number; heightPt: number }[] = [];
  for (const sourcePage of sourcePages) {
    embeddedPages.push({
      embedded: await nup.embedPage(sourcePage),
      widthPt: sourcePage.getWidth(),
      heightPt: sourcePage.getHeight(),
    });
  }

  for (let sheetIndex = 0; sheetIndex < sheetCount; sheetIndex += 1) {
    const sheet = nup.addPage([sheetWidthPt, sheetHeightPt]);

    for (const tile of layout.tiles) {
      const jobTileIndex = sheetIndex * tilesPerSheet + tile.index;
      const pageIndex = jobTileIndex % pageCount;
      const tilePage = embeddedPages[pageIndex];
      if (tilePage === undefined) {
        throw new Error(`N-up tile ${tile.index} resolved to missing page ${pageIndex + 1}`);
      }

      const scale = Math.min(tile.width / tilePage.widthPt, tile.height / tilePage.heightPt);
      const scaledWidthPt = tilePage.widthPt * scale;
      const scaledHeightPt = tilePage.heightPt * scale;
      const x = tile.x + (tile.width - scaledWidthPt) / 2;
      // Top edge in top-left space, then the single flip to the page's bottom edge in PDF space.
      const top = tile.y + (tile.height - scaledHeightPt) / 2;
      const y = toPdfY(sheetHeightPt, top + scaledHeightPt);
      sheet.drawPage(tilePage.embedded, { x, y, xScale: scale, yScale: scale });
    }

    if (options.cutMarks !== false) {
      for (const segment of layout.cutMarks) {
        sheet.drawLine({
          start: { x: segment.x0, y: toPdfY(sheetHeightPt, segment.y0) },
          end: { x: segment.x1, y: toPdfY(sheetHeightPt, segment.y1) },
          thickness: MARK_STROKE_WIDTH_PT,
          color: CUT_MARK_COLOR,
        });
      }
    }
  }

  return nup.save();
}

/** Mirrors `render.ts`'s deterministic metadata so every exporter shares one fixed identity. */
function stampMetadata(pdfDoc: PDFDocument, doc: Document, options: NupExportOptions): void {
  const timestamp = options.timestamp ?? new Date(PDF_EXPORT_TIMESTAMP_MS);
  if (!Number.isFinite(timestamp.getTime())) {
    throw new Error(`PdfExportOptions.timestamp is not a valid Date (${String(timestamp)})`);
  }
  pdfDoc.setCreationDate(timestamp);
  pdfDoc.setModificationDate(timestamp);
  pdfDoc.setTitle(options.title ?? doc.title);
  pdfDoc.setCreator(options.creator ?? "opub-pdf");
  pdfDoc.setProducer(options.producer ?? "opub-pdf");
  if (options.author !== undefined) pdfDoc.setAuthor(options.author);
  if (options.subject !== undefined) pdfDoc.setSubject(options.subject);
  if (options.keywords !== undefined) pdfDoc.setKeywords([...options.keywords]);

  const id = PDFHexString.of(PDF_DOCUMENT_ID);
  pdfDoc.context.trailerInfo.ID = pdfDoc.context.obj([id, id]);
}
