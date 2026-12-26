/**
 * Saddle-stitch booklet imposition.
 *
 * {@link imposeBooklet} is pure arithmetic: it turns a logical page count into the sequence of
 * two-page "sides" a saddle-stitched booklet needs, in print order. {@link exportBookletPdf} uses
 * that sequence to place each rendered logical page onto a landscape sheet as an embedded Form
 * XObject (`pdfDoc.embedPage`), so the imposed pages carry the exact same content streams and
 * embedded font subsets as {@link exportToPdf} produces — imposition never redraws text.
 *
 * # Sheet geometry
 *
 * The sheet is the document page with its dimensions **swapped**: a 612 × 792 pt US Letter
 * document imposes onto 792 × 612 pt landscape sheets. Each sheet side holds two logical pages,
 * side by side along the sheet's long edge. With `marginPt = 0` and `gutterPt = 0` (the defaults)
 * each half is exactly half the sheet: 396 × 612 pt for US Letter.
 *
 * A logical page is scaled **uniformly** to fit its half (`min(halfWidth / pageWidth,
 * halfHeight / pageHeight)`) and centred in it. It is not rotated: a portrait page keeps its
 * orientation and is reduced, which is what keeps the printed booklet readable when folded.
 *
 * `marginPt` is the outer margin on all four sheet edges; `gutterPt` is the strip between the two
 * halves (where the fold/spine sits). Both default to 0 so the geometry is exact and testable;
 * raise them for printers that cannot print to the edge.
 *
 * # Determinism
 *
 * The exporter stamps the same fixed creation/modification date and trailer `/ID` as
 * {@link exportToPdf}, loads its intermediate PDF without pdf-lib's clock-touching metadata
 * update, and walks sheets in the fixed order {@link imposeBooklet} returns. The same document,
 * layout and options therefore serialise byte-identically.
 */
import { PDFDocument, PDFHexString } from "pdf-lib";

import type { Document } from "@opub/core";
import type { LayoutResult } from "@opub/layout";

import { toPdfY } from "./coords.js";
import {
  exportToPdf,
  PDF_DOCUMENT_ID,
  PDF_EXPORT_TIMESTAMP_MS,
  type PdfExportOptions,
} from "./render.js";

/** Options for {@link exportBookletPdf}: every {@link exportToPdf} option plus sheet layout. */
export interface BookletExportOptions extends PdfExportOptions {
  /**
   * Outer margin on each sheet edge, in points. Defaults to {@link BOOKLET_DEFAULT_MARGIN_PT}.
   * Must be finite and non-negative.
   */
  readonly marginPt?: number;
  /**
   * Space between the two page halves, in points (the fold/spine strip). Defaults to
   * {@link BOOKLET_DEFAULT_GUTTER_PT}. Must be finite and non-negative.
   */
  readonly gutterPt?: number;
}

/** Default outer sheet margin: 0 pt, so each half is exactly half the sheet. */
export const BOOKLET_DEFAULT_MARGIN_PT = 0;

/** Default gutter between halves: 0 pt. */
export const BOOKLET_DEFAULT_GUTTER_PT = 0;

/**
 * Imposes `pageCount` logical pages as saddle-stitch sheet sides, in print order.
 *
 * Each returned tuple is `[leftPage, rightPage]` for one sheet side, with 1-based logical page
 * numbers. `pageCount` is padded up to the next multiple of 4; padded positions are `0` and mean
 * "blank" (a sheet half with no page, never a repeat of real content).
 *
 * For 8 pages (2 sheets, printed duplex): `[[8, 1], [2, 7], [6, 3], [4, 5]]` — the outer sheet
 * carries 8/1 on the front and 2/7 on the back, the inner sheet 6/3 then 4/5.
 */
export function imposeBooklet(pageCount: number): [number, number][] {
  if (!Number.isInteger(pageCount) || pageCount < 0) {
    throw new RangeError(
      `imposeBooklet needs a non-negative integer page count (got ${pageCount})`,
    );
  }

  const padded = Math.ceil(pageCount / 4) * 4;
  const sides: [number, number][] = [];
  for (let side = 0; side < padded / 2; side += 1) {
    // Front sides (even index) run high-low: the last page pairs with the first. Back sides
    // (odd index) run low-high, so the pair printed on the reverse lands next to its fold.
    const left = side % 2 === 0 ? padded - side : side + 1;
    const right = side % 2 === 0 ? side + 1 : padded - side;
    sides.push([blankIfPadded(left, pageCount), blankIfPadded(right, pageCount)]);
  }
  return sides;
}

