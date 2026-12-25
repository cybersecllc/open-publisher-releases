/**
 * GUARD (issue #51): the star shape reads the same on the canvas as in the rasterised PDF.
 *
 * The issue's acceptance test says "insert a 5-point star; canvas and rasterized PDF show the same
 * star within the parity tolerance; save/open preserves `points` and `innerRadiusRatio`". Both
 * renderers are hand-written polygon emitters (`apps/web/src/canvas/model.ts` and
 * `packages/pdf/src/objects.ts` `drawPolygon`), so "same star" is only true if both agree on the
 * vertices the schema implies. This file proves it against pixels:
 *
 *   1. the canvas model's polygon vertices describe a star with the requested point count and
 *      inner-radius ratio;
 *   2. the PDF, rasterised at 72 dpi (1 px = 1 pt), has its ink bounding box on those vertices
 *      ({@link BBOX_TOLERANCE_PX}), carries ink just inside every vertex and none just outside it;
 *   3. the inked area matches the canvas polygon's area, so a star of the wrong ratio (fatter or
 *      thinner) fails even when its bounding box still fits;
 *   4. `.opub` save/open round-trips `starPoints`, `starInnerRadiusRatio` and the rest of the
 *      object, and the reloaded document still validates.
 *
 * A rotated star is included: rotation happens about the frame centre in both renderers, and a
 * rotation that disagreed would move the bounding box without changing the area.
 *
 * Rasterising needs `@napi-rs/canvas`; when it is unavailable the tests fail with the harness's
 * own error rather than silently skipping (a skipped parity gate must not look like a passed one).
 */
import { beforeAll, describe, expect, it } from "vitest";

import {
  deserializeOpub,
  parseDocument,
  serializeOpub,
  validateDocument,
  type Document,
} from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { layoutToSvgModel } from "../apps/web/src/canvas/model.js";
import { exportToPdf } from "../packages/pdf/src/index.js";
import { loadTestRegistry, readFontBinary } from "../packages/pdf/test/helpers.js";
import { coverageAt, rasterisePage, type Raster } from "../packages/pdf/test/raster.js";

const PAGE_WIDTH_PT = 612;
const PAGE_HEIGHT_PT = 792;

/** Minimum coverage (of 255) for a pixel to count as ink rather than antialias fringe. */
const INK_COVERAGE = 32;

/** Half-pixel phase plus one antialias pixel, as in `packages/pdf/test/parity.test.ts`. */
const BBOX_TOLERANCE_PX = 2;

/** Inked-area slack: the perimeter's antialias fringe moves the count by ~perimeter/2 pixels. */
const AREA_TOLERANCE_FRACTION = 0.04;

interface Point {
  readonly x: number;
  readonly y: number;
}

/** A one-page document holding exactly one star and no text, so the polygon is the only ink. */
function starDocument(star: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "star-parity-doc",
    title: "Star parity",
    displayUnit: "pt",
    pageSetup: {
      widthPt: PAGE_WIDTH_PT,
      heightPt: PAGE_HEIGHT_PT,
      facingPages: false,
      margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    stories: {},
    masterPages: {},
    pages: [
      {
        id: "pg-1",
        objects: [
          {
            id: "star-1",
            type: "shape",
            shapeKind: "star",
            x: 200,
            y: 300,
            width: 160,
            height: 160,
            starPoints: 5,
            starInnerRadiusRatio: 0.4,
            fillColor: "#ffcc00",
            strokeColor: null,
            strokeWidthPt: 0,
            ...star,
          },
        ],
      },
    ],
    assets: {},
  });
}

/** The canvas renderer's polygon vertices for the document's star, in absolute page points. */
function canvasPoints(doc: Document, result: LayoutResult): Point[] {
  const model = layoutToSvgModel(doc, result, { includeBleed: false });
  const shape = model.pages[0]!.objects.find((entry) => entry.id === "star-1");
  if (shape?.kind !== "polygon") throw new Error("the star did not map to a canvas polygon");
  return [...shape.points];
}

/** Shoelace area of a closed polygon. */
function polygonArea(points: readonly Point[]): number {
  let twice = 0;
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index] as Point;
    const next = points[(index + 1) % points.length] as Point;
    twice += current.x * next.y - next.x * current.y;
  }
  return Math.abs(twice) / 2;
}

