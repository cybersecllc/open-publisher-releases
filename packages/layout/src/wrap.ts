/**
 * Text-wrap exclusion geometry.
 *
 * Two pure questions, answered here so `layoutDocument` only has to consume numbers:
 *
 *   1. **Which page areas does an object reserve?** {@link exclusionRects} turns every visible
 *      object that declares `wrap.mode !== "none"` into an axis-aligned rectangle in page points,
 *      expanded by `wrap.marginPt`.
 *   2. **What horizontal span is available on one baseline?** {@link lineSegments} subtracts the
 *      exclusions from the text frame's content box for a single vertical slice.
 *
 * Coordinate system: points, page coordinates, origin at the page's top-left, y growing downwards —
 * the same space `PageObject.x`/`PageObject.y` and `@opub/layout`'s `Rect` live in. A `Rect` is
 * inclusive of its edges, so `x + width` is the right edge.
 *
 * ## Decisions this module makes
 *
 *   - **Rotation.** A rotated object excludes the axis-aligned bounding box of its rotated corners,
 *     centred on the object's centre (operator-approved rule). A 100 × 20 rect at 90° therefore
 *     reserves 20 × 100, not 100 × 20. `snap.ts` deliberately ignores rotation; wrap cannot,
 *     because a rotated image that overlapped text would be visibly wrong.
 *   - **Groups.** A group is one obstacle with its own rectangle; children are not expanded, because
 *     their coordinates are relative to the group and their own rotations compose. v1 documents
 *     that limitation rather than guessing the composed transform.
 *   - **Text frames** are only obstacles when they declare a wrap mode themselves (the default
 *     `none` makes them transparent to other text), which falls out of the `mode !== "none"` filter.
 *   - **Invisible** objects (`visible: false`) never wrap. `opacity` is a paint property, not a
 *     layout one, so a fully transparent object still reserves space, like a white box would.
 *   - **`top-and-bottom`** only looks at the vertical axis: a slice that touches the exclusion at
 *     all gets no line, because there is nowhere beside the box to place text. `bounding-box`
 *     subtracts the exclusion horizontally only for slices it vertically overlaps.
 */

import type { PageObject, PageSetup, Wrap } from "@opub/core";

import type { Rect } from "./snap.js";

/** The three wrap modes the document model allows. */
export type WrapMode = Wrap["mode"];

/** One available horizontal span on a baseline, in page points. */
export interface LineSegment {
  /** Absolute page x of the segment's left edge, inclusive. */
  readonly xStart: number;
  /** Absolute page x of the segment's right edge, exclusive. */
  readonly xEnd: number;
}

/** An exclusion rectangle together with the mode that produced it. */
export interface Exclusion {
  readonly rect: Rect;
  readonly mode: WrapMode;
}

/** Sub-point tolerance, matching the rest of the engine. */
const EPSILON = 1e-6;

