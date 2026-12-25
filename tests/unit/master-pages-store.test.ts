/**
 * Master-page store actions (#34 UI slice).
 *
 * `assignMasterPage` must go through the same command engine as every other edit — the point of the
 * UI slice is that assignment is one undo step, not a direct document write. These tests drive the
 * zustand store the way the panel does and check the document, the history and the view state.
 */
import { DocumentSchema, type Document } from "@opub/core";
import { beforeEach, describe, expect, it } from "vitest";

import { resetEditingForTests } from "../../apps/web/src/editing/editor.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";

function buildDocument(): Document {
  return DocumentSchema.parse({
    schemaVersion: 1,
    id: "store-master-doc",
    title: "Store masters",
    pageSetup: {
      widthPt: 400,
      heightPt: 400,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
    },
    stories: {},
    masterPages: {
      "mp-a": { id: "mp-a", name: "Footer", objects: [] },
      "mp-b": { id: "mp-b", name: "Watermark", watermark: true, objects: [] },
    },
    pages: [
      { id: "pg-0", objects: [] },
      { id: "pg-1", objects: [] },
      { id: "pg-2", objects: [] },
    ],
  });
}

function resetStore(): void {
  resetEditingForTests();
  useDocumentStore.getState().setDocument(buildDocument());
}

function masterOf(pageIndex: number): string | null {
  return useDocumentStore.getState().document.pages[pageIndex]!.masterPageId ?? null;
}

beforeEach(resetStore);

describe("assignMasterPage", () => {
  it("assigns the active page through the command engine and undo takes it back", () => {
    const store = useDocumentStore.getState();
    store.setActivePage(1);
    store.assignMasterPage("mp-a");

    expect(masterOf(1)).toBe("mp-a");
    expect(masterOf(0)).toBeNull();
    expect(useDocumentStore.getState().canUndo).toBe(true);

    useDocumentStore.getState().undo();
    expect(masterOf(1)).toBeNull();

    useDocumentStore.getState().redo();
    expect(masterOf(1)).toBe("mp-a");
  });

  it("clears the active page's master with null", () => {
    const store = useDocumentStore.getState();
    store.assignMasterPage("mp-b");
    expect(masterOf(0)).toBe("mp-b");

    useDocumentStore.getState().assignMasterPage(null);
    expect(masterOf(0)).toBeNull();
  });

  it("reassigns to a different master", () => {
    const store = useDocumentStore.getState();
    store.assignMasterPage("mp-a");
    useDocumentStore.getState().assignMasterPage("mp-b");
    expect(masterOf(0)).toBe("mp-b");
  });

  it("is a no-op that records no history when the page already names the master", () => {
    const store = useDocumentStore.getState();
    store.assignMasterPage("mp-a");
    useDocumentStore.getState().undo();
    useDocumentStore.getState().redo();
    expect(masterOf(0)).toBe("mp-a");

    const depthBefore = useDocumentStore.getState().canUndo;
    useDocumentStore.getState().assignMasterPage("mp-a");
    expect(depthBefore).toBe(true);
    // Still one undo entry: the repeated assignment did not push another.
    useDocumentStore.getState().undo();
    expect(masterOf(0)).toBeNull();
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });

  it("ignores an unknown master id without touching the document", () => {
    const before = useDocumentStore.getState().document;
    useDocumentStore.getState().assignMasterPage("ghost");

    expect(useDocumentStore.getState().document).toBe(before);
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });
});

describe("createMasterPage", () => {
  it("creates an empty, uniquely named master and undo removes it", () => {
    const store = useDocumentStore.getState();
    const id = store.createMasterPage();

    expect(id).not.toBeNull();
    const created = useDocumentStore.getState().document.masterPages[id!];
    expect(created).toMatchObject({ id, name: "Master 1", objects: [] });
    expect(useDocumentStore.getState().canUndo).toBe(true);

    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().document.masterPages[id!]).toBeUndefined();

    useDocumentStore.getState().redo();
    expect(useDocumentStore.getState().document.masterPages[id!]).toBeDefined();
  });

  it("honours an explicit name and watermark flag", () => {
    const id = useDocumentStore.getState().createMasterPage({ name: "Cover", watermark: true });
    expect(useDocumentStore.getState().document.masterPages[id!]).toMatchObject({
      name: "Cover",
      watermark: true,
    });
  });

  it("skips a name that another master already carries", () => {
    const store = useDocumentStore.getState();
    const first = store.createMasterPage();
    const second = useDocumentStore.getState().createMasterPage();

    const document = useDocumentStore.getState().document;
    expect(document.masterPages[first!]!.name).toBe("Master 1");
    expect(document.masterPages[second!]!.name).toBe("Master 2");
  });
});