/** Maps a padded page number past the real page count to the blank marker `0`. */
function blankIfPadded(pageNumber: number, pageCount: number): number {
  return pageNumber > pageCount ? 0 : pageNumber;
}

/**
 * Exports `doc` as a saddle-stitched booklet: 2-up landscape sheets (dimensions swapped from the
 * document page), each half holding one logical page as an embedded page XObject.
 *
 * Padded halves are left empty. The sheet count is `ceil(pageCount / 4) * 2`. See the module
 * comment for the exact geometry and the margin/gutter options.
 */
export async function exportBookletPdf(
  doc: Document,
  layoutResult: LayoutResult,
  options: BookletExportOptions = {},
): Promise<Uint8Array> {
  const marginPt = options.marginPt ?? BOOKLET_DEFAULT_MARGIN_PT;
  const gutterPt = options.gutterPt ?? BOOKLET_DEFAULT_GUTTER_PT;
  assertNonNegative("marginPt", marginPt);
  assertNonNegative("gutterPt", gutterPt);

  // The intermediate PDF is a normal 1-up export; imposing it keeps a single renderer. Tagging is
  // off because `copyPages` drops the structure tree and would leave each copied page's
  // `/StructParents` pointing at a `/ParentTree` the booklet file does not have.
  const source = await PDFDocument.load(
    await exportToPdf(doc, layoutResult, { ...options, tagged: false }),
    {
      updateMetadata: false,
    },
  );
  const sourcePages = source.getPages();
  if (sourcePages.length !== doc.pages.length) {
    throw new Error(
      `Booklet source has ${sourcePages.length} page(s) but the document has ${doc.pages.length}`,
    );
  }

  // Sheet, half and scale geometry come from the embedded page's actual MediaBox, not the
  // document's trim size. With bleed on the exported page is larger than `pageSetup`, so using
  // the trim size here would scale it into a half narrower than the page and overflow the gutter.
  const firstPage = sourcePages[0];
  const pageWidthPt = firstPage?.getSize().width ?? doc.pageSetup.widthPt;
  const pageHeightPt = firstPage?.getSize().height ?? doc.pageSetup.heightPt;
  const sheetWidthPt = pageHeightPt;
  const sheetHeightPt = pageWidthPt;

  const halfWidthPt = (sheetWidthPt - 2 * marginPt - gutterPt) / 2;
  const halfHeightPt = sheetHeightPt - 2 * marginPt;
  if (!(halfWidthPt > 0) || !(halfHeightPt > 0)) {
    throw new RangeError(
      `Booklet sheet ${sheetWidthPt} x ${sheetHeightPt} pt has no room for two halves ` +
        `(marginPt=${marginPt}, gutterPt=${gutterPt})`,
    );
  }
  const scale = Math.min(halfWidthPt / pageWidthPt, halfHeightPt / pageHeightPt);
  const scaledWidthPt = pageWidthPt * scale;
  const scaledHeightPt = pageHeightPt * scale;

  const booklet = await PDFDocument.create();
  stampMetadata(booklet, doc, options);

  for (const pair of imposeBooklet(doc.pages.length)) {
    const sheet = booklet.addPage([sheetWidthPt, sheetHeightPt]);
    for (const [side, pageNumber] of pair.entries()) {
      if (pageNumber === 0) continue;
      const sourcePage = sourcePages[pageNumber - 1];
      if (sourcePage === undefined) {
        throw new Error(`Booklet page ${pageNumber} is outside the exported document`);
      }
      const embedded = await booklet.embedPage(sourcePage);
      const slotLeftPt = marginPt + side * (halfWidthPt + gutterPt);
      const x = slotLeftPt + (halfWidthPt - scaledWidthPt) / 2;
      // Compute the page's bottom edge in top-left page space, then cross the single flip.
      const top = marginPt + (halfHeightPt - scaledHeightPt) / 2;
      const y = toPdfY(sheetHeightPt, top + scaledHeightPt);
      sheet.drawPage(embedded, { x, y, xScale: scale, yScale: scale });
    }
  }

  return booklet.save();
}

function assertNonNegative(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`BookletExportOptions.${name} must be a finite, non-negative number`);
  }
}

/** Mirrors `render.ts`'s deterministic metadata so both exporters share one fixed identity. */
function stampMetadata(pdfDoc: PDFDocument, doc: Document, options: BookletExportOptions): void {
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
