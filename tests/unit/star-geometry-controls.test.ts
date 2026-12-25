/**
 * Star geometry controls (#51): the editor's star inspector reads and writes the schema's
 * `starPoints` / `starInnerRadiusRatio` through `SetObjectStyle`, and the values it sends must be
 * inside the schema's own bounds — an integer `3..50` and a ratio strictly between `0` and `1`.
 *
 * The helpers clamp rather than reject: a stepper or a typed value can land on `2` or `1.0`, and
 * the inspector should keep the star valid instead of pushing a command the document rejects. The
 * last group of tests drives the produced command through a real `DocumentStore` so the edit is
 * proven to undo back to the exact previous JSON, which is the round-trip guarantee every
 * document edit in this app carries.
 */
import { DocumentStore, validateDocument, type Document, type ShapeObject } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  clampStarInnerRadiusRatio,
  clampStarPoints,
  DEFAULT_STAR_INNER_RADIUS_RATIO,
  DEFAULT_STAR_POINTS,
  MAX_STAR_INNER_RADIUS_RATIO,
  MAX_STAR_POINTS,
  MIN_STAR_INNER_RADIUS_RATIO,
  MIN_STAR_POINTS,
  starGeometryCommand,
  starGeometryOf,
} from "../../apps/web/src/selection/starGeometry.js";

function starObject(overrides: Partial<ShapeObject> = {}): ShapeObject {
  return {
    id: "star-1",
    type: "shape",
    shapeKind: "star",
    x: 10,
    y: 20,
    width: 100,
    height: 100,
    rotationDeg: 0,
    opacity: 1,
    locked: false,
    visible: true,
    wrap: { mode: "none", marginPt: 6 },
    starPoints: 5,
    starInnerRadiusRatio: 0.5,
    fillColor: "#fbbf24",
    strokeColor: null,
    strokeWidthPt: 0,
    ...overrides,
  } as ShapeObject;
}

function documentWith(object: ShapeObject): Document {
  return {
    schemaVersion: 1,
    id: "star-controls",
    title: "Star controls",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
      bleedPt: 9,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {},
    masterPages: {},
    pages: [{ id: "page-1", objects: [object] }],
    assets: [],
  } as unknown as Document;
}

describe("clampStarPoints", () => {
  it("rounds to the nearest integer and keeps a valid count unchanged", () => {
    expect(clampStarPoints(5)).toBe(5);
    expect(clampStarPoints(6.4)).toBe(6);
    expect(clampStarPoints(6.6)).toBe(7);
  });

  it("clamps below and above the schema's 3..50 range", () => {
    expect(clampStarPoints(2)).toBe(MIN_STAR_POINTS);
    expect(clampStarPoints(0)).toBe(MIN_STAR_POINTS);
    expect(clampStarPoints(-9)).toBe(MIN_STAR_POINTS);
    expect(clampStarPoints(51)).toBe(MAX_STAR_POINTS);
    expect(clampStarPoints(999)).toBe(MAX_STAR_POINTS);
  });

  it("falls back to the default for a non-finite value", () => {
    expect(clampStarPoints(Number.NaN)).toBe(DEFAULT_STAR_POINTS);
    expect(clampStarPoints(Number.POSITIVE_INFINITY)).toBe(DEFAULT_STAR_POINTS);
  });
});

