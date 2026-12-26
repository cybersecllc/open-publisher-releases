/**
 * Flip Horizontal / Flip Vertical (#483): the shared definition every renderer calls.
 *
 * `flip.ts` is the *only* place a flip is defined, so these tests pin the contract the SVG canvas
 * and the PDF exporter both depend on:
 *
 *   - a flip mirrors about the object's own frame centre, so the frame box maps onto itself and
 *     `x`/`y`/`width`/`height` never move — a flipped object hit-tests and resizes where it did;
 *   - the mirror is applied in the object's unrotated local space and `rotationDeg` composes on
 *     top of it, so a flip never turns into a spin;
 *   - with no flip the output is exactly the rotation both renderers applied before this field
 *     existed (byte-identical ink for every unflipped object).
 */
import { describe, expect, it } from "vitest";

import {
  flipGradientAxis,
  flipPointAboutCentre,
  flipScale,
  flipShadowOffset,
  isFlipped,
  placeObjectPoint,
  type FlipBox,
} from "./flip.js";

/** A 100 × 60 frame at (10, 20): centre (60, 50), corners on integer points. */
const BOX: FlipBox = { x: 10, y: 20, width: 100, height: 60 };
const CENTRE = { x: 60, y: 50 };

/** The rotation both renderers applied before `flip.ts` existed — the no-flip baseline. */
function rotateAboutCentre(
  point: { x: number; y: number },
  rotationDeg: number,
): { x: number; y: number } {
  if (rotationDeg === 0) return point;
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = point.x - CENTRE.x;
  const dy = point.y - CENTRE.y;
  return {
    x: CENTRE.x + dx * cos - dy * sin,
    y: CENTRE.y + dx * sin + dy * cos,
  };
}

describe("flip flags", () => {
  it("treats an absent, empty or false flag as 'not flipped'", () => {
    expect(isFlipped(undefined)).toBe(false);
    expect(isFlipped({})).toBe(false);
    expect(isFlipped({ flipX: false })).toBe(false);
    expect(isFlipped({ flipX: false, flipY: false })).toBe(false);
    expect(isFlipped({ flipX: true })).toBe(true);
    expect(isFlipped({ flipY: true })).toBe(true);
  });

  it("reports the scale factors a frame-centred mirror needs", () => {
    expect(flipScale(undefined)).toEqual({ sx: 1, sy: 1 });
    expect(flipScale({ flipX: true })).toEqual({ sx: -1, sy: 1 });
    expect(flipScale({ flipY: true })).toEqual({ sx: 1, sy: -1 });
    expect(flipScale({ flipX: true, flipY: true })).toEqual({ sx: -1, sy: -1 });
  });

  it("crosses the shadow offset over the frame centre with the object", () => {
    expect(flipShadowOffset(4, 6, undefined)).toEqual({ x: 4, y: 6 });
    expect(flipShadowOffset(4, 6, { flipX: true })).toEqual({ x: -4, y: 6 });
    expect(flipShadowOffset(4, 6, { flipY: true })).toEqual({ x: 4, y: -6 });
    // A shadow with no offset stays centred whatever the axis.
    expect(flipShadowOffset(0, 0, { flipX: true, flipY: true })).toEqual({ x: -0, y: -0 });
  });
});

describe("flipPointAboutCentre", () => {
  it("mirrors each axis independently and leaves the others untouched", () => {
    const corner = { x: 10, y: 20 };
    expect(flipPointAboutCentre(BOX, corner, true, undefined)).toEqual({ x: 110, y: 20 });
    expect(flipPointAboutCentre(BOX, corner, undefined, true)).toEqual({ x: 10, y: 80 });
    expect(flipPointAboutCentre(BOX, corner, true, true)).toEqual({ x: 110, y: 80 });
    expect(flipPointAboutCentre(BOX, corner, false, false)).toEqual(corner);
  });

  it("maps the frame corners onto each other, so the box is a fixed point", () => {
    const corners = [
      { x: BOX.x, y: BOX.y },
      { x: BOX.x + BOX.width, y: BOX.y },
      { x: BOX.x + BOX.width, y: BOX.y + BOX.height },
      { x: BOX.x, y: BOX.y + BOX.height },
    ];
    // A flip is an involution: applying it twice is the identity, on every corner.
    for (const corner of corners) {
      const once = flipPointAboutCentre(BOX, corner, true, true);
      expect(flipPointAboutCentre(BOX, once, true, true)).toEqual(corner);
    }
    expect(corners.map((corner) => flipPointAboutCentre(BOX, corner, true, false))).toEqual([
      { x: 110, y: 20 },
      { x: 10, y: 20 },
      { x: 10, y: 80 },
      { x: 110, y: 80 },
    ]);
  });
});

