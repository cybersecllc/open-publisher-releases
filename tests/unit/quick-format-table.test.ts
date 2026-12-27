/**
 * Quick-format bar's table mode and the labelled numeric fields (#581).
 *
 * Two of the four walkthrough bugs live here, and both are rules rather than chrome: a selected
 * table must get its own mode instead of falling back to the page-size chip, and every numeric
 * input in text mode must carry a visible label (the shipped bar rendered six unlabelled boxes and
 * clipped "Mixed" to "Mixec"). The label table and the table command builders live in
 * `selection/quickFormat.ts`, so these assertions hold the descriptors the component paints and the
 * exact command payloads it dispatches — never a second formatting path.
 *
 * The table commands are asserted as `apply` then `undo` is the identity against the real store,
 * because a builder that produces a slightly wrong `MergeTableCells` span would still typecheck and
 * would still paint a bar; only the round trip proves the command is the one core accepts.
 */
import { describe, expect, it, beforeEach } from "vitest";
import { MAX_TABLE_DIMENSION, parseDocument, type Document, type TableObject } from "@opub/core";

import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import {
  QUICK_TEXT_NUMERIC_FIELDS,
  addTableColumnCommand,
  addTableRowCommand,
  headerRowMergeable,
  mergeHeaderRowCommand,
  quickFormatMode,
  setTableBorderCommand,
  setTableHeaderFillCommand,
} from "../../apps/web/src/selection/quickFormat.js";

const PADDING_PT = 10;
const BORDER_COLOUR = "#334155";
const BORDER_WIDTH_PT = 2;

