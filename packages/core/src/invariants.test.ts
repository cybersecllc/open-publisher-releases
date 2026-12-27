import { describe, expect, it } from "vitest";
import {
  TableObjectSchema,
  type TableObject,
  type Document,
  type ImageFrameObject,
  type ShapeObject,
  type TextFrameObject,
} from "./schema.js";
import { assertValidDocument, validateDocument } from "./invariants.js";

// ---------------------------------------------------------------------------------------------
// Factories: a valid document and one broken document per case.
// ---------------------------------------------------------------------------------------------

function makeStory(id: string): Document["stories"][string] {
  return {
    id,
    paragraphs: [
      {
        id: `${id}-p1`,
        runs: [{ text: "Hello" }],
      },
    ],
  };
}

function makeTextFrame(
  id: string,
  storyId: string,
  extra: Partial<TextFrameObject> = {},
): TextFrameObject {
  return {
    id,
    type: "text",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    storyId,
    prevFrameId: null,
    nextFrameId: null,
    paddingPt: { top: 0, right: 0, bottom: 0, left: 0 },
    columns: 1,
    columnGutterPt: 12,
    verticalAlign: "top",
    strokeWidthPt: 0,
    ...BASE_OBJECT_DEFAULTS,
    ...extra,
  };
}

function makeImageFrame(
  id: string,
  assetId: string,
  extra: Partial<ImageFrameObject> = {},
): ImageFrameObject {
  return {
    id,
    type: "image",
    x: 0,
    y: 0,
    width: 100,
    height: 80,
    assetId,
    fit: "contain",
    cropOffsetX: 0,
    cropOffsetY: 0,
    scale: 1,
    cornerRadiusPt: 0,
    strokeWidthPt: 0,
    // Defaulted by the #211 schema; a typed fixture must carry it.
    maskShape: "none",
    ...BASE_OBJECT_DEFAULTS,
    ...extra,
  };
}

function makeShape(
  id: string,
  shapeKind: ShapeObject["shapeKind"],
  extra: Partial<ShapeObject> = {},
): ShapeObject {
  return {
    id,
    type: "shape",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    shapeKind,
    strokeWidthPt: 0,
    ...BASE_OBJECT_DEFAULTS,
    ...extra,
  };
}

function makeTable(id: string, rows = 2, cols = 3, extra: Partial<TableObject> = {}): TableObject {
  const cells = Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c) => ({
      text: `${id}-${r}-${c}`,
      style: {},
      align: "left" as const,
    })),
  );
  return {
    id,
    type: "table",
    x: 0,
    y: 0,
    width: 300,
    height: 100,
    rows,
    cols,
    colWidthsPt: Array.from({ length: cols }, () => 100),
    rowHeightsPt: Array.from({ length: rows }, () => 50),
    cells,
    cellPaddingPt: 4,
    headerRows: 0,
    borderColor: "#000000",
    borderWidthPt: 1,
    ...BASE_OBJECT_DEFAULTS,
    ...extra,
  };
}

/** The base-object fields whose Zod defaults make them required in the inferred output type. */
const BASE_OBJECT_DEFAULTS = {
  rotationDeg: 0,
  opacity: 1,
  locked: false,
  visible: true,
  wrap: { mode: "none", marginPt: 6 },
  shadow: null,
} as const;

