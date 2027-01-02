/**
 * Keyboard resize and rotate on the selection handles (issue #720, audit item A8, "handles half").
 *
 * `handleKeyboard.ts` holds the rule — which arrow a focused handle owns, how far it moves and
 * which command it produces — as a pure function over the page model, so this file pins the rule
 * itself and the command it feeds through the real `DocumentStore`:
 *
 *   - a resize is the existing `resizeBox` maths: the opposite edge is anchored and only the
 *     handle's own axes move, so a perpendicular arrow yields no command;
 *   - `Shift` is the 10 pt step, matching the guide and object nudge precedent;
 *   - a rotate steps 1°/15° and wraps the way the pointer gesture wraps;
 *   - one key press is ONE command, so execute-then-undo is byte-identical and history grows by one;
 *   - a locked object, and a child of a locked group, is refused by the engine with `object-locked`
 *     exactly as a pointer resize is — the rule never filters the lock itself;
 *   - every handle carries a name that says what it does (A8 accessible names), and every drawn
 *     handle is described by `HANDLE_EDGE_NAMES`.
 *
 * No DOM key event is driven — the repo has no jsdom (same note as `a11y-canvas-keyboard.test.ts`);
 * `SelectionOverlay` calls the same functions this file imports, so the component cannot drift
 * from the rule pinned here.
 */
import {
  CommandError,
  DocumentStore,
  PageObjectSchema,
  parseDocument,
  type Document,
  type PageObject,
  type PageObjectInput,
} from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  HANDLE_EDGE_NAMES,
  HANDLE_RESIZE_STEP_LARGE_PT,
  HANDLE_RESIZE_STEP_PT,
  HANDLE_ROTATE_STEP_DEG,
  HANDLE_ROTATE_STEP_LARGE_DEG,
  handleAccessibleName,
  handleKeyboardCommand,
  handleKeyboardOwnsKey,
  handleKeyHint,
  nextRotationDeg,
} from "../../apps/web/src/selection/handleKeyboard.js";

const PAGE_ID = "page-handles";

// ---------------------------------------------------------------------------------------------
// Fixtures — objects parsed through `PageObjectSchema`, so these are real document objects.
// ---------------------------------------------------------------------------------------------

function object(input: Record<string, unknown>): PageObject {
  return PageObjectSchema.parse({ x: 0, y: 0, ...input });
}

/** A text frame at 100,50 sized 200×100 — a box whose four edges are all distinct numbers. */
function frame(extra: Record<string, unknown> = {}): PageObject {
  return object({
    id: "text-1",
    type: "text",
    storyId: "story-1",
    x: 100,
    y: 50,
    width: 200,
    height: 100,
    ...extra,
  });
}

function documentWith(objects: readonly PageObject[]): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "handle-doc",
    title: "Handle keyboard",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [{ id: PAGE_ID, objects: objects as unknown as readonly PageObjectInput[] }],
  });
}

function pageOf(document: Document) {
  const page = document.pages.find((candidate) => candidate.id === PAGE_ID);
  if (page === undefined) throw new Error("fixture page missing");
  return page;
}

function json(document: Document | null): string {
  return JSON.stringify(document);
}

/** The box of the only object, so a resize assertion reads as geometry and nothing else. */
function boxOf(document: Document): { x: number; y: number; width: number; height: number } {
  const [first] = pageOf(document).objects;
  if (first === undefined) throw new Error("fixture object missing");
  return { x: first.x, y: first.y, width: first.width, height: first.height };
}

// ---------------------------------------------------------------------------------------------

describe("handleKeyboardOwnsKey", () => {
  it("owns the four plain arrows and nothing else", () => {
    for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
      expect(handleKeyboardOwnsKey({ key }), key).toBe(true);
    }
    for (const key of ["a", "Enter", "Tab", "Delete", "Escape", " "]) {
      expect(handleKeyboardOwnsKey({ key }), key).toBe(false);
    }
  });

  it("yields Ctrl, Meta and Alt chords to the platform", () => {
    expect(handleKeyboardOwnsKey({ key: "ArrowRight", ctrlKey: true })).toBe(false);
    expect(handleKeyboardOwnsKey({ key: "ArrowRight", metaKey: true })).toBe(false);
    expect(handleKeyboardOwnsKey({ key: "ArrowRight", altKey: true })).toBe(false);
  });
});