describe("updateMasterPage", () => {
  it("toggles the watermark flag as one undo step", () => {
    useDocumentStore.getState().updateMasterPage("mp-a", { watermark: true });
    expect(useDocumentStore.getState().document.masterPages["mp-a"]!.watermark).toBe(true);

    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().document.masterPages["mp-a"]!.watermark).toBeUndefined();

    useDocumentStore.getState().redo();
    expect(useDocumentStore.getState().document.masterPages["mp-a"]!.watermark).toBe(true);
  });

  it("renames a master and undo restores the old name", () => {
    useDocumentStore.getState().updateMasterPage("mp-a", { name: "Running footer" });
    expect(useDocumentStore.getState().document.masterPages["mp-a"]!.name).toBe("Running footer");

    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().document.masterPages["mp-a"]!.name).toBe("Footer");
  });

  it("records no history when the patch changes nothing", () => {
    const before = useDocumentStore.getState().document;
    useDocumentStore.getState().updateMasterPage("mp-b", { watermark: true });
    expect(useDocumentStore.getState().document).toBe(before);
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });

  it("ignores an unknown master id", () => {
    const before = useDocumentStore.getState().document;
    useDocumentStore.getState().updateMasterPage("ghost", { watermark: true });
    expect(useDocumentStore.getState().document).toBe(before);
  });
});

describe("deleteMasterPage", () => {
  it("deletes an unassigned master and undo restores it", () => {
    useDocumentStore.getState().deleteMasterPage("mp-a");
    expect(useDocumentStore.getState().document.masterPages["mp-a"]).toBeUndefined();

    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().document.masterPages["mp-a"]).toMatchObject({
      name: "Footer",
    });

    useDocumentStore.getState().redo();
    expect(useDocumentStore.getState().document.masterPages["mp-a"]).toBeUndefined();
  });

  it("refuses a master a page still assigns", () => {
    const store = useDocumentStore.getState();
    store.assignMasterPage("mp-a");
    const assigned = useDocumentStore.getState().document;

    useDocumentStore.getState().deleteMasterPage("mp-a");
    expect(useDocumentStore.getState().document).toBe(assigned);
    expect(useDocumentStore.getState().document.masterPages["mp-a"]).toBeDefined();
  });

  it("deletes after the assignments are cleared, keeping each step undoable", () => {
    const store = useDocumentStore.getState();
    store.assignMasterPage("mp-a");
    useDocumentStore.getState().assignMasterPage(null);
    useDocumentStore.getState().deleteMasterPage("mp-a");
    expect(useDocumentStore.getState().document.masterPages["mp-a"]).toBeUndefined();

    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().document.masterPages["mp-a"]).toBeDefined();
  });

  it("ignores an unknown master id", () => {
    const before = useDocumentStore.getState().document;
    useDocumentStore.getState().deleteMasterPage("ghost");
    expect(useDocumentStore.getState().document).toBe(before);
  });
});

describe("master-edit mode", () => {
  it("enters with the master id and clears object selection and crop mode", () => {
    useDocumentStore.setState({ selectedObjectIds: ["obj-1"], cropObjectId: "obj-1" });
    useDocumentStore.getState().enterMasterEdit("mp-a");

    const state = useDocumentStore.getState();
    expect(state.masterEditId).toBe("mp-a");
    expect(state.selectedObjectIds).toEqual([]);
    expect(state.cropObjectId).toBeNull();
  });

  it("ignores an unknown master id", () => {
    useDocumentStore.getState().enterMasterEdit("ghost");
    expect(useDocumentStore.getState().masterEditId).toBeNull();
  });

  it("exits and clears the selection", () => {
    useDocumentStore.getState().enterMasterEdit("mp-b");
    useDocumentStore.setState({ selectedObjectIds: ["master-object"] });
    useDocumentStore.getState().exitMasterEdit();

    const state = useDocumentStore.getState();
    expect(state.masterEditId).toBeNull();
    expect(state.selectedObjectIds).toEqual([]);
  });

  it("resets to page mode when the document is replaced", () => {
    useDocumentStore.getState().enterMasterEdit("mp-a");
    useDocumentStore.getState().setDocument(buildDocument());
    expect(useDocumentStore.getState().masterEditId).toBeNull();
  });
});
