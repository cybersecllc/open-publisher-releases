/**
 * Pure selection geometry for the editor (#25) — no DOM, no React, no store.
 *
 * Everything is expressed in points in page space (+y down), matching `@opub/core`. The helpers
 * here answer the four questions a drag asks:
 *
 *   - which way does this resize handle pull? (`handleSigns`)
 *   - what box does the pointer delta produce, with the opposite edge anchored, aspect locked and
 *     a minimum size? (`resizeBox`) — rotation-aware: the anchor corner is held in *world* space,
 *     so resizing a rotated frame does not drift.
 *   - how much did the pointer rotate around a centre? (`rotateFromPointer`)
 *   - which objects does a marquee touch? (`rectFromPoints`, `boxesIntersect`)
 *
 * Keeping this module pure is deliberate: the maths is the part that can be wrong in ways the UI
 * hides, so it is unit-tested directly (`tests/unit/selection-geometry.test.ts`).
 */

/** A point in page space, points. */
export interface Point {
  x: number;
  y: number;
}

/** An axis-aligned box in page space, points. `x`/`y` are the top-left corner. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The eight resize handles, named by the edge/corner they sit on. */
export type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

/** Clockwise from `nw`, the order the handles are rendered in. */
export const RESIZE_HANDLES: readonly ResizeHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

/**
 * Which axes a handle moves, as a sign: `-1` the low edge (left/top), `1` the high edge
 * (right/bottom), `0` this handle does not move that axis.
 */
export function handleSigns(handle: ResizeHandle): { sx: -1 | 0 | 1; sy: -1 | 0 | 1 } {
  const sx = handle.includes("w") ? -1 : handle.includes("e") ? 1 : 0;
  const sy = handle.includes("n") ? -1 : handle.includes("s") ? 1 : 0;
  return { sx, sy };
}

/** Normalises degrees into `[0, 360)`. */
export function normalizeDeg(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const wrapped = deg % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

/** Rotates a vector by `deg` clockwise (screen coordinates, +y down). */
export function rotateVector(vector: Point, deg: number): Point {
  if (deg === 0) return { x: vector.x, y: vector.y };
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: vector.x * cos - vector.y * sin,
    y: vector.x * sin + vector.y * cos,
  };
}

/** Rotates `point` clockwise by `deg` about `centre`. */
export function rotatePoint(point: Point, centre: Point, deg: number): Point {
  const rotated = rotateVector({ x: point.x - centre.x, y: point.y - centre.y }, deg);
  return { x: centre.x + rotated.x, y: centre.y + rotated.y };
}

