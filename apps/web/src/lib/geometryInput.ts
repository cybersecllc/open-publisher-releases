/**
 * Geometry input conversion and validation (issue #186).
 *
 * The Inspector's X / Y / Width / Height inputs speak the document's `displayUnit`; the document
 * stores points. This module is the one boundary between them: {@link formatGeometryInput} turns
 * canonical points into the string a field shows, {@link parseGeometryInput} turns typed text back
 * into points through `@opub/core`'s `toPt` — never storing a display unit anywhere.
 *
 * Validation mirrors the object invariants (`invariants.ts`, `bad-object-dimension`) so an invalid
 * edit is refused here, before a command is dispatched (a refused command never records history):
 *
 *   - X / Y are any finite length, negative included (objects may sit off the page).
 *   - Width / Height need a finite value >= 1 pt, except a line or arrow, whose single zero axis is
 *     exactly 0 pt while the other axis is >= 1 pt.
 *   - Rotation is degrees, never a length: it is neither converted nor bounded.
 */
import { fromPt, toPt, type DisplayUnit } from "@opub/core";

/** The smallest dimension a non-line object may have, in points (mirrors the invariant). */
export const MIN_OBJECT_DIMENSION_PT = 1;

/** The five geometry fields the Inspector edits, in command-patch spelling. */
export type GeometryField = "x" | "y" | "width" | "height" | "rotationDeg";

/** True for the fields measured in a length unit (all but rotation). */
export function isLengthField(field: GeometryField): boolean {
  return field !== "rotationDeg";
}

/** Formats canonical points for a length input, e.g. 100 pt → `"1.389"` inches. */
export function formatGeometryInput(points: number, unit: DisplayUnit): string {
  const value = fromPt(points, unit);
  return String(Number(value.toFixed(3)));
}

/** Formats a rotation in degrees for its input, e.g. 45.004 → `"45"`. */
export function formatRotationInput(degrees: number): string {
  return String(Number(degrees.toFixed(2)));
}

/** The spinner increment a length field offers, in its display unit. */
export function geometryInputStep(unit: DisplayUnit): number {
  switch (unit) {
    case "pt":
      return 1;
    case "in":
      return 0.01;
    case "mm":
    case "cm":
      return 0.1;
  }
}

export interface ParseGeometryOptions {
  /** A line or arrow may hold one axis at exactly 0 pt (the other axis stays >= 1 pt). */
  allowZeroDimension?: boolean;
}

/**
 * Parses typed text into the canonical value for `field`: points for a length, degrees for the
 * rotation. Returns `null` when the text is empty, not a finite number, or an invalid dimension —
 * the caller then leaves the document untouched.
 */
export function parseGeometryInput(
  text: string,
  field: GeometryField,
  unit: DisplayUnit,
  options: ParseGeometryOptions = {},
): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  if (field === "rotationDeg") return parsed;

  const points = toPt(parsed, unit);
  if (!Number.isFinite(points)) return null;
  if (field === "width" || field === "height") {
    if (points < MIN_OBJECT_DIMENSION_PT) {
      return options.allowZeroDimension === true && points === 0 ? 0 : null;
    }
  }
  return points;
}
