/**
 * Pure math behind the canvas readouts (#272): the `W × H` pill drawn while an object is resized,
 * the angle pill drawn while it is rotated, and the distance badge a smart-guide snap carries.
 *
 * Points are canonical everywhere in the model, so the numbers are converted here — at the display
 * boundary — and never stored converted: 1 in = 72 pt (see `fromPt` in `@opub/core`). The values
 * come from the box the gesture is about to commit (`resize` takes the snapped frame, not the raw
 * pointer frame), which keeps the readout and the document from drifting apart; the parity is
 * asserted in `tests/unit/selection-hud.test.ts`.
 *
 * Pure by construction: no React, no store, no DOM — `hudMath.test.ts` runs beside this file with
 * plain numbers. The overlay only draws what these functions return.
 */

import { fromPt, type DisplayUnit } from "@opub/core";

import { normalizeDeg, type Box, type Point } from "./geometry.js";

/**
 * Decimals kept per unit. Points are the finest unit a document is authored in, so one decimal is
 * enough there; inches and metric units need two to stay useful at document scale. Both are far
 * below the 1 pt / 6 pt granularity of the gestures that produce them.
 */
function decimalsFor(unit: DisplayUnit): number {
  return unit === "pt" ? 1 : 2;
}

/** One dimension in the display unit, with trailing zeros trimmed (`1.50` → `1.5`, `2.00` → `2`). */
function dimensionValue(points: number, unit: DisplayUnit): string {
  const value = fromPt(points, unit);
  return String(Number(value.toFixed(decimalsFor(unit))));
}

/** `W × H` in the document's display unit, e.g. `1.5 × 2 in`. */
export function formatDimension(widthPt: number, heightPt: number, unit: DisplayUnit): string {
  return `${dimensionValue(widthPt, unit)} × ${dimensionValue(heightPt, unit)} ${unit}`;
}

/**
 * A gap the snapping layer closed — or the equal gap on each side of an evenly spaced object
 * (#272) — as the badge text, in the document's display unit.
 *
 * Points stay canonical: the conversion happens here, at the display boundary, so the badge reads
 * the same number the inspector would show for that offset.
 */
export function formatSnapGap(points: number, unit: DisplayUnit): string {
  const value = fromPt(points, unit);
  const rounded = unit === "pt" ? value.toFixed(0) : value.toFixed(2);
  return `${Number(rounded)} ${unit}`;
}

/**
 * An angle in degrees, e.g. `45°`. Normalised into `[0, 360)` first so a drag that wrapped past the
 * seam reads the same as the rotation the document stores, and rounded to one decimal so a
 * sub-degree pointer jitter cannot produce `89.99999999°`.
 */
export function formatRotation(deg: number): string {
  return `${Number(normalizeDeg(deg).toFixed(1))}°`;
}

/** Pill metrics in CSS px; the overlay divides them by `zoom` to keep a constant screen size. */
const FONT_PX = 11;
const PADDING_PX = 5;
const OFFSET_PX = 10;
/** Rough advance width of the UI font as a fraction of the font size — good enough to size a pill. */
const CHAR_WIDTH_RATIO = 0.62;

/** A pill's rectangle in page points, plus where its centred label sits. */
export interface HudPillLayout {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly fontSize: number;
  readonly radius: number;
  readonly textX: number;
  readonly textY: number;
}

/**
 * Places the pill just past `anchor` (the selection's bottom-right corner in page space), hanging
 * below-right of the frame the way Figma and Publisher do, at a constant on-screen size.
 */
export function hudPillLayout(anchor: Point, label: string, zoom: number): HudPillLayout {
  const scale = zoom > 0 ? zoom : 1;
  const fontSize = FONT_PX / scale;
  const padding = PADDING_PX / scale;
  const width = label.length * fontSize * CHAR_WIDTH_RATIO + padding * 2;
  const height = fontSize + padding * 2;
  const x = anchor.x + OFFSET_PX / scale;
  const y = anchor.y + OFFSET_PX / scale;
  return {
    x,
    y,
    width,
    height,
    fontSize,
    radius: 3 / scale,
    textX: x + width / 2,
    textY: y + height / 2,
  };
}

/** The resize pill for the box the gesture is about to commit. */
export function sizeHudLabel(box: Box, unit: DisplayUnit): string {
  return formatDimension(box.width, box.height, unit);
}