describe("clampStarInnerRadiusRatio", () => {
  it("keeps a ratio already inside the open (0, 1) interval", () => {
    expect(clampStarInnerRadiusRatio(0.35)).toBe(0.35);
    expect(clampStarInnerRadiusRatio(0.5)).toBe(0.5);
    expect(clampStarInnerRadiusRatio(0.999)).toBe(0.999);
  });

  it("rounds honest UI noise but never lands on a closed endpoint", () => {
    expect(clampStarInnerRadiusRatio(0.12345)).toBe(0.123);
    // 0.9999 rounds to 1.0, which the schema rejects — the clamp must catch it.
    expect(clampStarInnerRadiusRatio(0.9999)).toBeLessThan(
      MAX_STAR_INNER_RADIUS_RATIO + Number.EPSILON,
    );
    expect(clampStarInnerRadiusRatio(0.9999)).toBeLessThan(1);
    expect(clampStarInnerRadiusRatio(0.9999)).toBeGreaterThan(0);
  });

  it("clamps the endpoints and out-of-range values into (0, 1)", () => {
    expect(clampStarInnerRadiusRatio(0)).toBe(MIN_STAR_INNER_RADIUS_RATIO);
    expect(clampStarInnerRadiusRatio(-1)).toBe(MIN_STAR_INNER_RADIUS_RATIO);
    expect(clampStarInnerRadiusRatio(1)).toBe(MAX_STAR_INNER_RADIUS_RATIO);
    expect(clampStarInnerRadiusRatio(3)).toBe(MAX_STAR_INNER_RADIUS_RATIO);
    expect(MIN_STAR_INNER_RADIUS_RATIO).toBeGreaterThan(0);
    expect(MAX_STAR_INNER_RADIUS_RATIO).toBeLessThan(1);
  });

  it("falls back to the default for a non-finite value", () => {
    expect(clampStarInnerRadiusRatio(Number.NaN)).toBe(DEFAULT_STAR_INNER_RADIUS_RATIO);
  });
});

describe("starGeometryOf", () => {
  it("reads the shape's stored geometry", () => {
    expect(starGeometryOf(starObject({ starPoints: 7, starInnerRadiusRatio: 0.25 }))).toEqual({
      points: 7,
      innerRadiusRatio: 0.25,
    });
  });

  it("falls back to the create-defaults when the fields are absent", () => {
    const bare = starObject({ starPoints: undefined, starInnerRadiusRatio: undefined });
    expect(starGeometryOf(bare)).toEqual({
      points: DEFAULT_STAR_POINTS,
      innerRadiusRatio: DEFAULT_STAR_INNER_RADIUS_RATIO,
    });
  });
});

describe("starGeometryCommand", () => {
  it("builds a SetObjectStyle that writes both clamped fields", () => {
    const command = starGeometryCommand("page-1", starObject(), {
      points: 8,
      innerRadiusRatio: 0.3,
    });
    expect(command).toEqual({
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "star-1",
      style: { starPoints: 8, starInnerRadiusRatio: 0.3 },
    });
  });

  it("keeps the untouched field and clamps the edited one", () => {
    const command = starGeometryCommand("page-1", starObject(), { innerRadiusRatio: 1 });
    expect(command?.style).toEqual({
      starPoints: 5,
      starInnerRadiusRatio: MAX_STAR_INNER_RADIUS_RATIO,
    });
  });

  it("returns null when the (clamped) patch changes nothing", () => {
    expect(
      starGeometryCommand("page-1", starObject(), { points: 5, innerRadiusRatio: 0.5 }),
    ).toBeNull();
    // 5.4 clamps to 5, i.e. still a no-op.
    expect(starGeometryCommand("page-1", starObject(), { points: 5.4 })).toBeNull();
  });
});

describe("starGeometryCommand through the document store", () => {
  it("changes the star, keeps the document valid, and undoes to the exact previous JSON", () => {
    const original = documentWith(starObject());
    const before = JSON.stringify(original);
    const store = new DocumentStore({ initialDocument: original });

    const command = starGeometryCommand("page-1", starObject(), {
      points: 9,
      innerRadiusRatio: 0.2,
    });
    if (command === null) throw new Error("expected a command");
    store.execute(command);

    const star = store.getDocument().pages[0]!.objects[0] as ShapeObject;
    expect(star.starPoints).toBe(9);
    expect(star.starInnerRadiusRatio).toBe(0.2);
    expect(validateDocument(store.getDocument())).toEqual([]);

    store.undo();
    expect(JSON.stringify(store.getDocument())).toBe(before);
  });
});