/** Rounds to 6 decimals so the same document produces the same geometry on every host. */
function stableRound(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * The axis-aligned rectangle an object occupies, after rotation about its centre.
 *
 * Rotation 0 is returned exactly (no transcendental noise); every other angle uses
 * `|w·cosθ| + |h·sinθ|` by `|w·sinθ| + |h·cosθ|`.
 */
function objectBounds(object: PageObject): Rect {
  if (object.rotationDeg === 0) {
    return { x: object.x, y: object.y, width: object.width, height: object.height };
  }

  const radians = (object.rotationDeg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(radians));
  const sin = Math.abs(Math.sin(radians));
  const width = object.width * cos + object.height * sin;
  const height = object.width * sin + object.height * cos;
  const centreX = object.x + object.width / 2;
  const centreY = object.y + object.height / 2;

  return {
    x: stableRound(centreX - width / 2),
    y: stableRound(centreY - height / 2),
    width: stableRound(width),
    height: stableRound(height),
  };
}

/** The expanded exclusion rect for one object, or `null` when it does not wrap. */
function exclusionFor(object: PageObject): Exclusion | null {
  if (!object.visible || object.wrap.mode === "none") return null;

  const bounds = objectBounds(object);
  const margin = object.wrap.marginPt;

  return {
    rect: {
      x: stableRound(bounds.x - margin),
      y: stableRound(bounds.y - margin),
      width: stableRound(bounds.width + margin * 2),
      height: stableRound(bounds.height + margin * 2),
    },
    mode: object.wrap.mode,
  };
}

/**
 * Every visible object that wraps, as an exclusion rect in page coordinates.
 *
 * The rectangle is the object's (rotated) bounds expanded by `wrap.marginPt` on all four sides.
 * `pageSetup` is part of the public contract so callers never have to special-case facing pages or
 * page size; nothing in v1 depends on it, and it is not read.
 */
export function exclusionRects(objects: readonly PageObject[], pageSetup: PageSetup): Rect[] {
  void pageSetup;

  const rects: Rect[] = [];
  for (const object of objects) {
    const exclusion = exclusionFor(object);
    if (exclusion !== null) rects.push(exclusion.rect);
  }
  return rects;
}

/**
 * Like {@link exclusionRects}, but keeps the wrap mode, which `lineSegments` needs.
 *
 * `layoutDocument` collects only the objects *above* the text frame in z-order, then groups these
 * by mode.
 */
export function exclusionsFor(objects: readonly PageObject[], pageSetup: PageSetup): Exclusion[] {
  void pageSetup;

  const exclusions: Exclusion[] = [];
  for (const object of objects) {
    const exclusion = exclusionFor(object);
    if (exclusion !== null) exclusions.push(exclusion);
  }
  return exclusions;
}

/** True when the vertical slice `[yTop, yBottom]` overlaps the rect vertically. */
function overlapsVertically(rect: Rect, yTopPt: number, yBottomPt: number): boolean {
  return yBottomPt > rect.y + EPSILON && yTopPt < rect.y + rect.height - EPSILON;
}

/** Merges inclusive intervals and returns the gaps between them, clipped to `[left, right]`. */
function subtractIntervals(
  left: number,
  right: number,
  intervals: readonly (readonly [number, number])[],
): LineSegment[] {
  const sorted = intervals
    .map(([a, b]) => [Math.max(left, a), Math.min(right, b)] as const)
    .filter(([a, b]) => b - a > EPSILON)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const segments: LineSegment[] = [];
  let cursor = left;

  for (const [start, end] of sorted) {
    if (start - cursor > EPSILON) {
      segments.push({ xStart: stableRound(cursor), xEnd: stableRound(start) });
    }
    if (end > cursor) cursor = end;
  }

  if (right - cursor > EPSILON) {
    segments.push({ xStart: stableRound(cursor), xEnd: stableRound(right) });
  }

  return segments;
}

/**
 * The horizontal spans a line may occupy between `yTopPt` and `yBottomPt`.
 *
 *   - `none`: the full content width.
 *   - `bounding-box`: the content width minus every exclusion the slice vertically overlaps. A
 *     slice touching an exclusion's top/bottom edge only (zero overlap) is not affected.
 *   - `top-and-bottom`: the full width when the slice clears every exclusion, and no segment at all
 *     when it overlaps one — text cannot sit beside a top-and-bottom object.
 *
 * Segments are returned left-to-right, clipped to the content box, and never zero-width.
 */
export function lineSegments(
  yTopPt: number,
  yBottomPt: number,
  contentRect: Rect,
  exclusions: readonly Rect[],
  mode: WrapMode,
): LineSegment[] {
  const left = contentRect.x;
  const right = contentRect.x + contentRect.width;
  const full: LineSegment[] = [{ xStart: stableRound(left), xEnd: stableRound(right) }];

  if (mode === "none" || exclusions.length === 0) return full;

  if (mode === "top-and-bottom") {
    const blocked = exclusions.some((rect) => overlapsVertically(rect, yTopPt, yBottomPt));
    return blocked ? [] : full;
  }

  const intervals: (readonly [number, number])[] = [];
  for (const rect of exclusions) {
    if (!overlapsVertically(rect, yTopPt, yBottomPt)) continue;
    intervals.push([rect.x, rect.x + rect.width]);
  }

  if (intervals.length === 0) return full;
  return subtractIntervals(left, right, intervals);
}
