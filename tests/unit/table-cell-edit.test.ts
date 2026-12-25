/**
 * The table-cell text-edit session (issue #168, slice 1).
 *
 * The overlay is chrome; the decisions live in `apps/web/src/editing/tableCellEdit.ts` as exported
 * pure functions, so they can be asserted without a browser:
 *  - `cellAfterMove` is the exact Tab/Shift+Tab/Enter destination, so a merged-over cell or an edge
 *    that silently becomes a keyboard trap is a failing assertion;
 *  - `coveredCells`/`isEditableCell` decide where a caret may exist at all;
 *  - `buildSetTableCellTextCommand`/`cellTextCommand` are the payloads a keystroke dispatches, and
 *    the null that keeps an unchanged cell out of the undo stack.
 */
import { describe, expect, it } from "vitest";

import { parseDocument, type Command, type Document, type TableObject } from "@opub/core";

import {
  buildSetTableCellTextCommand,
  cellAfterMove,
  cellTextCommand,
  coveredCells,
  isEditableCell,
} from "../../apps/web/src/editing/tableCellEdit.js";
import { shouldRestoreCanvasFocus } from "../../apps/web/src/a11y/canvasFocus.js";

/** A 3 × 3 table with one letter per cell, on its own page. */
function plainTable(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-cell-edit",
    title: "Cell edit",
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
          },
        ],
      },
    ],
  });
}

/**
 * A 4 × 4 table whose `F` cell at 1:1 is merged 2 × 2. It covers 1:2, 2:1 and 2:2, which the
 * authored text keeps (for `SplitTableCell`) but which nothing may edit.
 */
function mergedTable(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-cell-edit-merged",
    title: "Cell edit merged",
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
            width: 320,
            height: 88,
            rows: 4,
            cols: 4,
            colWidthsPt: [80, 80, 80, 80],
            rowHeightsPt: [22, 22, 22, 22],
            cells: [
              [{ text: "A" }, { text: "B" }, { text: "C" }, { text: "D" }],
              [
                { text: "E" },
                { text: "F G J K", span: { rows: 2, cols: 2, anchorText: "F" } },
                { text: "H" },
                { text: "L" },
              ],
              [{ text: "I" }, { text: "J" }, { text: "K" }, { text: "M" }],
              [{ text: "N" }, { text: "O" }, { text: "P" }, { text: "Q" }],
            ],
            borderColor: "#000000",
            borderWidthPt: 1,
          },
        ],
      },
    ],
  });
}

function tableOf(document: Document): TableObject {
  const object = document.pages[0]!.objects[0]!;
  if (object.type !== "table") throw new Error("fixture is not a table");
  return object;
}

describe("cellAfterMove — Tab/Shift+Tab walk the grid in reading order", () => {
  const table = tableOf(plainTable());

  it("next moves one cell right and wraps to the next row", () => {
    expect(cellAfterMove(table, { row: 0, column: 0 }, "next")).toEqual({ row: 0, column: 1 });
    expect(cellAfterMove(table, { row: 0, column: 2 }, "next")).toEqual({ row: 1, column: 0 });
    expect(cellAfterMove(table, { row: 1, column: 2 }, "next")).toEqual({ row: 2, column: 0 });
  });

  it("previous moves one cell left and wraps to the previous row", () => {
    expect(cellAfterMove(table, { row: 0, column: 1 }, "previous")).toEqual({ row: 0, column: 0 });
    expect(cellAfterMove(table, { row: 1, column: 0 }, "previous")).toEqual({ row: 0, column: 2 });
    expect(cellAfterMove(table, { row: 2, column: 2 }, "previous")).toEqual({ row: 2, column: 1 });
  });

  it("next and previous end the run at the table's edges instead of wrapping", () => {
    expect(cellAfterMove(table, { row: 2, column: 2 }, "next")).toBeNull();
    expect(cellAfterMove(table, { row: 0, column: 0 }, "previous")).toBeNull();
  });

  it("below and above stay in the same column", () => {
    expect(cellAfterMove(table, { row: 0, column: 1 }, "below")).toEqual({ row: 1, column: 1 });
    expect(cellAfterMove(table, { row: 2, column: 1 }, "above")).toEqual({ row: 1, column: 1 });
  });

  it("below and above end the run at the first/last row", () => {
    expect(cellAfterMove(table, { row: 2, column: 2 }, "below")).toBeNull();
    expect(cellAfterMove(table, { row: 0, column: 2 }, "above")).toBeNull();
  });

  it("an address outside the grid moves nowhere", () => {
    expect(cellAfterMove(table, { row: 3, column: 0 }, "next")).toBeNull();
    expect(cellAfterMove(table, { row: -1, column: 0 }, "next")).toBeNull();
  });
});

