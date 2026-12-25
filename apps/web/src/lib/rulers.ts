import { POINTS_PER_CM, POINTS_PER_INCH, POINTS_PER_MM, toPt, type DisplayUnit } from "@opub/core";

/**
 * Ruler tick math — pure, so the numbers can be tested without a browser.
 *
 * Ticks are generated in the document's *display unit* and placed on screen in CSS pixels with the
 * canonical `1 in = 72 pt` conversion applied once, at this UI boundary. A ruler therefore agrees
 * with the page at every zoom level: the distance between two labelled ticks is always
 * `value_step × points_per_unit × zoom`.
 *
 * The step is chosen from a fixed ladder so labels never collide: the smallest step whose on-screen
 * length clears `MIN_LABEL_PX` for labels and the smallest subdivision that clears `MIN_MINOR_PX`
 * for the small ticks between them. That keeps a 100% inch ruler at 1 in labels, a 100% millimetre
 * ruler at 20 mm labels, and a 10% zoomed-out ruler from trying to draw thousands of ticks.
 */

/** Smallest on-screen gap (CSS px) between two labelled ticks. */
export const MIN_LABEL_PX = 56;

/** Smallest on-screen gap (CSS px) between two ticks of any kind. */
export const MIN_MINOR_PX = 5;

/** Hard cap so a pathological zoom/viewport cannot lock the main thread. */
const MAX_TICKS = 4000;

interface UnitScale {
  /** Base labelled interval in display units, before the "don't collide" multipliers. */
  labelStep: number;
  /** Allowed numbers of sub-ticks between two labelled ticks, coarsest first. */
  subdivisions: readonly number[];
}

const UNIT_SCALES: Readonly<Record<DisplayUnit, UnitScale>> = {
  in: { labelStep: 1, subdivisions: [1, 2, 4, 8, 16] },
  mm: { labelStep: 10, subdivisions: [1, 2, 5, 10, 20, 50] },
  cm: { labelStep: 1, subdivisions: [1, 2, 5, 10, 20] },
  pt: { labelStep: 36, subdivisions: [1, 2, 3, 6, 12, 36] },
};

const MULTIPLIERS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000] as const;

function pointsPerUnit(unit: DisplayUnit): number {
  switch (unit) {
    case "in":
      return POINTS_PER_INCH;
    case "mm":
      return POINTS_PER_MM;
    case "cm":
      return POINTS_PER_CM;
    case "pt":
      return 1;
  }
}

/** The labelled interval, in display units, for a ruler drawn at `zoom`. */
export function labelStepFor(unit: DisplayUnit, zoom: number): number {
  const ptPerUnit = pointsPerUnit(unit);
  const base = UNIT_SCALES[unit].labelStep;
  for (const multiplier of MULTIPLIERS) {
    if (base * multiplier * ptPerUnit * zoom >= MIN_LABEL_PX) return base * multiplier;
  }
  return base * MULTIPLIERS[MULTIPLIERS.length - 1]!;
}

/**
 * The sub-tick interval, in display units. Takes the tightest subdivision of the labelled interval
 * that still clears `MIN_MINOR_PX` on screen, so a millimetre ruler is ruled in whole millimetres
 * and an inch ruler in sixteenths — not in arbitrary fractions of whatever label step fits.
 */
export function minorStepFor(unit: DisplayUnit, zoom: number): number {
  const labelStep = labelStepFor(unit, zoom);
  const ptPerUnit = pointsPerUnit(unit);
  let best = labelStep;
  for (const divisions of UNIT_SCALES[unit].subdivisions) {
    const candidate = labelStep / divisions;
    if (candidate * ptPerUnit * zoom < MIN_MINOR_PX) break;
    best = candidate;
  }
  return best;
}

export interface RulerTick {
  /** Position in the document's display unit. */
  value: number;
  /** Whether this tick carries a printed number. */
  major: boolean;
  /** Offset in CSS px from the ruler's own origin (its left or top edge). */
  offsetPx: number;
  /** Printed number, present only on labelled ticks. */
  label?: string;
}

export interface RulerTicksOptions {
  unit: DisplayUnit;
  /** Editor zoom, where 1 = 100% (1 pt = 1 CSS px). */
  zoom: number;
  /** Screen offset of document value 0, in CSS px from the ruler's origin. */
  originPx: number;
  /** Visible extent of the ruler, in CSS px. */
  lengthPx: number;
}

/** Formats a tick value without trailing zeros: 1 → "1", 0.5 → "0.5". */
export function formatTickValue(value: number, step: number): string {
  const decimals = step >= 1 ? 0 : Math.min(4, Math.ceil(-Math.log10(step)));
  const rounded = Number(value.toFixed(decimals));
  return String(rounded);
}

/** Generates the ticks visible on a ruler of `lengthPx` at `zoom`, in `unit`. */
export function generateTicks(options: RulerTicksOptions): RulerTick[] {
  const { unit, zoom, originPx, lengthPx } = options;
  if (!Number.isFinite(zoom) || zoom <= 0 || lengthPx <= 0) return [];

  const ptPerUnit = pointsPerUnit(unit);
  const labelStep = labelStepFor(unit, zoom);
  const minorStep = minorStepFor(unit, zoom);
  const pxPerUnit = ptPerUnit * zoom;
  const stepPx = minorStep * pxPerUnit;
  if (stepPx <= 0) return [];

  const first = Math.floor(-originPx / stepPx);
  const last = Math.ceil((lengthPx - originPx) / stepPx);
  const count = last - first + 1;
  if (count > MAX_TICKS) return [];

  const labelsEvery = Math.max(1, Math.round(labelStep / minorStep));
  const ticks: RulerTick[] = [];
  for (let index = first; index <= last; index += 1) {
    const value = index * minorStep;
    // Guard against float drift making a labelled tick fall a hair below its index.
    const roundedValue = Number(value.toFixed(6));
    const major = labelsEvery > 0 && index % labelsEvery === 0;
    ticks.push({
      value: roundedValue,
      major,
      offsetPx: originPx + roundedValue * pxPerUnit,
      ...(major ? { label: formatTickValue(roundedValue, minorStep) } : {}),
    });
  }
  return ticks;
}

/** Converts a ruler value back to document points — used by the inspector and later guide snapping. */
export function tickValueToPt(value: number, unit: DisplayUnit): number {
  return toPt(value, unit);
}
