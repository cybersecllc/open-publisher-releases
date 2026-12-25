import { fromPt, type DisplayUnit, type Guide, type PageSetup } from "@opub/core";
import { describe, expect, it, beforeEach } from "vitest";

import {
  formatDimension,
  formatRotation,
  hudPillLayout,
  resizeHud,
  rotateHud,
} from "../../apps/web/src/selection/hud.js";
import { resizeFeedback, rotateFeedback } from "../../apps/web/src/selection/gestureFeedback.js";
import {
  resizeCommandForFrame,
  resizeFrame,
  resizeCommand,
  rotateCommand,
  rotateTarget,
  type ResizeStart,
  type RotateStart,
} from "../../apps/web/src/selection/interactions.js";
import type { Box, Point } from "../../apps/web/src/selection/geometry.js";
import type { SnapCandidates } from "../../apps/web/src/selection/snapping.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";

/**
 * The live transform HUD (#272): the `W × H` pill drawn during a resize and the angle pill drawn
 * during a rotate must read the geometry the gesture actually commits — including the smart-guide
 * snap and the Shift aspect lock — or the number on screen is a lie about the document.
 */

function page(overrides: Partial<PageSetup> = {}): PageSetup {
  return {
    widthPt: 612,
    heightPt: 792,
    facingPages: false,
    margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    bleedPt: 0,
    columns: { count: 1, gutterPt: 12 },
    ...overrides,
  };
}

function box(x: number, y: number, width: number, height: number): Box {
  return { x, y, width, height };
}

function candidates(overrides: Partial<SnapCandidates> = {}): SnapCandidates {
  return { pageSetup: page(), ...overrides };
}

/** A single-object resize gesture on a 100 × 50 pt box at the page origin. */
function resizeGesture(overrides: Partial<ResizeStart> = {}): ResizeStart {
  const frame = box(0, 0, 100, 50);
  return {
    kind: "resize",
    pageId: "page-1",
    handle: "se",
    start: { x: frame.x + frame.width, y: frame.y + frame.height },
    frame,
    rotationDeg: 0,
    items: [{ id: "object-1", box: frame, minSize: 1 }],
    ...overrides,
  };
}

const ROTATE_GESTURE: RotateStart = {
  kind: "rotate",
  pageId: "page-1",
  objectId: "object-1",
  centre: { x: 100, y: 100 },
  start: { x: 200, y: 100 },
  startRotationDeg: 0,
};

type ResizeFeedback = ReturnType<typeof resizeFeedback>;
type RotateFeedback = ReturnType<typeof rotateFeedback>;

/** The geometry the resize command actually commits for a single object. */
function committedBox(feedback: ResizeFeedback): Box {
  if (feedback === null) throw new Error("expected resize feedback");
  const command = feedback.command;
  if (command === null || command.type !== "SetObjectGeometry") {
    throw new Error("expected a SetObjectGeometry command");
  }
  const patch = command.objects[0];
  if (patch === undefined || patch.width === undefined || patch.height === undefined) {
    throw new Error("expected a full-size patch");
  }
  return { x: patch.x ?? 0, y: patch.y ?? 0, width: patch.width, height: patch.height };
}

function committedRotation(feedback: RotateFeedback): number {
  if (feedback === null) throw new Error("expected rotate feedback");
  const command = feedback.command;
  if (command === null || command.type !== "SetObjectGeometry") {
    throw new Error("expected a SetObjectGeometry command");
  }
  return command.objects[0]?.rotationDeg ?? 0;
}

/** The resize pill, or a failure — tests read it the way the overlay does. */
function sizeHud(feedback: ResizeFeedback) {
  if (feedback === null) throw new Error("expected resize feedback");
  if (feedback.hud.kind !== "resize") throw new Error("expected a resize HUD");
  return feedback.hud;
}

/** The angle pill, or a failure. */
function angleHud(feedback: RotateFeedback) {
  if (feedback === null) throw new Error("expected rotate feedback");
  if (feedback.hud.kind !== "rotate") throw new Error("expected a rotate HUD");
  return feedback.hud;
}

/** `"1.25 × 2 in"` → `[1.25, 2]`, so a test can read the pill the way a user does. */
function readLabel(label: string): number[] {
  // Drop the trailing unit token, then split the `W × H` pair.
  const parts = label.split(" ");
  const unit = parts.pop();
  if (unit === undefined) throw new Error(`unexpected label ${label}`);
  return parts
    .join(" ")
    .split("×")
    .map((part) => Number(part.trim()));
}

describe("formatDimension", () => {
  it("formats points in the document display unit", () => {
    expect(formatDimension(72, 144, "in")).toBe("1 × 2 in");
    expect(formatDimension(54, 36, "in")).toBe("0.75 × 0.5 in");
    expect(formatDimension(72, 72, "pt")).toBe("72 × 72 pt");
  });

  it("converts millimetres and centimetres at the display boundary", () => {
    // 72 pt = 1 in = 25.4 mm = 2.54 cm.
    expect(formatDimension(72, 72, "mm")).toBe("25.4 × 25.4 mm");
    expect(formatDimension(72, 72, "cm")).toBe("2.54 × 2.54 cm");
  });

  it("keeps sub-point precision instead of rounding a thin rule to zero", () => {
    expect(formatDimension(0.5, 0.5, "pt")).toBe("0.5 × 0.5 pt");
  });
});

