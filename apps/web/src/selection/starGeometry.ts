/**
 * Star geometry controls (#51).
 *
 * `ShapeObjectSchema` stores a star as `starPoints` (an integer `3..50`) and
 * `starInnerRadiusRatio` (strictly `0 < r < 1`), and `validateDocument` requires both whenever
 * `shapeKind === "star"`. The inspector edits them through `SetObjectStyle`, which rejects a merged
 * object that fails the schema — so the UI must never send a value outside those bounds.
 *
 * These helpers own that arithmetic: they round and clamp a stepper/typed value into the schema's
 * range, read the current geometry with the same defaults `CreateObject` uses for a fresh star, and
 * build the one command the inspector dispatches. Keeping it a pure module (no React, no store)
 * means the clamping is unit-tested directly and the component only wires inputs to it.
 */
import type { SetObjectStyle, ShapeObject } from "@opub/core";

/** Schema minimum for `starPoints` (`z.number().int().min(3)`). */
export const MIN_STAR_POINTS = 3;
/** Schema maximum for `starPoints` (`z.number().int().max(50)`). */
export const MAX_STAR_POINTS = 50;
/** What `CreateObject` gives a newly inserted star. */
export const DEFAULT_STAR_POINTS = 5;
/** What `CreateObject` gives a newly inserted star. */
export const DEFAULT_STAR_INNER_RADIUS_RATIO = 0.5;

/**
 * The usable band for `starInnerRadiusRatio`, carved just inside the schema's open `(0, 1)`.
 *
 * The schema is exclusive at both ends: `0` collapses the star to a point and `1` degenerates it
 * into a polygon, so neither is a legal value. A slider or a typed `1` would land exactly on the
 * boundary, hence the inward margin. Ratios already inside the band pass through unchanged.
 */
export const MIN_STAR_INNER_RADIUS_RATIO = 0.001;
export const MAX_STAR_INNER_RADIUS_RATIO = 0.999;

/** Rounds to 3 decimals (UI precision) without exposing float noise like `0.30000000000000004`. */
function roundRatio(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Rounds a point count to the nearest integer and clamps it into `3..50`.
 *
 * Non-finite input (an emptied field parsed to `NaN`, an `Infinity` from a wild drag) falls back to
 * the create-default rather than propagating into a command the schema would reject.
 */
export function clampStarPoints(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_STAR_POINTS;
  return Math.min(MAX_STAR_POINTS, Math.max(MIN_STAR_POINTS, Math.round(value)));
}

/**
 * Clamps an inner/outer radius ratio into the open `(0, 1)` interval.
 *
 * Rounds to 3 decimals first, then pins to `[0.001, 0.999]` — the rounding can push `0.9999` to
 * `1`, and the pin is what keeps the result legal. Non-finite input falls back to the default.
 */
export function clampStarInnerRadiusRatio(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_STAR_INNER_RADIUS_RATIO;
  const rounded = roundRatio(value);
  return Math.min(MAX_STAR_INNER_RADIUS_RATIO, Math.max(MIN_STAR_INNER_RADIUS_RATIO, rounded));
}

/** The editable geometry of one star, as the inspector shows it. */
export interface StarGeometry {
  points: number;
  innerRadiusRatio: number;
}

/**
 * Reads a star's stored geometry. The schema allows both fields to be absent (styles/animation may
 * be authored before geometry), so absent fields read as the create-defaults — the same star the
 * Insert menu produces.
 */
export function starGeometryOf(shape: ShapeObject): StarGeometry {
  return {
    points: shape.starPoints ?? DEFAULT_STAR_POINTS,
    innerRadiusRatio: shape.starInnerRadiusRatio ?? DEFAULT_STAR_INNER_RADIUS_RATIO,
  };
}

/**
 * Builds the `SetObjectStyle` command that writes a star's geometry, or `null` when the clamped
 * patch would not change anything (so a stray click on the current value adds no undo step).
 *
 * Both fields are always sent, because the merged object must satisfy the star invariant as a
 * whole; the untouched field is carried over from the shape.
 */
export function starGeometryCommand(
  pageId: string,
  shape: ShapeObject,
  patch: Partial<StarGeometry>,
): SetObjectStyle | null {
  const current = starGeometryOf(shape);
  const next: StarGeometry = {
    points: patch.points === undefined ? current.points : clampStarPoints(patch.points),
    innerRadiusRatio:
      patch.innerRadiusRatio === undefined
        ? current.innerRadiusRatio
        : clampStarInnerRadiusRatio(patch.innerRadiusRatio),
  };
  if (next.points === current.points && next.innerRadiusRatio === current.innerRadiusRatio) {
    return null;
  }
  return {
    type: "SetObjectStyle",
    pageId,
    objectId: shape.id,
    style: { starPoints: next.points, starInnerRadiusRatio: next.innerRadiusRatio },
  };
}
