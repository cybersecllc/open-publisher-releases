import { fromPt, type DisplayUnit } from "@opub/core";

/**
 * Formats a point value in the document's display unit. Geometry stays in points in the model; the
 * conversion happens only here, at the display boundary.
 */
export function formatLength(points: number, unit: DisplayUnit): string {
  const value = fromPt(points, unit);
  const rounded = Math.abs(value) >= 10 ? value.toFixed(2) : value.toFixed(3);
  return `${Number(rounded)} ${unit}`;
}
