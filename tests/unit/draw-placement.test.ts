/**
 * Click-and-drag placement (issue #259).
 *
 * The drag maths is pure, so these tests pin the exact box and then feed that box through a real
 * `DocumentStore` to prove the gesture's `CreateObject` lands where the pointer drew and undoes in
 * one step. No DOM is involved.
 */
import { DocumentStore, parseDocument, type CreatableKind, type Document } from "@opub/core";
import { beforeEach, describe, expect, it } from "vitest";

import {
  clampPointToPage,
  DRAW_CLICK_THRESHOLD_PT,
  DRAW_MIN_SIZE_PT,
  handleDrawModeKey,
  isDrawableKind,
  isDragFromPoints,
  placementFromDraw,
} from "../../apps/web/src/selection/drawPlacement.js";
import type { Point } from "../../apps/web/src/selection/geometry.js";
import { createObjectCommand } from "../../apps/web/src/selection/objectActions.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;

/** `placementFromDraw` for a drag that must produce a box; fails the test if it cancels. */
function drawBox(kind: CreatableKind, start: Point, end: Point) {
  const box = placementFromDraw(kind, start, end, PAGE_WIDTH, PAGE_HEIGHT);
  if (box === null) throw new Error(`expected ${kind} to produce a box`);
  return box;
}

function blankDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc",
    title: "Draw fixture",
    pageSetup: {
      widthPt: PAGE_WIDTH,
      heightPt: PAGE_HEIGHT,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [{ id: "page-1", objects: [] }],
  });
}

describe("placementFromDraw", () => {
  it("uses the dragged corners as the box, in any direction", () => {
    expect(drawBox("rect", { x: 100, y: 100 }, { x: 300, y: 220 })).toEqual({
      x: 100,
      y: 100,
      width: 200,
      height: 120,
    });

    // Dragging up and left produces the same axis-aligned box.
    expect(drawBox("rect", { x: 300, y: 220 }, { x: 100, y: 100 })).toEqual({
      x: 100,
      y: 100,
      width: 200,
      height: 120,
    });
  });

  it("clamps the box to the page when the pointer leaves it", () => {
    const box = drawBox("ellipse", { x: -20, y: 40 }, { x: 800, y: 900 });
    expect(box).toEqual({ x: 0, y: 40, width: PAGE_WIDTH, height: PAGE_HEIGHT - 40 });
  });

  it("treats a tiny pointer jitter as a click and places the default box at the click", () => {
    const box = drawBox("text", { x: 50, y: 60 }, { x: 50 + DRAW_CLICK_THRESHOLD_PT - 1, y: 60 });
    expect(box).toEqual({ x: 50, y: 60, width: 180, height: 120 });
  });

  it("keeps a click's default box inside the page near the right and bottom edges", () => {
    const box = drawBox("rect", { x: 600, y: 780 }, { x: 600, y: 780 });
    expect(box).toEqual({ x: PAGE_WIDTH - 180, y: PAGE_HEIGHT - 120, width: 180, height: 120 });
  });

  it("keeps a line's zero height but never lets width collapse", () => {
    expect(drawBox("line", { x: 100, y: 100 }, { x: 260, y: 100 })).toEqual({
      x: 100,
      y: 100,
      width: 160,
      height: 0,
    });

    // A vertical line has no width to draw, but CreateObject requires at least 1 pt.
    expect(drawBox("arrow", { x: 100, y: 100 }, { x: 100, y: 260 })).toEqual({
      x: 100,
      y: 100,
      width: 1,
      height: 160,
    });
  });

  it("cancels a drag that collapses a required axis instead of creating a 1 pt sliver", () => {
    // Past the click threshold, so it is a drag — but zero/one-point wide is not a frame.
    expect(
      placementFromDraw("rect", { x: 100, y: 100 }, { x: 100, y: 180 }, PAGE_WIDTH, PAGE_HEIGHT),
    ).toBeNull();
    expect(
      placementFromDraw("text", { x: 100, y: 100 }, { x: 100.5, y: 260 }, PAGE_WIDTH, PAGE_HEIGHT),
    ).toBeNull();
    expect(
      placementFromDraw("ellipse", { x: 100, y: 100 }, { x: 260, y: 100 }, PAGE_WIDTH, PAGE_HEIGHT),
    ).toBeNull();
    expect(
      placementFromDraw("star", { x: 100, y: 100 }, { x: 181, y: 100.5 }, PAGE_WIDTH, PAGE_HEIGHT),
    ).toBeNull();
  });

  it("keeps a box that is exactly the 1 pt minimum on a collapsed axis", () => {
    // A 1 pt-wide but 160 pt-tall drag is a real drag and a real (if narrow) frame.
    expect(drawBox("rect", { x: 100, y: 100 }, { x: 100 + DRAW_MIN_SIZE_PT, y: 260 })).toEqual({
      x: 100,
      y: 100,
      width: DRAW_MIN_SIZE_PT,
      height: 160,
    });
    expect(drawBox("rect", { x: 100, y: 100 }, { x: 300, y: 100 + DRAW_MIN_SIZE_PT })).toEqual({
      x: 100,
      y: 100,
      width: 200,
      height: DRAW_MIN_SIZE_PT,
    });
  });

  it("keeps a zero-length pointer on a line as a click, not a cancelled drag", () => {
    expect(drawBox("line", { x: 100, y: 100 }, { x: 100, y: 100 })).toEqual({
      x: 100,
      y: 100,
      width: 180,
      height: 0,
    });
    expect(drawBox("arrow", { x: 100, y: 100 }, { x: 100.5, y: 100.5 })).toEqual({
      x: 100,
      y: 100,
      width: 180,
      height: 0,
    });
  });
});

