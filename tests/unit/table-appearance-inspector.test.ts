/**
 * The table Inspector's Appearance fieldset (#469).
 *
 * Two halves, both asserted without a browser (the unit lane runs in `node`):
 *
 *  - the markup mounts one control per appearance field, each showing the table's *current* value,
 *    disabled for a locked table — so the panel can never offer an edit the command would refuse;
 *  - {@link createTableInspectorActions} — the same object every control calls — dispatches exactly
 *    ONE `SetTableAppearance` per interaction, and through the store that lands as a single undo
 *    step that restores the pre-edit document.
 *
 * The negative-padding guard lives in the input's handler (`Math.max(0, …)`) rather than the
 * action, so it is pinned by the `min="0"` attribute here and by the command's own rejection test.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_TABLE_CELL_PADDING_PT,
  parseDocument,
  type Command,
  type Document,
  type TableObject,
} from "@opub/core";

import {
  TableInspector,
  createTableInspectorActions,
} from "../../apps/web/src/components/TableInspector.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";

const PADDING_PT = 10;
const BORDER_COLOUR = "#334155";
const BORDER_WIDTH_PT = 2;
const HEADER_FILL = "#dbeafe";

/** A 2 × 2 table carrying every appearance field; `alternatingRowFill` is deliberately absent. */
function documentWithTable(extra: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-table-appearance-inspector",
    title: "Table appearance inspector",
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
            headerRowFill: HEADER_FILL,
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

function render(table: TableObject, locked = false): string {
  return renderToStaticMarkup(createElement(TableInspector, { table, pageId: "pg-1", locked }));
}

/** The opening tag of one control, so an assertion cannot pass on a sibling's attributes. */
function control(markup: string, testId: string): string {
  const match = new RegExp(`<(?:input|button|fieldset)[^>]*data-testid="${testId}"[^>]*>`).exec(
    markup,
  );
  if (match === null) throw new Error(`no control ${testId} in the markup`);
  return match[0];
}

/** The `value` attribute React rendered for one input. */
function valueOf(markup: string, testId: string): string | undefined {
  return /value="([^"]*)"/.exec(control(markup, testId))?.[1];
}

function isDisabled(markup: string, testId: string): boolean {
  return /\sdisabled(=|>)/.test(control(markup, testId));
}

describe("TableInspector appearance markup (#469)", () => {
  it("mounts the Appearance fieldset with one control per field", () => {
    const markup = render(tableOf(documentWithTable()));
    expect(markup).toContain('data-testid="table-appearance"');
    for (const testId of [
      "table-cell-padding",
      "table-border-width",
      "table-border-colour",
      "table-header-fill",
      "table-header-fill-none",
      "table-alternating-fill",
      "table-alternating-fill-none",
    ]) {
      expect(markup).toContain(`data-testid="${testId}"`);
    }
  });

  it("shows the table's current padding, border and header fill", () => {
    const markup = render(tableOf(documentWithTable()));
    expect(valueOf(markup, "table-cell-padding")).toBe(String(PADDING_PT));
    expect(valueOf(markup, "table-border-width")).toBe(String(BORDER_WIDTH_PT));
    expect(valueOf(markup, "table-border-colour")).toBe(BORDER_COLOUR);
    expect(valueOf(markup, "table-header-fill")).toBe(HEADER_FILL);

    // Padding is a non-negative inset: the control refuses a negative before the command sees it.
    expect(control(markup, "table-cell-padding")).toContain('min="0"');

    // The cleared alternating fill falls back to the colour input's placeholder white and the
    // "None" toggle reports itself as already pressed.
    expect(valueOf(markup, "table-alternating-fill")).toBe("#ffffff");
    expect(control(markup, "table-alternating-fill-none")).toContain('aria-pressed="true"');
    expect(isDisabled(markup, "table-alternating-fill-none")).toBe(true);
    // The header fill is set, so its "None" toggle is offered — and not pressed.
    expect(control(markup, "table-header-fill-none")).toContain('aria-pressed="false"');
    expect(isDisabled(markup, "table-header-fill-none")).toBe(false);
  });

  it("shows the schema default for a table written before the field existed", () => {
    // Same fixture, but the raw JSON has no `cellPaddingPt`: the schema fills the default in, so
    // the panel renders it without owning a copy of the number.
    const raw = JSON.parse(JSON.stringify(documentWithTable())) as {
      pages: { objects: Record<string, unknown>[] }[];
    };
    delete raw.pages[0]!.objects[0]!.cellPaddingPt;
    const legacy = tableOf(parseDocument(raw));
    expect(legacy.cellPaddingPt).toBe(DEFAULT_TABLE_CELL_PADDING_PT);
    expect(valueOf(render(legacy), "table-cell-padding")).toBe(
      String(DEFAULT_TABLE_CELL_PADDING_PT),
    );
  });

  it("disables every appearance control for a locked table", () => {
    const markup = render(tableOf(documentWithTable()), true);
    for (const testId of [
      "table-cell-padding",
      "table-border-width",
      "table-border-colour",
      "table-header-fill",
      "table-alternating-fill",
    ]) {
      expect(isDisabled(markup, testId), testId).toBe(true);
    }
  });
});

describe("TableInspector appearance dispatch (#469)", () => {
  it("dispatches exactly one SetTableAppearance per interaction, with the field it names", () => {
    const table = tableOf(documentWithTable());
    const dispatched: Command[] = [];
    const actions = createTableInspectorActions({
      table,
      pageId: "pg-1",
      executeCommand: (command) => dispatched.push(command),
    });

    actions.setAppearance({ cellPaddingPt: 16 });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toEqual({
      type: "SetTableAppearance",
      pageId: "pg-1",
      objectId: "tbl-1",
      cellPaddingPt: 16,
    });

    actions.setAppearance({ borderWidthPt: 0 });
    actions.setAppearance({ headerRowFill: null });
    expect(dispatched).toHaveLength(3);
    expect(dispatched[1]).toEqual({
      type: "SetTableAppearance",
      pageId: "pg-1",
      objectId: "tbl-1",
      borderWidthPt: 0,
    });
    // A clear names its field explicitly; nothing else rides along.
    expect(dispatched[2]).toEqual({
      type: "SetTableAppearance",
      pageId: "pg-1",
      objectId: "tbl-1",
      headerRowFill: null,
    });
  });

  it("lands each edit as one undo step through the store", () => {
    useDocumentStore.getState().setDocument(documentWithTable());
    const store = useDocumentStore.getState();
    const before = JSON.stringify(store.document);

    store.executeCommand({
      type: "SetTableAppearance",
      pageId: "pg-1",
      objectId: "tbl-1",
      cellPaddingPt: 18,
    });

    const edited = tableOf(useDocumentStore.getState().document);
    expect(edited.cellPaddingPt).toBe(18);
    // The other appearance fields are untouched by a padding edit.
    expect(edited.borderColor).toBe(BORDER_COLOUR);
    expect(edited.borderWidthPt).toBe(BORDER_WIDTH_PT);
    expect(edited.headerRowFill).toBe(HEADER_FILL);
    expect(useDocumentStore.getState().canUndo).toBe(true);
    // The panel re-reads the document, so it now shows the new value.
    expect(valueOf(render(edited), "table-cell-padding")).toBe("18");

    useDocumentStore.getState().undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });
});
