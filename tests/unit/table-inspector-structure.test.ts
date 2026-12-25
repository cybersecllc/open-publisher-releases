/**
 * Slice 3 of #168: row/column reordering and merge/split in the table Inspector.
 *
 * The panel is chrome; the decisions live in exported helpers so they can be asserted without a
 * browser (the repo has no DOM test harness):
 *  - `createTableInspectorActions` is the exact payload every new control dispatches, so a
 *    wrong `fromIndex`/`toIndex`/anchor/span is a failing assertion rather than a silent edit;
 *  - `canMergeCells` mirrors the command's own fit/overlap rules, so the merge button can never
 *    dispatch a merge the engine rejects;
 *  - `clampGridIndex` and `effectiveSpan` keep the local row/column/span selectors inside the
 *    grid after a resize.
 *
 * The store half is proved through the one real `DocumentStore` engine: one `undo()` restores the
 * document byte-for-byte, and merge → split returns exactly the original cells.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { parseDocument, type Command, type Document, type TableObject } from "@opub/core";

import {
  TableInspector,
  canMergeCells,
  clampGridIndex,
  createTableInspectorActions,
  effectiveSpan,
} from "../../apps/web/src/components/TableInspector.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";

/** A 3 × 3 table with text in every cell, on its own page. */
function documentWithTable(extra: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-table-structure",
    title: "Table structure",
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
            height: 88,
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
            ...extra,
          },
        ],
      },
    ],
  });
}

