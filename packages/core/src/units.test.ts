import { describe, expect, it } from "vitest";
import {
  DISPLAY_UNITS,
  PAGE_PRESETS,
  POINTS_PER_CM,
  POINTS_PER_INCH,
  POINTS_PER_MM,
  convert,
  fromPt,
  roundPt,
  toPt,
  type DisplayUnit,
} from "./units.js";

describe("unit conversions", () => {
  it("knows the canonical ratios", () => {
    expect(POINTS_PER_INCH).toBe(72);
    expect(POINTS_PER_MM).toBeCloseTo(2.834645669291339, 15);
    expect(POINTS_PER_CM).toBeCloseTo(28.346456692913385, 14);
  });

  it("converts known paper dimensions exactly", () => {
    expect(toPt(8.5, "in")).toBe(612);
    expect(toPt(11, "in")).toBe(792);
    expect(toPt(3.5, "in")).toBe(252);
    expect(toPt(210, "mm")).toBeCloseTo(595.2755905511812, 10);
    expect(toPt(29.7, "cm")).toBeCloseTo(841.8897637795277, 10);
    expect(PAGE_PRESETS["us-letter"]).toEqual({ widthPt: 612, heightPt: 792 });
  });

  it("round-trips every unit without drift", () => {
    const samples = [0, 0.5, 1, 3.5, 8.5, 11, 210, 297, 1234.5678];
    for (const unit of DISPLAY_UNITS) {
      for (const value of samples) {
        const back = fromPt(toPt(value, unit), unit);
        if (unit === "pt") {
          expect(back).toBe(value);
        } else {
          expect(back).toBeCloseTo(value, 9);
        }
      }
    }
  });

  it("converts between display units through points", () => {
    expect(convert(25.4, "mm", "in")).toBeCloseTo(1, 12);
    expect(convert(1, "in", "pt")).toBe(72);
    expect(convert(72, "pt", "cm")).toBeCloseTo(2.54, 12);
  });

  it("rounds for display without touching stored geometry", () => {
    expect(roundPt(123.45678)).toBe(123.457);
    expect(roundPt(123.45678, 1)).toBe(123.5);
    expect(roundPt(2.834645669291339)).toBe(2.835);
  });

  it("rejects non-finite values and unknown units", () => {
    expect(() => toPt(Number.NaN, "in")).toThrow(/finite/);
    expect(() => toPt(Number.POSITIVE_INFINITY, "mm")).toThrow(/finite/);
    expect(() => fromPt(Number.NaN, "pt")).toThrow(/finite/);
    expect(() => toPt(1, "furlong" as DisplayUnit)).toThrow(/Unknown unit/);
  });
});
