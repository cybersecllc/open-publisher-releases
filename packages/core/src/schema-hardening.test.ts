import { describe, expect, it } from "vitest";
import { DocumentSchema, IdSchema, MAX_GROUP_DEPTH, parseDocument } from "./schema.js";

/**
 * Hardening tests (issue #147): defensive bounds, prototype-key rejection and the group-nesting
 * cap that keeps `parseDocument` from overflowing the stack on a hostile `document.json`.
 */

function baseDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "doc-1",
    title: "Untitled",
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

const rect = (extra: Record<string, unknown> = {}) => ({
  id: "rect-1",
  type: "shape",
  shapeKind: "rect",
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  ...extra,
});

/** `depth` nested groups around one leaf rectangle. */
function nestedGroups(depth: number): unknown {
  let child: unknown = rect();
  for (let level = depth - 1; level >= 0; level--) {
    child = {
      id: `group-${level}`,
      type: "group",
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      children: [child],
    };
  }
  return child;
}

describe("IdSchema — prototype keys (#147)", () => {
  it.each(["__proto__", "constructor", "prototype"])("rejects the id %s", (id) => {
    expect(() => IdSchema.parse(id)).toThrow();
  });

  it("rejects a document whose id is a prototype key", () => {
    expect(() => parseDocument(baseDoc({ id: "__proto__" }))).toThrow(/id/);
  });

  it("rejects a story id and an object id that are prototype keys", () => {
    expect(() =>
      parseDocument(
        baseDoc({
          stories: { constructor: { id: "constructor", paragraphs: [] } },
        }),
      ),
    ).toThrow(/constructor/);

    expect(() =>
      parseDocument(baseDoc({ pages: [{ id: "p", objects: [{ ...rect(), id: "prototype" }] }] })),
    ).toThrow(/prototype/);
  });
});

