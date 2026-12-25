/**
 * The editing bridge (issue #30): undo/redo, delete, duplicate and the copy→paste path, driven
 * through the real zustand store and the real command engine. No browser: `navigator` is undefined
 * in this environment, which is exactly the case the in-tab clipboard cache exists for.
 */
import { beforeEach, describe, expect, it } from "vitest";

import {
  clearSelection,
  copySelection,
  deleteSelection,
  duplicateSelection,
  historyState,
  pasteFromClipboard,
  redo,
  resetEditingForTests,
  undo,
} from "../../apps/web/src/editing/editor.js";
import {
  moveCommand,
  moveStart,
  nudgeCommand,
  resizeCommand,
  resizeStart,
  rotateCommand,
  rotateStart,
} from "../../apps/web/src/selection/interactions.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";
import { useToastStore } from "../../apps/web/src/state/toastStore.js";

/** Starter page 1: accent-rule, title-frame, body-frame. */
const STARTING_OBJECTS = 3;

function resetStore(selection: string[] = []): void {
  resetEditingForTests();
  useToastStore.getState().clear();
  useDocumentStore.setState({
    document: createStarterDocument(),
    activePageIndex: 0,
    selectedObjectIds: selection,
  });
}

function objectIds(): string[] {
  return useDocumentStore.getState().document.pages[0]!.objects.map((object) => object.id);
}

describe("editing bridge", () => {
  beforeEach(() => resetStore(["title-frame"]));

  it("duplicates the selection, selects the copy and undoes back to the original", () => {
    expect(duplicateSelection()).toBe(true);
    expect(objectIds()).toHaveLength(STARTING_OBJECTS + 1);
    const selection = useDocumentStore.getState().selectedObjectIds;
    expect(selection).toHaveLength(1);
    expect(selection[0]).not.toBe("title-frame");
    expect(historyState()).toEqual({ canUndo: true, canRedo: false });

    expect(undo()).toBe(true);
    expect(objectIds()).toEqual(["accent-rule", "title-frame", "body-frame"]);
    expect(historyState()).toEqual({ canUndo: false, canRedo: true });

    expect(redo()).toBe(true);
    expect(objectIds()).toHaveLength(STARTING_OBJECTS + 1);
  });

  it("deletes the selection and undo brings the object back", () => {
    expect(deleteSelection()).toBe(true);
    expect(objectIds()).toEqual(["accent-rule", "body-frame"]);
    expect(useDocumentStore.getState().selectedObjectIds).toEqual([]);

    expect(undo()).toBe(true);
    expect(objectIds()).toEqual(["accent-rule", "title-frame", "body-frame"]);
  });

  it("a move is one MoveObjects command and one undo restores the exact document JSON", () => {
    const page = useDocumentStore.getState().document.pages[0]!;
    const gesture = moveStart(page, ["title-frame"], { x: 60, y: 80 });
    expect(gesture).not.toBeNull();
    const command = moveCommand(gesture!, { x: 24, y: -12 });
    // Guard row 27: a drag move is `MoveObjects` (not the geometry patch used for resize/rotate).
    expect(command?.type).toBe("MoveObjects");

    const before = structuredClone(useDocumentStore.getState().document);
    useDocumentStore.getState().executeCommand(command!);
    expect(useDocumentStore.getState().document).not.toEqual(before);

    expect(undo()).toBe(true);
    expect(useDocumentStore.getState().document).toEqual(before);
  });

  it("a resize is one SetObjectGeometry command and one undo restores the exact document JSON", () => {
    const page = useDocumentStore.getState().document.pages[0]!;
    const gesture = resizeStart(page, ["title-frame"], "se", { x: 558, y: 122 });
    expect(gesture).not.toBeNull();
    const command = resizeCommand(gesture!, { x: 588, y: 142 }, false);
    // Guard row 27: resize and rotate both commit geometry through `SetObjectGeometry`.
    expect(command?.type).toBe("SetObjectGeometry");

    const before = structuredClone(useDocumentStore.getState().document);
    useDocumentStore.getState().executeCommand(command!);
    expect(useDocumentStore.getState().document).not.toEqual(before);

    expect(undo()).toBe(true);
    expect(useDocumentStore.getState().document).toEqual(before);
  });

  it("nudge and rotate build the real command names", () => {
    const page = useDocumentStore.getState().document.pages[0]!;
    // Guard row 27: a nudge moves geometry like a drag, so it is `MoveObjects`, never a patch.
    expect(nudgeCommand(page, ["title-frame"], { x: 0, y: 1 })?.type).toBe("MoveObjects");

    const rotation = rotateStart(page, ["title-frame"], { x: 558, y: 98 });
    expect(rotation).not.toBeNull();
    expect(rotateCommand(rotation!, { x: 300, y: 98 }, true)?.type).toBe("SetObjectGeometry");
  });

  it("does nothing when the selection is empty or already gone", () => {
    resetStore([]);
    expect(deleteSelection()).toBe(false);
    expect(duplicateSelection()).toBe(false);
    expect(undo()).toBe(false);
    expect(redo()).toBe(false);

    resetStore(["ghost"]);
    expect(deleteSelection()).toBe(false);
    expect(duplicateSelection()).toBe(false);
  });

  it("copy then paste round-trips through the in-tab clipboard with no navigator", async () => {
    expect(await copySelection()).toBe(true);
    // A copy is confirmed in the shell's toast host, not in the document (#274).
    expect(useToastStore.getState().toasts.at(-1)).toMatchObject({
      message: "Copied 1 object",
      tone: "info",
    });
    expect(await pasteFromClipboard()).toBe(true);
    expect(objectIds()).toHaveLength(STARTING_OBJECTS + 1);

    const pasted = useDocumentStore.getState().document.pages[0]!.objects[3]!;
    const original = useDocumentStore.getState().document.pages[0]!.objects[1]!;
    expect(pasted.type).toBe("text");
    expect(original.type).toBe("text");
    if (pasted.type === "text" && original.type === "text") {
      expect(pasted.storyId).not.toBe(original.storyId);
      expect(pasted.x).toBe(original.x + 12);
    }
  });

  it("paste with an empty clipboard is a no-op", async () => {
    resetStore(["title-frame"]);
    expect(await pasteFromClipboard()).toBe(false);
    expect(objectIds()).toHaveLength(STARTING_OBJECTS);
  });

  it("escape clears a selection but not an empty one", () => {
    expect(clearSelection()).toBe(true);
    expect(useDocumentStore.getState().selectedObjectIds).toEqual([]);
    expect(clearSelection()).toBe(false);
  });

  it("starts a fresh history when a different document replaces the store's", () => {
    expect(duplicateSelection()).toBe(true);
    expect(historyState().canUndo).toBe(true);

    useDocumentStore.getState().setDocument(createStarterDocument());
    expect(historyState()).toEqual({ canUndo: false, canRedo: false });
  });
});
