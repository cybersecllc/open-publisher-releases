/**
 * The one and only coordinate flip in `@opub/pdf`.
 *
 * The document model and the layout engine use a top-left origin with `+y` growing downward. PDF
 * user space uses a bottom-left origin with `+y` growing upward. Every y coordinate that enters
 * PDF user space passes through this function, and nothing else in the package negates or
 * otherwise rewrites a y value. Keeping the flip in a single, tested place is what makes "points
 * are canonical" reviewable: grep for `toPdfY` and you have seen every conversion.
 */

/** Converts a y-down page coordinate (top-left origin) to PDF's y-up user space. */
export function toPdfY(pageHeightPt: number, yPt: number): number {
  if (!Number.isFinite(pageHeightPt) || !Number.isFinite(yPt)) {
    throw new RangeError(
      `toPdfY requires finite coordinates (pageHeightPt=${pageHeightPt}, yPt=${yPt})`,
    );
  }
  return pageHeightPt - yPt;
}
