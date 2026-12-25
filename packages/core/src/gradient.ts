/**
 * Geometry for a linear gradient fill (#266).
 *
 * One helper decides where a `gradientFill.angleDeg` gradient starts and ends, so the SVG canvas and
 * the PDF exporter cannot disagree on the axis the way two independent implementations would. The
 * coordinates are page points, top-left origin, +y down (LAYOUT_CONTRACT §2) — the same space as
 * `ShapeObject.x/y` — and `angleDeg` is the CSS convention: `0` points along +x (left → right) and
 * `90` along +y (top → bottom), increasing clockwise on the page.
 *
 * The gradient line is the box's centre ± the box's extent along that direction, so the two stops
 * land exactly on the box's edge for any angle and the whole fill area is covered.
 */
import type { GradientFill } from "./schema.js";

/** A box in page points, top-left origin. */
export interface GradientBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The two endpoints of a linear gradient's axis, in page points. */
export interface GradientAxis {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

function radians(angleDeg: number): number {
  return (angleDeg * Math.PI) / 180;
}

/** `true` when a gradient is present enough to paint (absent and `null` both mean "no gradient"). */
export function hasGradientFill(
  gradient: GradientFill | null | undefined,
): gradient is GradientFill {
  return gradient !== null && gradient !== undefined;
}

/**
 * Start and end of a linear gradient that spans `box` at `angleDeg`.
 *
 * The projection of the box's half-extents onto the unit direction is
 * `|w/2·cos| + |h/2·sin|`, so the endpoints are the centre moved out by exactly that much — for
 * `0°/90°` that is the box's full width/height, and for an arbitrary angle it is the diagonal
 * extent, never a shorter line that would leave the far corners flat.
 */
export function linearGradientAxis(box: GradientBox, angleDeg: number): GradientAxis {
  const angle = radians(angleDeg);
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  const halfWidth = box.width / 2;
  const halfHeight = box.height / 2;
  const extent = Math.abs(halfWidth * dx) + Math.abs(halfHeight * dy);
  const centreX = box.x + halfWidth;
  const centreY = box.y + halfHeight;
  return {
    x1: centreX - extent * dx,
    y1: centreY - extent * dy,
    x2: centreX + extent * dx,
    y2: centreY + extent * dy,
  };
}

/**
 * Rotates an axis clockwise about `centre` — the page's `rotationDeg` convention.
 *
 * SVG needs this only when a painter cannot rely on a group transform; the PDF exporter applies it
 * so a rotated shape's gradient rotates with the shape instead of staying axis-aligned to the page.
 */
export function rotateGradientAxis(
  axis: GradientAxis,
  centre: { readonly x: number; readonly y: number },
  rotationDeg: number,
): GradientAxis {
  if (rotationDeg === 0) return axis;
  const angle = radians(rotationDeg);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const rotate = (x: number, y: number): { readonly x: number; readonly y: number } => {
    const dx = x - centre.x;
    const dy = y - centre.y;
    return { x: centre.x + dx * cos - dy * sin, y: centre.y + dx * sin + dy * cos };
  };
  const start = rotate(axis.x1, axis.y1);
  const end = rotate(axis.x2, axis.y2);
  return { x1: start.x, y1: start.y, x2: end.x, y2: end.y };
}
