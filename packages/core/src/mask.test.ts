import { describe, expect, it } from "vitest";

import { clampCornerRadiusPt, imageClipGeometry, imageFrameClip } from "./mask.js";

/**
 * The clip outline is the contract between the canvas and the PDF exporter, so these assertions
 * pin the numbers both renderers consume rather than either renderer's own arithmetic.
 */
describe("imageClipGeometry", () => {
  it("returns no clip for an unmasked image that fits inside its frame", () => {
    expect(
      imageFrameClip({ width: 100, height: 50 }, { width: 80, height: 40 }, "none", 0),
    ).toBeNull();
  });

  it("clips any overflowing image even when it is unmasked", () => {
    expect(
      imageFrameClip({ width: 100, height: 50 }, { width: 120, height: 60 }, "none", 0),
    ).toEqual({ kind: "rect", widthPt: 100, heightPt: 50, radiusPt: 0 });
    expect(
      imageFrameClip({ width: 100, height: 50 }, { width: 100, height: 50 }, "none", 0),
    ).toBeNull();
  });

  it("inscribes a circle mask as the ellipse filling the frame", () => {
    // A 100×50 frame is not square: the inscription is an ellipse with rx 50 and ry 25, so the
    // whole frame is covered and no corner of the image can show.
    expect(imageClipGeometry(100, 50, "circle", 0)).toEqual({
      kind: "ellipse",
      widthPt: 100,
      heightPt: 50,
      radiusPt: 0,
    });
    // A mask always clips, even when the image exactly fits the frame.
    expect(
      imageFrameClip({ width: 100, height: 50 }, { width: 100, height: 50 }, "circle", 0),
    ).toEqual({ kind: "ellipse", widthPt: 100, heightPt: 50, radiusPt: 0 });
  });

  it("clamps a rounded mask's radius to half the shorter side", () => {
    // 100×50 frame: half the shorter side is 25, so a 999 pt request is a pill, not crossing
    // quadrants. Both renderers paint this clamped number.
    expect(imageClipGeometry(100, 50, "rounded", 999)).toEqual({
      kind: "roundedRect",
      widthPt: 100,
      heightPt: 50,
      radiusPt: 25,
    });
    expect(imageClipGeometry(50, 100, "rounded", 30).radiusPt).toBe(25);
    expect(imageClipGeometry(100, 50, "rounded", 8).radiusPt).toBe(8);
  });

  it("clamps negative and non-finite radii to zero", () => {
    expect(clampCornerRadiusPt(-4, 100, 50)).toBe(0);
    expect(clampCornerRadiusPt(Number.NaN, 100, 50)).toBe(0);
    expect(clampCornerRadiusPt(Number.POSITIVE_INFINITY, 100, 50)).toBe(0);
  });

  it("keeps a rounded outline for a non-zero corner radius even without a mask", () => {
    // Existing `cornerRadiusPt` behaviour: a rounded image frame must clip round in both
    // renderers, not only in the PDF exporter.
    expect(imageClipGeometry(100, 50, "none", 10)).toEqual({
      kind: "roundedRect",
      widthPt: 100,
      heightPt: 50,
      radiusPt: 10,
    });
    expect(
      imageFrameClip({ width: 100, height: 50 }, { width: 100, height: 50 }, "none", 10),
    ).toEqual({ kind: "roundedRect", widthPt: 100, heightPt: 50, radiusPt: 10 });
  });

  it("does not round a square outline", () => {
    expect(imageClipGeometry(100, 50, "none", 0)).toEqual({
      kind: "rect",
      widthPt: 100,
      heightPt: 50,
      radiusPt: 0,
    });
  });
});
