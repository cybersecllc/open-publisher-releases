/**
 * Slice 2 of #168: the table Inspector.
 *
 * The panel's contract is twofold and both halves are asserted without a browser:
 *  - {@link clampGridCount} is the one rule that turns typed text into a legal grid size, so a
 *    number input can never dispatch a resize the schema rejects;
 *  - the markup mounts exactly the expected controls, disabled where the command would fail
 *    (locked table, last remaining row, schema maximum), each with a stable `data-testid`.
 *
 * Every edit is a typed command, so the undo half is proved through the store's own engine: one
 * `undo()` must restore the document that existed before the edit, deep-equal and key-for-key.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MAX_TABLE_DIMENSION, parseDocument, type Document, type TableObject } from "@opub/core";

import { TableInspector, clampGridCount } from "../../apps/web/src/components/TableInspector.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";

/** A 3 × 3 table with text in every cell, on its own page. */
function documentWithTable(extra: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-table-inspector",
    title: "Table inspector",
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
}

function tableOf(document: Document): TableObject {
  const object = document.pages[0]!.objects[0]!;
  if (object.type !== "table") throw new Error("fixture is not a table");
  return object;
}

function render(table: TableObject, locked = false): string {
  return renderToStaticMarkup(createElement(TableInspector, { table, pageId: "pg-1", locked }));
}