describe("handleKeyboardCommand — resize", () => {
  const page = pageOf(documentWith([frame()]));

  it("steps the handle's own edges by 1 pt, and by 10 pt with Shift", () => {
    expect(HANDLE_RESIZE_STEP_PT).toBe(1);
    expect(HANDLE_RESIZE_STEP_LARGE_PT).toBe(10);

    // The bottom-right handle grows the box; x/y stay put because the top-left corner is the anchor.
    expect(handleKeyboardCommand(page, "text-1", "se", { key: "ArrowRight" })).toEqual({
      type: "SetObjectGeometry",
      pageId: PAGE_ID,
      objects: [{ id: "text-1", x: 100, y: 50, width: 201, height: 100 }],
    });
    expect(
      handleKeyboardCommand(page, "text-1", "se", { key: "ArrowRight", shiftKey: true }),
    ).toEqual({
      type: "SetObjectGeometry",
      pageId: PAGE_ID,
      objects: [{ id: "text-1", x: 100, y: 50, width: 210, height: 100 }],
    });
  });

  it("anchors the opposite edge: the top-left handle moves the origin and shrinks the box", () => {
    expect(handleKeyboardCommand(page, "text-1", "nw", { key: "ArrowRight" })).toEqual({
      type: "SetObjectGeometry",
      pageId: PAGE_ID,
      objects: [{ id: "text-1", x: 101, y: 50, width: 199, height: 100 }],
    });
  });

  it("yields no command for an arrow perpendicular to the handle's edges", () => {
    // The top edge moves y/height only, so a horizontal arrow changes nothing.
    expect(handleKeyboardCommand(page, "text-1", "n", { key: "ArrowLeft" })).toBeNull();
    // ...and the left edge moves x/width only, so a vertical arrow changes nothing.
    expect(handleKeyboardCommand(page, "text-1", "w", { key: "ArrowDown" })).toBeNull();
  });

  it("clamps a text frame to the schema's 1 pt minimum instead of collapsing it", () => {
    const tiny = pageOf(documentWith([frame({ width: 1.5, height: 100 })]));
    const command = handleKeyboardCommand(tiny, "text-1", "e", {
      key: "ArrowLeft",
      shiftKey: true,
    });
    expect(command).toMatchObject({ objects: [{ width: 1, height: 100 }] });
  });

  it("keeps a rotated box's anchor corner still by resizing in its local frame", () => {
    const rotated = pageOf(documentWith([frame({ rotationDeg: 90 })]));
    const command = handleKeyboardCommand(rotated, "text-1", "se", { key: "ArrowRight" });
    if (command === null || command.type !== "SetObjectGeometry") {
      throw new Error("expected a geometry command");
    }
    const [next] = command.objects;
    expect(next).toBeDefined();
    // At 90° the world-space +x press is the box's local -y, so the se handle moves the local
    // bottom edge up: height shrinks by the step while width is untouched.
    expect((next as { width: number }).width).toBeCloseTo(200, 6);
    expect((next as { height: number }).height).toBeCloseTo(99, 6);
  });

  it("yields nothing for an unknown object or a non-arrow key", () => {
    expect(handleKeyboardCommand(page, "missing", "se", { key: "ArrowRight" })).toBeNull();
    expect(handleKeyboardCommand(page, "text-1", "se", { key: "Enter" })).toBeNull();
    expect(
      handleKeyboardCommand(page, "text-1", "se", { key: "ArrowRight", ctrlKey: true }),
    ).toBeNull();
  });
});

