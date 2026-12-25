import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";
import {
  applyCommand,
  CommandError,
  DocumentStore,
  parseDocument,
  validateDocument,
  type Document,
  type ShapeObject,
} from "@opub/core";

function baseDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "doc-1",
    title: "Star",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [{ id: "page-1", objects: [] }],
    ...overrides,
  };
}

const star = {
  id: "star-1",
  type: "shape",
  x: 20,
  y: 30,
  width: 120,
  height: 120,
  shapeKind: "star",
  starPoints: 5,
  starInnerRadiusRatio: 0.45,
  fillColor: "#ffcc00",
};

function docWith(objects: unknown[]): Record<string, unknown> {
  return baseDoc({ pages: [{ id: "page-1", objects }] });
}

function parsedStar(): Document {
  return parseDocument(docWith([star]));
}

function starObject(doc: Document): ShapeObject {
  const object = doc.pages[0]!.objects[0]!;
  expect(object.type).toBe("shape");
  return object as ShapeObject;
}

describe("star shape schema", () => {
  it("accepts a 5-point star and keeps both geometry fields", () => {
    const object = starObject(parsedStar());
    expect(object.shapeKind).toBe("star");
    expect(object.starPoints).toBe(5);
    expect(object.starInnerRadiusRatio).toBe(0.45);
    expect(object.strokeWidthPt).toBe(0);
  });

  it("accepts the 3..50 point range and ratios strictly inside (0, 1)", () => {
    for (const [points, ratio] of [
      [3, 0.05],
      [5, 0.95],
      [50, 0.5],
    ] as const) {
      const object = starObject(
        parseDocument(docWith([{ ...star, starPoints: points, starInnerRadiusRatio: ratio }])),
      );
      expect(object.starPoints).toBe(points);
      expect(object.starInnerRadiusRatio).toBe(ratio);
    }
  });

  it("rejects points = 2 (and other out-of-range point counts)", () => {
    expect(() => parseDocument(docWith([{ ...star, starPoints: 2 }]))).toThrow(/starPoints/);
    expect(() => parseDocument(docWith([{ ...star, starPoints: 51 }]))).toThrow(/starPoints/);
    expect(() => parseDocument(docWith([{ ...star, starPoints: 4.5 }]))).toThrow(/starPoints/);
  });

  it("rejects ratio 0, 1, 1.5 (and other out-of-range ratios)", () => {
    for (const ratio of [0, 1, 1.5, -0.1, Number.NaN]) {
      expect(
        () => parseDocument(docWith([{ ...star, starInnerRadiusRatio: ratio }])),
        `ratio ${ratio} must be rejected`,
      ).toThrow(/starInnerRadiusRatio/);
    }
  });

  it("leaves missing star geometry to the invariant layer", () => {
    // Structural schema: the fields are optional, matching `polygonSides`.
    const doc = parseDocument(
      docWith([{ ...star, starPoints: undefined, starInnerRadiusRatio: undefined }]),
    );
    const object = starObject(doc);
    expect(object.starPoints).toBeUndefined();
    expect(validateDocument(doc).map((violation) => violation.code)).toEqual([
      "missing-star-geometry",
      "missing-star-geometry",
    ]);
  });
});

describe("star shape invariants", () => {
  it("accepts a valid star with no violations", () => {
    expect(validateDocument(parsedStar())).toEqual([]);
  });

  it("reports out-of-range values in documents assembled without parseDocument", () => {
    const doc = parsedStar();
    const object = starObject(doc);
    object.starPoints = 2;
    object.starInnerRadiusRatio = 1.5;
    expect(validateDocument(doc)).toEqual([
      expect.objectContaining({
        code: "bad-star-points",
        path: ["pages", 0, "objects", 0, "starPoints"],
      }),
      expect.objectContaining({
        code: "bad-star-ratio",
        path: ["pages", 0, "objects", 0, "starInnerRadiusRatio"],
      }),
    ]);
  });

  it("reports ratio 0 and 1 as bad-star-ratio in documents assembled in memory", () => {
    for (const ratio of [0, 1]) {
      const doc = parsedStar();
      starObject(doc).starInnerRadiusRatio = ratio;
      expect(validateDocument(doc), `ratio ${ratio} must be reported`).toEqual([
        expect.objectContaining({
          code: "bad-star-ratio",
          path: ["pages", 0, "objects", 0, "starInnerRadiusRatio"],
        }),
      ]);
    }
  });

  it("requires finite positive size, like every other shape", () => {
    const doc = parsedStar();
    starObject(doc).width = 0;
    expect(validateDocument(doc)).toEqual([
      expect.objectContaining({
        code: "bad-object-dimension",
        path: ["pages", 0, "objects", 0, "width"],
      }),
    ]);
  });
});

describe("star shape command path", () => {
  it("SetObjectStyle converts a rectangle into a star, and undo restores the rectangle", () => {
    const start = parseDocument(
      docWith([
        {
          id: "shape-1",
          type: "shape",
          x: 10,
          y: 10,
          width: 100,
          height: 100,
          shapeKind: "rect",
        },
      ]),
    );
    const result = applyCommand(start, {
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "shape-1",
      style: { shapeKind: "star", starPoints: 5, starInnerRadiusRatio: 0.4 },
    });

    const object = starObject(result.document);
    expect(object.shapeKind).toBe("star");
    expect(object.starPoints).toBe(5);
    expect(object.starInnerRadiusRatio).toBe(0.4);
    expect(validateDocument(result.document)).toEqual([]);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
  });

  it("coalesces star point edits and undoes them exactly", () => {
    const start = parsedStar();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    store.execute({
      type: "SetObjectStyle",
      pageId: "page-1",
      objectId: "star-1",
      style: { starPoints: 8, starInnerRadiusRatio: 0.6 },
    });
    const after = store.getDocument();
    expect(starObject(after).starPoints).toBe(8);
    expect(validateDocument(after)).toEqual([]);
    expect(store.undo()).toEqual(start);
    expect(store.redo()).toEqual(after);
  });

  it("rejects invalid star geometry through the command engine, leaving the document untouched", () => {
    const start = parsedStar();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    let thrown: unknown;
    try {
      store.execute({
        type: "SetObjectStyle",
        pageId: "page-1",
        objectId: "star-1",
        style: { starInnerRadiusRatio: 1.5 },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CommandError);
    expect((thrown as CommandError).code).toBe("invalid-style");
    expect(store.getDocument()).toEqual(start);
    expect(store.historySize).toBe(0);
  });
});
