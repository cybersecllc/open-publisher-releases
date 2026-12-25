import type { Guide, PageSetup } from "@opub/core";
import { describe, expect, it } from "vitest";

import type { Box } from "../../apps/web/src/selection/geometry.js";
import {
  resizeCommandForFrame,
  resizeFrame,
  type ResizeStart,
} from "../../apps/web/src/selection/interactions.js";
import {
  snapDuringDrag,
  snapDuringResize,
  type SnapCandidates,
} from "../../apps/web/src/selection/snapping.js";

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

const pageCentreGuide: Guide = { id: "guide-centre", axis: "x", positionPt: 306 };
const rulerGuide: Guide = { id: "guide-ruler", axis: "x", positionPt: 200 };

describe("snapDuringDrag", () => {
  it("snaps a box centre to the page centre and reports the gap", () => {
    // Centre at 302, page centre at 306: the box translates 4 pt right, so its centre lands there.
    const result = snapDuringDrag(box(298, 600, 8, 50), candidates());

    expect(result.delta).toEqual({ x: 4, y: 0 });
    expect(result.box).toEqual(box(302, 600, 8, 50));
    expect(result.box.x + result.box.width / 2).toBe(306);
    // Equal-spacing badges (#272) may ride along here — the box lands 248 pt from each margin —
    // so this asserts the one line the snap itself produced.
    const lines = result.guides.filter((guide) => guide.kind !== "equal-spacing");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      axis: "x",
      positionPt: 306,
      kind: "page-centre",
      gapPt: 4,
    });
  });

  it("snaps an edge to a page ruler guide and keeps the guide id", () => {
    // Left edge at 203, document guide at 200: the box moves -3 and the line is a ruler guide.
    const result = snapDuringDrag(box(203, 100, 50, 50), candidates({ guides: [rulerGuide] }));

    expect(result.delta).toEqual({ x: -3, y: 0 });
    expect(result.box.x).toBe(200);
    expect(result.guides).toEqual([
      expect.objectContaining({
        axis: "x",
        positionPt: 200,
        kind: "ruler-guide",
        guideId: "guide-ruler",
        gapPt: 3,
      }),
    ]);
  });

  it("snaps an edge to a sibling object edge and measures that gap", () => {
    // Right edge at 208; the sibling's left edge is 212. The snap closes exactly 4 pt.
    const sibling = box(212, 100, 100, 50);
    const result = snapDuringDrag(box(158, 100, 50, 50), candidates({ siblings: [sibling] }));

    expect(result.delta.x).toBe(4);
    expect(result.box.x + result.box.width).toBe(212);
    const xGuides = result.guides.filter((guide) => guide.axis === "x");
    expect(xGuides).toHaveLength(1);
    expect(xGuides[0]).toMatchObject({
      positionPt: 212,
      kind: "sibling-edge",
      gapPt: 4,
    });
  });

  it("reports the distance badge anchor at the object's centre", () => {
    const result = snapDuringDrag(box(298, 600, 8, 50), candidates({ guides: [pageCentreGuide] }));
    const guide = result.guides[0];
    expect(guide?.badgeXPt).toBe(302);
    expect(guide?.badgeYPt).toBe(625);
    // The indicator spans the page so it reads as an alignment line, not a local stub.
    expect(guide?.startPt).toBe(0);
    expect(guide?.endPt).toBe(792);
  });

  it("suppresses snapping while Alt is held", () => {
    const raw = box(298, 600, 8, 50);
    const result = snapDuringDrag(raw, candidates(), true);

    expect(result.box).toEqual(raw);
    expect(result.delta).toEqual({ x: 0, y: 0 });
    expect(result.guides).toEqual([]);
  });

  it("leaves the box alone when nothing is within the threshold", () => {
    const raw = box(100, 100, 50, 50);
    const result = snapDuringDrag(raw, candidates());
    expect(result.box).toEqual(raw);
    expect(result.guides).toEqual([]);
  });

  it("honours the caller's threshold", () => {
    const raw = box(203, 100, 50, 50);
    expect(snapDuringDrag(raw, candidates({ guides: [rulerGuide], thresholdPt: 2 })).delta).toEqual(
      {
        x: 0,
        y: 0,
      },
    );
    expect(snapDuringDrag(raw, candidates({ guides: [rulerGuide], thresholdPt: 3 })).delta).toEqual(
      {
        x: -3,
        y: 0,
      },
    );
  });
});

