/**
 * Contract for the shared star geometry (#51): `starVertices` must agree with the polygon the
 * canvas actually paints, vertex for vertex, before `apps/web` is migrated onto it. The pixel
 * parity gate (`tests/star-parity.test.ts`) proves the two renderers match each other; this test
 * proves the new authority matches them, so adopting it cannot move a single point.
 */
import { describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { starVertices } from "@opub/layout";

import { layoutToSvgModel } from "../apps/web/src/canvas/model.js";

/** A text-free document: the canvas model needs no layout work to place a shape. */
const EMPTY_LAYOUT = { frames: [], tables: [], warnings: [] };

function docWithStar(star: Record<string, unknown>): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "star-geometry-doc",
    title: "Star geometry",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
    },
    stories: {},
    pages: [
      {
        id: "pg-1",
        objects: [
          {
            id: "star-1",
            type: "shape",
            shapeKind: "star",
            x: 120,
            y: 180,
            width: 160,
            height: 160,
            starPoints: 5,
            starInnerRadiusRatio: 0.4,
            fillColor: "#ffcc00",
            ...star,
          },
        ],
      },
    ],
  });
}

function canvasPoints(doc: Document): { x: number; y: number }[] {
  const model = layoutToSvgModel(doc, EMPTY_LAYOUT as never, { includeBleed: false });
  const shape = model.pages[0]!.objects.find((entry) => entry.id === "star-1");
  if (shape?.kind !== "polygon") throw new Error("the star did not map to a canvas polygon");
  return [...shape.points];
}

describe("starVertices matches the canvas polygon", () => {
  it("agrees on every vertex for square, stretched and rotated stars", () => {
    const cases = [
      {},
      { starPoints: 3, starInnerRadiusRatio: 0.2 },
      { starPoints: 7, starInnerRadiusRatio: 0.75 },
      { width: 220, height: 90 },
      { rotationDeg: 30 },
      { width: 220, height: 90, rotationDeg: 137, starPoints: 11 },
    ];
    for (const overrides of cases) {
      const doc = docWithStar(overrides);
      const shape = doc.pages[0]!.objects[0];
      if (shape?.type !== "shape") throw new Error("expected a shape");
      const expected = starVertices({
        x: shape.x,
        y: shape.y,
        width: shape.width,
        height: shape.height,
        starPoints: shape.starPoints ?? 5,
        starInnerRadiusRatio: shape.starInnerRadiusRatio ?? 0.5,
        rotationDeg: shape.rotationDeg,
      });
      const actual = canvasPoints(doc);
      const label = JSON.stringify(overrides);
      expect(actual, label).toHaveLength(expected.length);
      for (const [index, point] of actual.entries()) {
        expect(point.x, `${label} vertex ${index} x`).toBeCloseTo(expected[index]!.x, 9);
        expect(point.y, `${label} vertex ${index} y`).toBeCloseTo(expected[index]!.y, 9);
      }
    }
  });
});