describe("draw helpers", () => {
  it("clamps a point onto the page box", () => {
    expect(clampPointToPage({ x: -1, y: 900 }, PAGE_WIDTH, PAGE_HEIGHT)).toEqual({
      x: 0,
      y: PAGE_HEIGHT,
    });
    expect(clampPointToPage({ x: 200, y: 300 }, PAGE_WIDTH, PAGE_HEIGHT)).toEqual({
      x: 200,
      y: 300,
    });
  });

  it("separates a click from a drag on either axis", () => {
    expect(isDragFromPoints({ x: 10, y: 10 }, { x: 11, y: 11 })).toBe(false);
    expect(isDragFromPoints({ x: 10, y: 10 }, { x: 10 + DRAW_CLICK_THRESHOLD_PT, y: 10 })).toBe(
      true,
    );
  });

  it("arms only the kinds a user can draw; images and tables keep one-click insert", () => {
    for (const kind of ["text", "rect", "ellipse", "line", "arrow", "polygon", "star"] as const) {
      expect(isDrawableKind(kind)).toBe(true);
    }
    expect(isDrawableKind("image")).toBe(false);
    expect(isDrawableKind("table")).toBe(false);
  });
});

describe("the dragged box is one undoable CreateObject", () => {
  it("creates the object at the exact dragged bounds and undo restores the document", () => {
    const start = blankDocument();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    const box = drawBox("rect", { x: 100, y: 100 }, { x: 300, y: 220 });

    store.execute(
      createObjectCommand({
        pageId: "page-1",
        id: "rect_draw",
        kind: "rect",
        pageSetup: start.pageSetup,
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
      }),
    );

    const created = store.getDocument().pages[0]?.objects[0];
    expect(created).toMatchObject({ id: "rect_draw", x: 100, y: 100, width: 200, height: 120 });
    expect(store.canUndo).toBe(true);

    // One undo returns the exact pre-draw document, and only one history entry was made.
    expect(store.undo()).toEqual(start);
    expect(store.canUndo).toBe(false);
  });

  it("accepts a dragged horizontal line with its zero height", () => {
    const start = blankDocument();
    const store = new DocumentStore({ initialDocument: start, now: () => 0 });
    const box = drawBox("line", { x: 100, y: 100 }, { x: 260, y: 100 });

    store.execute(
      createObjectCommand({
        pageId: "page-1",
        id: "line_draw",
        kind: "line",
        pageSetup: start.pageSetup,
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
      }),
    );

    expect(store.getDocument().pages[0]?.objects[0]).toMatchObject({
      id: "line_draw",
      width: 160,
      height: 0,
    });
  });
});

/**
 * The gesture end-to-end through the one store the app uses: arming the tool is view state, the
 * drag becomes exactly one `CreateObject`, and undoing once removes it. These drive the same
 * `commitDraw` / `handleDrawModeKey` calls `Pasteboard` makes on pointer-up and on Escape, so a
 * regression in the canvas path fails here as well as in `tests/e2e/draw-mode.spec.ts`.
 */