/** The centre of a box. */
export function boxCentre(box: Box): Point {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** The four corners of a box, rotated about its centre. */
export function rotatedCorners(box: Box, rotationDeg = 0): [Point, Point, Point, Point] {
  const centre = boxCentre(box);
  const corners: Point[] = [
    { x: box.x, y: box.y },
    { x: box.x + box.width, y: box.y },
    { x: box.x + box.width, y: box.y + box.height },
    { x: box.x, y: box.y + box.height },
  ];
  const rotated = corners.map((corner) => rotatePoint(corner, centre, rotationDeg));
  return [rotated[0]!, rotated[1]!, rotated[2]!, rotated[3]!];
}

/** Axis-aligned bounds of a (possibly rotated) box — what a marquee and the union frame use. */
export function rotatedBounds(box: Box, rotationDeg = 0): Box {
  if (rotationDeg === 0) return { ...box };
  const corners = rotatedCorners(box, rotationDeg);
  const xs = corners.map((corner) => corner.x);
  const ys = corners.map((corner) => corner.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

/** Smallest box containing all of `boxes`, or `null` for an empty list. */
export function unionBoxes(boxes: readonly Box[]): Box | null {
  if (boxes.length === 0) return null;
  const minX = Math.min(...boxes.map((box) => box.x));
  const minY = Math.min(...boxes.map((box) => box.y));
  const maxX = Math.max(...boxes.map((box) => box.x + box.width));
  const maxY = Math.max(...boxes.map((box) => box.y + box.height));
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Where a handle sits inside a box, before rotation. */
export function handlePoint(box: Box, handle: ResizeHandle): Point {
  const { sx, sy } = handleSigns(handle);
  return {
    x: box.x + (sx === -1 ? 0 : sx === 1 ? box.width : box.width / 2),
    y: box.y + (sy === -1 ? 0 : sy === 1 ? box.height : box.height / 2),
  };
}

/** Where a handle sits in page space, after rotating the box about its centre. */
export function handleWorldPoint(box: Box, handle: ResizeHandle, rotationDeg = 0): Point {
  return rotatePoint(handlePoint(box, handle), boxCentre(box), rotationDeg);
}

export interface ResizeOptions {
  /** Clockwise rotation of the box, degrees about its centre. Defaults to 0. */
  rotationDeg?: number;
  /** Keep the box's original aspect ratio (Shift). Defaults to false. */
  aspectLock?: boolean;
  /** Smallest width/height allowed, in points. Defaults to 0. */
  minSize?: number;
}

/**
 * Resizes `box` by dragging `handle` with delta `delta`, expressed in the box's **local**
 * (unrotated) frame: a drag along the box's own +x/+y grows width/height. Callers that only have
 * a world-space pointer delta rotate it by `-rotationDeg` first (see `resizeCommand`); doing the
 * mapping at the interaction edge keeps this function's axes unambiguous.
 *
 * The edge opposite the handle is anchored in *world* space: for a rotated box the anchor corner is
 * rotated into world space first and held there, so the frame does not drift while it resizes.
 * Dragging a handle past the anchor clamps to `minSize` instead of flipping the box. With
 * `aspectLock` the larger relative change wins and the other axis follows the original ratio; an
 * edge handle keeps the fixed edge and scales the other axis from the ratio.
 */
export function resizeBox(
  box: Box,
  handle: ResizeHandle,
  delta: Point,
  options: ResizeOptions = {},
): Box {
  const { rotationDeg = 0, aspectLock = false, minSize = 0 } = options;
  const { sx, sy } = handleSigns(handle);

  let width = sx === 0 ? box.width : box.width + sx * delta.x;
  let height = sy === 0 ? box.height : box.height + sy * delta.y;

  const hasAspect = box.width > 0 && box.height > 0;
  const aspect = hasAspect ? box.width / box.height : 1;

  if (aspectLock && hasAspect) {
    if (sx !== 0 && sy !== 0) {
      const relativeWidth = Math.abs(width - box.width) / box.width;
      const relativeHeight = Math.abs(height - box.height) / box.height;
      if (relativeWidth >= relativeHeight) height = width / aspect;
      else width = height * aspect;
    } else if (sx !== 0) {
      height = width / aspect;
    } else {
      width = height * aspect;
    }
  }

  if (aspectLock && hasAspect) {
    // Enforce the minimum *through* the ratio, so a clamp never breaks the lock.
    if (width < minSize) {
      width = minSize;
      height = width / aspect;
    }
    if (height < minSize) {
      height = minSize;
      width = height * aspect;
    }
  } else {
    width = Math.max(minSize, width);
    height = Math.max(minSize, height);
  }

  const centre = boxCentre(box);
  const anchor = rotatePoint(
    {
      x: box.x + (sx === -1 ? box.width : 0),
      y: box.y + (sy === -1 ? box.height : 0),
    },
    centre,
    rotationDeg,
  );
  // The new centre sits half a box away from the anchored corner, along the (rotated) axes.
  const offset = rotateVector(
    { x: (sx === 0 ? 1 : sx) * (width / 2), y: (sy === 0 ? 1 : sy) * (height / 2) },
    rotationDeg,
  );
  const nextCentre = { x: anchor.x + offset.x, y: anchor.y + offset.y };
  return {
    x: nextCentre.x - width / 2,
    y: nextCentre.y - height / 2,
    width,
    height,
  };
}

/** Angle of `point` around `centre`, degrees, measured from +x clockwise (+y down). */
export function angleDeg(centre: Point, point: Point): number {
  return (Math.atan2(point.y - centre.y, point.x - centre.x) * 180) / Math.PI;
}

/**
 * Wraps degrees into `(-180, 180]`, choosing the short way round. Unlike a single `% 360`, this
 * stays correct for sweeps larger than one and a half turns (a fast drag that circles the centre).
 */
export function wrapDeg(deg: number): number {
  const wrapped = deg - 360 * Math.round(deg / 360);
  return wrapped === -180 ? 180 : wrapped;
}

export interface RotateOptions {
  /** Snap the resulting rotation to this step, in degrees (Shift uses 15). */
  snapDeg?: number;
}

/**
 * The rotation a drag from `startPointer` to `currentPointer` around `centre` produces, given the
 * object's rotation when the drag began. The delta is wrapped into `(-180, 180]` so crossing the
 * ±180° seam does not spin the object a full turn.
 */
export function rotateFromPointer(
  centre: Point,
  startPointer: Point,
  currentPointer: Point,
  startRotationDeg: number,
  options: RotateOptions = {},
): number {
  const raw = angleDeg(centre, currentPointer) - angleDeg(centre, startPointer);
  const wrapped = wrapDeg(raw);
  let next = startRotationDeg + wrapped;
  if (options.snapDeg !== undefined && options.snapDeg > 0) {
    next = Math.round(next / options.snapDeg) * options.snapDeg;
  }
  return normalizeDeg(next);
}

/** Arrow-key nudge step in points: 1 pt, or 10 pt with Shift. */
export function nudgeStep(shiftKey: boolean): number {
  return shiftKey ? 10 : 1;
}

export type NudgeKey = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown";

/** Delta in points for an arrow key, or `null` for any other key. */
export function nudgeDelta(key: string, shiftKey: boolean): Point | null {
  const step = nudgeStep(shiftKey);
  switch (key) {
    case "ArrowLeft":
      return { x: -step, y: 0 };
    case "ArrowRight":
      return { x: step, y: 0 };
    case "ArrowUp":
      return { x: 0, y: -step };
    case "ArrowDown":
      return { x: 0, y: step };
    default:
      return null;
  }
}

/** A box from two opposite corners of a marquee, in any order. */
export function rectFromPoints(a: Point, b: Point): Box {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

/** True when two boxes overlap (touching edges count). */
export function boxesIntersect(a: Box, b: Box): boolean {
  return (
    a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height
  );
}

/** True when `point` is inside an unrotated box (edges inclusive). */
export function pointInBox(box: Box, point: Point): boolean {
  return (
    point.x >= box.x &&
    point.x <= box.x + box.width &&
    point.y >= box.y &&
    point.y <= box.y + box.height
  );
}

/** True when `point` is inside a box rotated by `rotationDeg` about its centre. */
export function pointInRotatedBox(box: Box, rotationDeg: number, point: Point): boolean {
  if (rotationDeg === 0) return pointInBox(box, point);
  const local = rotatePoint(point, boxCentre(box), -rotationDeg);
  return pointInBox(box, local);
}
