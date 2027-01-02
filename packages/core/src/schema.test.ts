import { describe, expect, it } from "vitest";
import { validateDocument } from "./invariants.js";
import { DocumentSchema, parseDocument } from "./schema.js";

/**
 * Fixtures are deliberately untyped (`unknown`): a schema test must be able to feed *invalid*
 * documents, and typing them as `Document` would make the type system reject the very cases the
 * validator exists to catch.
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

const textFrame = {
  id: "frame-1",
  type: "text",
  x: 54,
  y: 54,
  width: 200,
  height: 100,
  storyId: "story-1",
};

describe("DocumentSchema", () => {
  it("parses a minimal document and applies documented defaults", () => {
    const doc = parseDocument(baseDoc());

    expect(doc.schemaVersion).toBe(1);
    expect(doc.displayUnit).toBe("pt");
    expect(doc.pageSetup.facingPages).toBe(false);
    expect(doc.pageSetup.bleedPt).toBe(0);
    expect(doc.pageSetup.columns).toEqual({ count: 1, gutterPt: 12 });
    expect(doc.styles).toEqual({ paragraph: {}, character: {} });
    expect(doc.masterPages).toEqual({});
    expect(doc.assets).toEqual({});
  });

  it("parses a document containing every object type, including nested groups", () => {
    const doc = parseDocument(
      baseDoc({
        stories: {
          "story-1": {
            id: "story-1",
            paragraphs: [
              {
                id: "p-1",
                align: "justify",
                lineHeight: 1.25,
                runs: [{ text: "Hello ", fontWeight: 700 }, { text: "world" }],
              },
            ],
          },
        },
        assets: {
          "asset-1": {
            id: "asset-1",
            filename: "logo.png",
            mimeType: "image/png",
            widthPx: 400,
            heightPx: 200,
            sha256: "a".repeat(64),
          },
        },
        pages: [
          {
            id: "page-1",
            objects: [
              textFrame,
              {
                id: "image-1",
                type: "image",
                x: 10,
                y: 10,
                width: 120,
                height: 60,
                assetId: "asset-1",
              },
              {
                id: "shape-1",
                type: "shape",
                x: 0,
                y: 0,
                width: 50,
                height: 50,
                shapeKind: "ellipse",
              },
              {
                id: "table-1",
                type: "table",
                x: 0,
                y: 0,
                width: 200,
                height: 100,
                rows: 1,
                cols: 2,
                colWidthsPt: [100, 100],
                rowHeightsPt: [20],
                cells: [[{ text: "A" }, { text: "B" }]],
                borderColor: "#000000",
              },
              {
                id: "group-1",
                type: "group",
                x: 0,
                y: 0,
                width: 100,
                height: 100,
                children: [{ ...textFrame, id: "frame-in-group", x: 0, y: 0 }],
              },
            ],
          },
        ],
      }),
    );

    const objects = doc.pages[0]?.objects ?? [];
    expect(objects.map((object) => object.type)).toEqual([
      "text",
      "image",
      "shape",
      "table",
      "group",
    ]);

    const group = objects[4];
    expect(group?.type).toBe("group");
    if (group?.type === "group") {
      expect(group.children[0]?.type).toBe("text");
    }

    const image = objects[1];
    expect(image?.type === "image" && image.fit).toBe("contain");
    // #211: an image frame authored before the mask field existed parses with `none`.
    expect(image?.type === "image" && image.maskShape).toBe("none");
    const table = objects[3];
    expect(table?.type === "table" && table.cells[0]?.[1]?.align).toBe("left");
  });

  it("defaults maskShape to none and accepts every documented image mask", () => {
    const image = (maskShape?: string): Record<string, unknown> => ({
      id: "img-1",
      type: "image",
      x: 10,
      y: 10,
      width: 100,
      height: 100,
      assetId: "asset-1",
      ...(maskShape === undefined ? {} : { maskShape }),
    });
    const withImage = (object: Record<string, unknown>): unknown =>
      parseDocument(baseDoc({ pages: [{ id: "page-1", objects: [object] }] }));

    const parsed = withImage(image()) as {
      pages: Array<{ objects: Array<{ maskShape: string }> }>;
    };
    expect(parsed.pages[0]?.objects[0]?.maskShape).toBe("none");

    for (const maskShape of ["circle", "rounded"] as const) {
      const shaped = withImage(image(maskShape)) as {
        pages: Array<{ objects: Array<{ maskShape: string }> }>;
      };
      expect(shaped.pages[0]?.objects[0]?.maskShape).toBe(maskShape);
    }
  });

  it("rejects an unknown image mask shape", () => {
    expect(() =>
      parseDocument(
        baseDoc({
          pages: [
            {
              id: "page-1",
              objects: [
                {
                  id: "img-1",
                  type: "image",
                  x: 10,
                  y: 10,
                  width: 100,
                  height: 100,
                  assetId: "asset-1",
                  maskShape: "diamond",
                },
              ],
            },
          ],
        }),
      ),
    ).toThrow(/maskShape/);
  });

  it("rejects an unknown schema version with an actionable message", () => {
    expect(() => parseDocument(baseDoc({ schemaVersion: 2 }))).toThrow(/unsupported schemaVersion/);
  });

  it("rejects impossible geometry and opacity", () => {
    expect(() =>
      parseDocument(
        baseDoc({
          pageSetup: {
            widthPt: -1,
            heightPt: 792,
            margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
          },
        }),
      ),
    ).toThrow(/pageSetup\.widthPt/);

    expect(() =>
      parseDocument(
        baseDoc({ pages: [{ id: "page-1", objects: [{ ...textFrame, opacity: 2 }] }] }),
      ),
    ).toThrow(/opacity/);
  });

  it("keeps cross-field geometry rules out of the schema", () => {
    // A line may collapse one axis and a degenerate rectangle is structurally valid JSON for this
    // model; both are caught by `validateDocument` (M1 invariants), not by the structural schema.
    const line = {
      id: "line-1",
      type: "shape",
      shapeKind: "line",
      x: 0,
      y: 0,
      width: 100,
      height: 0,
    };
    expect(() =>
      DocumentSchema.parse(baseDoc({ pages: [{ id: "p", objects: [line] }] })),
    ).not.toThrow();

    const degenerateRect = { ...line, id: "rect-1", shapeKind: "rect" };
    expect(() =>
      DocumentSchema.parse(baseDoc({ pages: [{ id: "p", objects: [degenerateRect] }] })),
    ).not.toThrow();

    // The half the comment above only described: the structural schema accepts it, and the
    // invariant layer is what rejects a zero-height non-line shape (GUARDS 6).
    const degenerateDocument = parseDocument(
      baseDoc({ pages: [{ id: "p", objects: [degenerateRect] }] }),
    );
    expect(validateDocument(degenerateDocument)).toContainEqual(
      expect.objectContaining({ code: "bad-object-dimension" }),
    );
  });

  it("does not enforce table array lengths at the schema layer", () => {
    const table = {
      id: "table-1",
      type: "table",
      x: 0,
      y: 0,
      width: 200,
      height: 100,
      rows: 2,
      cols: 2,
      colWidthsPt: [100, 100],
      rowHeightsPt: [20],
      cells: [[{ text: "A" }, { text: "B" }]],
      borderColor: "#000000",
    };
    // Structural parse succeeds; `validateDocument` reports the row-height mismatch as a violation.
    expect(() =>
      DocumentSchema.parse(baseDoc({ pages: [{ id: "p", objects: [table] }] })),
    ).not.toThrow();
  });

  it("rejects malformed colours but leaves referential integrity to the invariant checker", () => {
    expect(() =>
      DocumentSchema.parse(
        baseDoc({ pages: [{ id: "p", objects: [{ ...textFrame, fillColor: "red" }] }] }),
      ),
    ).toThrow(/colour/);

    // Structural only: a dangling storyId is a document invariant, checked by `validateDocument`.
    expect(() =>
      DocumentSchema.parse(
        baseDoc({ pages: [{ id: "p", objects: [{ ...textFrame, storyId: "missing" }] }] }),
      ),
    ).not.toThrow();
  });
});
