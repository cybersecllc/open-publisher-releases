/**
 * Issue #34, engine slice: assigning a master page to pages, the watermark flag, and the undo
 * contract of the new command.
 *
 * The layout consequences (page-number tokens recomputed after insert/reorder, master edits
 * repainting every page) are covered in `packages/layout/test/master-pages.test.ts`.
 */
import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";
import {
  applyCommand,
  CommandError,
  DocumentStore,
  MasterPageSchema,
  parseDocument,
  validateDocument,
  type CommandErrorCode,
  type Document,
} from "@opub/core";

const PAGE_SETUP = {
  widthPt: 400,
  heightPt: 400,
  facingPages: false,
  margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
};

/** `count` empty pages and two master pages; `mp-a` is marked as a watermark layer. */
function masterDoc(count: number): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "master-doc",
    title: "Master pages",
    pageSetup: PAGE_SETUP,
    stories: {},
    masterPages: {
      "mp-a": { id: "mp-a", name: "Watermark", objects: [], watermark: true },
      "mp-b": { id: "mp-b", name: "Plain", objects: [] },
    },
    pages: Array.from({ length: count }, (_unused, index) => ({
      id: `pg-${index}`,
      objects: [],
    })),
  });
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

describe("AssignMasterPage", () => {
  it("assigns a master page to exactly the five of eight pages it is applied to", () => {
    const start = masterDoc(8);
    const store = new DocumentStore({ initialDocument: start });
    const targets = [0, 2, 3, 5, 7];

    for (const pageIndex of targets) {
      store.execute({
        type: "AssignMasterPage",
        pageId: `pg-${pageIndex}`,
        masterPageId: "mp-a",
      });
    }

    const doc = store.getDocument();
    expect(doc.pages.map((page) => page.masterPageId ?? null)).toEqual([
      "mp-a",
      null,
      "mp-a",
      "mp-a",
      null,
      "mp-a",
      null,
      "mp-a",
    ]);
    expect(doc.pages.filter((page) => page.masterPageId === "mp-a")).toHaveLength(5);
    expect(validateDocument(doc)).toEqual([]);
  });

  it("reassigns and clears a master with null", () => {
    const start = masterDoc(2);
    const assigned = applyCommand(start, {
      type: "AssignMasterPage",
      pageId: "pg-1",
      masterPageId: "mp-a",
    }).document;
    expect(assigned.pages[1]?.masterPageId).toBe("mp-a");

    const reassigned = applyCommand(assigned, {
      type: "AssignMasterPage",
      pageId: "pg-1",
      masterPageId: "mp-b",
    }).document;
    expect(reassigned.pages[1]?.masterPageId).toBe("mp-b");

    const cleared = applyCommand(reassigned, {
      type: "AssignMasterPage",
      pageId: "pg-1",
      masterPageId: null,
    }).document;
    expect(cleared.pages[1]?.masterPageId).toBeNull();
  });

  it("refuses an unknown master id with a named error and leaves the document untouched", () => {
    const start = masterDoc(3);
    const snapshot = JSON.parse(JSON.stringify(start)) as Document;

    expectCommandError("missing-master-page", () =>
      applyCommand(start, {
        type: "AssignMasterPage",
        pageId: "pg-0",
        masterPageId: "ghost-master",
      }),
    );
    expect(start).toEqual(snapshot);
  });

  it("refuses a missing page with a named error", () => {
    const start = masterDoc(1);
    expectCommandError("missing-page", () =>
      applyCommand(start, {
        type: "AssignMasterPage",
        pageId: "ghost-page",
        masterPageId: "mp-a",
      }),
    );
  });

  it("produces valid Immer patches with apply-then-undo identity", () => {
    const start = masterDoc(3);
    const result = applyCommand(start, {
      type: "AssignMasterPage",
      pageId: "pg-2",
      masterPageId: "mp-b",
    });

    expect(result.document.pages[2]?.masterPageId).toBe("mp-b");
    expect(applyPatches(start, result.patches)).toEqual(result.document);
    expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
  });

  it("undoes and redoes AssignMasterPage through DocumentStore", () => {
    const start = masterDoc(2);
    const store = new DocumentStore({ initialDocument: start });
    const after = store.execute({
      type: "AssignMasterPage",
      pageId: "pg-0",
      masterPageId: "mp-a",
    }).document;

    expect(store.getDocument().pages[0]?.masterPageId).toBe("mp-a");
    expect(store.historySize).toBe(1);
    expect(store.canUndo).toBe(true);

    expect(store.undo()).toEqual(start);
    expect(store.getDocument().pages[0]?.masterPageId ?? null).toBeNull();
    expect(store.canRedo).toBe(true);

    expect(store.redo()).toEqual(after);
    expect(store.getDocument().pages[0]?.masterPageId).toBe("mp-a");
  });
});

describe("MasterPage watermark flag", () => {
  it("accepts an optional boolean watermark and defaults to absent", () => {
    const marked = MasterPageSchema.parse({
      id: "mp",
      name: "Watermark",
      objects: [],
      watermark: true,
    });
    const plain = MasterPageSchema.parse({ id: "mp", name: "Plain", objects: [] });

    expect(marked.watermark).toBe(true);
    expect(plain.watermark).toBeUndefined();
  });

  it("rejects a non-boolean watermark", () => {
    const parsed = MasterPageSchema.safeParse({
      id: "mp",
      name: "Watermark",
      objects: [],
      watermark: "yes",
    });
    expect(parsed.success).toBe(false);
  });

  it("survives parseDocument unchanged", () => {
    const doc = masterDoc(1);
    expect(doc.masterPages["mp-a"]?.watermark).toBe(true);
    expect(doc.masterPages["mp-b"]?.watermark).toBeUndefined();
  });
});