/** A document that satisfies every invariant. */
function makeValidDocument(): Document {
  return {
    schemaVersion: 1,
    id: "doc-1",
    title: "Test document",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 72, bottom: 72, inside: 72, outside: 72 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: { "story-1": makeStory("story-1"), "story-2": makeStory("story-2") },
    masterPages: {
      "master-1": { id: "master-1", name: "Master 1", objects: [makeShape("m-rect", "rect")] },
    },
    pages: [
      {
        id: "page-1",
        masterPageId: "master-1",
        objects: [makeTextFrame("f1", "story-1"), makeImageFrame("img-1", "asset-1")],
        guides: [],
        panelLabels: [],
      },
      {
        id: "page-2",
        masterPageId: null,
        objects: [makeShape("s-line", "line", { width: 0, height: 120 }), makeTable("t1", 2, 3)],
        guides: [{ id: "g1", axis: "x", positionPt: 100 }],
        panelLabels: [],
      },
    ],
    assets: {
      "asset-1": {
        id: "asset-1",
        filename: "photo.png",
        mimeType: "image/png",
        sha256: "ab".repeat(32),
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe("validateDocument", () => {
  it("returns [] for a valid document (including a line with one zero axis)", () => {
    expect(validateDocument(makeValidDocument())).toEqual([]);
  });

  it("accepts a paragraph style whose characterStyleId resolves", () => {
    const doc = makeValidDocument();
    doc.styles = {
      paragraph: { body: { id: "body", name: "Body", characterStyleId: "accent" } },
      character: { accent: { id: "accent", name: "Accent", color: "#ff0000" } },
    };
    expect(validateDocument(doc)).toEqual([]);
  });

  it("reports a dangling paragraph-style characterStyleId", () => {
    const doc = makeValidDocument();
    doc.styles = {
      paragraph: { body: { id: "body", name: "Body", characterStyleId: "gone" } },
      character: { accent: { id: "accent", name: "Accent", color: "#ff0000" } },
    };
    expect(validateDocument(doc)).toEqual([
      {
        code: "missing-character-style",
        path: ["styles", "paragraph", "body", "characterStyleId"],
        message: 'Paragraph style "body" references missing character style "gone"',
      },
    ]);
  });

  it("reports a 3-frame cycle that crosses pages, exactly once, at the frame that closes the loop", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    const page2 = doc.pages[1];
    if (page1 === undefined || page2 === undefined) throw new Error("factory bug");
    // c1 (page 1) → c2 (page 2) → c3 (page 2) → c1, with symmetric prev pointers and one shared story.
    page1.objects = [makeTextFrame("c1", "story-1", { nextFrameId: "c2", prevFrameId: "c3" })];
    page2.objects = [
      makeTextFrame("c2", "story-1", { prevFrameId: "c1", nextFrameId: "c3" }),
      makeTextFrame("c3", "story-1", { prevFrameId: "c2", nextFrameId: "c1" }),
    ];

    expect(validateDocument(doc)).toEqual([
      {
        code: "frame-cycle",
        path: ["pages", 1, "objects", 1],
        message: "Linked frames form a cycle: c1 → c2 → c3 → c1",
      },
    ]);
  });

  it("reports a cycle entered from a non-cycle frame, plus the (inherently) asymmetric entry link", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    const page2 = doc.pages[1];
    if (page1 === undefined || page2 === undefined) throw new Error("factory bug");
    // d1 → c1, and c1 → c2 → c3 → c1 is a 3-cycle with symmetric prev pointers. A doubly-linked
    // list cannot express two incoming next-pointers, so the d1 → c1 entry is asymmetric by
    // construction: c1's prev points at c3 (the cycle's back edge), not at d1.
    page1.objects = [makeTextFrame("d1", "story-1", { nextFrameId: "c1" })];
    page2.objects = [
      makeTextFrame("c1", "story-1", { prevFrameId: "c3", nextFrameId: "c2" }),
      makeTextFrame("c2", "story-1", { prevFrameId: "c1", nextFrameId: "c3" }),
      makeTextFrame("c3", "story-1", { prevFrameId: "c2", nextFrameId: "c1" }),
    ];

    expect(validateDocument(doc)).toEqual([
      {
        code: "frame-cycle",
        path: ["pages", 1, "objects", 2],
        message: "Linked frames form a cycle: c1 → c2 → c3 → c1",
      },
      {
        code: "asymmetric-frame-link",
        path: ["pages", 0, "objects", 0],
        message:
          'Frame "d1" points to "c1" via nextFrameId but "c1".prevFrameId is "c3" (expected "d1")',
      },
    ]);
  });

  it("reports an asymmetric link when only one direction is set", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    const page2 = doc.pages[1];
    if (page1 === undefined || page2 === undefined) throw new Error("factory bug");
    page1.objects = [makeTextFrame("a1", "story-1", { nextFrameId: "a2" })];
    page2.objects = [makeTextFrame("a2", "story-1")]; // prevFrameId left as null

    expect(validateDocument(doc)).toEqual([
      {
        code: "asymmetric-frame-link",
        path: ["pages", 0, "objects", 0],
        message:
          'Frame "a1" points to "a2" via nextFrameId but "a2".prevFrameId is null (expected "a1")',
      },
    ]);
  });

  it("reports both directions of a broken link, one violation per owning frame", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    const page2 = doc.pages[1];
    if (page1 === undefined || page2 === undefined) throw new Error("factory bug");
    // a1 → a2 but a2's prev points at a third frame a3, which points at nothing.
    page1.objects = [makeTextFrame("a1", "story-1", { nextFrameId: "a2" })];
    page2.objects = [
      makeTextFrame("a2", "story-1", { prevFrameId: "a3" }),
      makeTextFrame("a3", "story-1"),
    ];

    expect(validateDocument(doc)).toEqual([
      {
        code: "asymmetric-frame-link",
        path: ["pages", 0, "objects", 0],
        message:
          'Frame "a1" points to "a2" via nextFrameId but "a2".prevFrameId is "a3" (expected "a1")',
      },
      {
        code: "asymmetric-frame-link",
        path: ["pages", 1, "objects", 0],
        message:
          'Frame "a2" points to "a3" via prevFrameId but "a3".nextFrameId is null (expected "a2")',
      },
    ]);
  });

  it("reports linked frames that do not share the same story", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    const page2 = doc.pages[1];
    if (page1 === undefined || page2 === undefined) throw new Error("factory bug");
    page1.objects = [makeTextFrame("b1", "story-1", { nextFrameId: "b2" })];
    page2.objects = [makeTextFrame("b2", "story-2", { prevFrameId: "b1" })];

    expect(validateDocument(doc)).toEqual([
      {
        code: "frame-story-mismatch",
        path: ["pages", 0, "objects", 0],
        message: 'Linked frames "b1" and "b2" must share one story (got "story-1" vs "story-2")',
      },
    ]);
  });

  it("reports a text frame referencing a missing story", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    if (page1 === undefined) throw new Error("factory bug");
    page1.objects = [makeTextFrame("f1", "ghost-story")];

    expect(validateDocument(doc)).toEqual([
      {
        code: "missing-story",
        path: ["pages", 0, "objects", 0],
        message: 'Text frame "f1" references missing story "ghost-story"',
      },
    ]);
  });

  it("reports an image frame referencing a missing asset", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    if (page1 === undefined) throw new Error("factory bug");
    page1.objects = [makeImageFrame("img-1", "ghost-asset")];

    expect(validateDocument(doc)).toEqual([
      {
        code: "missing-asset",
        path: ["pages", 0, "objects", 0],
        message: 'Image frame "img-1" references missing asset "ghost-asset"',
      },
    ]);
  });

  it("reports a page referencing a missing master page", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    if (page1 === undefined) throw new Error("factory bug");
    page1.masterPageId = "ghost-master";

    expect(validateDocument(doc)).toEqual([
      {
        code: "missing-master-page",
        path: ["pages", 0, "masterPageId"],
        message: 'Page "page-1" references missing master page "ghost-master"',
      },
    ]);
  });

  it("reports zero/negative page dimensions", () => {
    const doc = makeValidDocument();
    doc.pageSetup.widthPt = 0;
    doc.pageSetup.heightPt = -12;

    expect(validateDocument(doc)).toEqual([
      {
        code: "bad-page-dimension",
        path: ["pageSetup", "widthPt"],
        message: "Page width must be a finite number > 0 pt (got 0)",
      },
      {
        code: "bad-page-dimension",
        path: ["pageSetup", "heightPt"],
        message: "Page height must be a finite number > 0 pt (got -12)",
      },
    ]);
  });

  it("reports an object width of 0 on a text frame", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    if (page1 === undefined) throw new Error("factory bug");
    page1.objects = [makeTextFrame("f1", "story-1", { width: 0 })];

    expect(validateDocument(doc)).toEqual([
      {
        code: "bad-object-dimension",
        path: ["pages", 0, "objects", 0, "width"],
        message: 'Object "f1" width must be a finite number >= 1 pt (got 0)',
      },
    ]);
  });

  it("allows a line/arrow with exactly one zero axis but rejects zero on both", () => {
    const okDoc = makeValidDocument();
    const okPage = okDoc.pages[1];
    if (okPage === undefined) throw new Error("factory bug");
    okPage.objects = [makeShape("s-arrow", "arrow", { width: 200, height: 0 })];
    expect(validateDocument(okDoc)).toEqual([]);

    const badDoc = makeValidDocument();
    const badPage = badDoc.pages[1];
    if (badPage === undefined) throw new Error("factory bug");
    badPage.objects = [makeShape("s-line", "line", { width: 0, height: 0 })];

    expect(validateDocument(badDoc)).toEqual([
      {
        code: "bad-object-dimension",
        path: ["pages", 1, "objects", 0, "width"],
        message: "Line/arrow width must be >= 1 pt or exactly 0 when the height is >= 1 pt (got 0)",
      },
      {
        code: "bad-object-dimension",
        path: ["pages", 1, "objects", 0, "height"],
        message: "Line/arrow height must be >= 1 pt or exactly 0 when the width is >= 1 pt (got 0)",
      },
    ]);
  });

  it("does not grant the zero-axis exception to non-line shapes", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    page2.objects = [makeShape("s-rect", "rect", { height: 0 })];

    expect(validateDocument(doc)).toEqual([
      {
        code: "bad-object-dimension",
        path: ["pages", 1, "objects", 0, "height"],
        message: 'Object "s-rect" height must be a finite number >= 1 pt (got 0)',
      },
    ]);
  });

  it("reports a violation inside a group child with a nested path", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    if (page1 === undefined) throw new Error("factory bug");
    page1.objects = [
      {
        id: "grp-1",
        type: "group",
        x: 0,
        y: 0,
        width: 200,
        height: 200,
        children: [makeShape("g-rect", "rect"), makeShape("g-text", "rect", { width: 0 })],
        ...BASE_OBJECT_DEFAULTS,
      },
    ];

    expect(validateDocument(doc)).toEqual([
      {
        code: "bad-object-dimension",
        path: ["pages", 0, "objects", 0, "children", 1, "width"],
        message: 'Object "g-text" width must be a finite number >= 1 pt (got 0)',
      },
    ]);
  });

  it("reports opacity outside [0, 1]", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    if (page1 === undefined) throw new Error("factory bug");
    page1.objects = [makeTextFrame("f1", "story-1", { opacity: 1.5 })];

    expect(validateDocument(doc)).toEqual([
      {
        code: "bad-opacity",
        path: ["pages", 0, "objects", 0, "opacity"],
        message: 'Object "f1" opacity must be within [0, 1] (got 1.5)',
      },
    ]);
  });

  it("reports negative stroke and border widths", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    page2.objects = [
      makeShape("s-rect", "rect", { strokeWidthPt: -1 }),
      makeTable("t1", 2, 3, { borderWidthPt: -1 }),
    ];

    expect(validateDocument(doc)).toEqual([
      {
        code: "bad-stroke-width",
        path: ["pages", 1, "objects", 0, "strokeWidthPt"],
        message: 'Object "s-rect" strokeWidthPt must be >= 0 (got -1)',
      },
      {
        code: "bad-stroke-width",
        path: ["pages", 1, "objects", 1, "borderWidthPt"],
        message: 'Table "t1" borderWidthPt must be >= 0 (got -1)',
      },
    ]);
  });

  it("reports a table whose column widths disagree with its declared column count", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    page2.objects = [makeTable("t1", 2, 3, { colWidthsPt: [100, 100] })];

    expect(validateDocument(doc)).toEqual([
      {
        code: "table-shape-mismatch",
        path: ["pages", 1, "objects", 0, "colWidthsPt"],
        message: 'Table "t1" declares 3 columns but colWidthsPt has 2 entries',
      },
    ]);
  });

  it("reports a table whose row heights disagree with its declared row count", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    page2.objects = [makeTable("t1", 2, 3, { rowHeightsPt: [50] })];

    expect(validateDocument(doc)).toEqual([
      {
        code: "table-shape-mismatch",
        path: ["pages", 1, "objects", 0, "rowHeightsPt"],
        message: 'Table "t1" declares 2 rows but rowHeightsPt has 1 entries',
      },
    ]);
  });

  it("reports a table whose cells matrix is missing rows or ragged", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    // Declares 2x3; provides 1 row with only 2 cells.
    const table = makeTable("t1", 2, 3);
    table.cells = [
      [
        { text: "a", style: {}, align: "left" },
        { text: "b", style: {}, align: "left" },
      ],
    ];
    page2.objects = [table];

    expect(validateDocument(doc)).toEqual([
      {
        code: "table-shape-mismatch",
        path: ["pages", 1, "objects", 0, "cells"],
        message: 'Table "t1" declares 2 rows but cells has 1',
      },
      {
        code: "table-shape-mismatch",
        path: ["pages", 1, "objects", 0, "cells", 0],
        message: 'Table "t1" declares 3 columns but row 0 of cells has 2',
      },
    ]);
  });

  it("reports a merged cell whose span runs past the declared grid", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    const table = makeTable("t1", 2, 3);
    table.cells[1]![2]!.span = { rows: 2, cols: 2 };
    page2.objects = [table];

    expect(validateDocument(doc)).toEqual([
      {
        code: "bad-table-span",
        path: ["pages", 1, "objects", 0, "cells", 1, 2, "span"],
        message: 'Table "t1" cell at row 1, column 2 spans 2x2, which runs past the 2x3 grid',
      },
    ]);
  });

  it("reports two merged cells whose spans overlap", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    const table = makeTable("t1", 2, 3);
    table.cells[0]![0]!.span = { rows: 2, cols: 2 };
    table.cells[1]![1]!.span = { rows: 1, cols: 2 };
    page2.objects = [table];

    expect(validateDocument(doc)).toEqual([
      {
        code: "bad-table-span",
        path: ["pages", 1, "objects", 0, "cells", 1, 1, "span"],
        message:
          'Table "t1" cell at row 1, column 1 is covered by the merged cell at 0,0 and again by the one at 1,1',
      },
    ]);
  });

  it("accepts a merged cell whose span fits the grid", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    const table = makeTable("t1", 2, 3);
    table.cells[0]![0]!.span = { rows: 2, cols: 3, anchorText: "t1-0-0" };
    page2.objects = [table];

    expect(validateDocument(doc)).toEqual([]);
  });

  it("reports a table whose headerRows exceeds its row count (#637)", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    page2.objects = [makeTable("t1", 2, 3, { headerRows: 3 })];

    expect(validateDocument(doc)).toEqual([
      {
        code: "bad-table-header-rows",
        path: ["pages", 1, "objects", 0, "headerRows"],
        message: 'Table "t1" declares 3 header rows but has only 2 rows',
      },
    ]);
  });

  it("accepts headerRows equal to the row count and defaults a missing field to 0", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    page2.objects = [makeTable("t1", 2, 3, { headerRows: 2 })];
    expect(validateDocument(doc)).toEqual([]);

    const raw = JSON.parse(JSON.stringify(makeTable("t2", 2, 3))) as Record<string, unknown>;
    delete raw.headerRows;
    expect(TableObjectSchema.parse(raw).headerRows).toBe(0);
  });

  it("rejects a negative or fractional headerRows in the schema (#637)", () => {
    const table = makeTable("t1", 2, 3);
    expect(TableObjectSchema.safeParse({ ...table, headerRows: -1 }).success).toBe(false);
    expect(TableObjectSchema.safeParse({ ...table, headerRows: 1.5 }).success).toBe(false);
  });

  it("reports a polygon with fewer than 3 sides", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    page2.objects = [makeShape("s-poly", "polygon", { polygonSides: 2 })];

    expect(validateDocument(doc)).toEqual([
      {
        code: "bad-polygon-sides",
        path: ["pages", 1, "objects", 0, "polygonSides"],
        message: "Polygon must have an integer number of sides >= 3 (got 2)",
      },
    ]);
  });

  it("reports a polygon without polygonSides as valid (the rule only applies when present)", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    page2.objects = [makeShape("s-poly", "polygon")];

    expect(validateDocument(doc)).toEqual([]);
  });

  it("reports two objects with the same id on one page", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    if (page1 === undefined) throw new Error("factory bug");
    page1.objects = [makeShape("s-rect", "rect"), makeShape("s-rect", "ellipse")];

    expect(validateDocument(doc)).toEqual([
      {
        code: "duplicate-object-id",
        path: ["pages", 0, "objects", 1],
        message:
          'Object id "s-rect" is used more than once on this page (first at pages.0.objects.0)',
      },
    ]);
  });

  it("sees a duplicate id across a group boundary on the same page", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    if (page1 === undefined) throw new Error("factory bug");
    page1.objects = [
      makeShape("s-rect", "rect"),
      {
        id: "grp-1",
        type: "group",
        x: 0,
        y: 0,
        width: 200,
        height: 200,
        children: [makeShape("s-rect", "ellipse")],
        ...BASE_OBJECT_DEFAULTS,
      },
    ];

    expect(validateDocument(doc)).toEqual([
      {
        code: "duplicate-object-id",
        path: ["pages", 0, "objects", 1, "children", 0],
        message:
          'Object id "s-rect" is used more than once on this page (first at pages.0.objects.0)',
      },
    ]);
  });

  it("allows the same object id on different pages", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    const page2 = doc.pages[1];
    if (page1 === undefined || page2 === undefined) throw new Error("factory bug");
    page1.objects = [makeShape("s-rect", "rect")];
    page2.objects = [makeShape("s-rect", "rect")];

    expect(validateDocument(doc)).toEqual([]);
  });

  it("reports two pages with the same id, at the later page", () => {
    const doc = makeValidDocument();
    const page2 = doc.pages[1];
    if (page2 === undefined) throw new Error("factory bug");
    page2.id = "page-1";

    expect(validateDocument(doc)).toEqual([
      {
        code: "duplicate-page-id",
        path: ["pages", 1],
        message: 'Page id "page-1" is used more than once (first at pages.0)',
      },
    ]);
  });

  it("never throws, no matter how broken the document is", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    const page2 = doc.pages[1];
    if (page1 === undefined || page2 === undefined) throw new Error("factory bug");
    doc.pageSetup.widthPt = 0;
    doc.pageSetup.heightPt = Number.NaN;
    page1.masterPageId = "ghost";
    page1.objects = [
      makeTextFrame("f1", "ghost-story", {
        opacity: 2,
        strokeWidthPt: -5,
        width: 0,
        height: -1,
      }),
    ];
    page2.objects = [makeShape("s-rect", "rect", { opacity: -0.1 })];

    const violations = validateDocument(doc);
    expect(violations.length).toBeGreaterThan(0);
    const codes = new Set(violations.map((v) => v.code));
    for (const expected of [
      "bad-page-dimension",
      "missing-master-page",
      "missing-story",
      "bad-object-dimension",
      "bad-opacity",
      "bad-stroke-width",
    ] as const) {
      expect(codes).toContain(expected);
    }
    for (const violation of violations) {
      expect(violation.path).toEqual(expect.any(Array));
      expect(violation.message).toEqual(expect.any(String));
    }
  });
});