describe("snapDuringResize", () => {
  it("snaps the dragged (east) edge to a ruler guide", () => {
    // Raw resize puts the right edge at 154; the vertical guide is at 158.
    const raw = box(100, 100, 54, 50);
    const guide: Guide = { id: "g", axis: "x", positionPt: 158 };
    const result = snapDuringResize(raw, "e", candidates({ guides: [guide] }));

    expect(result.delta).toEqual({ x: 4, y: 0 });
    expect(result.box).toEqual(box(100, 100, 58, 50));
    expect(result.box.x + result.box.width).toBe(158);
    expect(result.box.x).toBe(100); // the anchored edge did not move
    expect(result.guides).toEqual([
      expect.objectContaining({ axis: "x", positionPt: 158, kind: "ruler-guide" }),
    ]);
  });

  it("moves the west edge only, holding the opposite edge still", () => {
    // Right edge stays at 200 through the resize; the left edge is 2 pt from the guide at 98.
    const raw = box(100, 100, 100, 50);
    const guide: Guide = { id: "g", axis: "x", positionPt: 98 };
    const result = snapDuringResize(raw, "w", candidates({ guides: [guide] }));

    expect(result.delta).toEqual({ x: -2, y: 0 });
    expect(result.box).toEqual(box(98, 100, 102, 50));
    expect(result.box.x + result.box.width).toBe(200);
  });

  it("does not snap an edge the handle does not move", () => {
    // A vertical guide near the unchanged y edges must not affect an east-handle drag.
    const guide: Guide = { id: "g", axis: "y", positionPt: 150 };
    const result = snapDuringResize(box(100, 100, 50, 50), "e", candidates({ guides: [guide] }));
    expect(result.delta).toEqual({ x: 0, y: 0 });
    expect(result.guides).toEqual([]);
  });

  it("drops a snap that would shrink the frame below its minimum size", () => {
    // Guide at 103 would pull the right edge in to 3 pt wide; the text frame minimum is 1 pt but a
    // caller can ask for more — the snap is dropped, never clamped to a half-landed box.
    const guide: Guide = { id: "g", axis: "x", positionPt: 103 };
    const result = snapDuringResize(box(100, 100, 50, 50), "e", candidates({ guides: [guide] }), {
      minSize: 48,
    });
    expect(result.delta).toEqual({ x: 0, y: 0 });
    expect(result.box).toEqual(box(100, 100, 50, 50));
    expect(result.guides).toEqual([]);
  });

  it("suppresses snapping while Alt is held", () => {
    const raw = box(100, 100, 54, 50);
    const result = snapDuringResize(raw, "e", candidates({ guides: [rulerGuide] }), {
      altKey: true,
    });
    expect(result.box).toEqual(raw);
    expect(result.delta).toEqual({ x: 0, y: 0 });
    expect(result.guides).toEqual([]);
  });

  it("snaps a corner handle on both axes", () => {
    const guides: Guide[] = [
      { id: "gx", axis: "x", positionPt: 158 },
      { id: "gy", axis: "y", positionPt: 154 },
    ];
    const result = snapDuringResize(box(100, 100, 54, 49), "se", candidates({ guides }));
    expect(result.delta).toEqual({ x: 4, y: 5 });
    expect(result.box).toEqual(box(100, 100, 58, 54));
    expect(result.guides.map((guide) => guide.axis).sort()).toEqual(["x", "y"]);
  });
});

