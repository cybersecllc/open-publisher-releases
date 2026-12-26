/**
 * Table paste and CSV import (issue #490, M9.4).
 *
 * The tests cover the three things that can go wrong in a paste: the field scan (TSV, CSV, quoted
 * fields, CRLF, trailing blank rows), the growth/clamp arithmetic, and the undo contract — the
 * whole paste is one history entry, and undo returns the document to exactly what it was.
 */
import { describe, expect, it } from "vitest";

import {
  DocumentStore,
  MAX_TABLE_DIMENSION,
  parseDocument,
  type Document,
  type PageObject,
  type TableObject,
} from "@opub/core";

import { detectPasteDelimiter, parseTableText, planTablePaste } from "./tablePaste.js";

/** A table with `rows` x `cols` cells, every cell empty. */
function tableFixture(rows: number, cols: number, id = "table-1"): Record<string, unknown> {
  return {
    id,
    type: "table",
    x: 100,
    y: 120,
    width: 60 * cols,
    height: 22 * rows,
    rows,
    cols,
    colWidthsPt: Array.from({ length: cols }, () => 60),
    rowHeightsPt: Array.from({ length: rows }, () => 22),
    cells: Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => ({ text: "", style: {}, align: "left" })),
    ),
    borderColor: "#000000",
    borderWidthPt: 1,
  };
}

/** One page holding one table, parsed into the real document shape. */
function documentFixture(table: Record<string, unknown>): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-table-paste",
    title: "Table paste",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
    },
    stories: {},
    pages: [{ id: "page-1", objects: [table] }],
  });
}

/** The parsed table on the fixture page. */
function tableOf(document: Document): TableObject {
  const object: PageObject | undefined = document.pages[0]?.objects[0];
  if (object === undefined || object.type !== "table") throw new Error("no table on page 1");
  return object;
}

describe("detectPasteDelimiter", () => {
  it("prefers a tab, because a spreadsheet selection always has one", () => {
    expect(detectPasteDelimiter("a\tb")).toBe("\t");
    expect(detectPasteDelimiter("a\tb\nc,d\te")).toBe("\t");
  });

  it("falls back to a comma for a CSV export", () => {
    expect(detectPasteDelimiter("a,b\nc,d")).toBe(",");
    expect(detectPasteDelimiter("plain text")).toBe(",");
  });
});