/** A 4 × 4 table whose 2 × 2 block anchored at (1, 1) is already merged. */
function documentWithMergedBlock(): Document {
  return documentWithTable({
    rows: 4,
    cols: 4,
    width: 320,
    height: 88,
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
function control(markup: string, testId: string): string {
  const match = new RegExp(`<(?:button|select)[^>]*data-testid="${testId}"[^>]*>`).exec(markup);
  if (match === null) throw new Error(`no control ${testId} in the markup`);
  return match[0];
}

/** Whether a control rendered `disabled` — the attribute, never the `disabled:*` utility class. */
function isDisabled(markup: string, testId: string): boolean {
  return /\sdisabled(=|>)/.test(control(markup, testId));
}

const NEW_CONTROLS = [
  "table-selected-row",
  "table-selected-column",
  "table-move-row-up",
  "table-move-row-down",
  "table-move-column-left",
  "table-move-column-right",
  "table-merge-span-rows",
  "table-merge-span-cols",
  "table-merge-cells",
  "table-split-cell",
];

describe("clampGridIndex and effectiveSpan — local selection stays inside the grid", () => {
  it("clamps a stored selection into 0..count-1", () => {
    expect(clampGridIndex(0, 3)).toBe(0);
    expect(clampGridIndex(2, 3)).toBe(2);
    expect(clampGridIndex(9, 3)).toBe(2);
    expect(clampGridIndex(-4, 3)).toBe(0);
    expect(clampGridIndex(Number.NaN, 3)).toBe(0);
    expect(clampGridIndex(1.6, 3)).toBe(2);
    // A one-row table still has an addressable row.
    expect(clampGridIndex(4, 1)).toBe(0);
  });

  it("bounds a requested span by the current grid, never by the anchor", () => {
    const table = tableOf(documentWithTable());
    expect(effectiveSpan(table, { rows: 2, cols: 2 })).toEqual({ rows: 2, cols: 2 });
    expect(effectiveSpan(table, { rows: 9, cols: 9 })).toEqual({ rows: 3, cols: 3 });
    expect(effectiveSpan(table, { rows: Number.NaN, cols: 0 })).toEqual({ rows: 1, cols: 1 });
  });
});

describe("canMergeCells — mirrors the command's fit and overlap rules", () => {
  it("allows a block that fits an unmerged grid", () => {
    const table = tableOf(documentWithTable());
    expect(canMergeCells(table, { row: 0, column: 0 }, { rows: 2, cols: 2 })).toBe(true);
    expect(canMergeCells(table, { row: 1, column: 1 }, { rows: 2, cols: 2 })).toBe(true);
  });

  it("refuses a single cell, a bad address and a span that runs past the grid", () => {
    const table = tableOf(documentWithTable());
    expect(canMergeCells(table, { row: 0, column: 0 }, { rows: 1, cols: 1 })).toBe(false);
    expect(canMergeCells(table, { row: 3, column: 0 }, { rows: 1, cols: 2 })).toBe(false);
    expect(canMergeCells(table, { row: 0, column: -1 }, { rows: 1, cols: 2 })).toBe(false);
    // 2 × 2 anchored at the bottom-right cell of a 3 × 3 grid overflows by one row and one column.
    expect(canMergeCells(table, { row: 2, column: 2 }, { rows: 2, cols: 2 })).toBe(false);
    expect(canMergeCells(table, { row: 0, column: 0 }, { rows: 1.5, cols: 2 })).toBe(false);
  });

  it("refuses a block that intersects an existing merged block, covered cells included", () => {
    const table = tableOf(documentWithMergedBlock());
    // The existing span covers rows 1..2 × columns 1..2; each of these blocks touches it.
    expect(canMergeCells(table, { row: 0, column: 0 }, { rows: 2, cols: 2 })).toBe(false);
    expect(canMergeCells(table, { row: 1, column: 1 }, { rows: 2, cols: 2 })).toBe(false);
    expect(canMergeCells(table, { row: 2, column: 2 }, { rows: 2, cols: 2 })).toBe(false);
    // Clear of the merged block: row 0 × columns 0..1 only (row 1 still intersects it).
    expect(canMergeCells(table, { row: 0, column: 0 }, { rows: 1, cols: 2 })).toBe(true);
    expect(canMergeCells(table, { row: 3, column: 0 }, { rows: 1, cols: 2 })).toBe(true);
  });
});

describe("TableInspector markup — the new controls", () => {
  it("mounts every new control with a stable test id", () => {
    const markup = render(tableOf(documentWithTable()));
    for (const testId of NEW_CONTROLS) {
      expect(markup).toContain(`data-testid="${testId}"`);
    }
  });

  it("disables every new control for a locked table", () => {
    const markup = render(tableOf(documentWithTable()), true);
    for (const testId of NEW_CONTROLS) {
      expect(isDisabled(markup, testId)).toBe(true);
    }
  });

  it("disables moves at the grid's edges but keeps the other direction available", () => {
    const markup = render(tableOf(documentWithTable()));
    // The default selection is the first cell: up/left are meaningless, down/right are not.
    expect(isDisabled(markup, "table-move-row-up")).toBe(true);
    expect(isDisabled(markup, "table-move-row-down")).toBe(false);
    expect(isDisabled(markup, "table-move-column-left")).toBe(true);
    expect(isDisabled(markup, "table-move-column-right")).toBe(false);
  });

  it("disables both moves when there is only one row or one column", () => {
    const single = tableOf(
      documentWithTable({
        rows: 1,
        cols: 3,
        height: 22,
        rowHeightsPt: [22],
        cells: [[{ text: "A" }, { text: "B" }, { text: "C" }]],
      }),
    );
    const markup = render(single);
    expect(isDisabled(markup, "table-move-row-up")).toBe(true);
    expect(isDisabled(markup, "table-move-row-down")).toBe(true);
    expect(isDisabled(markup, "table-move-column-right")).toBe(false);
  });

  it("offers merge for a fresh 2 × 2 block and split only on a merged anchor", () => {
    const fresh = render(tableOf(documentWithTable()));
    expect(isDisabled(fresh, "table-merge-cells")).toBe(false);
    expect(isDisabled(fresh, "table-split-cell")).toBe(true);

    const merged = render(tableOf(documentWithMergedBlock()));
    // The default selection (0, 0) with the default 2 × 2 span overlaps the existing block.
    expect(isDisabled(merged, "table-merge-cells")).toBe(true);
    // The selection is not the anchor at (1, 1), so split stays disabled for it.
    expect(isDisabled(merged, "table-split-cell")).toBe(true);
  });

  it("enables split when the selected cell is a merged anchor and refuses a 1 × 1 merge", () => {
    const anchored = tableOf(
      documentWithTable({
        cells: [
          [
            { text: "A B D E", span: { rows: 2, cols: 2, anchorText: "A" } },
            { text: "B" },
            { text: "C" },
          ],
          [{ text: "D" }, { text: "E" }, { text: "F" }],
          [{ text: "G" }, { text: "H" }, { text: "I" }],
        ],
      }),
    );
    const markup = render(anchored);
    expect(isDisabled(markup, "table-split-cell")).toBe(false);
    // Merging the already-merged anchor again is an overlap, so the button is off.
    expect(isDisabled(markup, "table-merge-cells")).toBe(true);
  });
});

describe("TableInspector actions — exact command payloads", () => {
  function recordingActions(table = tableOf(documentWithTable())) {
    const commands: Command[] = [];
    const actions = createTableInspectorActions({
      table,
      pageId: "pg-1",
      executeCommand: (command) => commands.push(command),
    });
    return { actions, commands };
  }

  it("dispatches MoveTableRow with the selected indexes", () => {
    const { actions, commands } = recordingActions();
    actions.moveRow(1, 0);
    actions.moveRow(0, 2);
    expect(commands).toEqual([
      { type: "MoveTableRow", pageId: "pg-1", objectId: "tbl-1", fromIndex: 1, toIndex: 0 },
      { type: "MoveTableRow", pageId: "pg-1", objectId: "tbl-1", fromIndex: 0, toIndex: 2 },
    ]);
  });

  it("dispatches MoveTableColumn with the selected indexes", () => {
    const { actions, commands } = recordingActions();
    actions.moveColumn(0, 1);
    actions.moveColumn(2, 1);
    expect(commands).toEqual([
      { type: "MoveTableColumn", pageId: "pg-1", objectId: "tbl-1", fromIndex: 0, toIndex: 1 },
      { type: "MoveTableColumn", pageId: "pg-1", objectId: "tbl-1", fromIndex: 2, toIndex: 1 },
    ]);
  });

  it("dispatches MergeTableCells with the anchor and span", () => {
    const { actions, commands } = recordingActions();
    actions.mergeCells({ row: 1, column: 1 }, { rows: 2, cols: 2 });
    expect(commands).toEqual([
      {
        type: "MergeTableCells",
        pageId: "pg-1",
        objectId: "tbl-1",
        anchor: { row: 1, column: 1 },
        span: { rows: 2, cols: 2 },
      },
    ]);
  });

  it("dispatches SplitTableCell with the anchor address", () => {
    const { actions, commands } = recordingActions();
    actions.splitCell(2, 1);
    expect(commands).toEqual([
      { type: "SplitTableCell", pageId: "pg-1", objectId: "tbl-1", row: 2, column: 1 },
    ]);
  });
});

describe("TableInspector actions through the real store", () => {
  const seed = (document = documentWithTable()) => {
    useDocumentStore.getState().setDocument(document);
    const store = useDocumentStore.getState();
    const actions = createTableInspectorActions({
      table: tableOf(store.document),
      pageId: "pg-1",
      executeCommand: (command) => useDocumentStore.getState().executeCommand(command),
    });
    return { store, actions };
  };

  const texts = (document: Document): string[][] =>
    tableOf(document).cells.map((row) => row.map((cell) => cell.text));

  it("reorders rows, takes the height track along and undoes in one step", () => {
    const { store, actions } = seed();
    const before = JSON.stringify(store.document);

    actions.moveRow(0, 2);
    expect(texts(useDocumentStore.getState().document)).toEqual([
      ["D", "E", "F"],
      ["G", "H", "I"],
      ["A", "B", "C"],
    ]);
    expect(tableOf(useDocumentStore.getState().document).rowHeightsPt).toHaveLength(3);

    store.undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
  });

  it("reorders columns in every row and undoes in one step", () => {
    const { store, actions } = seed();
    const before = JSON.stringify(store.document);

    actions.moveColumn(0, 2);
    expect(texts(useDocumentStore.getState().document)).toEqual([
      ["B", "C", "A"],
      ["E", "F", "D"],
      ["H", "I", "G"],
    ]);

    store.undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
  });

  it("merge then split is lossless: the cells come back exactly as they were", () => {
    const { store, actions } = seed();
    const before = JSON.stringify(store.document);

    actions.mergeCells({ row: 0, column: 0 }, { rows: 2, cols: 2 });
    const merged = tableOf(useDocumentStore.getState().document);
    expect(merged.cells[0]![0]!.text).toBe("A B D E");
    expect(merged.cells[0]![0]!.span).toEqual({ rows: 2, cols: 2, anchorText: "A" });
    // Covered cells keep their own text; only painting changes.
    expect(merged.cells[0]![1]!.text).toBe("B");
    expect(merged.cells[1]![0]!.text).toBe("D");
    expect(merged.cells[1]![1]!.text).toBe("E");

    actions.splitCell(0, 0);
    const split = tableOf(useDocumentStore.getState().document);
    expect(split.cells[0]![0]!.text).toBe("A");
    expect(split.cells[0]![0]!.span).toBeUndefined();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
  });

  it("does not record an undo step for a move on a locked table", () => {
    const { store, actions } = seed(documentWithTable({ locked: true }));
    const before = JSON.stringify(store.document);
    actions.moveRow(0, 1);
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });
});