describe("draw mode through the editor store (#259)", () => {
  beforeEach(() => {
    useDocumentStore.getState().setDocument(blankDocument());
  });

  it("creates one Rectangle at the dragged bounds and one undo removes it", () => {
    const armed = useDocumentStore.getState();
    const before = armed.document;
    armed.setDrawTool("rect");

    // Arming is pure view state: no command, no history entry, nothing to save.
    const ready = useDocumentStore.getState();
    expect(ready.drawTool).toBe("rect");
    expect(ready.document).toBe(before);
    expect(ready.canUndo).toBe(false);
    expect(ready.dirty).toBe(false);

    const id = useDocumentStore.getState().commitDraw({
      kind: "rect",
      pageId: "page-1",
      start: { x: 100, y: 100 },
      end: { x: 300, y: 220 },
      pageWidthPt: PAGE_WIDTH,
      pageHeightPt: PAGE_HEIGHT,
    });

    const drawn = useDocumentStore.getState();
    expect(id).not.toBeNull();
    expect(drawn.document.pages[0]?.objects).toHaveLength(1);
    expect(drawn.document.pages[0]?.objects[0]).toMatchObject({
      id,
      type: "shape",
      x: 100,
      y: 100,
      width: 200,
      height: 120,
    });
    // Exactly those bounds, not the clamped/default box.
    expect(drawn.document.pages[0]?.objects[0]).not.toMatchObject({ x: 0, y: 0 });
    // The new object is selected and the tool returns to Select mode.
    expect(drawn.selectedObjectIds).toEqual([id]);
    expect(drawn.drawTool).toBeNull();
    expect(drawn.canUndo).toBe(true);
    expect(drawn.dirty).toBe(true);

    // One undo — a single history entry — restores the exact pre-draw document.
    useDocumentStore.getState().undo();
    const undone = useDocumentStore.getState();
    expect(undone.document.pages[0]?.objects).toHaveLength(0);
    expect(undone.document).toEqual(before);
    expect(undone.canUndo).toBe(false);
  });

  it("Escape cancels draw mode and leaves the document untouched", () => {
    const before = useDocumentStore.getState().document;
    useDocumentStore.getState().setDrawTool("ellipse");
    expect(useDocumentStore.getState().drawTool).toBe("ellipse");

    const consumed = handleDrawModeKey("Escape", useDocumentStore.getState());

    const after = useDocumentStore.getState();
    expect(consumed).toBe(true);
    expect(after.drawTool).toBeNull();
    expect(after.document).toBe(before);
    expect(after.document.pages[0]?.objects).toHaveLength(0);
    expect(after.canUndo).toBe(false);
    expect(after.canRedo).toBe(false);
    expect(after.dirty).toBe(false);
  });

  it("leaves other keys and other modes to the canvas", () => {
    useDocumentStore.getState().setDrawTool("star");
    // Enter is not Escape: the tool stays armed.
    expect(handleDrawModeKey("Enter", useDocumentStore.getState())).toBe(false);
    expect(useDocumentStore.getState().drawTool).toBe("star");

    useDocumentStore.getState().setDrawTool(null);
    useDocumentStore.getState().setSelection(["some-object"]);
    // With no tool armed, Escape is not draw mode's: the canvas clears the selection itself.
    expect(handleDrawModeKey("Escape", useDocumentStore.getState())).toBe(false);
    expect(useDocumentStore.getState().selectedObjectIds).toEqual(["some-object"]);
  });

  it("places the kind's default box when the gesture was a click, not a drag", () => {
    useDocumentStore.getState().setDrawTool("text");
    const id = useDocumentStore.getState().commitDraw({
      kind: "text",
      pageId: "page-1",
      start: { x: 50, y: 60 },
      end: { x: 51, y: 61 },
      pageWidthPt: PAGE_WIDTH,
      pageHeightPt: PAGE_HEIGHT,
    });

    expect(id).not.toBeNull();
    expect(useDocumentStore.getState().document.pages[0]?.objects[0]).toMatchObject({
      id,
      x: 50,
      y: 60,
      width: 180,
      height: 120,
    });
    expect(useDocumentStore.getState().drawTool).toBeNull();
  });

  it("cancels a drag too thin to be a box: no object, no history, tool stays armed", () => {
    const before = useDocumentStore.getState().document;
    useDocumentStore.getState().setDrawTool("text");

    // A 0.5 pt wide, 160 pt tall drag is past the click threshold but cannot be a frame.
    const id = useDocumentStore.getState().commitDraw({
      kind: "text",
      pageId: "page-1",
      start: { x: 100, y: 100 },
      end: { x: 100.5, y: 260 },
      pageWidthPt: PAGE_WIDTH,
      pageHeightPt: PAGE_HEIGHT,
    });

    const after = useDocumentStore.getState();
    expect(id).toBeNull();
    expect(after.document).toBe(before);
    expect(after.document.pages[0]?.objects).toHaveLength(0);
    expect(after.canUndo).toBe(false);
    expect(after.canRedo).toBe(false);
    expect(after.dirty).toBe(false);
    expect(after.selectedObjectIds).toEqual([]);
    // Cancelled, not completed: the crosshair stays so the user can draw again.
    expect(after.drawTool).toBe("text");

    // Drawing properly with the still-armed tool then works, and is still one undo step.
    const drawnId = useDocumentStore.getState().commitDraw({
      kind: "text",
      pageId: "page-1",
      start: { x: 100, y: 100 },
      end: { x: 300, y: 220 },
      pageWidthPt: PAGE_WIDTH,
      pageHeightPt: PAGE_HEIGHT,
    });
    expect(drawnId).not.toBeNull();
    expect(useDocumentStore.getState().document.pages[0]?.objects[0]).toMatchObject({
      x: 100,
      y: 100,
      width: 200,
      height: 120,
    });
    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().document).toEqual(before);
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });
});
