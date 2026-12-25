/**
 * `Ctrl/Cmd+A` (#470): select all objects on the page, through the real document store.
 *
 * Handler level on purpose — `selectAll()` is what `EditingLayer` runs for the `selectAll` action,
 * so these tests press the chord's decision, not a copy of it, against the one store the editor
 * uses. The rules a reviewer needs pinned:
 *
 *   - only what a pointer could select: visible, unlocked top-level objects (a group is one unit);
 *   - a locked object and the children of a locked group stay out, so a following move or delete
 *     cannot come back as `object-locked`;
 *   - selection is session state, so the press writes no command and adds no undo step.
 *
 * `parseDocument` builds the fixture, so the objects are validated by the Zod model rather than
 * hand-cast.
 */
import { parseDocument, type Page } from "@opub/core";
import { beforeEach, describe, expect, it } from "vitest";

import { historyState, selectAll, undo } from "../../apps/web/src/editing/editor.js";
import { lockedThroughAncestors } from "../../apps/web/src/selection/contextMenu.js";
import { selectAllIds } from "../../apps/web/src/selection/selectAll.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

const rect = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "shape",
  shapeKind: "rect",
  x: 10,
  y: 10,
  width: 40,
  height: 40,
  ...extra,
});

const group = (id: string, children: Record<string, unknown>[], extra = {}) => ({
  id,
  type: "group",
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  children,
  ...extra,
});

/** Puts a one-page document built from `objects` into the store, the way opening a file does. */
function load(objects: Record<string, unknown>[]): void {
  const document = parseDocument({
    schemaVersion: 1,
    id: "select-all-doc",
    title: "Select all",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
    },
    stories: {},
    pages: [{ id: "page-1", objects }],
    assets: {},
  });
  useDocumentStore.getState().setDocument(document);
  useDocumentStore.setState({ selectedObjectIds: [] });
}

function page(): Page {
  const state = useDocumentStore.getState();
  return state.document.pages[state.activePageIndex]!;
}

function selected(): string[] {
  return useDocumentStore.getState().selectedObjectIds;
}

beforeEach(() => {
  useDocumentStore.getState().setDocument(createStarterDocument());
  useDocumentStore.setState({ selectedObjectIds: [] });
});

describe("selectAll (#470)", () => {
  it("selects every visible, unlocked object on the active page", () => {
    load([
      rect("behind", { locked: true }),
      rect("hidden", { visible: false }),
      group("group", [rect("c1"), rect("c2")]),
      rect("last"),
    ]);

    expect(selectAll()).toBe(true);

    // Topmost first: the walk runs backwards, the way the Layers panel lists the page. A group is
    // one selection unit, so its children never appear — exactly like a click on the group.
    expect(selected()).toEqual(["last", "group"]);

    // Every id the press selected is one a pointer could have picked: nothing locked, nothing
    // hidden, and nothing sitting inside a locked group.
    const objects = page().objects;
    for (const id of selected()) {
      const object = objects.find((candidate) => candidate.id === id)!;
      expect(object.locked, `${id} is locked`).toBe(false);
      expect(object.visible, `${id} is hidden`).toBe(true);
      expect(lockedThroughAncestors(objects, id), `${id} is locked through ancestors`).toBe(false);
    }
    // The children of the group are absent from the selection, not merely unnamed by it.
    expect(selected()).not.toContain("c1");
    expect(selected()).not.toContain("c2");
  });

  it("skips objects inside a locked group, whose lock is inherited", () => {
    load([
      rect("free"),
      group("locked-group", [rect("inside-a"), rect("inside-b")], { locked: true }),
    ]);

    expect(selectAll()).toBe(true);

    expect(selected()).toEqual(["free"]);
    // `lockedThroughAncestors` is the shared rule (the context menu and `assertUnlocked` use it):
    // a child of the locked group is locked, and so is nothing select-all produced.
    expect(lockedThroughAncestors(page().objects, "inside-a")).toBe(true);
    expect(lockedThroughAncestors(page().objects, "inside-b")).toBe(true);
    expect(selected()).not.toContain("locked-group");
    expect(selected()).not.toContain("inside-a");
    expect(selected()).not.toContain("inside-b");
  });

  it("selects an unlocked group as one unit, even with a locked child inside it", () => {
    load([group("group", [rect("plain"), rect("locked-child", { locked: true })])]);

    // A lock inside a group does not make the group locked, so the group is still one selectable
    // unit; the canvas refuses to move the locked child, not the group.
    expect(selectAll()).toBe(true);
    expect(selected()).toEqual(["group"]);
  });

  it("does not add an undo step", () => {
    load([rect("a"), rect("b")]);

    expect(historyState()).toEqual({ canUndo: false, canRedo: false });
    expect(selectAll()).toBe(true);
    expect(selected()).toEqual(["b", "a"]);

    // Selection is session state: the history stack is untouched, so Undo has nothing to replay.
    expect(historyState()).toEqual({ canUndo: false, canRedo: false });
    expect(useDocumentStore.getState().canUndo).toBe(false);
    expect(undo()).toBe(false);
    expect(selected()).toEqual(["b", "a"]);
  });

  it("leaves an existing history exactly as it was", () => {
    useDocumentStore.getState().executeCommand({
      type: "MoveObjects",
      pageId: page().id,
      objects: [{ id: page().objects[0]!.id, x: 5, y: 5 }],
    });

    expect(historyState()).toEqual({ canUndo: true, canRedo: false });
    expect(selectAll()).toBe(true);
    expect(selected().length).toBe(page().objects.length);
    // Still exactly one step, and it is the move — not the selection.
    expect(historyState()).toEqual({ canUndo: true, canRedo: false });
    expect(undo()).toBe(true);
    expect(historyState()).toEqual({ canUndo: false, canRedo: true });
  });

  it("reports nothing to do when the page has no selectable object", () => {
    load([rect("only", { locked: true })]);

    expect(selectAll()).toBe(false);
    expect(selected()).toEqual([]);
    expect(historyState()).toEqual({ canUndo: false, canRedo: false });
  });

  it("replaces an existing selection rather than extending it", () => {
    load([rect("a"), rect("b"), rect("hidden", { visible: false })]);
    useDocumentStore.setState({ selectedObjectIds: ["hidden"] });

    expect(selectAll()).toBe(true);
    expect(selected()).toEqual(["b", "a"]);
  });
});

describe("selectAllIds", () => {
  it("walks the page backwards and skips hidden and locked objects", () => {
    const fixture = parseDocument({
      schemaVersion: 1,
      id: "pure",
      title: "Pure",
      displayUnit: "pt",
      pageSetup: {
        widthPt: 612,
        heightPt: 792,
        margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
      },
      stories: {},
      pages: [
        {
          id: "page-1",
          objects: [
            rect("first"),
            rect("hidden", { visible: false }),
            rect("locked", { locked: true }),
            rect("last"),
          ],
        },
      ],
      assets: {},
    });

    expect(selectAllIds(fixture.pages[0]!)).toEqual(["last", "first"]);
  });
});
