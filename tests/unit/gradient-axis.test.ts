/**
 * Unit tests for the one gradient-axis helper both painters share (#266).
 *
 * `linearGradientAxis` must cover the whole box at any angle — the two stops land on the box's
 * edge, `0°` is horizontal and `90°` vertical — and `rotateGradientAxis` must leave a zero
 * rotation untouched and otherwise rotate the axis about the box centre. The schema/invariant
 * cases pin the second half of the contract: a gradient on a line has no fill area to paint, and
 * a gradient on a rect parses.
 */
import { describe, expect, it } from "vitest";

import { linearGradientAxis, rotateGradientAxis } from "../../packages/core/src/gradient.js";
import { validateDocument } from "../../packages/core/src/invariants.js";
import { parseDocument, type DocumentInput } from "../../packages/core/src/schema.js";

const BOX = { x: 100, y: 50, width: 200, height: 100 };
const CENTRE = { x: BOX.x + BOX.width / 2, y: BOX.y + BOX.height / 2 };

/** The box's four edges, as the coordinate values an endpoint may lie on. */
const EDGES = {
  left: BOX.x,
  right: BOX.x + BOX.width,
  top: BOX.y,
  bottom: BOX.y + BOX.height,
};

/** Projection of a point onto the axis direction, relative to the axis start. */
function projection(
  point: { readonly x: number; readonly y: number },
  axis: { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number },
): number {
  const dx = axis.x2 - axis.x1;
  const dy = axis.y2 - axis.y1;
  const length = Math.hypot(dx, dy);
  return ((point.x - axis.x1) * dx + (point.y - axis.y1) * dy) / length;
}

/**
 * True when every corner of the box projects inside the axis span.
 *
 * Outside 0°/90° an endpoint need not sit on an edge: the helper moves the centre out by the box's
 * projection onto the direction, so the gradient line reaches past the near edge and its stops
 * bracket the whole fill area (that is what keeps the far corners coloured, not flat).
 */
function spansBox(axis: {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}): boolean {
  const length = Math.hypot(axis.x2 - axis.x1, axis.y2 - axis.y1);
  const corners = [
    { x: EDGES.left, y: EDGES.top },
    { x: EDGES.right, y: EDGES.top },
    { x: EDGES.left, y: EDGES.bottom },
    { x: EDGES.right, y: EDGES.bottom },
  ];
  return corners.every((corner) => {
    const t = projection(corner, axis);
    return t >= -1e-9 && t <= length + 1e-9;
  });
}

function documentWith(objects: DocumentInput["pages"][number]["objects"]): DocumentInput {
  return {
    schemaVersion: 1,
    id: "gradient-doc",
    title: "Gradient fixtures",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 72, bottom: 72, inside: 72, outside: 72 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    stories: {},
    pages: [{ id: "page-1", objects }],
  };
}

describe("linearGradientAxis", () => {
  it("0° runs horizontally, left edge to right edge", () => {
    const axis = linearGradientAxis(BOX, 0);
    expect(axis.y1).toBeCloseTo(EDGES.top + BOX.height / 2, 10);
    expect(axis.y2).toBeCloseTo(axis.y1, 10);
    expect(axis.x1).toBeCloseTo(EDGES.left, 10);
    expect(axis.x2).toBeCloseTo(EDGES.right, 10);
  });

  it("90° runs vertically, top edge to bottom edge", () => {
    const axis = linearGradientAxis(BOX, 90);
    expect(axis.x1).toBeCloseTo(CENTRE.x, 10);
    expect(axis.x2).toBeCloseTo(axis.x1, 10);
    expect(axis.y1).toBeCloseTo(EDGES.top, 10);
    expect(axis.y2).toBeCloseTo(EDGES.bottom, 10);
  });

  it("45° spans the box's projection onto the diagonal", () => {
    const axis = linearGradientAxis(BOX, 45);
    expect(spansBox(axis)).toBe(true);
    // The projection of the half-extents onto the 45° direction is (w + h) / 2√2.
    const expected = (BOX.width + BOX.height) / Math.SQRT2;
    expect(Math.hypot(axis.x2 - axis.x1, axis.y2 - axis.y1)).toBeCloseTo(expected, 10);
  });

  it("an arbitrary angle keeps the midpoint at the centre and covers the box", () => {
    const axis = linearGradientAxis(BOX, 137);
    expect((axis.x1 + axis.x2) / 2).toBeCloseTo(CENTRE.x, 10);
    expect((axis.y1 + axis.y2) / 2).toBeCloseTo(CENTRE.y, 10);
    expect(spansBox(axis)).toBe(true);
    // The direction is the one asked for: the start→end vector points along the angle.
    const angle = Math.atan2(axis.y2 - axis.y1, axis.x2 - axis.x1);
    expect(Math.cos(angle)).toBeCloseTo(Math.cos((137 * Math.PI) / 180), 10);
    expect(Math.sin(angle)).toBeCloseTo(Math.sin((137 * Math.PI) / 180), 10);
  });
});

