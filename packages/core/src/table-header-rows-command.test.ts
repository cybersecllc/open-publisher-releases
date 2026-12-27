/**
 * `SetTableHeaderRows` (#637): the typed command behind the table Inspector's "Header rows" control.
 *
 * Pins the same contract as `SetTableAppearance`: apply-then-undo is the identity, a same-value
 * write records no history, and a value outside `0..rows` is refused before any patch exists.
 */
import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";

import {
  type Command,
  type CommandErrorCode,
  applyCommand,
  CommandError,
  DocumentStore,
} from "./commands.js";
import { parseDocument, type Document, type TableObject } from "./schema.js";

/** A 3 × 2 table: enough rows for the out-of-range header case. */
function headerDoc(extra: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "table-header-rows-doc",
    title: "Table header rows",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [
      {
        id: "page-1",
        objects: [
          {
            id: "tbl-1",
            type: "table",
            x: 100,
            y: 120,
            width: 120,
            height: 66,
            rows: 3,
            cols: 2,
            colWidthsPt: [60, 60],
            rowHeightsPt: [22, 22, 22],
            cells: [
              [{ text: "A" }, { text: "B" }],
              [{ text: "C" }, { text: "D" }],
              [{ text: "E" }, { text: "F" }],
            ],
            borderColor: "#112233",
            borderWidthPt: 1,
            ...extra,
          },
        ],
      },
    ],
  });
}

function tableOf(doc: Document): TableObject {
  const object = doc.pages[0]?.objects[0];
  if (object === undefined || object.type !== "table") throw new Error("fixture lost its table");
  return object;
}

function expectCommandError(code: CommandErrorCode, attempt: () => unknown): void {
  let thrown: unknown;
  try {
    attempt();
  } catch (error) {
    thrown = error;
  }
  expect(thrown, `expected a CommandError with code "${code}"`).toBeInstanceOf(CommandError);
  expect((thrown as CommandError).code).toBe(code);
}

describe("SetTableHeaderRows", () => {
  it("is undo-symmetric: the inverse patches restore the starting document exactly", () => {
    const start = headerDoc();
    const { document, patches, inversePatches } = applyCommand(start, {
      type: "SetTableHeaderRows",
      pageId: "page-1",
      objectId: "tbl-1",
      headerRows: 2,
    });

    expect(tableOf(document).headerRows).toBe(2);
    expect(patches.length).toBeGreaterThan(0);
    expect(applyPatches(document, inversePatches)).toEqual(start);
  });

  it("is one undo step through DocumentStore, and redo replays the identical change", () => {
    const start = headerDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });

    store.execute({
      type: "SetTableHeaderRows",
      pageId: "page-1",
      objectId: "tbl-1",
      headerRows: 1,
    });
    const after = JSON.parse(JSON.stringify(store.getDocument())) as Document;
    expect(tableOf(after).headerRows).toBe(1);

    expect(store.undo(), "one command must be one undo step").toEqual(start);
    expect(store.canUndo).toBe(false);
    expect(store.redo()).toEqual(after);
  });

  it("records no history for a value the table already holds", () => {
    const start = headerDoc();
    const { patches, inversePatches } = applyCommand(start, {
      type: "SetTableHeaderRows",
      pageId: "page-1",
      objectId: "tbl-1",
      headerRows: 0,
    });
    expect(patches).toEqual([]);
    expect(inversePatches).toEqual([]);

    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    const result = store.execute({
      type: "SetTableHeaderRows",
      pageId: "page-1",
      objectId: "tbl-1",
      headerRows: 0,
    });
    expect(result.patches).toEqual([]);
    expect(store.undo()).toEqual(start);
  });

  it("accepts every row as a header", () => {
    const start = headerDoc();
    const { document } = applyCommand(start, {
      type: "SetTableHeaderRows",
      pageId: "page-1",
      objectId: "tbl-1",
      headerRows: 3,
    });
    expect(tableOf(document).headerRows).toBe(3);
  });

  it("refuses a count past the row count, a negative or fractional count, and writes nothing", () => {
    const start = headerDoc();
    const snapshot = JSON.parse(JSON.stringify(start)) as Document;

    for (const headerRows of [4, -1, 1.5]) {
      expectCommandError("invalid-table", () =>
        applyCommand(start, {
          type: "SetTableHeaderRows",
          pageId: "page-1",
          objectId: "tbl-1",
          headerRows,
        } as unknown as Command),
      );
    }
    expect(start).toEqual(snapshot);
  });

  it("keeps headerRows within the grid when rows are removed or the grid shrinks", () => {
    const start = headerDoc({ headerRows: 2 });

    const removed = applyCommand(start, {
      type: "RemoveTableRow",
      pageId: "page-1",
      objectId: "tbl-1",
      index: 0,
    }).document;
    expect(tableOf(removed).rows).toBe(2);
    expect(tableOf(removed).headerRows).toBe(1);

    const shrunk = applyCommand(start, {
      type: "ResizeTableGrid",
      pageId: "page-1",
      objectId: "tbl-1",
      rows: 1,
      cols: 2,
    }).document;
    expect(tableOf(shrunk).rows).toBe(1);
    expect(tableOf(shrunk).headerRows).toBe(1);
  });
});
