import { parseDocument, type Page } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  boxCentre,
  boxesIntersect,
  handlePoint,
  nudgeDelta,
  nudgeStep,
  pointInRotatedBox,
  rectFromPoints,
  resizeBox,
  rotateFromPointer,
  rotatePoint,
  rotatedBounds,
  unionBoxes,
} from "../../apps/web/src/selection/geometry.js";
import {
  moveCommand,
  nudgeCommand,
  resizeCommand,
  resizeStart,
  rotateCommand,
  rotateStart,
} from "../../apps/web/src/selection/interactions.js";
import { objectAtPoint, objectsInRect } from "../../apps/web/src/selection/objects.js";

function box(x: number, y: number, width: number, height: number) {
  return { x, y, width, height };
}

function pageFixture(): Page {
  const doc = parseDocument({
    schemaVersion: 1,
    id: "doc",
    title: "Selection fixture",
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
          { id: "rect-a", type: "shape", shapeKind: "rect", x: 10, y: 10, width: 100, height: 50 },
          { id: "rect-b", type: "shape", shapeKind: "rect", x: 200, y: 10, width: 100, height: 50 },
          {
            id: "rect-rot",
            type: "shape",
            shapeKind: "rect",
            x: 300,
            y: 300,
            width: 100,
            height: 50,
            rotationDeg: 90,
          },
        ],
      },
    ],
  });
  return doc.pages[0]!;
}

describe("resizeBox (8 handles)", () => {
  const start = box(10, 20, 100, 50);

  it("se drags the bottom-right corner and keeps the top-left anchored", () => {
    expect(resizeBox(start, "se", { x: 10, y: 5 })).toEqual(box(10, 20, 110, 55));
  });

  it("nw drags the top-left corner and keeps the bottom-right anchored", () => {
    const next = resizeBox(start, "nw", { x: -10, y: -5 });
    expect(next).toEqual(box(0, 15, 110, 55));
    expect(next.x + next.width).toBe(110);
    expect(next.y + next.height).toBe(70);
  });

  it("edge handles move one axis only", () => {
    expect(resizeBox(start, "e", { x: 30, y: 999 })).toEqual(box(10, 20, 130, 50));
    expect(resizeBox(start, "n", { x: 999, y: -20 })).toEqual(box(10, 0, 100, 70));
  });

  it("clamps at the minimum size instead of flipping past the anchor", () => {
    expect(resizeBox(start, "se", { x: -500, y: -500 }, { minSize: 1 })).toEqual(box(10, 20, 1, 1));
  });

  it("locks the aspect ratio on a corner drag (Shift)", () => {
    const square = box(0, 0, 100, 100);
    expect(resizeBox(square, "se", { x: 50, y: 0 }, { aspectLock: true })).toEqual(
      box(0, 0, 150, 150),
    );
    // The dominant relative change wins: the height moved further here.
    expect(resizeBox(square, "se", { x: 0, y: 50 }, { aspectLock: true })).toEqual(
      box(0, 0, 150, 150),
    );
  });

  it("locks the aspect ratio on an edge drag, leaving the other edge anchored", () => {
    const next = resizeBox(box(10, 20, 200, 100), "e", { x: 100, y: 0 }, { aspectLock: true });
    expect(next.width / next.height).toBeCloseTo(2, 10);
    expect(next.y).toBe(20);
    expect(next.x).toBe(10);
  });

  it("keeps the anchor corner fixed in world space for a rotated box", () => {
    const rotated = box(100, 100, 200, 100);
    const rotationDeg = 90;
    // Anchor of the "se" handle is the local top-left corner; it must not move.
    const anchorBefore = rotatePoint(handlePoint(rotated, "nw"), boxCentre(rotated), rotationDeg);
    const next = resizeBox(rotated, "se", { x: 0, y: 40 }, { rotationDeg });
    const anchorAfter = rotatePoint(handlePoint(next, "nw"), boxCentre(next), rotationDeg);
    expect(anchorAfter.x).toBeCloseTo(anchorBefore.x, 10);
    expect(anchorAfter.y).toBeCloseTo(anchorBefore.y, 10);
    // The drag is along the rotated local +y axis, so the local height grew by 40.
    expect(next.height - rotated.height).toBeCloseTo(40, 10);
    expect(next.width).toBeCloseTo(200, 10);
  });
});

