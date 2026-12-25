/**
 * Shape vertex geometry (#51) — the one authority both renderers consume.
 *
 * The canvas (`apps/web/src/canvas/model.ts`) and the PDF exporter
 * (`packages/pdf/src/objects.ts`) each grew their own star loop. Duplicated trig is the same
 * failure mode as duplicated layout: a rotation or ratio fix in one ships a different star in the
 * other. This module computes the vertices once; paint code only decides fill, stroke and order.
 *
 * Page space is +y down, so a positive `rotationDeg` is clockwise, matching selection handles and
 * every other object. The star is inscribed in the shape's `width` × `height` box and centred in
 * it (an ellipse, not a circle — a non-square frame stretches the spikes), with the first outer
 * vertex at 12 o'clock and inner vertices halfway between them.
 */

/** A vertex in page space (+y down), in points. */
export interface PolygonPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * The geometry a star needs. Structurally satisfied by a validated `ShapeObject` once its
 * optional `starPoints` / `starInnerRadiusRatio` have been narrowed.
 */
export interface StarGeometry {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Number of outer points, integer 3..50 (schema + invariant range). */
  readonly starPoints: number;
  /** Inner radius / outer radius, strictly inside (0, 1). */
  readonly starInnerRadiusRatio: number;
  /** Clockwise rotation about the frame centre, in degrees (`ShapeObject.rotationDeg`). */
  readonly rotationDeg?: number;
}

const HALF_TURN = Math.PI;

/**
 * Vertices of a star, `2 × starPoints` of them, alternating outer and inner radius, rotated
 * clockwise about the frame centre.
 *
 * Returns `[]` — not a fabricated shape — when the geometry cannot be painted: a point count
 * outside 3..50 (or non-integer), a ratio outside `(0, 1)`, a non-positive or non-finite frame, or
 * a non-finite rotation. Callers skip an empty result the way they already skip a degenerate
 * polygon; the invariant layer is what reports the bad document.
 */
export function starVertices(shape: StarGeometry): PolygonPoint[] {
  const { x, y, width, height, starPoints, starInnerRadiusRatio } = shape;
  const rotationDeg = shape.rotationDeg ?? 0;

  if (!Number.isFinite(x) || !Number.isFinite(y)) return [];
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return [];
  if (!Number.isInteger(starPoints) || starPoints < 3 || starPoints > 50) return [];
  if (
    !Number.isFinite(starInnerRadiusRatio) ||
    starInnerRadiusRatio <= 0 ||
    starInnerRadiusRatio >= 1
  ) {
    return [];
  }
  if (!Number.isFinite(rotationDeg)) return [];

  const centreX = x + width / 2;
  const centreY = y + height / 2;
  const outerRadiusX = width / 2;
  const outerRadiusY = height / 2;
  // Half a point step: outer at i, inner at i + 1, a full point every two vertices.
  const step = HALF_TURN / starPoints;
  const radians = (rotationDeg * Math.PI) / 180;

  const points: PolygonPoint[] = [];
  for (let index = 0; index < starPoints * 2; index += 1) {
    const angle = -HALF_TURN / 2 + index * step;
    const scale = index % 2 === 0 ? 1 : starInnerRadiusRatio;
    const localX = outerRadiusX * scale * Math.cos(angle);
    const localY = outerRadiusY * scale * Math.sin(angle);
    if (rotationDeg === 0) {
      points.push({ x: centreX + localX, y: centreY + localY });
    } else {
      points.push({
        x: centreX + localX * Math.cos(radians) - localY * Math.sin(radians),
        y: centreY + localX * Math.sin(radians) + localY * Math.cos(radians),
      });
    }
  }
  return points;
}