describe("rotateGradientAxis", () => {
  it("0° returns the same axis", () => {
    const axis = linearGradientAxis(BOX, 30);
    expect(rotateGradientAxis(axis, CENTRE, 0)).toBe(axis);
  });

  it("90° rotates a horizontal axis about the centre into a vertical one", () => {
    const horizontal = linearGradientAxis(BOX, 0);
    const rotated = rotateGradientAxis(horizontal, CENTRE, 90);
    // Left→right rotated clockwise about the centre becomes top→bottom (#266: +y down). The axis
    // keeps its length, so it now spans the box's half *width* either side of the centre.
    expect(rotated.x1).toBeCloseTo(CENTRE.x, 10);
    expect(rotated.y1).toBeCloseTo(CENTRE.y - BOX.width / 2, 10);
    expect(rotated.x2).toBeCloseTo(CENTRE.x, 10);
    expect(rotated.y2).toBeCloseTo(CENTRE.y + BOX.width / 2, 10);
    expect(Math.hypot(rotated.x2 - rotated.x1, rotated.y2 - rotated.y1)).toBeCloseTo(
      horizontal.x2 - horizontal.x1,
      10,
    );
  });

  it("keeps the midpoint at the centre for any rotation", () => {
    const axis = linearGradientAxis(BOX, 45);
    const rotated = rotateGradientAxis(axis, CENTRE, 33);
    expect((rotated.x1 + rotated.x2) / 2).toBeCloseTo(CENTRE.x, 10);
    expect((rotated.y1 + rotated.y2) / 2).toBeCloseTo(CENTRE.y, 10);
  });
});

describe("gradientFill schema and invariant", () => {
  const validGradient = { startColor: "#112233", endColor: "#ffeedd", angleDeg: 45 };

  it("parses a gradientFill on a rect and validates", () => {
    const doc = parseDocument(
      documentWith([
        {
          id: "rect-1",
          type: "shape",
          shapeKind: "rect",
          x: 10,
          y: 10,
          width: 100,
          height: 60,
          gradientFill: validGradient,
        },
      ]),
    );
    const rect = doc.pages[0]?.objects[0];
    if (rect === undefined || rect.type !== "shape") throw new Error("factory bug");
    expect(rect.gradientFill).toEqual(validGradient);
    expect(validateDocument(doc)).toEqual([]);
  });

  it("refuses a gradientFill on a line with unpaintable-gradient", () => {
    const doc = parseDocument(
      documentWith([
        {
          id: "line-1",
          type: "shape",
          shapeKind: "line",
          x: 10,
          y: 10,
          width: 0,
          height: 120,
          gradientFill: validGradient,
        },
      ]),
    );
    expect(validateDocument(doc)).toEqual([
      {
        code: "unpaintable-gradient",
        path: ["pages", 0, "objects", 0, "gradientFill"],
        message:
          'Shape "line-1" is a line and has no fill area, so its gradientFill cannot be painted',
      },
    ]);
  });

  it("refuses an out-of-range angle at the schema layer", () => {
    expect(() =>
      parseDocument(
        documentWith([
          {
            id: "rect-2",
            type: "shape",
            shapeKind: "rect",
            x: 10,
            y: 10,
            width: 100,
            height: 60,
            gradientFill: { ...validGradient, angleDeg: 720 },
          },
        ]),
      ),
    ).toThrow();
  });
});
