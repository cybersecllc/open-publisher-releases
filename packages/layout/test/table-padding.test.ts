/**
 * Per-table cell padding (#469).
 *
 * `cellPaddingPt` is a *layout* input, not a painter knob: the engine adds it to the run's `x`
 * (clamped to half the cell) and both renderers draw the run positions the engine emitted. These
 * tests pin the engine half — the inset, the right-aligned mirror of it, the clamp, and the schema
 * default that keeps a pre-#469 document laying out exactly as before.
 */
import { describe, expect, it } from "vitest";

import { parseDocument, type Document, type TableObject } from "@opub/core";
import { layoutDocument, TABLE_CELL_PADDING_PT, type TableLayout } from "@opub/layout";

import { loadTestRegistry } from "./helpers.js";

const TABLE_X = 36;
const TABLE_Y = 100;
const COL_WIDTHS_PT = [72, 84, 60] as const;
const ROW_HEIGHTS_PT = [30, 40, 50] as const;

/** A 2 × 3 table, one cell per column in row 0, so each column's inset is observable. */
function paddingDoc(extra: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "table-padding-doc",
    title: "Table padding",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {},
    masterPages: {},
    pages: [
      {
        id: "pg-1",
        objects: [
          {
            id: "tbl-1",
            type: "table",
            x: TABLE_X,
            y: TABLE_Y,
            width: 216,
            height: 70,
            rows: 2,
            cols: 3,
            colWidthsPt: [...COL_WIDTHS_PT],
            rowHeightsPt: [...ROW_HEIGHTS_PT],
            cells: [
              [{ text: "A" }, { text: "B", align: "right" }, { text: "C" }],
              [{ text: "D" }, { text: "E" }, { text: "F" }],
            ],
            borderColor: "#334155",
            borderWidthPt: 1,
            ...extra,
          },
        ],
      },
    ],
  });
}

function tableOf(doc: Document): TableObject {
  const object = doc.pages[0]!.objects[0];
  if (object === undefined || object.type !== "table") throw new Error("fixture lost its table");
  return object;
}

function layoutOf(doc: Document, registry: Awaited<ReturnType<typeof loadTestRegistry>>) {
  const layout = layoutDocument(doc, registry);
  const table = layout.tables.find((entry) => entry.tableId === "tbl-1");
  if (table === undefined) throw new Error("layout produced no TableLayout");
  return table;
}

function runX(tableLayout: TableLayout, row: number, column: number): number {
  const cell = tableLayout.cells.find((entry) => entry.row === row && entry.column === column);
  const run = cell?.runs[0];
  if (run === undefined) throw new Error(`no run at ${row}:${column}`);
  return run.x;
}

describe("table cell padding (#469)", () => {
  it("defaults to TABLE_CELL_PADDING_PT so a pre-#469 table lays out unchanged", async () => {
    const registry = await loadTestRegistry();
    const doc = paddingDoc();
    expect(tableOf(doc).cellPaddingPt).toBe(TABLE_CELL_PADDING_PT);

    const tableLayout = layoutOf(doc, registry);
    // Left-aligned cell sits one default inset in from the column's left edge.
    expect(runX(tableLayout, 0, 0)).toBeCloseTo(TABLE_X + TABLE_CELL_PADDING_PT, 6);
  });

  it("insets left-aligned text by the table's own padding", async () => {
    const registry = await loadTestRegistry();
    const tableLayout = layoutOf(paddingDoc({ cellPaddingPt: 12 }), registry);

    expect(runX(tableLayout, 0, 0)).toBeCloseTo(TABLE_X + 12, 6);
    // The last column is left-aligned too, so it starts after both tracks, inset by the same 12 pt.
    expect(runX(tableLayout, 0, 2)).toBeCloseTo(
      TABLE_X + COL_WIDTHS_PT[0] + COL_WIDTHS_PT[1] + 12,
      6,
    );
    // Row 1 uses the same inset; the y axis is untouched by padding.
    expect(runX(tableLayout, 1, 0)).toBeCloseTo(TABLE_X + 12, 6);
  });

  it("mirrors the inset on a right-aligned cell", async () => {
    const registry = await loadTestRegistry();
    const doc = paddingDoc({ cellPaddingPt: 12 });
    const tableLayout = layoutOf(doc, registry);
    const rightCell = tableLayout.cells.find((entry) => entry.row === 0 && entry.column === 1);
    const run = rightCell?.runs[0];
    if (run === undefined) throw new Error("no right-aligned run");

    const columnLeft = TABLE_X + COL_WIDTHS_PT[0];
    expect(run.x + run.widthPt).toBeCloseTo(columnLeft + COL_WIDTHS_PT[1] - 12, 6);
  });

  it("clamps the inset to half the cell so text cannot leave its box", async () => {
    const registry = await loadTestRegistry();
    // 200 pt is far past half of the 72 × 30 cell, so the clamp (15 pt) wins.
    const tableLayout = layoutOf(paddingDoc({ cellPaddingPt: 200 }), registry);
    const expected = Math.min(200, COL_WIDTHS_PT[0] / 2, ROW_HEIGHTS_PT[0] / 2);
    expect(expected).toBe(15);
    expect(runX(tableLayout, 0, 0)).toBeCloseTo(TABLE_X + expected, 6);
  });
});