describe("placeObjectPoint — the shapes the canvas and the exporter paint", () => {
  it("is exactly the old rotation when the object is not flipped", () => {
    const probes = [
      { x: 10, y: 20 },
      { x: 110, y: 80 },
      { x: 60, y: 50 },
      { x: 10, y: 20 + 60 },
    ];
    for (const point of probes) {
      for (const rotationDeg of [0, 30, 90, 180, -45]) {
        expect(placeObjectPoint(BOX, point, rotationDeg)).toEqual(
          rotateAboutCentre(point, rotationDeg),
        );
      }
    }
  });

  it("mirrors a line's corner-to-corner chord instead of spinning it", () => {
    // A `line` runs from the frame's top-left corner to its bottom-right corner.
    const start = { x: BOX.x, y: BOX.y };
    const end = { x: BOX.x + BOX.width, y: BOX.y + BOX.height };
    expect(placeObjectPoint(BOX, start, 0, { flipX: true })).toEqual({ x: 110, y: 20 });
    expect(placeObjectPoint(BOX, end, 0, { flipX: true })).toEqual({ x: 10, y: 80 });
    expect(placeObjectPoint(BOX, start, 0, { flipY: true })).toEqual({ x: 10, y: 80 });
    expect(placeObjectPoint(BOX, end, 0, { flipY: true })).toEqual({ x: 110, y: 20 });
    // Both axes is the 180° diagonal: the two corners swap ends.
    expect(placeObjectPoint(BOX, start, 0, { flipX: true, flipY: true })).toEqual({
      x: 110,
      y: 80,
    });
    expect(placeObjectPoint(BOX, end, 0, { flipX: true, flipY: true })).toEqual({ x: 10, y: 20 });
  });

  it("mirrors a triangle's vertices inside an unchanged frame", () => {
    // `polygonSides: 3` inscribed in the frame box, first vertex at -90°: the shape's own vertices,
    // before any flip or rotation, exactly as `drawPolygon`/`shapeModels` generate them.
    const vertex = (index: number): { x: number; y: number } => {
      const angle = -Math.PI / 2 + (index * 2 * Math.PI) / 3;
      return {
        x: CENTRE.x + (BOX.width / 2) * Math.cos(angle),
        y: CENTRE.y + (BOX.height / 2) * Math.sin(angle),
      };
    };
    const apex = vertex(0);
    expect(apex.x).toBeCloseTo(60, 10);
    expect(apex.y).toBeCloseTo(20, 10);

    const flippedApex = placeObjectPoint(BOX, apex, 0, { flipX: true });
    // The apex sits on the vertical centre line, so a horizontal flip leaves it where it is.
    expect(flippedApex.x).toBeCloseTo(60, 10);
    expect(flippedApex.y).toBeCloseTo(20, 10);

    // The other two vertices swap sides about x = 60.
    const right = vertex(1);
    const left = vertex(2);
    const flippedRight = placeObjectPoint(BOX, right, 0, { flipX: true });
    expect(flippedRight.x).toBeCloseTo(120 - right.x, 10);
    expect(flippedRight.y).toBeCloseTo(right.y, 10);
    expect(flippedRight.x).toBeCloseTo(left.x, 10);
  });

  it("mirrors a star's spikes about the frame centre", () => {
    const spikes = 5;
    const ratio = 0.5;
    const vertex = (index: number): { x: number; y: number } => {
      const angle = -Math.PI / 2 + (index * Math.PI) / spikes;
      const scale = index % 2 === 0 ? 1 : ratio;
      return {
        x: CENTRE.x + (BOX.width / 2) * scale * Math.cos(angle),
        y: CENTRE.y + (BOX.height / 2) * scale * Math.sin(angle),
      };
    };
    const tip = vertex(0);
    const inner = vertex(1);
    // The first tip points straight up, on the centre line; the inner vertex is off-axis.
    expect(placeObjectPoint(BOX, tip, 0, { flipX: true }).x).toBeCloseTo(CENTRE.x, 10);
    expect(placeObjectPoint(BOX, inner, 0, { flipX: true }).x).toBeCloseTo(
      2 * CENTRE.x - inner.x,
      10,
    );
    expect(placeObjectPoint(BOX, inner, 0, { flipX: true }).x).not.toBeCloseTo(inner.x, 3);
    // Vertical flip mirrors the tip instead.
    expect(placeObjectPoint(BOX, tip, 0, { flipY: true }).y).toBeCloseTo(2 * CENTRE.y - tip.y, 10);
  });

  it("keeps a rect and an ellipse whose outlines are symmetric", () => {
    // A rect/ellipse outline is symmetric about both centre lines, so every outline point lands on
    // another outline point: nothing outside the box may appear when the shape is flipped.
    const rectCorners = [
      { x: BOX.x, y: BOX.y },
      { x: BOX.x + BOX.width, y: BOX.y + BOX.height },
    ];
    for (const corner of rectCorners) {
      const flipped = placeObjectPoint(BOX, corner, 0, { flipX: true, flipY: true });
      expect(flipped.x).toBeGreaterThanOrEqual(BOX.x);
      expect(flipped.x).toBeLessThanOrEqual(BOX.x + BOX.width);
      expect(flipped.y).toBeGreaterThanOrEqual(BOX.y);
      expect(flipped.y).toBeLessThanOrEqual(BOX.y + BOX.height);
    }

    // An ellipse's rightmost point becomes its leftmost, and its top stays the top's mirror.
    const right = { x: BOX.x + BOX.width, y: CENTRE.y };
    expect(placeObjectPoint(BOX, right, 0, { flipX: true }).x).toBeCloseTo(BOX.x, 10);
    const top = { x: CENTRE.x, y: BOX.y };
    expect(placeObjectPoint(BOX, top, 0, { flipY: true }).y).toBeCloseTo(BOX.y + BOX.height, 10);
  });

  it("applies rotationDeg after the mirror, so a flip composes with rotation", () => {
    const point = { x: 110, y: 80 };
    for (const rotationDeg of [15, 45, 90, 180, -30]) {
      const mirrored = flipPointAboutCentre(BOX, point, true, true);
      expect(placeObjectPoint(BOX, point, rotationDeg, { flipX: true, flipY: true })).toEqual(
        rotateAboutCentre(mirrored, rotationDeg),
      );
    }
    // Mirroring then rotating is not the same as rotating then mirroring — the order is real.
    expect(placeObjectPoint(BOX, point, 90, { flipX: true })).not.toEqual(
      flipPointAboutCentre(BOX, rotateAboutCentre(point, 90), true, undefined),
    );
  });
});

describe("flipGradientAxis", () => {
  it("returns the axis untouched when nothing is flipped", () => {
    const axis = { x1: 10, y1: 50, x2: 110, y2: 50 };
    expect(flipGradientAxis(axis, BOX, undefined, false)).toBe(axis);
  });

  it("mirrors both endpoints about the box centre", () => {
    const axis = { x1: 10, y1: 40, x2: 110, y2: 60 };
    // A horizontal flip of a left-to-right gradient runs right-to-left: the stops swap ends.
    expect(flipGradientAxis(axis, BOX, true, false)).toEqual({
      x1: 110,
      y1: 40,
      x2: 10,
      y2: 60,
    });
    // A vertical flip swaps only the y stop positions.
    expect(flipGradientAxis(axis, BOX, false, true)).toEqual({
      x1: 10,
      y1: 60,
      x2: 110,
      y2: 40,
    });
  });

  it("is an involution, so unflipping restores the original axis", () => {
    const axis = { x1: 10, y1: 40, x2: 110, y2: 60 };
    const flipped = flipGradientAxis(axis, BOX, true, true);
    expect(flipGradientAxis(flipped, BOX, true, true)).toEqual(axis);
  });
});