interface Box {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

function polygonBox(points: readonly Point[]): Box {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  return {
    x0: Math.min(...xs),
    y0: Math.min(...ys),
    x1: Math.max(...xs),
    y1: Math.max(...ys),
  };
}

/** Bounding box of pixels carrying at least {@link INK_COVERAGE}, and their count. */
function rasterInk(raster: Raster): { box: Box; area: number } {
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = Number.NEGATIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  let area = 0;
  for (let y = 0; y < raster.height; y += 1) {
    for (let x = 0; x < raster.width; x += 1) {
      if (coverageAt(raster, x, y) < INK_COVERAGE) continue;
      area += 1;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
  }
  return { box: { x0, y0, x1, y1 }, area };
}

function centre(points: readonly Point[]): Point {
  const box = polygonBox(points);
  return { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 };
}

/** True when the raster has ink at the pixel under `point` (72 dpi: 1 px = 1 pt). */
function inkedAt(raster: Raster, point: Point): number {
  return coverageAt(raster, Math.round(point.x), Math.round(point.y));
}

describe("star shape parity — canvas vs rasterised PDF (#51)", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  async function paint(doc: Document): Promise<{ points: Point[]; raster: Raster }> {
    const result = layoutDocument(doc, registry);
    const points = canvasPoints(doc, result);
    const bytes = await exportToPdf(doc, result, { loadFont: readFontBinary });
    const raster = await rasterisePage(bytes, 1, 1);
    return { points, raster };
  }

  it("paints the five-point star where the canvas puts its ten vertices", async () => {
    const { points, raster } = await paint(starDocument());

    expect(points).toHaveLength(10);
    const cx = 200 + 160 / 2;
    const radii = points.map((point) => Math.hypot(point.x - cx, point.y - (300 + 160 / 2)));
    expect(Math.min(...radii) / Math.max(...radii)).toBeCloseTo(0.4, 6);

    const ink = rasterInk(raster);
    const expected = polygonBox(points);
    expect(Math.abs(ink.box.x0 - expected.x0)).toBeLessThanOrEqual(BBOX_TOLERANCE_PX);
    expect(Math.abs(ink.box.y0 - expected.y0)).toBeLessThanOrEqual(BBOX_TOLERANCE_PX);
    expect(Math.abs(ink.box.x1 - expected.x1)).toBeLessThanOrEqual(BBOX_TOLERANCE_PX);
    expect(Math.abs(ink.box.y1 - expected.y1)).toBeLessThanOrEqual(BBOX_TOLERANCE_PX);

    // Every vertex pulls ink just inside it, and leaves blank just outside it: a star shifted,
    // scaled or spun would fail one of the two.
    const middle = centre(points);
    const outerRadius = Math.max(...radii);
    for (const point of points) {
      const inside = {
        x: point.x + (middle.x - point.x) * 0.2,
        y: point.y + (middle.y - point.y) * 0.2,
      };
      const outside = {
        x: point.x + ((point.x - middle.x) / outerRadius) * 6,
        y: point.y + ((point.y - middle.y) / outerRadius) * 6,
      };
      expect(
        inkedAt(raster, inside),
        `no ink inside vertex ${point.x},${point.y}`,
      ).toBeGreaterThanOrEqual(64);
      expect(inkedAt(raster, outside), `stray ink outside vertex ${point.x},${point.y}`).toBe(0);
    }

    // Area parity catches a wrong inner-radius ratio, which the bounding box cannot see.
    const expectedArea = polygonArea(points);
    expect(Math.abs(ink.area - expectedArea) / expectedArea).toBeLessThan(AREA_TOLERANCE_FRACTION);
  });

  it("matches the canvas for a seven-point star and for a rotated one", async () => {
    for (const star of [
      { starPoints: 7, starInnerRadiusRatio: 0.75 },
      { starPoints: 5, starInnerRadiusRatio: 0.55, rotationDeg: 30 },
    ]) {
      const { points, raster } = await paint(starDocument(star));
      expect(points).toHaveLength((star.starPoints ?? 5) * 2);

      const ink = rasterInk(raster);
      const expected = polygonBox(points);
      const label = `star ${JSON.stringify(star)}`;
      expect(Math.abs(ink.box.x0 - expected.x0), label).toBeLessThanOrEqual(BBOX_TOLERANCE_PX);
      expect(Math.abs(ink.box.y0 - expected.y0), label).toBeLessThanOrEqual(BBOX_TOLERANCE_PX);
      expect(Math.abs(ink.box.x1 - expected.x1), label).toBeLessThanOrEqual(BBOX_TOLERANCE_PX);
      expect(Math.abs(ink.box.y1 - expected.y1), label).toBeLessThanOrEqual(BBOX_TOLERANCE_PX);

      const expectedArea = polygonArea(points);
      expect(Math.abs(ink.area - expectedArea) / expectedArea, label).toBeLessThan(
        AREA_TOLERANCE_FRACTION,
      );
    }
  });

  it("save/open round-trips the star's points and inner-radius ratio", () => {
    const doc = starDocument({ starPoints: 7, starInnerRadiusRatio: 0.35 });
    const archive = serializeOpub({ document: doc, assets: {}, now: () => new Date(0) });
    const reopened = deserializeOpub(archive).document;

    const object = reopened.pages[0]!.objects[0];
    if (object?.type !== "shape") throw new Error("star did not survive save/open as a shape");
    expect(object.shapeKind).toBe("star");
    expect(object.starPoints).toBe(7);
    expect(object.starInnerRadiusRatio).toBe(0.35);
    expect(object).toEqual(doc.pages[0]!.objects[0]);
    expect(validateDocument(reopened)).toEqual([]);
  });
});