/** A schema-valid 2 × 2 table, built through `parseDocument` so defaults are applied. */
function documentWithTable(extra: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-quick-format-table",
    title: "Quick format table",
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
            width: 120,
            height: 44,
            rows: 2,
            cols: 2,
            colWidthsPt: [60, 60],
            rowHeightsPt: [22, 22],
            cells: [
              [{ text: "A" }, { text: "B" }],
              [{ text: "C" }, { text: "D" }],
            ],
            cellPaddingPt: PADDING_PT,
            borderColor: BORDER_COLOUR,
            borderWidthPt: BORDER_WIDTH_PT,
            headerRowFill: null,
            alternatingRowFill: null,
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

/** The same table beside one shape, for the multi-object selection case. */
function documentWithTableAndShape(): Document {
  const base = documentWithTable();
  const table = tableOf(base);
  return parseDocument({
    schemaVersion: 1,
    id: "doc-quick-format-table-and-shape",
    title: "Quick format table and shape",
    pageSetup: base.pageSetup,
    stories: {},
    pages: [
      {
        id: "pg-1",
        objects: [
          { ...table, cellPaddingPt: PADDING_PT } as unknown as Record<string, unknown>,
          { id: "s-1", type: "shape", shapeKind: "rect", x: 10, y: 10, width: 20, height: 20 },
        ],
      },
    ],
  });
}

describe("quickFormatMode gives a selected table its own mode (#581 bug 4)", () => {
  it("returns the table mode for one selected table", () => {
    const document = documentWithTable();
    const mode = quickFormatMode(document.pages[0], ["tbl-1"]);
    expect(mode.kind).toBe("table");
    if (mode.kind !== "table") throw new Error("unreachable");
    expect(mode.table.id).toBe("tbl-1");
    // The regression: this selection used to resolve to document mode, so the bar showed only the
    // page-size chip and a selected table had no quick controls at all.
    expect(mode.kind).not.toBe("document");
  });

  it("stays in table mode through a locked table, so the bar can say why it is inert", () => {
    const document = documentWithTable({ locked: true });
    const mode = quickFormatMode(document.pages[0], ["tbl-1"]);
    expect(mode.kind).toBe("table");
  });

  it("falls back to the page-size chip for a multi-object selection", () => {
    const document = documentWithTableAndShape();
    expect(quickFormatMode(document.pages[0], ["tbl-1", "s-1"]).kind).toBe("document");
  });
});

describe("the numeric fields carry readable labels (#581 bug 2)", () => {
  const fields = Object.values(QUICK_TEXT_NUMERIC_FIELDS);

  it("describes exactly the six numeric inputs the bar paints", () => {
    expect(fields.map((field) => field.key)).toEqual([
      "fontSizePt",
      "letterSpacingPt",
      "lineHeight",
      "spaceBeforePt",
      "spaceAfterPt",
      "firstLineIndentPt",
    ]);
    expect(fields.map((field) => field.label)).toEqual([
      "Size",
      "Track",
      "Leading",
      "Before",
      "After",
      "Indent",
    ]);
  });

  it("gives every field its own test id and a non-empty accessible name", () => {
    expect(new Set(fields.map((field) => field.testId)).size).toBe(fields.length);
    expect(new Set(fields.map((field) => field.ariaLabel)).size).toBe(fields.length);
    for (const field of fields) {
      expect(field.testId.startsWith("quick-format-"), field.testId).toBe(true);
      expect(field.ariaLabel.trim().length, field.key).toBeGreaterThan(0);
      // The visible word must differ from the empty-state placeholder, or the label would read as
      // the value "Mixed" beside a "Mixed" input.
      expect(field.label, field.key).not.toBe("Mixed");
    }
  });

  it("keeps the labels short enough for the 36 px bar", () => {
    for (const field of fields) {
      expect(field.label.length, `${field.key} label`).toBeLessThanOrEqual(8);
    }
  });
});

describe("table quick controls build the same commands the Table Inspector does", () => {
  it("appends a row and a column, bound to the table's page", () => {
    const table = tableOf(documentWithTable());
    const target = { pageId: "pg-1", table };
    expect(addTableRowCommand(target)).toEqual({
      type: "AddTableRow",
      pageId: "pg-1",
      objectId: "tbl-1",
    });
    expect(addTableColumnCommand(target)).toEqual({
      type: "AddTableColumn",
      pageId: "pg-1",
      objectId: "tbl-1",
    });
  });

  it("merges the whole header row, and refuses when the merge is not legal", () => {
    const mergeable = tableOf(documentWithTable());
    expect(headerRowMergeable(mergeable)).toBe(true);
    expect(mergeHeaderRowCommand({ pageId: "pg-1", table: mergeable })).toEqual({
      type: "MergeTableCells",
      pageId: "pg-1",
      objectId: "tbl-1",
      anchor: { row: 0, column: 0 },
      span: { rows: 1, cols: 2 },
    });

    // One column: nothing to join.
    const single = tableOf(
      documentWithTable({ cols: 1, colWidthsPt: [120], cells: [[{ text: "A" }, { text: "B" }]] }),
    );
    expect(headerRowMergeable(single)).toBe(false);
    expect(mergeHeaderRowCommand({ pageId: "pg-1", table: single })).toBeNull();

    // Locked: the bar must not offer a merge core will refuse.
    const locked = tableOf(documentWithTable({ locked: true }));
    expect(headerRowMergeable(locked)).toBe(false);
    expect(mergeHeaderRowCommand({ pageId: "pg-1", table: locked })).toBeNull();

    // Already merged header: a second merge would overlap the first.
    const merged = tableOf(
      documentWithTable({
        cells: [[{ text: "Header", span: { rows: 1, cols: 2 } }], [{ text: "C" }, { text: "D" }]],
      }),
    );
    expect(headerRowMergeable(merged)).toBe(false);
  });

  it("names only the border fields the control owns, and clears the header fill with null", () => {
    const table = tableOf(documentWithTable());
    const target = { pageId: "pg-1", table };
    expect(setTableBorderCommand(target, { borderColor: "#ff0000" })).toEqual({
      type: "SetTableAppearance",
      pageId: "pg-1",
      objectId: "tbl-1",
      borderColor: "#ff0000",
    });
    expect(setTableHeaderFillCommand(target, null)).toEqual({
      type: "SetTableAppearance",
      pageId: "pg-1",
      objectId: "tbl-1",
      headerRowFill: null,
    });
  });
});

describe("the table quick commands round-trip through the one store", () => {
  beforeEach(() => {
    useDocumentStore.getState().setDocument(documentWithTable());
  });

  it("adds a row: apply then undo is byte-identical", () => {
    const store = () => useDocumentStore.getState();
    const before = JSON.stringify(store().document);
    const table = tableOf(store().document);

    store().executeCommand(addTableRowCommand({ pageId: "pg-1", table }));
    const grown = tableOf(store().document);
    expect(grown.rows).toBe(table.rows + 1);
    expect(grown.cells.length).toBe(table.rows + 1);

    store().undo();
    expect(JSON.stringify(store().document)).toBe(before);
  });

  it("merges the header row: apply then undo is byte-identical", () => {
    const store = () => useDocumentStore.getState();
    const before = JSON.stringify(store().document);
    const table = tableOf(store().document);
    const command = mergeHeaderRowCommand({ pageId: "pg-1", table });
    expect(command).not.toBeNull();

    store().executeCommand(command!);
    const merged = tableOf(store().document);
    // Core records the anchor cell's text on the span so a renderer knows which run to paint.
    expect(merged.cells[0]![0]!.span).toMatchObject({ rows: 1, cols: 2, anchorText: "A" });

    store().undo();
    expect(JSON.stringify(store().document)).toBe(before);
  });
});

describe("the dimension clamp the bar disables on is core's own", () => {
  it("exposes a maximum the +Row / +Col controls can compare against", () => {
    expect(MAX_TABLE_DIMENSION).toBeGreaterThan(1);
    expect(Number.isInteger(MAX_TABLE_DIMENSION)).toBe(true);
  });
});