describe("rotation about the centre", () => {
  it("reports the pointer sweep as degrees", () => {
    const centre = { x: 0, y: 0 };
    expect(rotateFromPointer(centre, { x: 100, y: 0 }, { x: 0, y: 100 }, 0)).toBeCloseTo(90, 10);
    expect(rotateFromPointer(centre, { x: 100, y: 0 }, { x: -100, y: 0 }, 0)).toBeCloseTo(180, 10);
  });

  it("wraps across the ±180° seam without a full turn", () => {
    const centre = { x: 0, y: 0 };
    // Start is at atan2(0.05, -1) = 177.1376°, end at atan2(-0.05, -1) = -177.1376°, so the
    // clockwise sweep is 2 * atan(0.05) = 5.7248° and the result is 170 + 5.7248 (not 170 - 354.3).
    const next = rotateFromPointer(centre, { x: -1, y: 0.05 }, { x: -1, y: -0.05 }, 170);
    expect(next).toBeCloseTo(175.72, 1);
  });

  it("snaps to 15° steps when Shift is held", () => {
    const centre = { x: 0, y: 0 };
    const next = rotateFromPointer(centre, { x: 100, y: 0 }, { x: 100, y: 90 }, 0, {
      snapDeg: 15,
    });
    expect(next).toBe(45);
  });

  it("rotatedBounds swaps the axes of a 90°-rotated box", () => {
    const bounds = rotatedBounds(box(0, 0, 100, 50), 90);
    expect(bounds.width).toBeCloseTo(50, 10);
    expect(bounds.height).toBeCloseTo(100, 10);
    expect(bounds.x).toBeCloseTo(25, 10);
    expect(bounds.y).toBeCloseTo(-25, 10);
  });
});

describe("nudge", () => {
  it("is 1 pt, or 10 pt with Shift", () => {
    expect(nudgeStep(false)).toBe(1);
    expect(nudgeStep(true)).toBe(10);
  });

  it("maps arrow keys to deltas and ignores everything else", () => {
    expect(nudgeDelta("ArrowLeft", false)).toEqual({ x: -1, y: 0 });
    expect(nudgeDelta("ArrowDown", true)).toEqual({ x: 0, y: 10 });
    expect(nudgeDelta("a", false)).toBeNull();
  });
});

describe("marquee", () => {
  it("normalises two corners into a box", () => {
    expect(rectFromPoints({ x: 30, y: 40 }, { x: 10, y: 20 })).toEqual(box(10, 20, 20, 20));
  });

  it("intersects inclusively and unions boxes", () => {
    expect(boxesIntersect(box(0, 0, 10, 10), box(10, 10, 10, 10))).toBe(true);
    expect(boxesIntersect(box(0, 0, 10, 10), box(11, 11, 2, 2))).toBe(false);
    expect(unionBoxes([box(0, 0, 10, 10), box(20, 20, 5, 5)])).toEqual(box(0, 0, 25, 25));
    expect(unionBoxes([])).toBeNull();
  });
});

describe("hit testing and marquee selection", () => {
  const page = pageFixture();

  it("finds the object under a point, topmost first", () => {
    expect(objectAtPoint(page.objects, { x: 50, y: 30 })?.id).toBe("rect-a");
    expect(objectAtPoint(page.objects, { x: 500, y: 500 })).toBeNull();
  });

  it("respects rotation when hit testing", () => {
    // rect-rot occupies 300..400 x 300..350 before rotation; rotated 90° about its centre it
    // covers a 50 x 100 area centred at (350, 325), i.e. x 325..375 and y 275..375.
    expect(pointInRotatedBox(box(300, 300, 100, 50), 90, { x: 350, y: 370 })).toBe(true);
    expect(pointInRotatedBox(box(300, 300, 100, 50), 90, { x: 390, y: 310 })).toBe(false);
  });

  it("selects every object the marquee touches", () => {
    expect(objectsInRect(page, box(0, 0, 150, 70)).sort()).toEqual(["rect-a"]);
    expect(objectsInRect(page, box(0, 0, 350, 70)).sort()).toEqual(["rect-a", "rect-b"]);
  });
});

