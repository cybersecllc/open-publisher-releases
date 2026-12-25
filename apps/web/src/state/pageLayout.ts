/**
 * Page placement on the pasteboard — pure geometry, in points, no React and no store.
 *
 * A document is either a single column of pages (the default) or, with `pageSetup.facingPages`,
 * spreads: page 1 stands alone on the right of its row, then 2–3 face each other, then 4–5, and so
 * on. Pages in a spread share a row (same `topPt`) and sit in a left/right column, which is also
 * what decides whether `margins.inside` is the left or the right margin of that page.
 *
 * Everything here is derived from the document, so the pasteboard, the rulers and the page
 * thumbnails cannot disagree about where a page is.
 */

import type { Document } from "@opub/core";

/** Gap between stacked pages and between the two pages of a spread, in points. */
export const PAGE_GAP_PT = 24;

export type PageColumn = "single" | "left" | "right";

export interface PagePosition {
  readonly index: number;
  /** Left edge in document coordinates, in points. */
  readonly leftPt: number;
  /** Top edge in document coordinates, in points. */
  readonly topPt: number;
  /** Zero-based row on the pasteboard. */
  readonly row: number;
  readonly column: PageColumn;
}

/** Number of pasteboard rows for `pageCount` pages in the current spread mode. */
export function pageRowCount(document: Document, pageCount = document.pages.length): number {
  if (pageCount <= 0) return 0;
  if (!document.pageSetup.facingPages) return pageCount;
  // Page 1 alone, then one row per two pages: ceil((pageCount - 1) / 2) rows.
  return 1 + Math.ceil((pageCount - 1) / 2);
}

/** Where page `index` sits on the pasteboard, in document points. */
export function pagePosition(document: Document, index: number): PagePosition {
  const { widthPt, heightPt, facingPages } = document.pageSetup;
  if (!facingPages) {
    return {
      index,
      leftPt: 0,
      topPt: index * (heightPt + PAGE_GAP_PT),
      row: index,
      column: "single",
    };
  }
  if (index === 0) {
    return { index, leftPt: widthPt + PAGE_GAP_PT, topPt: 0, row: 0, column: "right" };
  }
  const row = Math.ceil(index / 2);
  const verso = index % 2 === 1;
  return {
    index,
    leftPt: verso ? 0 : widthPt + PAGE_GAP_PT,
    topPt: row * (heightPt + PAGE_GAP_PT),
    row,
    column: verso ? "left" : "right",
  };
}

/** Size of the whole page stack in document points (one page wide, or one spread wide). */
export function stackSizePt(document: Document): { widthPt: number; heightPt: number } {
  const { widthPt, heightPt, facingPages } = document.pageSetup;
  const rows = pageRowCount(document);
  const columns = facingPages ? 2 : 1;
  return {
    widthPt: columns * widthPt + (columns - 1) * PAGE_GAP_PT,
    heightPt: rows === 0 ? heightPt : rows * heightPt + (rows - 1) * PAGE_GAP_PT,
  };
}

/**
 * The left/right margin lines of a page, as distances from its left edge.
 *
 * With facing pages the `inside` margin is the one at the spine: on a recto (odd 1-based page
 * number, even zero-based index) that is the left side, on a verso it is the right side.
 */
export function pageSides(document: Document, index: number): { left: number; right: number } {
  const { margins, facingPages } = document.pageSetup;
  const verso = facingPages && Math.abs(index % 2) === 1;
  return verso
    ? { left: margins.outside, right: margins.inside }
    : { left: margins.inside, right: margins.outside };
}
