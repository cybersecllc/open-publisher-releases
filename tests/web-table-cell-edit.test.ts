/**
 * Slice 2 of #168: the canvas-side table cell model (hit-testing and single-line text).
 *
 * The model owns no text measurement: `@opub/layout` places every cell's glyphs, and the canvas
 * paints `LayoutResult.tables`. These tests pin the geometry that maps a page click to a grid cell
 * (running sums of `colWidthsPt`/`rowHeightsPt`, the same tracks the engine measures against) and
 * the single-line text a cell may hold.
 */
import { describe, expect, it } from "vitest";

import { parseDocument, type Document, type PageObject, type TableObject } from "@opub/core";

import {
  cellAtPoint,
  cellBoxAt,
  cellHitAtPoint,
  cellText,
  columnLefts,
  rowTops,
  sanitizeCellText,
} from "../apps/web/src/editing/tableEdit.js";

function table(extra: Record<string, unknown> = {}): TableObject {
  const doc: Document = parseDocument({
    schemaVersion: 1,
    id: "doc-cell-model",
    title: "Cell model",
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
            id: "tbl-1",
            type: "table",
            x: 100,
            y: 100,
            width: 180,
            height: 66,
            rows: 3,
            cols: 3,
            colWidthsPt: [60, 60, 60],
            rowHeightsPt: [22, 22, 22],
            cells: [
              [{ text: "A" }, { text: "B" }, { text: "C" }],
              [{ text: "D" }, { text: "E" }, { text: "F" }],
              [{ text: "G" }, { text: "H" }, { text: "I" }],
            ],
            borderColor: "#000000",
            borderWidthPt: 1,
            ...extra,
          },
        ],
      },
    ],
  });
  const object = doc.pages[0]!.objects[0]!;
  if (object.type !== "table") throw new Error("fixture is not a table");
  return object;
}

describe("table grid geometry", () => {
  it("columnLefts and rowTops are the running sums of the track sizes", () => {
    const t = table();
    expect(columnLefts(t)).toEqual([100, 160, 220, 280]);
    expect(rowTops(t)).toEqual([100, 122, 144, 166]);
  });

  it("cellBoxAt returns the cell's page box and null for out-of-range cells", () => {
    const t = table();
    expect(cellBoxAt(t, 1, 2)).toEqual({ x: 220, y: 122, width: 60, height: 22 });
    expect(cellBoxAt(t, 3, 0)).toBeNull();
    expect(cellBoxAt(t, 0, -1)).toBeNull();
  });

  it("cellAtPoint maps a point to its cell with half-open bounds", () => {
    const t = table();
    expect(cellAtPoint(t, { x: 105, y: 105 })).toEqual({ row: 0, column: 0 });
    expect(cellAtPoint(t, { x: 165, y: 125 })).toEqual({ row: 1, column: 1 });
    // A cell's left/top edge belongs to it; its right/bottom edge belongs to the next cell.
    expect(cellAtPoint(t, { x: 160, y: 100 })).toEqual({ row: 0, column: 1 });
    expect(cellAtPoint(t, { x: 220, y: 122 })).toEqual({ row: 1, column: 2 });
    // Outside the table is no cell.
    expect(cellAtPoint(t, { x: 99, y: 100 })).toBeNull();
    expect(cellAtPoint(t, { x: 100, y: 166 })).toBeNull();
  });

  it("cellAtPoint respects a rotated table's box", () => {
    const t = table({ rotationDeg: 90 });
    // Page point (212, 73) unrotates about the centre (190, 133) to local (130, 111) — row 0, col 0.
    expect(cellAtPoint(t, { x: 212, y: 73 })).toEqual({ row: 0, column: 0 });
  });

  it("cellText returns the stored text, or empty for an empty cell", () => {
    expect(cellText(table(), { row: 2, column: 1 })).toBe("H");
    expect(cellText(table({ cells: [[{ text: "" }]] }), { row: 0, column: 0 })).toBe("");
  });
});

describe("cellHitAtPoint", () => {
  function pageObjects(t: TableObject): PageObject[] {
    return [t];
  }

  it("finds the table and cell under a page point", () => {
    const t = table();
    expect(cellHitAtPoint(pageObjects(t), { x: 165, y: 125 })).toEqual({
      tableId: "tbl-1",
      row: 1,
      column: 1,
    });
  });

  it("returns null over empty page space", () => {
    expect(cellHitAtPoint(pageObjects(table()), { x: 10, y: 10 })).toBeNull();
  });

  it("picks the top-most table when two overlap", () => {
    const bottom = table();
    const top = table({
      id: "tbl-2",
      x: 100,
      y: 100,
      rows: 1,
      cols: 1,
      width: 60,
      height: 22,
      colWidthsPt: [60],
      rowHeightsPt: [22],
      cells: [[{ text: "top" }]],
    });
    expect(cellHitAtPoint([bottom, top], { x: 130, y: 110 })).toEqual({
      tableId: "tbl-2",
      row: 0,
      column: 0,
    });
  });
});

describe("sanitizeCellText", () => {
  it("strips line breaks so the single-line invariant survives a paste", () => {
    expect(sanitizeCellText("a\r\nb\nc")).toBe("abc");
    expect(sanitizeCellText("plain")).toBe("plain");
  });
});