describe("assertValidDocument", () => {
  it("returns silently for a valid document", () => {
    expect(() => assertValidDocument(makeValidDocument())).not.toThrow();
  });

  it("throws with every violation formatted, one per line", () => {
    const doc = makeValidDocument();
    const page1 = doc.pages[0];
    if (page1 === undefined) throw new Error("factory bug");
    page1.objects = [
      makeTextFrame("f1", "ghost-story", { nextFrameId: "f2", opacity: 2 }),
      makeTextFrame("f2", "story-1"),
    ];

    expect(() => assertValidDocument(doc)).toThrow(
      new RegExp(
        [
          "Document violates invariants \\(4 found\\):",
          '- bad-opacity at pages\\.0\\.objects\\.0\\.opacity: Object "f1" opacity must be within \\[0, 1\\] \\(got 2\\)',
          '- missing-story at pages\\.0\\.objects\\.0: Text frame "f1" references missing story "ghost-story"',
          '- asymmetric-frame-link at pages\\.0\\.objects\\.0: Frame "f1" points to "f2" via nextFrameId but "f2"\\.prevFrameId is null \\(expected "f1"\\)',
          '- frame-story-mismatch at pages\\.0\\.objects\\.0: Linked frames "f1" and "f2" must share one story \\(got "ghost-story" vs "story-1"\\)',
        ].join("\n"),
      ),
    );
  });
});
