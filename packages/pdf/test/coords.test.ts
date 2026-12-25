import { describe, expect, it } from "vitest";

import { toPdfY } from "../src/coords.js";

describe("toPdfY", () => {
  it("flips a top-left y coordinate into PDF user space", () => {
    expect(toPdfY(792, 0)).toBe(792);
    expect(toPdfY(792, 792)).toBe(0);
    expect(toPdfY(792, 72)).toBe(720);
  });

  it("round-trips with itself", () => {
    const pageHeight = 792;
    for (const y of [0, 0.25, 72, 396.5, 791.999, 792]) {
      expect(toPdfY(pageHeight, toPdfY(pageHeight, y))).toBeCloseTo(y, 12);
    }
  });

  it("works for a non-Letter page height", () => {
    expect(toPdfY(1000, 100)).toBe(900);
    expect(toPdfY(612, 612)).toBe(0);
  });

  it("rejects non-finite input rather than emitting NaN into a content stream", () => {
    expect(() => toPdfY(Number.NaN, 10)).toThrow(RangeError);
    expect(() => toPdfY(792, Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});