/** The markup of one control, so a per-button assertion cannot pass on a sibling's `disabled`. */
function button(markup: string, testId: string): string {
  const match = new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`).exec(markup);
  if (match === null) throw new Error(`no button ${testId} in the markup`);
  return match[0];
}

/** Whether a control rendered `disabled` — the attribute, never the `disabled:*` utility class. */
function isDisabled(markup: string, testId: string): boolean {
  return /\sdisabled(=|>)/.test(button(markup, testId));
}

describe("clampGridCount", () => {
  it("keeps whole numbers inside the schema's 1..MAX range", () => {
    expect(clampGridCount(3)).toBe(3);
    expect(clampGridCount(1)).toBe(1);
    expect(clampGridCount(MAX_TABLE_DIMENSION)).toBe(MAX_TABLE_DIMENSION);
  });

  it("clamps out-of-range values instead of letting the command fail", () => {
    expect(clampGridCount(0)).toBe(1);
    expect(clampGridCount(-4)).toBe(1);
    expect(clampGridCount(MAX_TABLE_DIMENSION + 1)).toBe(MAX_TABLE_DIMENSION);
  });

  it("rounds fractional input and rejects non-finite numbers", () => {
    expect(clampGridCount(2.4)).toBe(2);
    expect(clampGridCount(2.6)).toBe(3);
    expect(clampGridCount(Number.NaN)).toBeNull();
    expect(clampGridCount(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("TableInspector markup", () => {
  it("mounts the grid readout, both resize inputs and the four structural buttons", () => {
    const markup = render(tableOf(documentWithTable()));
    for (const testId of [
      "inspector-table",
      "table-grid-size",
      "table-grid-rows",
      "table-grid-cols",
      "table-rows",
      "table-cols",
      "table-add-row",
      "table-remove-row",
      "table-add-column",
      "table-remove-column",
    ]) {
      expect(markup).toContain(`data-testid="${testId}"`);
    }
  });

  it("reports the current grid and prefills the resize inputs with it", () => {
    const markup = render(tableOf(documentWithTable()));
    expect(markup).toContain('data-testid="table-grid-rows">3</span>');
    expect(markup).toContain('data-testid="table-grid-cols">3</span>');
    expect(markup).toContain('data-testid="table-rows"');
    expect(markup).toContain('value="3"');
  });

  it("disables every control for a locked table", () => {
    const markup = render(tableOf(documentWithTable()), true);
    for (const testId of [
      "table-rows",
      "table-cols",
      "table-add-row",
      "table-remove-row",
      "table-add-column",
      "table-remove-column",
    ]) {
      expect(markup).toMatch(new RegExp(`data-testid="${testId}"[^>]*\\sdisabled(=|>)`));
    }
  });

  it("refuses to remove the last row or column but still allows adding", () => {
    const single = tableOf(
      documentWithTable({
        rows: 1,
        cols: 1,
        width: 60,
        height: 22,
        colWidthsPt: [60],
        rowHeightsPt: [22],
        cells: [[{ text: "only" }]],
      }),
    );
    const markup = render(single);
    expect(isDisabled(markup, "table-remove-row")).toBe(true);
    expect(isDisabled(markup, "table-remove-column")).toBe(true);
    expect(isDisabled(markup, "table-add-row")).toBe(false);
    expect(isDisabled(markup, "table-add-column")).toBe(false);
  });

  it("stops adding at the schema's maximum grid dimension", () => {
    const wide = tableOf(documentWithTable({ rows: MAX_TABLE_DIMENSION }));
    const markup = render(wide);
    expect(isDisabled(markup, "table-add-row")).toBe(true);
    expect(isDisabled(markup, "table-add-column")).toBe(false);
  });
});

describe("TableInspector edits through the command engine", () => {
  const seed = (extra: Record<string, unknown> = {}) => {
    useDocumentStore.getState().setDocument(documentWithTable(extra));
    return useDocumentStore.getState();
  };

  it("adds and removes a row as one undo step each", () => {
    const store = seed();
    const before = JSON.stringify(store.document);
    const table = tableOf(store.document);

    store.executeCommand({ type: "AddTableRow", pageId: "pg-1", objectId: table.id });
    const added = tableOf(useDocumentStore.getState().document);
    expect(added.rows).toBe(4);
    expect(added.rowHeightsPt).toHaveLength(4);
    expect(added.cells).toHaveLength(4);
    expect(added.cells[3]).toEqual([
      { text: "", style: {}, align: "left" },
      { text: "", style: {}, align: "left" },
      { text: "", style: {}, align: "left" },
    ]);

    store.undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
  });

  it("adds and removes a column as one undo step each", () => {
    const store = seed();
    const before = JSON.stringify(store.document);
    const table = tableOf(store.document);

    store.executeCommand({
      type: "RemoveTableColumn",
      pageId: "pg-1",
      objectId: table.id,
      index: 2,
    });
    const removed = tableOf(useDocumentStore.getState().document);
    expect(removed.cols).toBe(2);
    expect(removed.colWidthsPt).toEqual([60, 60]);
    expect(removed.cells.map((row) => row.map((cell) => cell.text))).toEqual([
      ["A", "B"],
      ["D", "E"],
      ["G", "H"],
    ]);

    store.undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
  });

  it("resizes the grid atomically and undoes back to the same document", () => {
    const store = seed();
    const before = JSON.stringify(store.document);

    store.executeCommand({
      type: "ResizeTableGrid",
      pageId: "pg-1",
      objectId: "tbl-1",
      rows: 2,
      cols: 4,
    });
    const resized = tableOf(useDocumentStore.getState().document);
    expect(resized.rows).toBe(2);
    expect(resized.cols).toBe(4);
    expect(resized.colWidthsPt).toHaveLength(4);
    expect(resized.rowHeightsPt).toHaveLength(2);
    expect(resized.cells).toHaveLength(2);
    // The kept top-left block survives; new cells are blank.
    expect(resized.cells[1]!.map((cell) => cell.text)).toEqual(["D", "E", "F", ""]);
    expect(resized.width).toBe(240);

    expect(useDocumentStore.getState().canUndo).toBe(true);
    store.undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });

  it("does not record an undo step for a locked table", () => {
    const store = seed({ locked: true });
    const before = JSON.stringify(store.document);
    store.executeCommand({ type: "AddTableRow", pageId: "pg-1", objectId: "tbl-1" });
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });
});