describe("parseTableText", () => {
  it("splits a tab-separated block into rows and fields", () => {
    expect(parseTableText("a\tb\tc\n1\t2\t3")).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ]);
  });

  it("splits a CSV block and keeps quoted commas and escaped quotes", () => {
    expect(parseTableText('"Doe, Jane","He said ""hi"""\nSmith,Ann,x')).toEqual([
      ["Doe, Jane", 'He said "hi"'],
      ["Smith", "Ann", "x"],
    ]);
  });

  it("keeps a ragged block as written instead of refusing it", () => {
    expect(parseTableText("a,b\nc")).toEqual([["a", "b"], ["c"]]);
  });

  it("normalises CRLF and drops trailing blank rows", () => {
    expect(parseTableText("a\tb\r\nc\td\r\n\r\n")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it("keeps interior blank rows, which are still records", () => {
    expect(parseTableText("a\n\nb")).toEqual([["a"], [""], ["b"]]);
  });

  it("rejects an unterminated quoted field", () => {
    expect(() => parseTableText('"never closed')).toThrow(/quoted field/);
  });
});

describe("planTablePaste", () => {
  it("writes into the existing grid without resizing when the block fits", () => {
    const table = tableOf(documentFixture(tableFixture(2, 2)));
    const plan = planTablePaste({
      pageId: "page-1",
      table,
      text: "a\tb\nc\td",
      anchor: { row: 0, column: 0 },
    });

    expect(plan.rows).toBe(2);
    expect(plan.cols).toBe(2);
    expect(plan.clamped).toBe(false);
    expect(plan.commands).toHaveLength(4);
    expect(plan.commands.every((command) => command.type === "SetTableCellText")).toBe(true);
    expect(plan.cellsWritten).toBe(4);
  });

  it("grows the grid, with the resize first and one command per changed cell", () => {
    const table = tableOf(documentFixture(tableFixture(1, 1)));
    const plan = planTablePaste({
      pageId: "page-1",
      table,
      text: "a\tb\tc\nd\te\tf",
      anchor: { row: 0, column: 0 },
    });

    expect(plan.rows).toBe(2);
    expect(plan.cols).toBe(3);
    expect(plan.commands[0]).toEqual({
      type: "ResizeTableGrid",
      pageId: "page-1",
      objectId: "table-1",
      rows: 2,
      cols: 3,
    });
    expect(plan.commands).toHaveLength(1 + 6);
  });

  it("offsets the block from the anchor cell", () => {
    const table = tableOf(documentFixture(tableFixture(2, 2)));
    const plan = planTablePaste({
      pageId: "page-1",
      table,
      text: "x\ty",
      anchor: { row: 1, column: 1 },
    });

    expect(plan.rows).toBe(2);
    expect(plan.cols).toBe(3);
    expect(plan.commands.slice(1)).toEqual([
      {
        type: "SetTableCellText",
        pageId: "page-1",
        objectId: "table-1",
        row: 1,
        column: 1,
        text: "x",
      },
      {
        type: "SetTableCellText",
        pageId: "page-1",
        objectId: "table-1",
        row: 1,
        column: 2,
        text: "y",
      },
    ]);
  });

  it("clamps at MAX_TABLE_DIMENSION and reports the dropped rows and columns", () => {
    const table = tableOf(documentFixture(tableFixture(1, 1)));
    const lines = Array.from({ length: MAX_TABLE_DIMENSION + 1 }, (_unused, index) => `r${index}`);
    const plan = planTablePaste({
      pageId: "page-1",
      table,
      text: lines.join("\n"),
      anchor: { row: 0, column: 0 },
    });

    expect(plan.clamped).toBe(true);
    expect(plan.rows).toBe(MAX_TABLE_DIMENSION);
    expect(plan.droppedRows).toBe(1);
    expect(plan.droppedColumns).toBe(0);
    expect(plan.cellsWritten).toBe(MAX_TABLE_DIMENSION);
  });

  it("plans nothing for blank text", () => {
    const table = tableOf(documentFixture(tableFixture(2, 2)));
    const plan = planTablePaste({
      pageId: "page-1",
      table,
      text: "\n\n",
      anchor: { row: 0, column: 0 },
    });

    expect(plan.commands).toEqual([]);
    expect(plan.clamped).toBe(false);
  });

  it("skips a cell that already holds the pasted text", () => {
    const table = tableOf(documentFixture(tableFixture(2, 2)));
    const plan = planTablePaste({
      pageId: "page-1",
      table: {
        ...table,
        cells: [
          [{ text: "a", style: {}, align: "left" }, ...(table.cells[0] ?? []).slice(1)],
          ...table.cells.slice(1),
        ],
      },
      text: "a\tb",
      anchor: { row: 0, column: 0 },
    });

    expect(plan.cellsWritten).toBe(1);
    expect(plan.commands).toHaveLength(1);
  });
});

describe("planTablePaste through one DocumentStore batch", () => {
  it("lands the whole block as one undo step and undoes back to the exact document", () => {
    const before = documentFixture(tableFixture(1, 1));
    const store = new DocumentStore({ initialDocument: before });
    const plan = planTablePaste({
      pageId: "page-1",
      table: tableOf(before),
      text: "Name\tTotal\nTea\t4.50",
      anchor: { row: 0, column: 0 },
    });

    store.executeBatch(plan.commands);
    expect(store.historySize).toBe(1);

    const pasted = tableOf(store.getDocument());
    expect(pasted.rows).toBe(2);
    expect(pasted.cols).toBe(2);
    expect(pasted.cells.map((row) => row.map((cell) => cell.text))).toEqual([
      ["Name", "Total"],
      ["Tea", "4.50"],
    ]);

    store.undo();
    expect(tableOf(store.getDocument())).toEqual(tableOf(before));
    expect(store.canUndo).toBe(false);
  });
});
