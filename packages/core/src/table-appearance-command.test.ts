/**
 * `SetTableAppearance` (#469): the typed command behind the table Inspector's Appearance fieldset.
 *
 * Three properties are pinned here, and nothing else:
 *  - apply-then-undo is the identity: the inverse patches restore the exact starting document, and
 *    the same holds through `DocumentStore` (one command = one undo step);
 *  - a partial update writes only the field it names — padding does not disturb the border, the
 *    fills or anything else on the table;
 *  - an out-of-range or unknown field is refused *before* a patch exists, so a hostile value can
 *    never reach the document, and a same-value write records no history at all.
 *
 * Validation is the schema's, not this command's: `cellPaddingPt` must be `>= 0` and colours must
 * be `#RRGGBB`/`#RRGGBBAA`, which is why the rejections below assert `invalid-style` rather than a
 * bespoke code. `bad-cell-padding` in `invariants.ts` guards the relationship a single object
 * cannot see; the per-field bounds are already structural.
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

/** A 2 × 2 table carrying every appearance field, so a partial write is visible key-for-key. */
function appearanceDoc(extra: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "table-appearance-doc",
    title: "Table appearance",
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
            height: 44,
            rows: 2,
            cols: 2,
            colWidthsPt: [60, 60],
            rowHeightsPt: [22, 22],
            cells: [
              [{ text: "A" }, { text: "B" }],
              [{ text: "C" }, { text: "D" }],
            ],
            borderColor: "#112233",
            borderWidthPt: 1,
            headerRowFill: "#e2e8f0",
            alternatingRowFill: "#f8fafc",
            cellPaddingPt: 6,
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

describe("SetTableAppearance", () => {
  it("is undo-symmetric: the inverse patches restore the starting document exactly", () => {
    const start = appearanceDoc();
    const { document, patches, inversePatches } = applyCommand(start, {
      type: "SetTableAppearance",
      pageId: "page-1",
      objectId: "tbl-1",
      cellPaddingPt: 12,
      borderColor: "#ff0000",
      borderWidthPt: 2,
      headerRowFill: "#dbeafe",
      alternatingRowFill: null,
    });

    const changed = tableOf(document);
    expect(changed.cellPaddingPt).toBe(12);
    expect(changed.borderColor).toBe("#ff0000");
    expect(changed.borderWidthPt).toBe(2);
    expect(changed.headerRowFill).toBe("#dbeafe");
    expect(changed.alternatingRowFill).toBeNull();
    expect(patches.length).toBeGreaterThan(0);

    expect(applyPatches(document, inversePatches)).toEqual(start);
  });

  it("is one undo step through DocumentStore, and redo replays the identical change", () => {
    const start = appearanceDoc();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });

    store.execute({
      type: "SetTableAppearance",
      pageId: "page-1",
      objectId: "tbl-1",
      cellPaddingPt: 10,
    });
    const after = JSON.parse(JSON.stringify(store.getDocument())) as Document;
    expect(tableOf(after).cellPaddingPt).toBe(10);

    expect(store.undo(), "one command must be one undo step").toEqual(start);
    expect(store.canUndo).toBe(false);
    expect(store.redo()).toEqual(after);
  });

  it("leaves every field it does not name untouched", () => {
    const start = appearanceDoc();
    const before = tableOf(start);
    const { document } = applyCommand(start, {
      type: "SetTableAppearance",
      pageId: "page-1",
      objectId: "tbl-1",
      cellPaddingPt: 9,
    });
    const after = tableOf(document);

    expect(after.cellPaddingPt).toBe(9);
    // The four appearance fields the command did not mention, plus the grid itself.
    expect(after.borderColor).toBe(before.borderColor);
    expect(after.borderWidthPt).toBe(before.borderWidthPt);
    expect(after.headerRowFill).toBe(before.headerRowFill);
    expect(after.alternatingRowFill).toBe(before.alternatingRowFill);
    expect(after.rows).toBe(before.rows);
    expect(after.cols).toBe(before.cols);
    expect(after.colWidthsPt).toEqual(before.colWidthsPt);
    expect(after.rowHeightsPt).toEqual(before.rowHeightsPt);
    expect(after.cells).toEqual(before.cells);

    // A clear is a real write, and it does not spill onto the sibling fill.
    const cleared = tableOf(
      applyCommand(start, {
        type: "SetTableAppearance",
        pageId: "page-1",
        objectId: "tbl-1",
        headerRowFill: null,
      }).document,
    );
    expect(cleared.headerRowFill).toBeNull();
    expect(cleared.alternatingRowFill).toBe(before.alternatingRowFill);
  });

  it("refuses a negative cell padding before producing any patch", () => {
    const start = appearanceDoc();
    const snapshot = JSON.parse(JSON.stringify(start)) as Document;

    expectCommandError("invalid-style", () =>
      applyCommand(start, {
        type: "SetTableAppearance",
        pageId: "page-1",
        objectId: "tbl-1",
        cellPaddingPt: -1,
      }),
    );
    expect(start).toEqual(snapshot);
  });

  it("refuses a command that names no appearance field at all, including an unknown one", () => {
    const start = appearanceDoc();
    // A typo'd field is not silently tolerated: it is simply not a field, so nothing is named.
    expectCommandError("invalid-style", () =>
      applyCommand(start, {
        type: "SetTableAppearance",
        pageId: "page-1",
        objectId: "tbl-1",
        headerRowFills: "#ffffff",
      } as unknown as Command),
    );
    // An unknown key riding along a valid one never reaches the document either.
    const { document } = applyCommand(start, {
      type: "SetTableAppearance",
      pageId: "page-1",
      objectId: "tbl-1",
      cellPaddingPt: 8,
      headerRowFills: "#ffffff",
    } as unknown as Command);
    expect(tableOf(document).cellPaddingPt).toBe(8);
    expect(Object.hasOwn(tableOf(document), "headerRowFills")).toBe(false);
  });

  it("refuses a malformed colour and a negative border width, and writes nothing", () => {
    const start = appearanceDoc();
    const snapshot = JSON.parse(JSON.stringify(start)) as Document;

    expectCommandError("invalid-style", () =>
      applyCommand(start, {
        type: "SetTableAppearance",
        pageId: "page-1",
        objectId: "tbl-1",
        borderColor: "red",
      }),
    );
    expectCommandError("invalid-style", () =>
      applyCommand(start, {
        type: "SetTableAppearance",
        pageId: "page-1",
        objectId: "tbl-1",
        borderWidthPt: -0.5,
      }),
    );
    expect(start).toEqual(snapshot);
  });

  it("records no history for a value the table already holds", () => {
    const start = appearanceDoc();
    const { patches, inversePatches } = applyCommand(start, {
      type: "SetTableAppearance",
      pageId: "page-1",
      objectId: "tbl-1",
      cellPaddingPt: 6,
      borderColor: "#112233",
    });
    expect(patches).toEqual([]);
    expect(inversePatches).toEqual([]);

    // The store still records the call, but the entry carries no patches, so undoing it leaves the
    // document exactly as it was — an empty step, never a second visual state.
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    const result = store.execute({
      type: "SetTableAppearance",
      pageId: "page-1",
      objectId: "tbl-1",
      cellPaddingPt: 6,
    });
    expect(result.patches).toEqual([]);
    expect(store.undo()).toEqual(start);
  });

  it("fails on a missing table instead of writing a partial style", () => {
    const start = appearanceDoc();
    expectCommandError("missing-object", () =>
      applyCommand(start, {
        type: "SetTableAppearance",
        pageId: "page-1",
        objectId: "tbl-missing",
        cellPaddingPt: 8,
      }),
    );
  });
});