describe("handleKeyboardCommand — rotate", () => {
  const page = pageOf(documentWith([frame()]));

  it("steps 1°, or 15° with Shift, through one geometry command", () => {
    expect(HANDLE_ROTATE_STEP_DEG).toBe(1);
    expect(HANDLE_ROTATE_STEP_LARGE_DEG).toBe(15);

    expect(handleKeyboardCommand(page, "text-1", "rotate", { key: "ArrowRight" })).toEqual({
      type: "SetObjectGeometry",
      pageId: PAGE_ID,
      objects: [{ id: "text-1", rotationDeg: 1 }],
    });
    expect(
      handleKeyboardCommand(page, "text-1", "rotate", { key: "ArrowLeft", shiftKey: true }),
    ).toEqual({
      type: "SetObjectGeometry",
      pageId: PAGE_ID,
      objects: [{ id: "text-1", rotationDeg: -15 }],
    });
  });

  it("wraps across the ±180° seam the way the pointer gesture wraps", () => {
    expect(nextRotationDeg(179, { key: "ArrowRight", shiftKey: true })).toBe(-166);
    expect(nextRotationDeg(-179, { key: "ArrowLeft", shiftKey: true })).toBe(166);
    // Up/Down are not a rotation step.
    expect(nextRotationDeg(0, { key: "ArrowUp" })).toBeNull();
  });
});

describe("one press, one command — through the real DocumentStore", () => {
  function storeWith(objects: readonly PageObject[]): DocumentStore {
    return new DocumentStore({ initialDocument: documentWith(objects) });
  }

  it("execute then undo restores byte-identical JSON and history grew by exactly one", () => {
    const store = storeWith([frame()]);
    const before = json(store.getDocument());
    const command = handleKeyboardCommand(pageOf(store.getDocument()), "text-1", "se", {
      key: "ArrowDown",
      shiftKey: true,
    });
    if (command === null) throw new Error("expected a resize command");

    store.execute(command);
    expect(store.historySize).toBe(1);
    expect(boxOf(store.getDocument())).toEqual({ x: 100, y: 50, width: 200, height: 110 });

    store.undo();
    expect(json(store.getDocument())).toBe(before);
    expect(store.canUndo).toBe(false);
  });

  it("engine refuses a locked object with object-locked and leaves no history entry", () => {
    const locked = frame({ locked: true });
    const store = storeWith([locked]);
    const before = json(store.getDocument());
    const command = handleKeyboardCommand(pageOf(store.getDocument()), "text-1", "se", {
      key: "ArrowRight",
    });
    if (command === null) throw new Error("expected a resize command");

    let error: unknown;
    try {
      store.execute(command);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CommandError);
    expect((error as CommandError).code).toBe("object-locked");
    expect(store.historySize).toBe(0);
    expect(json(store.getDocument())).toBe(before);
  });

  it("engine refuses a child of a locked group, because assertUnlocked walks the ancestors", () => {
    const child = object({
      id: "child-1",
      type: "text",
      storyId: "story-1",
      width: 80,
      height: 40,
    });
    const group = object({
      id: "group-1",
      type: "group",
      width: 80,
      height: 40,
      locked: true,
      children: [child],
    });
    const store = storeWith([group]);
    const command = handleKeyboardCommand(pageOf(store.getDocument()), "child-1", "se", {
      key: "ArrowRight",
    });
    if (command === null) throw new Error("expected a nested-child resize command");

    let error: unknown;
    try {
      store.execute(command);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CommandError);
    expect((error as CommandError).code).toBe("object-locked");
    expect(store.historySize).toBe(0);
  });
});

describe("handle names and hints", () => {
  it("names the action, the object and the edge or corner", () => {
    expect(handleAccessibleName("se", "Text Hello")).toBe(
      "Resize Text Hello from the bottom-right corner",
    );
    expect(handleAccessibleName("n", "Text Hello")).toBe("Resize Text Hello from the top edge");
    expect(handleAccessibleName("rotate", "Text Hello")).toBe("Rotate Text Hello");
  });

  it("describes all eight resize handles", () => {
    expect(Object.keys(HANDLE_EDGE_NAMES).sort()).toEqual(
      ["e", "n", "ne", "nw", "s", "se", "sw", "w"].sort(),
    );
  });

  it("states the steps the rule actually applies", () => {
    expect(handleKeyHint("se")).toContain(`${HANDLE_RESIZE_STEP_PT} pt`);
    expect(handleKeyHint("se")).toContain(`${HANDLE_RESIZE_STEP_LARGE_PT} pt`);
    expect(handleKeyHint("rotate")).toContain(`${HANDLE_ROTATE_STEP_DEG}°`);
    expect(handleKeyHint("rotate")).toContain(`${HANDLE_ROTATE_STEP_LARGE_DEG}°`);
  });
});