describe("formatRotation", () => {
  it("formats degrees with the degree sign", () => {
    expect(formatRotation(45)).toBe("45°");
    expect(formatRotation(0)).toBe("0°");
  });

  it("never shows a bogus fractional tail", () => {
    expect(formatRotation(89.99999999)).toBe("90°");
    expect(formatRotation(-90)).toBe("270°");
  });
});

describe("hudPillLayout", () => {
  it("keeps a constant screen size at any zoom", () => {
    const anchor: Point = { x: 100, y: 100 };
    const one = hudPillLayout(anchor, "1 × 2 in", 1);
    const four = hudPillLayout(anchor, "1 × 2 in", 4);
    expect(one.fontSize).toBeGreaterThan(0);
    expect(four.fontSize).toBeCloseTo(one.fontSize / 4, 10);
    expect(four.width).toBeCloseTo(one.width / 4, 10);
  });

  it("sits below-right of the frame corner and grows with the label", () => {
    const anchor: Point = { x: 100, y: 100 };
    const short = hudPillLayout(anchor, "1 × 1 in", 1);
    const long = hudPillLayout(anchor, "100.5 × 100.5 in", 1);
    expect(short.x).toBeGreaterThan(anchor.x);
    expect(short.y).toBeGreaterThan(anchor.y);
    expect(long.width).toBeGreaterThan(short.width);
    // The text is centred inside the pill.
    expect(short.textX).toBeCloseTo(short.x + short.width / 2, 10);
    expect(short.textY).toBeCloseTo(short.y + short.height / 2, 10);
  });
});

describe("resize HUD snapping parity", () => {
  it("reads the snapped width/height the command commits", () => {
    // Drag the east edge to 305 pt; the vertical ruler guide at 306 pt is within the 6 pt threshold
    // (page centre is a *centre* guide, so an edge never snaps to it).
    const gesture = resizeGesture({
      handle: "e",
      items: [{ id: "object-1", box: box(0, 0, 100, 50), minSize: 1 }],
    });
    const feedback = resizeFeedback(
      gesture,
      { x: 305, y: 25 },
      {
        unit: "in",
        aspectLock: false,
        altKey: false,
        candidates: candidates({ guides: [{ id: "g1", axis: "x", positionPt: 306 } as Guide] }),
      },
    );

    const committed = committedBox(feedback);
    const hud = sizeHud(feedback);
    expect(committed.width).toBeCloseTo(306, 6);
    // Exactly the geometry that was committed — not the raw pointer frame (305).
    expect(hud.widthPt).toBe(committed.width);
    expect(hud.heightPt).toBe(committed.height);
    // And the pill the user reads agrees in display units.
    const [shownWidth, shownHeight] = readLabel(hud.label);
    expect(shownWidth).toBeCloseTo(fromPt(306, "in"), 1);
    expect(shownHeight).toBeCloseTo(fromPt(50, "in"), 1);
  });

  it("reads the raw frame under Alt, where snapping is suppressed", () => {
    const gesture = resizeGesture({
      items: [{ id: "object-1", box: box(0, 0, 100, 50), minSize: 1 }],
    });
    const feedback = resizeFeedback(
      gesture,
      { x: 305, y: 100 },
      {
        unit: "pt",
        aspectLock: false,
        altKey: true,
        candidates: candidates(),
      },
    );
    const committed = committedBox(feedback);
    const hud = sizeHud(feedback);
    expect(committed.width).toBeCloseTo(305, 6);
    expect(hud.widthPt).toBe(committed.width);
    expect(hud.label).toBe("305 × 100 pt");
  });

  it("reads the ratio-derived dimension when Shift locks the aspect and a snap wins", () => {
    const gesture = resizeGesture({
      items: [{ id: "object-1", box: box(0, 0, 100, 50), minSize: 1 }],
    });
    const feedback = resizeFeedback(
      gesture,
      { x: 305, y: 120 },
      {
        unit: "in",
        aspectLock: true,
        altKey: false,
        candidates: candidates(),
      },
    );
    const committed = committedBox(feedback);
    const hud = sizeHud(feedback);
    expect(hud.widthPt).toBe(committed.width);
    expect(hud.heightPt).toBe(committed.height);
    // The ratio of the frame the user started with (100 × 50) survives the resize.
    expect(hud.widthPt / hud.heightPt).toBeCloseTo(2, 6);
    expect(hud.label).toBe(formatDimension(committed.width, committed.height, "in"));
  });

  it("matches the unsnapped pointer frame when there is nothing to snap to", () => {
    const gesture = resizeGesture({
      items: [{ id: "object-1", box: box(200, 200, 100, 50), minSize: 1 }],
    });
    const feedback = resizeFeedback(
      gesture,
      { x: 260, y: 233 },
      {
        unit: "in",
        aspectLock: false,
        altKey: false,
        candidates: candidates({ siblings: [], guides: [] }),
      },
    );
    const committed = committedBox(feedback);
    const hud = sizeHud(feedback);
    expect(hud.widthPt).toBe(committed.width);
    expect(hud.heightPt).toBe(committed.height);
  });

  it("draws the guides it snapped to, so the pill and the lines agree", () => {
    const gesture = resizeGesture({
      handle: "e",
      items: [{ id: "object-1", box: box(0, 0, 100, 50), minSize: 1 }],
    });
    const feedback = resizeFeedback(
      gesture,
      { x: 305, y: 25 },
      {
        unit: "in",
        aspectLock: false,
        altKey: false,
        candidates: candidates({ guides: [{ id: "g1", axis: "x", positionPt: 306 } as Guide] }),
      },
    );
    const hud = sizeHud(feedback);
    if (feedback === null) throw new Error("expected resize feedback");
    expect(hud.widthPt).toBe(306);
    expect(feedback.guides.some((guide) => guide.positionPt === hud.widthPt)).toBe(true);
  });
});

