/**
 * Keyboard control of ruler guides (#40, audit item A9).
 *
 * Rulers and guides were pointer-only: a guide could only be pulled out of a ruler, nudged and
 * deleted with a drag. This module holds the decisions that replace those gestures — *which guide
 * moves where*, *what removes it*, *where a keyboard-created guide lands* — as pure functions over
 * the values the store already keeps, so the `Ruler` and `Pasteboard` components and their tests
 * read the same rule. Nothing here measures text or geometry: a guide is one number along its axis
 * (`positionPt`, points from the active page's top-left corner), exactly as the document stores it.
 *
 * The movements are exact steps, not snaps. A guide is an alignment *target*, so nudging it by a
 * point has to put it where the user asked; the snapping machinery in `selection/snapping.ts` and
 * `@opub/layout` is what objects do *against* a guide, and re-deriving any of it here would be a
 * second pairing rule. A guide created from the keyboard lands on the page centre — a stated,
 * checkable position rather than wherever the last pointer gesture left off.
 */
import type { Guide } from "@opub/core";

/** How far `Arrow` moves a guide, in points (one point is one document point; 1 in = 72 pt). */
export const GUIDE_NUDGE_PT = 1;

/** How far `Shift+Arrow` moves a guide, in points. */
export const GUIDE_NUDGE_LARGE_PT = 10;

/** The intent a key press on a focused guide has, before the store turns it into a command. */
export type GuideKeyboardIntent =
  | {
      readonly kind: "move";
      readonly guideId: string;
      readonly positionPt: number;
    }
  | { readonly kind: "remove"; readonly guideId: string };

/** The values a guide key press needs: the guide itself, its page and that page's extent. */
export interface GuideKeyContext {
  readonly axis: Guide["axis"];
  readonly guideId: string;
  /** The guide's current position in points from the page's top-left corner. */
  readonly positionPt: number;
  /** The page's extent along `axis`, in points — the clamp a move may not pass. */
  readonly pageLengthPt: number;
}

/**
 * The `Arrow` direction a guide moves in, or `null` when the key does not move *this* axis.
 *
 * A vertical guide (`axis: "x"`, a line running down the page) moves left and right; a horizontal
 * guide moves up and down. The cross-axis arrows are not consumed, so they stay available to the
 * browser (and to whatever the user might have bound them to) instead of being swallowed.
 */
function arrowStep(axis: Guide["axis"], key: string): number | null {
  if (axis === "x") {
    if (key === "ArrowLeft") return -1;
    if (key === "ArrowRight") return 1;
    return null;
  }
  if (key === "ArrowUp") return -1;
  if (key === "ArrowDown") return 1;
  return null;
}

/** The keyboard key shape the builder reads; a subset of `KeyboardEvent`, so no DOM is needed. */
export interface GuideKeyPress {
  readonly key: string;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
}

/**
 * The guide action one key press asks for, or `null` when the press is not the guide's.
 *
 * `Arrow` moves by {@link GUIDE_NUDGE_PT}, `Shift+Arrow` by {@link GUIDE_NUDGE_LARGE_PT}, and
 * `Delete`/`Backspace` removes the guide. A press carrying `Ctrl`, `Meta` or `Alt` is left alone:
 * those are the platform's chords (`Mod+Z` and friends), never a guide nudge.
 *
 * The moved position is clamped to the page, which is the same range `addGuide` accepts, so a
 * guide can never be stepped onto the pasteboard and then "deleted by dragging off the page" by
 * accident — a keyboard user has `Delete` for that.
 */
export function guideKeyboardIntent(
  press: GuideKeyPress,
  context: GuideKeyContext,
): GuideKeyboardIntent | null {
  if (press.ctrlKey === true || press.metaKey === true || press.altKey === true) return null;

  if (press.key === "Delete" || press.key === "Backspace") {
    return { kind: "remove", guideId: context.guideId };
  }

  const step = arrowStep(context.axis, press.key);
  if (step === null) return null;
  const distance = press.shiftKey === true ? GUIDE_NUDGE_LARGE_PT : GUIDE_NUDGE_PT;
  return {
    kind: "move",
    guideId: context.guideId,
    positionPt: clampGuidePosition(context.positionPt + step * distance, context.pageLengthPt),
  };
}

/** Keeps a guide position inside `[0, pageLengthPt]`; the one clamp both create and move use. */
export function clampGuidePosition(positionPt: number, pageLengthPt: number): number {
  if (!Number.isFinite(positionPt)) return 0;
  const limit = Number.isFinite(pageLengthPt) && pageLengthPt > 0 ? pageLengthPt : 0;
  return Math.min(limit, Math.max(0, positionPt));
}

/**
 * Where a guide created from the ruler's keyboard control lands: the page centre along that axis.
 *
 * Stated rather than derived from the pointer, so the same press always produces the same guide and
 * a keyboard user can predict it before pressing. The guide is then moved with the arrow keys.
 */
export function guideCreatePosition(pageLengthPt: number): number {
  return clampGuidePosition(pageLengthPt / 2, pageLengthPt);
}

/** The guide's name for assistive tech: orientation plus the position it is parked at. */
export function guideLabel(guide: {
  readonly axis: Guide["axis"];
  readonly positionPt: number;
}): string {
  const orientation = guide.axis === "x" ? "Vertical" : "Horizontal";
  return `${orientation} guide at ${Math.round(guide.positionPt * 100) / 100} pt`;
}
