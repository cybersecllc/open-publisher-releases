/**
 * Grouping shortcuts (#217): `Mod+G` groups the selection and `Mod+Shift+G` takes the group apart.
 *
 * These run the same commands the Inspector's Arrange buttons build, through the one store, so the
 * assertions are the ones a user would notice: the tree changes, the selection follows it, and the
 * change is a single undo step on the same stack a canvas drag wrote to. No browser is involved.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { runGroupingAction } from "../../apps/web/src/editing/EditingLayer.js";
import { setObjectLockedCommand } from "../../apps/web/src/selection/objectActions.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

/** Resets the document through the store, so a previous test's history cannot leak in. */
function resetStore(selection: string[] = []): void {
  useDocumentStore.getState().setDocument(createStarterDocument());
  useDocumentStore.setState({ selectedObjectIds: selection });
}

function page() {
  const state = useDocumentStore.getState();
  return state.document.pages[state.activePageIndex]!;
}

function topLevelIds(): string[] {
  return page().objects.map((object) => object.id);
}

beforeEach(() => resetStore());

describe("runGroupingAction", () => {
  it("groups two selected objects into one group and selects it", () => {
    resetStore(topLevelIds().slice(0, 2));
    const members = topLevelIds().slice(0, 2);

    expect(runGroupingAction("group")).toBe(true);

    const objects = page().objects;
    expect(objects).toHaveLength(2); // the two members collapsed into one group…
    const group = objects.find((object) => object.type === "group");
    expect(group, "no group was created").toBeDefined();
    if (group === undefined || group.type !== "group") throw new Error("not a group");
    expect(group.children.map((child) => child.id)).toEqual(members);
    // Selecting the group is what lets the very next Mod+Shift+G take it apart.
    expect(useDocumentStore.getState().selectedObjectIds).toEqual([group.id]);
  });

  it("is one undoable step on the store's own history", () => {
    resetStore(topLevelIds().slice(0, 2));
    const before = page().objects.length;

    expect(runGroupingAction("group")).toBe(true);
    expect(useDocumentStore.getState().canUndo).toBe(true);

    useDocumentStore.getState().undo();
    expect(page().objects.map((object) => object.id)).toEqual(topLevelIds());
    expect(page().objects).toHaveLength(before);
  });

  it("does nothing for a selection smaller than two", () => {
    resetStore(topLevelIds().slice(0, 1));

    expect(runGroupingAction("group")).toBe(false);
    expect(page().objects.some((object) => object.type === "group")).toBe(false);
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });

  it("ungroups the selected group and selects the released children", () => {
    resetStore(topLevelIds().slice(0, 2));
    const members = topLevelIds().slice(0, 2);
    expect(runGroupingAction("group")).toBe(true);

    expect(runGroupingAction("ungroup")).toBe(true);
    expect(page().objects.some((object) => object.type === "group")).toBe(false);
    expect(page().objects.map((object) => object.id)).toEqual(topLevelIds());
    expect(useDocumentStore.getState().selectedObjectIds).toEqual(members);

    // The ungroup is its own step: undo puts the group back.
    useDocumentStore.getState().undo();
    expect(page().objects.some((object) => object.type === "group")).toBe(true);
  });

  it("does nothing when the selection holds no group", () => {
    resetStore(topLevelIds().slice(0, 2));

    expect(runGroupingAction("ungroup")).toBe(false);
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });

  it("refuses to group a locked member, leaving no history behind (#217)", () => {
    const members = topLevelIds().slice(0, 2);
    resetStore(members);
    const allIds = topLevelIds();
    // The engine owns the refusal: `GroupObjects` walks the members and throws `object-locked`,
    // which `executeCommand` turns into the no-op every other locked edit is.
    useDocumentStore
      .getState()
      .executeCommand(setObjectLockedCommand(page().id, [members[1]!], true)!);

    expect(runGroupingAction("group")).toBe(false);
    expect(page().objects.map((object) => object.id)).toEqual(allIds);
    expect(page().objects.some((object) => object.type === "group")).toBe(false);

    // One undo step exists (the lock) and it is the lock: the refused group never entered history.
    useDocumentStore.getState().undo();
    expect(page().objects.find((object) => object.id === members[1])?.locked).toBe(false);
  });

  it("refuses to ungroup a locked group (#217)", () => {
    const members = topLevelIds().slice(0, 2);
    resetStore(members);
    expect(runGroupingAction("group")).toBe(true);
    const group = page().objects.find((object) => object.type === "group");
    if (group === undefined) throw new Error("no group was created");

    useDocumentStore
      .getState()
      .executeCommand(setObjectLockedCommand(page().id, [group.id], true)!);

    expect(runGroupingAction("ungroup")).toBe(false);
    expect(page().objects.some((object) => object.type === "group")).toBe(true);
    expect(useDocumentStore.getState().selectedObjectIds).toEqual([group.id]);
  });
});