describe("rotate HUD parity", () => {
  it("reads the angle the rotate command commits", () => {
    const feedback = rotateFeedback(ROTATE_GESTURE, { x: 100, y: 200 }, { snap: false });
    const hud = angleHud(feedback);
    expect(hud.rotationDeg).toBe(90);
    expect(hud.label).toBe("90°");
    expect(committedRotation(feedback)).toBe(hud.rotationDeg);
  });

  it("reads the 15° step Shift snapped to", () => {
    const offStep: Point = {
      x: 100 + 100 * Math.cos((47 * Math.PI) / 180),
      y: 100 + 100 * Math.sin((47 * Math.PI) / 180),
    };
    const feedback = rotateFeedback(ROTATE_GESTURE, offStep, { snap: true });
    const hud = angleHud(feedback);
    expect(hud.rotationDeg).toBe(45);
    expect(hud.label).toBe("45°");
    expect(committedRotation(feedback)).toBe(45);
  });

  it("keeps the HUD even when the rotation did not change the document", () => {
    const feedback = rotateFeedback(ROTATE_GESTURE, { x: 200, y: 100 }, { snap: false });
    // No command (the pointer never left the start ray) but the pill still reports the angle.
    expect(feedback.command).toBeNull();
    expect(angleHud(feedback).label).toBe("0°");
  });
});

describe("rotateCommand still agrees with rotateTarget", () => {
  it("builds its command from the same angle the HUD reads", () => {
    const pointer: Point = { x: 100, y: 150 };
    const target = rotateTarget(ROTATE_GESTURE, pointer, false);
    const command = rotateCommand(ROTATE_GESTURE, pointer, false);
    expect(command).not.toBeNull();
    if (command === null || command.type !== "SetObjectGeometry")
      throw new Error("expected geometry");
    expect(command.objects[0]?.rotationDeg).toBe(target);
    expect(rotateHud(target).label).toBe(formatRotation(target));
  });
});

describe("resizeCommandForFrame is the single resize path", () => {
  it("resizeCommand equals resizeCommandForFrame applied to resizeFrame", () => {
    const gesture = resizeGesture();
    const pointer: Point = { x: 180, y: 130 };
    for (const aspectLock of [false, true]) {
      const frame = resizeFrame(gesture, pointer, aspectLock);
      expect(frame).not.toBeNull();
      if (frame === null) throw new Error("expected a frame");
      expect(resizeCommandForFrame(gesture, frame)).toEqual(
        resizeCommand(gesture, pointer, aspectLock),
      );
    }
  });
});

describe("resizeHud / rotateHud", () => {
  it("builds the pill from a box in document units", () => {
    const hud = resizeHud(box(0, 0, 72, 36), "in" as DisplayUnit);
    expect(hud).toEqual({ kind: "resize", widthPt: 72, heightPt: 36, label: "1 × 0.5 in" });
  });

  it("builds the angle pill in degrees", () => {
    expect(rotateHud(30)).toEqual({ kind: "rotate", rotationDeg: 30, label: "30°" });
  });
});

describe("transform HUD is transient view state", () => {
  beforeEach(() => {
    useDocumentStore.getState().setTransformHud(null);
  });

  it("starts hidden and clears on release", () => {
    const store = useDocumentStore.getState();
    expect(store.transformHud).toBeNull();
    store.setTransformHud(resizeHud(box(0, 0, 72, 72), "in"));
    expect(useDocumentStore.getState().transformHud?.label).toBe("1 × 1 in");
    useDocumentStore.getState().setTransformHud(null);
    expect(useDocumentStore.getState().transformHud).toBeNull();
  });

  it("is cleared when a new document is adopted", () => {
    const store = useDocumentStore.getState();
    store.setTransformHud(rotateHud(10));
    store.setDocument(store.document);
    expect(useDocumentStore.getState().transformHud).toBeNull();
  });
});
