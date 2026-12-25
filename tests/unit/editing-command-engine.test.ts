/**
 * One command engine, one history (PR #60 review, blocker 1).
 *
 * `apps/web/src/editing/editor.ts` used to build its own `DocumentStore` beside the zustand store's
 * `commandEngine`, so Ctrl/Cmd+Z undid the wrong history: a canvas move was invisible to the
 * editor's engine and a paste wrote the document with `setState`, leaving `canUndo`/`canRedo`
 * stale. These tests read the store the way the UI does — a command applied through
 * `executeCommand` (the canvas path) must be undoable through the editor's `undo`, and every
 * mutation route must leave the mirrored flags correct. No browser is involved.
 */
import type { Command } from "@opub/core";
import { beforeEach, describe, expect, it } from "vitest";

import {
  copySelection,
  deleteSelection,
  duplicateSelection,
  historyState,
  pasteFromClipboard,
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

function positionOf(id: string): { x: number; y: number } {
  const object = page().objects.find((candidate) => candidate.id === id);
  if (object === undefined) throw new Error(`no object ${id}`);
  return { x: object.x, y: object.y };
}

function sizeOf(id: string): { width: number; height: number } {
  const object = page().objects.find((candidate) => candidate.id === id);
  if (object === undefined) throw new Error(`no object ${id}`);
  return { width: object.width, height: object.height };
}

/** Applies a command the way a canvas gesture does: straight through the store's engine. */
function command(body: Command): void {
  useDocumentStore.getState().executeCommand(body);
}

describe("one command engine", () => {
  beforeEach(() => resetStore(["title-frame"]));

  it("undoes a canvas move through the editor and keeps canUndo/canRedo correct", () => {
    const start = positionOf("title-frame");
    command({
      type: "MoveObjects",
      pageId: page().id,
      objects: [{ id: "title-frame", x: start.x + 40, y: start.y + 30 }],
    });
    expect(positionOf("title-frame")).toEqual({ x: start.x + 40, y: start.y + 30 });
    // The editor reads the same engine the canvas wrote to — before the fix this reported false.
    expect(historyState()).toEqual({ canUndo: true, canRedo: false });

    expect(undo()).toBe(true);
    expect(positionOf("title-frame")).toEqual(start);
    expect(historyState()).toEqual({ canUndo: false, canRedo: true });

    expect(redo()).toBe(true);
    expect(positionOf("title-frame")).toEqual({ x: start.x + 40, y: start.y + 30 });
    expect(historyState()).toEqual({ canUndo: true, canRedo: false });
  });

  it("undoes a canvas resize in one step", () => {
    const start = sizeOf("title-frame");
    command({
      type: "SetObjectGeometry",
      pageId: page().id,
      objects: [{ id: "title-frame", width: start.width / 2, height: start.height / 2 }],
    });
    expect(sizeOf("title-frame")).toEqual({ width: start.width / 2, height: start.height / 2 });

    expect(undo()).toBe(true);
    expect(sizeOf("title-frame")).toEqual(start);
  });

  it("undoes a paste, restoring the document and the flags the toolbar reads", async () => {
    expect(await copySelection()).toBe(true);
    expect(await pasteFromClipboard()).toBe(true);
    expect(objectIds()).toHaveLength(STARTING_OBJECTS + 1);
    expect(historyState()).toEqual({ canUndo: true, canRedo: false });

    expect(undo()).toBe(true);
    expect(objectIds()).toEqual(["accent-rule", "title-frame", "body-frame"]);
    expect(historyState()).toEqual({ canUndo: false, canRedo: true });
  });

  it("undoes a duplicate", () => {
    expect(duplicateSelection()).toBe(true);
    expect(objectIds()).toHaveLength(STARTING_OBJECTS + 1);

    expect(undo()).toBe(true);
    expect(objectIds()).toHaveLength(STARTING_OBJECTS);
  });

  it("undoes a delete and mirrors the flags both ways", () => {
    expect(deleteSelection()).toBe(true);
    expect(objectIds()).toEqual(["accent-rule", "body-frame"]);
    expect(historyState()).toEqual({ canUndo: true, canRedo: false });

    expect(undo()).toBe(true);
    expect(objectIds()).toEqual(["accent-rule", "title-frame", "body-frame"]);
    expect(historyState()).toEqual({ canUndo: false, canRedo: true });

    expect(redo()).toBe(true);
    expect(objectIds()).toEqual(["accent-rule", "body-frame"]);
    expect(historyState()).toEqual({ canUndo: true, canRedo: false });
  });

  it("continues the same history after a paste, so one more undo reaches the move", async () => {
    const start = positionOf("title-frame");
    command({
      type: "MoveObjects",
      pageId: page().id,
      objects: [{ id: "title-frame", x: start.x + 10, y: start.y }],
    });

    expect(await copySelection()).toBe(true);
    expect(await pasteFromClipboard()).toBe(true);
    expect(objectIds()).toHaveLength(STARTING_OBJECTS + 1);

    // First Ctrl/Cmd+Z undoes the paste, the second the move — one history, in order.
    expect(undo()).toBe(true);
    expect(objectIds()).toHaveLength(STARTING_OBJECTS);
    expect(positionOf("title-frame")).toEqual({ x: start.x + 10, y: start.y });

    expect(undo()).toBe(true);
    expect(positionOf("title-frame")).toEqual(start);
    expect(historyState()).toEqual({ canUndo: false, canRedo: true });
  });
});
