/**
 * The wrap-exclusion rectangle a selected object reserves, for the canvas affordance (#188).
 *
 * `@opub/layout` is the only wrapping authority: `wrap.ts` turns an object into an exclusion rect
 * and `lineSegments` decides which spans a line may occupy. Nothing here re-wraps, measures text or
 * predicts where a line lands — the canvas derives exactly one rectangle from the same two inputs
 * the engine reads (`PageObject` plus `wrap.marginPt`) so the dashed outline can sit over the area
 * the engine already reserved. the development repository's wrap-outline test asserts it agrees with
 * `exclusionRects()` from `@opub/layout` for the same objects, so the two cannot drift.
 *
 * Geometry rules are the engine's, not a second copy of them:
 *
 *   - a rotated object reserves the axis-aligned bounds of its rotated corners (`rotatedBounds`,
 *     the same rule `wrap.ts` documents and the selection frame draws);
 *   - the rect is the bounds expanded by `marginPt` on all four sides;
 *   - `visible: false` never wraps, and `mode: "none"` reserves nothing.
 *
 * Coordinates are page points, origin top-left, y growing downwards — the space the object's own
 * `x`/`y` live in, so the overlay can draw the rect without any unit conversion.
 */
import type { PageObject } from "@opub/core";

import { rotatedBounds, type Box } from "./geometry.js";

/**
 * The exclusion rect for `object`, or `null` when it reserves no space.
 *
 * A caller guards the object types it draws (shapes and images in v1); text frames only wrap when
 * they declare a mode themselves, which the `mode === "none"` test already covers.
 */
export function wrapExclusionBox(object: PageObject): Box | null {
  if (!object.visible) return null;
  if (object.wrap.mode === "none") return null;

  const bounds = rotatedBounds(
    { x: object.x, y: object.y, width: object.width, height: object.height },
    object.rotationDeg,
  );
  const margin = object.wrap.marginPt;

  return {
    x: bounds.x - margin,
    y: bounds.y - margin,
    width: bounds.width + margin * 2,
    height: bounds.height + margin * 2,
  };
}