describe("snapDuringResize with the aspect ratio locked (Shift)", () => {
  /**
   * The gesture the Pasteboard builds for a Shift-drag of the `se` handle on a 100 × 50 rect at
   * (100, 100): the box starts with its corner at (200, 150), aspect 2.
   */
  function gesture(): ResizeStart {
    return {
      kind: "resize",
      pageId: "page-1",
      handle: "se",
      start: { x: 200, y: 150 },
      frame: box(100, 100, 100, 50),
      rotationDeg: 0,
      items: [{ id: "rect-a", box: box(100, 100, 100, 50), minSize: 1 }],
    };
  }

  /**
   * Runs the same pipeline the Pasteboard runs on a pointer move: raw box → snap → commit the
   * snapped frame itself through `resizeCommandForFrame`, and returns the geometry the document
   * gets. With the ratio locked there is no pointer that reproduces the snapped frame, so the
   * pointer + delta route (still correct when unlocked) would silently drift off the guide.
   */
  function commit(point: { x: number; y: number }, guides: Guide[]) {
    const start = gesture();
    const raw = resizeFrame(start, point, true);
    expect(raw).not.toBeNull();
    const snap = snapDuringResize(raw as Box, start.handle, candidates({ guides }), {
      aspectLock: true,
    });
    const command = resizeCommandForFrame(start, snap.box);
    const patch = command?.type === "SetObjectGeometry" ? command.objects[0] : undefined;
    return { snap, committed: patch };
  }

  it("only reports the guide axis the locked commit can actually reach", () => {
    // The raw Shift-drag puts the box at 154 × 77 (width change wins the ratio), right edge 254,
    // bottom 177. Both guides are 2 pt away, but with the ratio locked the width drag decides the
    // height, so only the x edge can land where a guide says it will.
    const guides: Guide[] = [
      { id: "gx", axis: "x", positionPt: 256 },
      { id: "gy", axis: "y", positionPt: 175 },
    ];
    const { snap, committed } = commit({ x: 254, y: 154 }, guides);

    expect(snap.delta).toEqual({ x: 2, y: 0 });
    expect(snap.guides.map((guide) => guide.axis)).toEqual(["x"]);
    expect(committed).toBeDefined();
    expect((committed?.x ?? 0) + (committed?.width ?? 0)).toBeCloseTo(256, 6);
    // 156 wide at aspect 2 is 78 tall: the bottom is 178, 3 pt past the y guide at 175.
    expect((committed?.y ?? 0) + (committed?.height ?? 0)).toBeCloseTo(178, 6);
  });

  it("never draws a guide the committed box does not land on", () => {
    // Same gesture one step further out; every reported guide must describe an edge the committed
    // box really has, for any candidate the caller hands over.
    const guides: Guide[] = [
      { id: "gx", axis: "x", positionPt: 259 },
      { id: "gy", axis: "y", positionPt: 173 },
    ];
    const { snap, committed } = commit({ x: 255, y: 155 }, guides);
    expect(committed).toBeDefined();
    for (const guide of snap.guides) {
      if (guide.axis === "x") {
        const left = committed?.x ?? 0;
        const right = left + (committed?.width ?? 0);
        expect(
          Math.min(Math.abs(guide.positionPt - left), Math.abs(guide.positionPt - right)),
        ).toBeLessThan(1e-6);
      } else {
        const top = committed?.y ?? 0;
        const bottom = top + (committed?.height ?? 0);
        expect(
          Math.min(Math.abs(guide.positionPt - top), Math.abs(guide.positionPt - bottom)),
        ).toBeLessThan(1e-6);
      }
    }
  });

  it("keeps the unconstrained both-axis snap when the ratio is not locked", () => {
    const guides: Guide[] = [
      { id: "gx", axis: "x", positionPt: 206 },
      { id: "gy", axis: "y", positionPt: 150 },
    ];
    const raw = box(100, 100, 104, 52);
    const result = snapDuringResize(raw, "se", candidates({ guides }));
    expect(result.delta).toEqual({ x: 2, y: -2 });
    expect(result.guides.map((guide) => guide.axis).sort()).toEqual(["x", "y"]);
  });
});
