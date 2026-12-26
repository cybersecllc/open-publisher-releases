/**
 * Flip Horizontal / Flip Vertical (issue #483): the one definition of what a flipped object means.
 *
 * A flip mirrors an object about the centre of its own frame, in the object's *unrotated* local
 * space, with `rotationDeg` applied afterwards. Two consequences the schema and both renderers
 * rely on:
 *
 *   - the frame's bounding rectangle maps onto itself, so `x`/`y`/`width`/`height` never change
 *     and a flipped object hit-tests, resizes and snaps exactly where it did before;
 *   - a flip composes with rotation instead of replacing it — flipping a rotated arrow mirrors its
 *     own shaft and head, it does not spin it.
 *
 * `placeObjectPoint` is the only place that order is implemented. The SVG canvas
 * (`apps/web/src/canvas/model.ts`) and the PDF exporter (`packages/pdf/src/objects.ts`) both call
 * it for the point-based shapes (line/arrow/polygon/star) instead of rotating on their own, which
 * is what keeps flipped ink identical in the editor and the export.
 *
 * Coordinates are page points, top-left origin, +y down — the same space as `ShapeObject.x/y`.
 */
import type { GradientAxis, GradientBox } from "./gradient.js";

/** The axes to mirror; an absent (or `false`) flag means "do not mirror this axis". */
export interface FlipFlags {
  readonly flipX?: boolean;
  readonly flipY?: boolean;
}

/** A frame in page points, top-left origin, +y down. */
export interface FlipBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A point in page points. */
export interface FlipPoint {
  readonly x: number;
  readonly y: number;
}

/** `true` when either axis is flipped — the flag a renderer checks to add a mirror transform. */
export function isFlipped(flags: FlipFlags | undefined): boolean {
  return flags !== undefined && (flags.flipX === true || flags.flipY === true);
}

/**
 * The factors of a frame-centred `scale(sx, sy)` for the axes `flip` names.
 *
 * This is the one number pair the box-symmetric painters (rect/ellipse) and the image frames need:
 * a mirror about the frame's own centre is `translate(c) scale(sx, sy) translate(-c)`, so the frame
 * box maps onto itself and only the interior content (a gradient's axis, a raster's pixels) moves.
 */
export function flipScale(flags: FlipFlags | undefined): {
  readonly sx: number;
  readonly sy: number;
} {
  return {
    sx: flags?.flipX === true ? -1 : 1,
    sy: flags?.flipY === true ? -1 : 1,
  };
}

/**
 * A shadow's page-space offset mirrored with the object that casts it.
 *
 * The shadow is painted in page coordinates beside a silhouette that has already been mirrored, so
 * the offset has to cross the frame centre too — otherwise flipping an object would leave its
 * shadow pointing at the spot the unflipped object used to occupy.
 */
export function flipShadowOffset(
  offsetXPt: number,
  offsetYPt: number,
  flags: FlipFlags | undefined,
): { readonly x: number; readonly y: number } {
  return {
    x: flags?.flipX === true ? -offsetXPt : offsetXPt,
    y: flags?.flipY === true ? -offsetYPt : offsetYPt,
  };
}

/**
 * Mirrors `point` about the centre of `box` for the axes `flip` names. A flip about the frame's own
 * centre leaves the frame box unchanged; only interior geometry moves.
 */
export function flipPointAboutCentre(
  box: FlipBox,
  point: FlipPoint,
  flipX: boolean | undefined,
  flipY: boolean | undefined,
): FlipPoint {
  const centreX = box.x + box.width / 2;
  const centreY = box.y + box.height / 2;
  return {
    x: flipX === true ? 2 * centreX - point.x : point.x,
    y: flipY === true ? 2 * centreY - point.y : point.y,
  };
}

/**
 * Places one point of an object's local geometry on the page: mirror it about the frame centre
 * first (for the axes the object flips), then rotate it `rotationDeg` clockwise about that centre.
 *
 * With no flip this is exactly the rotation both renderers already applied, so an unflipped
 * object's output is byte-identical to before.
 */
export function placeObjectPoint(
  box: FlipBox,
  point: FlipPoint,
  rotationDeg: number,
  flip?: FlipFlags,
): FlipPoint {
  const mirrored = flipPointAboutCentre(box, point, flip?.flipX, flip?.flipY);
  if (rotationDeg === 0) return mirrored;
  const centreX = box.x + box.width / 2;
  const centreY = box.y + box.height / 2;
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = mirrored.x - centreX;
  const dy = mirrored.y - centreY;
  return {
    x: centreX + dx * cos - dy * sin,
    y: centreY + dx * sin + dy * cos,
  };
}

/**
 * Mirrors a linear gradient's axis about the centre of its box, so the fill runs the same way the
 * flipped shape does. Applied before {@link rotateGradientAxis} — the same order as
 * {@link placeObjectPoint} — by every painter that bakes rotation instead of using a transform.
 */
export function flipGradientAxis(
  axis: GradientAxis,
  box: GradientBox,
  flipX: boolean | undefined,
  flipY: boolean | undefined,
): GradientAxis {
  if (flipX !== true && flipY !== true) return axis;
  const start = flipPointAboutCentre(box, { x: axis.x1, y: axis.y1 }, flipX, flipY);
  const end = flipPointAboutCentre(box, { x: axis.x2, y: axis.y2 }, flipX, flipY);
  return { x1: start.x, y1: start.y, x2: end.x, y2: end.y };
}
