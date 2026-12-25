/**
 * Star geometry (#51). The schema, the `InsertShape`/`SetObjectStyle` command path and the
 * invariant layer already ship; what was missing is one geometry authority in `@opub/layout`.
 * The canvas and the PDF exporter each carried their own copy of this loop, so a rotation or
 * ratio fix in one shipped a different star in the other. These tests pin the module both
 * renderers are meant to consume: 2 × points vertices, alternating outer/inner radius, the first
 * outer vertex at 12 o'clock, an ellipse inscribed in the frame box, and the page's
 * clockwise-positive rotation about the frame centre.
 */
import { describe, expect, it } from "vitest";

import { starVertices, type StarGeometry } from "@opub/layout";

function star(overrides: Partial<StarGeometry> = {}): StarGeometry {
  return {
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    starPoints: 5,
    starInnerRadiusRatio: 0.5,
    ...overrides,
  };
}

/** Distance from the frame centre, so tests read as the geometry rule rather than trig. */
function radiusFromCentre(
  point: { x: number; y: number },
  shape: StarGeometry,
): { dx: number; dy: number; distance: number } {
  const dx = point.x - (shape.x + shape.width / 2);
  const dy = point.y - (shape.y + shape.height / 2);
  return { dx, dy, distance: Math.hypot(dx, dy) };
}

describe("starVertices — vertex count and radius alternation", () => {
  it("emits 2 × starPoints vertices", () => {
    expect(starVertices(star())).toHaveLength(10);
    expect(starVertices(star({ starPoints: 3 }))).toHaveLength(6);
    expect(starVertices(star({ starPoints: 50 }))).toHaveLength(100);
  });

  it("puts the first outer vertex at 12 o'clock and the first inner vertex half a step clockwise", () => {
    const shape = star();
    const [outer, inner] = starVertices(shape);
    // Centre (50, 50), outer radius 50: the top point of the box.
    expect(outer!.x).toBeCloseTo(50, 10);
    expect(outer!.y).toBeCloseTo(0, 10);
    // One step is 360° / (2 × 5) = 36° clockwise from the top; inner radius 25.
    expect(inner!.x).toBeCloseTo(50 + 25 * Math.cos((-90 + 36) * (Math.PI / 180)), 10);
    expect(inner!.y).toBeCloseTo(50 + 25 * Math.sin((-90 + 36) * (Math.PI / 180)), 10);
  });

  it("alternates the box half-extent for outer vertices and the ratio-scaled one for inner", () => {
    const shape = star({ width: 120, height: 80, starPoints: 4, starInnerRadiusRatio: 0.25 });
    const points = starVertices(shape);
    expect(points).toHaveLength(8);
    for (const [index, point] of points.entries()) {
      const { dx, dy, distance } = radiusFromCentre(point, shape);
      // 4 points ⇒ steps of 45° from the top, so every vertex is on an axis or a diagonal.
      const expected = index % 2 === 0 ? 1 : 0.25;
      const normalised = Math.hypot(dx / (shape.width / 2), dy / (shape.height / 2));
      expect(normalised, `vertex ${index} radius`).toBeCloseTo(expected, 10);
      // An 80 pt tall, 120 pt wide box: the outer radius along each axis follows the ellipse.
      expect(distance).toBeGreaterThan(0);
    }
  });

  it("keeps every unrotated vertex inside the frame box", () => {
    for (const points of [3, 5, 8, 50]) {
      const shape = star({ x: 10, y: 20, width: 140, height: 90, starPoints: points });
      for (const vertex of starVertices(shape)) {
        expect(vertex.x).toBeGreaterThanOrEqual(shape.x - 1e-9);
        expect(vertex.x).toBeLessThanOrEqual(shape.x + shape.width + 1e-9);
        expect(vertex.y).toBeGreaterThanOrEqual(shape.y - 1e-9);
        expect(vertex.y).toBeLessThanOrEqual(shape.y + shape.height + 1e-9);
      }
    }
  });
});

describe("starVertices — rotation", () => {
  it("rotates clockwise about the frame centre, like every other object", () => {
    const shape = star({ rotationDeg: 90 });
    const [top] = starVertices(shape);
    // Top-centre of a 100 × 100 box at the origin turns into the right-middle point.
    expect(top!.x).toBeCloseTo(100, 10);
    expect(top!.y).toBeCloseTo(50, 10);
  });

  it("is the identity at 0° and a full turn at 360°", () => {
    const base = starVertices(star());
    expect(starVertices(star({ rotationDeg: 0 }))).toEqual(base);
    const turned = starVertices(star({ rotationDeg: 360 }));
    for (const [index, point] of turned.entries()) {
      expect(point.x).toBeCloseTo(base[index]!.x, 9);
      expect(point.y).toBeCloseTo(base[index]!.y, 9);
    }
  });

  it("preserves every vertex's distance from the centre under rotation", () => {
    const unrotated = starVertices(star({ width: 160, height: 100 }));
    const rotated = starVertices(star({ width: 160, height: 100, rotationDeg: 37 }));
    for (const [index, point] of rotated.entries()) {
      const before = radiusFromCentre(unrotated[index]!, star({ width: 160, height: 100 }));
      const after = radiusFromCentre(point, star({ width: 160, height: 100 }));
      expect(after.distance).toBeCloseTo(before.distance, 9);
    }
  });

  it("rotates the whole star, not just its first vertex", () => {
    const shape = star({ rotationDeg: 45 });
    // A 5-point star has no vertex on the vertical axis after 45°: no point keeps x = centre.
    const points = starVertices(shape);
    expect(points.some((point) => Math.abs(point.x - 50) < 1e-6)).toBe(false);
  });
});

describe("starVertices — invalid geometry", () => {
  it("returns no vertices for an unusable point count, rather than painting a fake star", () => {
    expect(starVertices(star({ starPoints: 2 }))).toEqual([]);
    expect(starVertices(star({ starPoints: 4.5 }))).toEqual([]);
    expect(starVertices(star({ starPoints: Number.NaN }))).toEqual([]);
  });

  it("returns no vertices for a ratio outside (0, 1)", () => {
    for (const ratio of [0, 1, 1.5, -0.2, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(starVertices(star({ starInnerRadiusRatio: ratio })), `ratio ${ratio}`).toEqual([]);
    }
  });

  it("returns no vertices for a non-positive or non-finite frame", () => {
    expect(starVertices(star({ width: 0 }))).toEqual([]);
    expect(starVertices(star({ height: -10 }))).toEqual([]);
    expect(starVertices(star({ x: Number.NaN }))).toEqual([]);
  });
});
