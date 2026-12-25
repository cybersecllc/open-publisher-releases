import { describe, expect, it } from "vitest";

import {
  formatDimension,
  formatRotation,
  formatSnapGap,
  hudPillLayout,
  sizeHudLabel,
} from "./hudMath.js";

/**
 * The pure canvas-readout math (#272): `W × H`, `Angle°` and snap-gap badges, converted from
 * canonical points to the document's display unit. Browser-free by design — the overlay is only a
 * renderer of these strings, so the numbers a user reads are asserted here, not through a DOM.
 */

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
    expect(formatRotation(360)).toBe("0°");
  });

  it("never shows a bogus fractional tail", () => {
    expect(formatRotation(89.99999999)).toBe("90°");
    expect(formatRotation(-90)).toBe("270°");
  });
});

describe("formatSnapGap", () => {
  it("reads the gap in the display unit", () => {
    expect(formatSnapGap(72, "in")).toBe("1 in");
    expect(formatSnapGap(36, "pt")).toBe("36 pt");
    expect(formatSnapGap(18, "mm")).toBe("6.35 mm");
  });

  it("rounds points to whole points and other units to two decimals", () => {
    expect(formatSnapGap(0.4, "pt")).toBe("0 pt");
    expect(formatSnapGap(0.6, "pt")).toBe("1 pt");
    expect(formatSnapGap(1, "in")).toBe("0.01 in");
  });
});

describe("sizeHudLabel", () => {
  it("builds the W × H label from a box in points", () => {
    expect(sizeHudLabel({ x: 0, y: 0, width: 72, height: 36 }, "in")).toBe("1 × 0.5 in");
  });
});

describe("hudPillLayout", () => {
  it("keeps a constant screen size at any zoom", () => {
    const anchor = { x: 100, y: 100 };
    const one = hudPillLayout(anchor, "1 × 2 in", 1);
    const four = hudPillLayout(anchor, "1 × 2 in", 4);
    expect(one.fontSize).toBeGreaterThan(0);
    expect(four.fontSize).toBeCloseTo(one.fontSize / 4, 10);
    expect(four.width).toBeCloseTo(one.width / 4, 10);
    expect(four.height).toBeCloseTo(one.height / 4, 10);
  });

  it("sits below-right of the frame corner and grows with the label", () => {
    const anchor = { x: 100, y: 100 };
    const short = hudPillLayout(anchor, "1 × 1 in", 1);
    const long = hudPillLayout(anchor, "100.5 × 100.5 in", 1);
    expect(short.x).toBeGreaterThan(anchor.x);
    expect(short.y).toBeGreaterThan(anchor.y);
    expect(long.width).toBeGreaterThan(short.width);
    // The text is centred inside the pill.
    expect(short.textX).toBeCloseTo(short.x + short.width / 2, 10);
    expect(short.textY).toBeCloseTo(short.y + short.height / 2, 10);
  });

  it("falls back to unit zoom rather than dividing by zero", () => {
    const atZero = hudPillLayout({ x: 0, y: 0 }, "1 × 1 in", 0);
    expect(Number.isFinite(atZero.fontSize)).toBe(true);
    expect(atZero.fontSize).toBeGreaterThan(0);
  });
});
