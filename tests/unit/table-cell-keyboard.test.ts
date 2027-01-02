/**
 * Keyboard entry into a table's cells (#40, A8 remainder).
 *
 * The frame half of the editing overlay has answered `Enter`/`F2` since #254, but a table's cells
 * were reachable only by double-clicking the grid. `tableCellEditSeedFor` is the decision the
 * canvas key handler and this test both read: exactly one selected, unlocked table on the active
 * page opens at its first editable cell; everything else is a no-op.
 */
import { describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";

import {
  firstEditableCell,
  tableCellEditSeedFor,
} from "../../apps/web/src/editing/tableCellEdit.js";

/** A 3 × 3 table on its own page. */
function documentWithTable(locked = false): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-table-keyboard",
    title: "Table keyboard entry",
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
            width: 240,
            height: 66,
            rows: 3,
            cols: 3,
            colWidthsPt: [80, 80, 80],
            rowHeightsPt: [22, 22, 22],
            cells: [
              [{ text: "A" }, { text: "B" }, { text: "C" }],
              [{ text: "D" }, { text: "E" }, { text: "F" }],
              [{ text: "G" }, { text: "H" }, { text: "I" }],
            ],
            borderColor: "#000000",
            borderWidthPt: 1,
            ...(locked ? { locked: true } : {}),
          },
        ],
      },
    ],
  });
}

describe("table cell keyboard entry (#40, A8 remainder)", () => {
  it("opens a selected unlocked table at its first editable cell", () => {
    const seed = tableCellEditSeedFor(documentWithTable(), 0, ["tbl-1"]);
    expect(seed).toEqual({
      kind: "tableCell",
      pageId: "pg-1",
      objectId: "tbl-1",
      row: 0,
      column: 0,
      pageIndex: 0,
      caret: 0,
    });
  });

  it("refuses a locked table — a locked object is not editable from any input", () => {
    expect(tableCellEditSeedFor(documentWithTable(true), 0, ["tbl-1"])).toBeNull();
  });

  it("refuses a multi-selection, which has no obvious cell to open", () => {
    expect(tableCellEditSeedFor(documentWithTable(), 0, ["tbl-1", "tbl-2"])).toBeNull();
    expect(tableCellEditSeedFor(documentWithTable(), 0, [])).toBeNull();
  });

  it("refuses an id that is not a table on the active page", () => {
    expect(tableCellEditSeedFor(documentWithTable(), 0, ["missing"])).toBeNull();
    expect(tableCellEditSeedFor(documentWithTable(), 1, ["tbl-1"])).toBeNull();
  });

  it("firstEditableCell walks the grid in reading order and lands on the anchor cell", () => {
    const page = documentWithTable().pages[0]!;
    const table = page.objects[0]!;
    if (table.type !== "table") throw new Error("fixture is not a table");
    expect(firstEditableCell(table)).toEqual({ row: 0, column: 0 });
  });
});