describe("cellAfterMove — merged-over cells are skipped, never landed in", () => {
  const table = tableOf(mergedTable());

  it("next skips the covered interior of a merged block", () => {
    // 1:0 -> 1:1 is the anchor (editable), 1:1 -> the 1:2 interior which is covered.
    expect(cellAfterMove(table, { row: 1, column: 1 }, "next")).toEqual({ row: 1, column: 3 });
    expect(cellAfterMove(table, { row: 2, column: 0 }, "next")).toEqual({ row: 2, column: 3 });
  });

  it("below steps over a whole merged block to the first editable cell under it", () => {
    expect(cellAfterMove(table, { row: 0, column: 1 }, "below")).toEqual({ row: 1, column: 1 });
    expect(cellAfterMove(table, { row: 0, column: 2 }, "below")).toEqual({ row: 3, column: 2 });
  });

  it("above steps over the merged block to the first editable cell above it", () => {
    expect(cellAfterMove(table, { row: 3, column: 2 }, "above")).toEqual({ row: 0, column: 2 });
    expect(cellAfterMove(table, { row: 3, column: 1 }, "above")).toEqual({ row: 1, column: 1 });
  });
});

describe("coveredCells and isEditableCell — a merge hides exactly its interior", () => {
  const table = tableOf(mergedTable());
  const covered = coveredCells(table);

  it("coveredCells names every covered position and not the anchor", () => {
    expect([...covered].sort()).toEqual(["1:2", "2:1", "2:2"]);
  });

  it("isEditableCell accepts the anchor and rejects covered or out-of-grid cells", () => {
    expect(isEditableCell(table, { row: 1, column: 1 })).toBe(true);
    expect(isEditableCell(table, { row: 0, column: 3 })).toBe(true);
    expect(isEditableCell(table, { row: 1, column: 2 })).toBe(false);
    expect(isEditableCell(table, { row: 2, column: 2 })).toBe(false);
    expect(isEditableCell(table, { row: 4, column: 0 })).toBe(false);
    expect(isEditableCell(table, { row: 0, column: 4 })).toBe(false);
    expect(isEditableCell(table, { row: -1, column: 0 })).toBe(false);
    expect(isEditableCell(table, { row: 0.5, column: 0 })).toBe(false);
  });

  it("a table with no merge covers nothing", () => {
    expect(coveredCells(tableOf(plainTable())).size).toBe(0);
  });
});

describe("buildSetTableCellTextCommand — the exact command a keystroke emits", () => {
  it("builds a SetTableCellText for the page, table and address", () => {
    expect(buildSetTableCellTextCommand("pg-1", "tbl-1", { row: 1, column: 2 }, "Hello")).toEqual({
      type: "SetTableCellText",
      pageId: "pg-1",
      objectId: "tbl-1",
      row: 1,
      column: 2,
      text: "Hello",
    });
  });

  it("sanitises line breaks so a pasted multi-line value still fits one cell", () => {
    const command = buildSetTableCellTextCommand(
      "pg-1",
      "tbl-1",
      { row: 0, column: 0 },
      "a\r\nb\nc",
    );
    expect(command.type).toBe("SetTableCellText");
    expect(command.text).toBe("abc");
  });
});

describe("cellTextCommand — an unchanged cell produces no command", () => {
  const table = tableOf(plainTable());

  it("returns null when the text is unchanged", () => {
    expect(cellTextCommand("pg-1", table, { row: 0, column: 0 }, "A")).toBeNull();
    // Sanitising a line break makes it unchanged too, so no empty undo entry is pushed.
    expect(cellTextCommand("pg-1", table, { row: 0, column: 0 }, "A\n")).toBeNull();
  });

  it("returns the SetTableCellText when the text differs", () => {
    const command = cellTextCommand("pg-1", table, { row: 1, column: 1 }, "Edited");
    expect(command).not.toBeNull();
    expect((command as Command).type).toBe("SetTableCellText");
    expect(command).toMatchObject({
      type: "SetTableCellText",
      pageId: "pg-1",
      objectId: "tbl-1",
      row: 1,
      column: 1,
      text: "Edited",
    });
  });
});

/**
 * Focus return after a text edit commits (#40, A15). The helper is pure, so a fake element with the
 * one method it uses (`contains`) stands in for the DOM.
 */
describe("shouldRestoreCanvasFocus — the canvas takes focus back after a commit", () => {
  const body = { tag: "body" };
  const pane = { tag: "main", contains: (node: unknown) => node === pane || node === cellControl };
  const cellControl = { tag: "input" };
  const toolbarButton = { tag: "button" };
  const asElement = (value: unknown) => value as unknown as Element;
  const asPane = pane as unknown as HTMLElement;

  it("restores focus when the commit dropped it to <body>", () => {
    expect(shouldRestoreCanvasFocus(asElement(body), asPane, asElement(body))).toBe(true);
  });

  it("leaves focus alone when another control owns it (a click-away commit)", () => {
    expect(shouldRestoreCanvasFocus(asElement(toolbarButton), asPane, asElement(body))).toBe(false);
  });

  it("restores focus when focus is still inside the pane", () => {
    expect(shouldRestoreCanvasFocus(asElement(cellControl), asPane, asElement(body))).toBe(true);
  });

  it("restores focus when nothing holds it, and does nothing without a pane", () => {
    expect(shouldRestoreCanvasFocus(null, asPane, asElement(body))).toBe(true);
    expect(shouldRestoreCanvasFocus(asElement(body), null, asElement(body))).toBe(false);
  });
});
