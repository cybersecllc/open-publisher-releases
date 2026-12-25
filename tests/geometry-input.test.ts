/**
 * The Inspector's geometry inputs (issue #186): one conversion boundary between the document's
 * points and the display unit, and the validation that keeps a refused edit out of the undo history.
 */
import { describe, expect, it } from "vitest";

import {
  MIN_OBJECT_DIMENSION_PT,
  formatGeometryInput,
  formatRotationInput,
  geometryInputStep,
  isLengthField,
  parseGeometryInput,
} from "../apps/web/src/lib/geometryInput.js";

describe("geometry input conversion", () => {
  it("converts a typed length from every display unit to points (1 in = 72 pt)", () => {
    expect(parseGeometryInput("1", "x", "in")).toBe(72);
    expect(parseGeometryInput("1", "width", "pt")).toBe(1);
    expect(parseGeometryInput("25.4", "width", "mm")).toBeCloseTo(72, 9);
    expect(parseGeometryInput("2.54", "height", "cm")).toBeCloseTo(72, 9);
  });

  it("leaves rotation in degrees, whatever the display unit is", () => {
    expect(parseGeometryInput("45", "rotationDeg", "in")).toBe(45);
    expect(parseGeometryInput("  -12.5 ", "rotationDeg", "mm")).toBe(-12.5);
    expect(parseGeometryInput("720", "rotationDeg", "cm")).toBe(720);
  });

  it("formats canonical points back into the display unit for the field", () => {
    expect(formatGeometryInput(72, "in")).toBe("1");
    expect(formatGeometryInput(100, "in")).toBe("1.389");
    expect(formatGeometryInput(72, "mm")).toBe("25.4");
    expect(formatGeometryInput(0, "pt")).toBe("0");
    expect(formatRotationInput(0)).toBe("0");
    expect(formatRotationInput(45.004)).toBe("45");
  });

  it("treats X and Y as any finite length, negative included", () => {
    expect(parseGeometryInput("-1", "x", "in")).toBe(-72);
    expect(parseGeometryInput("0", "y", "in")).toBe(0);
  });

  it("refuses dimensions below the 1 pt invariant, and non-numbers", () => {
    expect(MIN_OBJECT_DIMENSION_PT).toBe(1);
    expect(parseGeometryInput("0.01", "width", "in")).toBeNull();
    expect(parseGeometryInput("0", "width", "in")).toBeNull();
    expect(parseGeometryInput("0", "height", "pt")).toBeNull();
    expect(parseGeometryInput("-2", "width", "in")).toBeNull();
    expect(parseGeometryInput("", "width", "in")).toBeNull();
    expect(parseGeometryInput("   ", "height", "in")).toBeNull();
    expect(parseGeometryInput("abc", "width", "in")).toBeNull();
    expect(parseGeometryInput("Infinity", "width", "pt")).toBeNull();
  });

  it("allows a line's single exact-zero axis, but not a fractional sub-point one", () => {
    expect(parseGeometryInput("0", "width", "in", { allowZeroDimension: true })).toBe(0);
    expect(parseGeometryInput("0", "width", "in", { allowZeroDimension: false })).toBeNull();
    // Exactly 0 pt only: anything else below 1 pt stays invalid even on a line.
    expect(parseGeometryInput("0.001", "width", "pt", { allowZeroDimension: true })).toBeNull();
    // A valid dimension is unaffected by the flag.
    expect(parseGeometryInput("1", "width", "in", { allowZeroDimension: true })).toBe(72);
  });

  it("offers a spinner step per unit and knows which fields are lengths", () => {
    expect(geometryInputStep("pt")).toBe(1);
    expect(geometryInputStep("in")).toBe(0.01);
    expect(geometryInputStep("mm")).toBe(0.1);
    expect(geometryInputStep("cm")).toBe(0.1);
    expect(isLengthField("width")).toBe(true);
    expect(isLengthField("rotationDeg")).toBe(false);
  });
});