describe("gesture commands", () => {
  const page = pageFixture();

  it("move produces one MoveObjects command for every selected object", () => {
    const gesture = {
      kind: "move" as const,
      pageId: page.id,
      start: { x: 0, y: 0 },
      frame: box(10, 10, 290, 50),
      items: [
        { id: "rect-a", x: 10, y: 10 },
        { id: "rect-b", x: 200, y: 10 },
      ],
    };
    expect(moveCommand(gesture, { x: 5, y: -5 })).toEqual({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [
        { id: "rect-a", x: 15, y: 5 },
        { id: "rect-b", x: 205, y: 5 },
      ],
    });
    expect(moveCommand(gesture, { x: 0, y: 0 })).toBeNull();
  });

  it("nudge is a MoveObjects command for the selection", () => {
    expect(nudgeCommand(page, ["rect-a"], { x: 0, y: -10 })).toEqual({
      type: "MoveObjects",
      pageId: "page-1",
      objects: [{ id: "rect-a", x: 10, y: 0 }],
    });
    expect(nudgeCommand(page, [], { x: 1, y: 0 })).toBeNull();
  });

  it("a single-object resize is one atomic SetObjectGeometry command", () => {
    const start = resizeStart(page, ["rect-a"], "se", { x: 110, y: 60 });
    expect(start).not.toBeNull();
    const command = resizeCommand(start!, { x: 130, y: 70 }, false);
    expect(command).toEqual({
      type: "SetObjectGeometry",
      pageId: "page-1",
      objects: [{ id: "rect-a", x: 10, y: 10, width: 120, height: 60 }],
    });
  });

  it("a multi-object resize scales every member inside the union frame in one command", () => {
    const start = resizeStart(page, ["rect-a", "rect-b"], "e", { x: 300, y: 35 });
    expect(start).not.toBeNull();
    // Union is 10..300 wide; dragging the east handle by +100 doubles... it grows to 390 wide.
    const command = resizeCommand(start!, { x: 400, y: 35 }, false);
    expect(command?.type).toBe("SetObjectGeometry");
    if (command?.type !== "SetObjectGeometry") return;
    expect(command.objects).toHaveLength(2);
    // Same scale for both members, anchored at the union's left edge.
    const scale = command.objects[0]!.width! / 100;
    expect(command.objects[1]!.width! / 100).toBeCloseTo(scale, 10);
    expect(command.objects[0]!.x).toBeCloseTo(10, 10);
  });

  it("rotation yields SetObjectGeometry with rotationDeg about the object centre", () => {
    const start = rotateStart(page, ["rect-a"], { x: 110, y: 35 });
    expect(start).not.toBeNull();
    // Centre is (60, 35): the grab point (110, 35) is due east (0°) and the pointer (60, 0) due
    // north (-90°), i.e. a 90° counter-clockwise sweep. `rotationDeg` is clockwise-positive (the
    // same convention SVG rotate() uses in SelectionOverlay), so the command is 270°.
    const command = rotateCommand(start!, { x: 60, y: 0 }, true);
    expect(command?.type).toBe("SetObjectGeometry");
    if (command?.type !== "SetObjectGeometry") return;
    expect(command.objects[0]).toEqual({ id: "rect-a", rotationDeg: 270 });
  });

  it("only a single selection gets a rotate gesture", () => {
    expect(rotateStart(page, ["rect-a", "rect-b"], { x: 0, y: 0 })).toBeNull();
  });
});