describe("DocumentSchema — numeric and collection bounds (#147)", () => {
  it("caps polygonSides at 100", () => {
    const polygon = (sides: number) =>
      baseDoc({
        pages: [{ id: "p", objects: [rect({ shapeKind: "polygon", polygonSides: sides })] }],
      });
    expect(() => parseDocument(polygon(100))).not.toThrow();
    expect(() => parseDocument(polygon(101))).toThrow(/polygonSides/);
  });

  it("bounds pageSetup to 1..14400 pt", () => {
    // Margins of 0 pt keep the cross-field margins<page check out of the way of the size bound.
    const page = (widthPt: number) =>
      baseDoc({
        pageSetup: {
          widthPt,
          heightPt: 792,
          margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
        },
      });
    expect(() => parseDocument(page(1))).not.toThrow();
    expect(() => parseDocument(page(14400))).not.toThrow();
    expect(() => parseDocument(page(0.5))).toThrow(/pageSetup\.widthPt/);
    expect(() => parseDocument(page(14401))).toThrow(/pageSetup\.widthPt/);
  });

  it("rejects margins that consume or exceed the page", () => {
    expect(() =>
      parseDocument(
        baseDoc({
          pageSetup: {
            widthPt: 612,
            heightPt: 792,
            margins: { top: 400, bottom: 400, inside: 54, outside: 54 },
          },
        }),
      ),
    ).toThrow(/margins/);

    expect(() =>
      parseDocument(
        baseDoc({
          pageSetup: {
            widthPt: 612,
            heightPt: 792,
            margins: { top: 54, bottom: 54, inside: 300, outside: 400 },
          },
        }),
      ),
    ).toThrow(/margins/);
  });

  it("bounds fontSizePt to 0.1..2000 in styles and runs", () => {
    const styleDoc = (fontSizePt: number) =>
      baseDoc({
        styles: { paragraph: { body: { id: "body", name: "Body", fontSizePt } } },
      });
    expect(() => parseDocument(styleDoc(0.1))).not.toThrow();
    expect(() => parseDocument(styleDoc(2000))).not.toThrow();
    expect(() => parseDocument(styleDoc(0.05))).toThrow(/fontSizePt/);
    expect(() => parseDocument(styleDoc(2001))).toThrow(/fontSizePt/);

    const runDoc = (fontSizePt: number) =>
      baseDoc({
        stories: {
          s: { id: "s", paragraphs: [{ id: "p", runs: [{ text: "x", fontSizePt }] }] },
        },
      });
    expect(() => parseDocument(runDoc(0.05))).toThrow(/fontSizePt/);
  });

  it("bounds lineHeight to 0.1..50", () => {
    const styleDoc = (lineHeight: number) =>
      baseDoc({ styles: { paragraph: { body: { id: "body", name: "Body", lineHeight } } } });
    expect(() => parseDocument(styleDoc(0.1))).not.toThrow();
    expect(() => parseDocument(styleDoc(50))).not.toThrow();
    expect(() => parseDocument(styleDoc(0.05))).toThrow(/lineHeight/);
    expect(() => parseDocument(styleDoc(51))).toThrow(/lineHeight/);
  });

  it("caps page columns at 50 and text-frame columns at 50", () => {
    const margins = { top: 54, bottom: 54, inside: 54, outside: 54 };
    expect(() =>
      parseDocument(
        baseDoc({ pageSetup: { widthPt: 612, heightPt: 792, margins, columns: { count: 50 } } }),
      ),
    ).not.toThrow();
    expect(() =>
      parseDocument(
        baseDoc({ pageSetup: { widthPt: 612, heightPt: 792, margins, columns: { count: 51 } } }),
      ),
    ).toThrow(/columns/);

    const frame = (columns: number) =>
      baseDoc({
        stories: { s: { id: "s", paragraphs: [{ id: "p", runs: [] }] } },
        pages: [
          {
            id: "p",
            objects: [
              {
                id: "f",
                type: "text",
                x: 0,
                y: 0,
                width: 100,
                height: 100,
                storyId: "s",
                columns,
              },
            ],
          },
        ],
      });
    expect(() => parseDocument(frame(50))).not.toThrow();
    expect(() => parseDocument(frame(51))).toThrow(/columns/);
  });

  it("caps image scale at 1000", () => {
    const image = (scale: number) =>
      baseDoc({
        assets: {
          a: { id: "a", filename: "x.png", mimeType: "image/png", sha256: "a".repeat(64) },
        },
        pages: [
          {
            id: "p",
            objects: [
              { id: "i", type: "image", x: 0, y: 0, width: 10, height: 10, assetId: "a", scale },
            ],
          },
        ],
      });
    expect(() => parseDocument(image(1000))).not.toThrow();
    expect(() => parseDocument(image(1001))).toThrow(/scale/);
  });

  it("caps table rows and cols at 500", () => {
    const table = (rows: number, cols: number) =>
      baseDoc({
        pages: [
          {
            id: "p",
            objects: [
              {
                id: "t",
                type: "table",
                x: 0,
                y: 0,
                width: 100,
                height: 100,
                rows,
                cols,
                colWidthsPt: [],
                rowHeightsPt: [],
                cells: [],
                borderColor: "#000000",
              },
            ],
          },
        ],
      });
    expect(() => parseDocument(table(500, 500))).not.toThrow();
    expect(() => parseDocument(table(501, 1))).toThrow(/rows/);
    expect(() => parseDocument(table(1, 501))).toThrow(/cols/);
  });

  it("caps strokeDash at 32 entries and requires a positive sum when non-empty", () => {
    const dashed = (strokeDash: number[]) =>
      baseDoc({
        pages: [{ id: "p", objects: [rect({ strokeDash })] }],
      });
    expect(() => parseDocument(dashed(Array.from({ length: 32 }, () => 1)))).not.toThrow();
    expect(() => parseDocument(dashed(Array.from({ length: 33 }, () => 1)))).toThrow(/strokeDash/);
    expect(() => parseDocument(dashed([0, 0, 0]))).toThrow(/strokeDash/);
    expect(() => parseDocument(dashed([]))).not.toThrow();
  });

  it("caps asset ids to the container-safe charset", () => {
    const doc = (id: string) =>
      baseDoc({
        assets: { [id]: { id, filename: "x.png", mimeType: "image/png", sha256: "a".repeat(64) } },
      });
    expect(() => parseDocument(doc("asset_1-A"))).not.toThrow();
    expect(() => parseDocument(doc("../evil"))).toThrow(/assets/);
    expect(() => parseDocument(doc("a/b"))).toThrow(/assets/);
  });
});

describe("DocumentSchema — MAX_GROUP_DEPTH (#147)", () => {
  const withObjects = (objects: unknown[]) => baseDoc({ pages: [{ id: "p", objects }] });

  it("accepts groups nested exactly MAX_GROUP_DEPTH deep", () => {
    expect(() => parseDocument(withObjects([nestedGroups(MAX_GROUP_DEPTH)]))).not.toThrow();
  });

  it("rejects groups nested past MAX_GROUP_DEPTH without a RangeError", () => {
    let caught: unknown;
    try {
      parseDocument(withObjects([nestedGroups(MAX_GROUP_DEPTH + 1)]));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).not.toBe("RangeError");
    expect((caught as Error).message).toMatch(/MAX_GROUP_DEPTH|nesting depth/);
  });

  it("rejects a 5 000-deep group chain cleanly", () => {
    let caught: unknown;
    try {
      parseDocument(withObjects([nestedGroups(5000)]));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).not.toBe("RangeError");
    expect((caught as Error).message).toMatch(/MAX_GROUP_DEPTH|nesting depth/);
  });

  it("counts nesting in master pages too", () => {
    expect(() =>
      parseDocument(
        baseDoc({
          masterPages: {
            m: { id: "m", name: "M", objects: [nestedGroups(MAX_GROUP_DEPTH + 1)] },
          },
        }),
      ),
    ).toThrow(/MAX_GROUP_DEPTH|nesting depth/);
  });
});

describe("DocumentSchema — defaults still apply under the new bounds", () => {
  it("parses the minimal document unchanged", () => {
    const doc = DocumentSchema.parse(baseDoc());
    expect(doc.pageSetup.columns.count).toBe(1);
  });
});
