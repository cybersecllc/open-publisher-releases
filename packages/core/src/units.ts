/**
 * Unit conversions.
 *
 * Points are the canonical internal unit (`1 in = 72 pt`). Every other unit exists only at the UI
 * boundary: rulers, inspectors, dialogs. Nothing in the layout engine, the document model or the
 * PDF exporter may store inches, millimetres or centimetres.
 */

/** Typographic points per inch. The single definition of the canonical ratio. */
export const POINTS_PER_INCH = 72;

/** Millimetres per inch (exact, by definition of the inch). */
export const MM_PER_INCH = 25.4;

/** Points per millimetre: 72 / 25.4 ≈ 2.834645669291339. */
export const POINTS_PER_MM = POINTS_PER_INCH / MM_PER_INCH;

/** Points per centimetre. */
export const POINTS_PER_CM = POINTS_PER_MM * 10;

/** Units a user may see in rulers and inspectors. */
export const DISPLAY_UNITS = ["pt", "in", "mm", "cm"] as const;

export type DisplayUnit = (typeof DISPLAY_UNITS)[number];

const PT_PER_UNIT: Readonly<Record<DisplayUnit, number>> = {
  pt: 1,
  in: POINTS_PER_INCH,
  mm: POINTS_PER_MM,
  cm: POINTS_PER_CM,
};

function assertFinite(value: number, what: string): void {
  if (!Number.isFinite(value)) {
    throw new Error(`${what} must be a finite number (got ${value})`);
  }
}

function assertUnit(unit: string): asserts unit is DisplayUnit {
  if (!(DISPLAY_UNITS as readonly string[]).includes(unit)) {
    throw new Error(`Unknown unit "${unit}"; expected one of ${DISPLAY_UNITS.join(", ")}`);
  }
}

/** Converts a value in `unit` to points. */
export function toPt(value: number, unit: DisplayUnit): number {
  assertFinite(value, "value");
  assertUnit(unit);
  return value * PT_PER_UNIT[unit];
}

/** Converts points to `unit`. */
export function fromPt(points: number, unit: DisplayUnit): number {
  assertFinite(points, "points");
  assertUnit(unit);
  return points / PT_PER_UNIT[unit];
}

/** Convenience conversion between any two display units (via points). */
export function convert(value: number, from: DisplayUnit, to: DisplayUnit): number {
  return fromPt(toPt(value, from), to);
}

/**
 * Rounds a point value for display only. Never persists a rounded value: geometry is stored as the
 * exact float so repeated edits cannot accumulate drift.
 */
export function roundPt(points: number, decimals = 3): number {
  assertFinite(points, "points");
  const factor = 10 ** decimals;
  return Math.round(points * factor) / factor;
}

/** Page presets from `docs/SPEC.md` §3.1, in points. The UI adds a label; the model stores points. */
export const PAGE_PRESETS = {
  "us-letter": { widthPt: 612, heightPt: 792 },
  "us-legal": { widthPt: 612, heightPt: 1008 },
  tabloid: { widthPt: 792, heightPt: 1224 },
  a3: { widthPt: 841.8897637795277, heightPt: 1190.5511811023623 },
  a4: { widthPt: 595.2755905511812, heightPt: 841.8897637795277 },
  a5: { widthPt: 419.5275590551181, heightPt: 595.2755905511812 },
  "business-card": { widthPt: 252, heightPt: 144 },
  postcard: { widthPt: 432, heightPt: 288 },
} as const satisfies Record<string, { widthPt: number; heightPt: number }>;

export type PagePresetId = keyof typeof PAGE_PRESETS;
