/**
 * Alt+drag duplicate (#272): the copies, the offset, and the one undo step.
 *
 * The drag itself is a pointer gesture in `Pasteboard`, but everything it commits is decided by
 * `selection/duplicateDrag.ts` and `editing/clipboard.ts`. These tests drive that plan through the
 * real store and the real command engine — no browser — and assert what the user gets: fresh ids, a
 * copy translated by the drag offset, and one undo that restores the pre-duplicate document
 * byte-for-byte (deep-equal).
 */
import { beforeEach, describe, expect, it } from "vitest";

import {
  duplicateDragPlan,
  duplicateGhosts,
  duplicateOffset,
} from "../../apps/web/src/selection/duplicateDrag.js";
import {
  historyState,
  redo,
  resetEditingForTests,
  undo,
} from "../../apps/web/src/editing/editor.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

/** Starter page 1: accent-rule, title-frame, body-frame. */
const STARTING_OBJECTS = 3;

/** Resets the document *through* the store, so a previous test's history cannot leak in. */
function resetStore(selection: string[] = []): void {
  resetEditingForTests();
  useDocumentStore.getState().setDocument(createStarterDocument());
  useDocumentStore.setState({ selectedObjectIds: selection });
}

function page() {
  return useDocumentStore.getState().document.pages[0]!;
}

function objectIds(): string[] {
  return page().objects.map((object) => object.id);
}

function object(id: string) {
  const found = page().objects.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`no object ${id}`);
  return found;
}

/** Commits the duplicate plan the way `Pasteboard` does on pointer-up. */
function commitDuplicate(ids: string[], offset: { x: number; y: number }): string[] | null {
  const state = useDocumentStore.getState();
  const document = state.document;
  const target = document.pages[0]!;
  const plan = duplicateDragPlan(document, target.id, ids, offset);
  if (plan === null) return null;
  state.executeCommand(plan.command);
  useDocumentStore.getState().setSelection([...plan.objectIds]);
  return plan.objectIds;
}

describe("Alt+drag duplicate", () => {
  beforeEach(() => resetStore(["title-frame"]));

  it("commits the copy already translated, and one undo restores the document deep-equal", () => {
    const before = structuredClone(useDocumentStore.getState().document);
    const offset = { x: 40, y: 25 };

    const copies = commitDuplicate(["title-frame"], offset);
    expect(copies).not.toBeNull();
    expect(copies).toHaveLength(1);

    const copyId = copies![0]!;
    // The copy is the original position plus the drag offset — no second MoveObjects step.
    expect({ x: object(copyId).x, y: object(copyId).y }).toEqual({
      x: object("title-frame").x + offset.x,
      y: object("title-frame").y + offset.y,
    });
    expect(objectIds()).toHaveLength(STARTING_OBJECTS + 1);

    // One command, one undo step: the whole duplicate is reverted at once.
    expect(historyState()).toEqual({ canUndo: true, canRedo: false });
    expect(undo()).toBe(true);
    expect(useDocumentStore.getState().document).toEqual(before);
    expect(objectIds()).toEqual(["accent-rule", "title-frame", "body-frame"]);

    expect(redo()).toBe(true);
    expect(objectIds()).toHaveLength(STARTING_OBJECTS + 1);
  });

  it("gives every copy a fresh id, and a duplicated text frame its own story", () => {
    const storiesBefore = Object.keys(useDocumentStore.getState().document.stories);
    const copyId = commitDuplicate(["title-frame"], { x: 10, y: 10 })![0]!;

    // A copy cannot collide with anything already on the page…
    expect(copyId).not.toBe("title-frame");
    expect(objectIds().filter((id) => id === copyId)).toHaveLength(1);
    // …and the original keeps its id, so the document still names what it named before.
    expect(object("title-frame").id).toBe("title-frame");

    const original = object("title-frame");
    const copy = object(copyId);
    if (original.type !== "text" || copy.type !== "text") throw new Error("not text frames");
    // A duplicated frame gets its own story: editing the copy must not edit the original.
    expect(copy.storyId).not.toBe(original.storyId);
    expect(Object.keys(useDocumentStore.getState().document.stories)).toHaveLength(
      storiesBefore.length + 1,
    );
    expect(useDocumentStore.getState().document.stories[copy.storyId]).toBeDefined();
  });

  it("offsets every object of a multi-selection by the same drag", () => {
    const offset = { x: -18, y: 33 };
    const before = structuredClone(useDocumentStore.getState().document);
    const copies = commitDuplicate(["accent-rule", "body-frame"], offset)!;

    expect(copies).toHaveLength(2);
    for (const [index, sourceId] of ["accent-rule", "body-frame"].entries()) {
      const source = object(sourceId);
      const copy = object(copies[index]!);
      expect({ x: copy.x, y: copy.y }).toEqual({ x: source.x + offset.x, y: source.y + offset.y });
      expect({ width: copy.width, height: copy.height }).toEqual({
        width: source.width,
        height: source.height,
      });
    }

    expect(undo()).toBe(true);
    expect(useDocumentStore.getState().document).toEqual(before);
  });

  it("duplicates in place when the drag never moved the pointer", () => {
    const source = object("accent-rule");
    const copyId = commitDuplicate(
      ["accent-rule"],
      duplicateOffset({ x: 5, y: 5 }, { x: 5, y: 5 }),
    )![0]!;

    const copy = object(copyId);
    expect(copyId).not.toBe("accent-rule");
    expect({ x: copy.x, y: copy.y }).toEqual({ x: source.x, y: source.y });
  });

  it("copies nothing when the selection names no object on the page", () => {
    expect(commitDuplicate([], { x: 10, y: 10 })).toBeNull();
    expect(commitDuplicate(["no-such-object"], { x: 10, y: 10 })).toBeNull();
    expect(objectIds()).toHaveLength(STARTING_OBJECTS);
    expect(historyState()).toEqual({ canUndo: false, canRedo: false });
  });
});

describe("the Alt+drag ghost", () => {
  beforeEach(() => resetStore(["accent-rule", "body-frame"]));

  it("previews the copies' bounds translated by the drag offset, at drag start", () => {
    const objects = page().objects.filter((object) =>
      ["accent-rule", "body-frame"].includes(object.id),
    );
    const start = duplicateGhosts(objects, { x: 0, y: 0 });
    const moved = duplicateGhosts(objects, { x: 24, y: -8 });

    expect(moved).toEqual(start.map((box) => ({ ...box, x: box.x + 24, y: box.y - 8 })));
    // The originals are untouched: the ghost is view state, never a document edit.
    expect(objectIds()).toHaveLength(STARTING_OBJECTS);
    expect(historyState()).toEqual({ canUndo: false, canRedo: false });
  });
});
