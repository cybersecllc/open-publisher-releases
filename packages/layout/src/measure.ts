/**
 * Font measurement adapter for the layout engine.
 *
 * All numbers this module returns are derived from the same `fontkit` layout run that
 * {@link FontRegistry.measureWithFont} uses, so the canvas, the layout engine and the PDF
 * exporter cannot disagree about how wide a run is. Advances are reported in font units and
 * typographic points; points are canonical (`1 in = 72 pt`).
 *
 * Every public number is stabilised to 6 decimals before it leaves this module. That is the
 * same rounding the registry applies, and it is what makes line breaking reproducible across
 * platforms where `Math.sin`-style float noise is otherwise allowed to drift in the last bits.
 */

import type { Font } from "fontkit";

import type { FontFaceInfo, FontFaceRef, FontRegistry } from "@opub/templates";

/** Vertical metrics at a given size, in points, plus the table they came from. */
export interface VerticalMetrics {
  /** Distance from the baseline to the top of the line box (positive, points). */
  readonly ascentPt: number;
  /** Distance from the baseline to the bottom of the line box (negative, points). */
  readonly descentPt: number;
  /** Extra space between consecutive lines (non-negative, points). */
  readonly lineGapPt: number;
  /** Which metrics table supplied the numbers. */
  readonly source: "hhea" | "os2-typo";
}

/** The result of measuring one run of text with one concrete font face. */
export interface MeasuredRun {
  /** Advance per glyph, in font units, in logical order (kerning/GPOS adjustments included). */
  readonly glyphAdvances: readonly number[];
  /** The same per-glyph advances expressed in points at the requested size. */
  readonly glyphAdvancesPt: readonly number[];
  /** Total advance in font units. Equals {@link FontRegistry.measure}.advanceWidth. */
  readonly advanceFontUnits: number;
  /** Total advance in points. Equals {@link FontRegistry.measure}.advanceWidthPt. */
  readonly advancePt: number;
  /** Number of shaped glyphs (not UTF-16 length). */
  readonly glyphCount: number;
  /** Ascent/descent/line gap of the face at this size. */
  readonly vertical: VerticalMetrics;
}

/** A measurement that also records which registered face actually produced it. */
export interface MeasuredFace extends MeasuredRun {
  /** The face the registry selected (the requested one when `exact` is true). */
  readonly resolvedFace: FontFaceInfo;
  /** True when `resolvedFace` is the exact family/weight/style that was requested. */
  readonly exact: boolean;
}

/** Rounds to 6 decimals, matching {@link FontRegistry.measureWithFont}. */
function stableRound(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function fontUnitsToPt(units: number, unitsPerEm: number, fontSizePt: number): number {
  return stableRound((units / unitsPerEm) * fontSizePt);
}

function assertPositiveSize(fontSizePt: number): void {
  if (!(fontSizePt > 0)) {
    throw new Error(`fontSizePt must be > 0 (got ${fontSizePt})`);
  }
}

/**
 * Vertical metrics, in points.
 *
 * Precedence: when the font sets `OS/2.fsSelection.useTypoMetrics` (bit 7) *and* the face has an
 * `OS/2` table, the Typo ascender/descender/line gap win — that is exactly what the OpenType
 * specification says the flag is for, and it is the choice a font's designer made about how the
 * face should be spaced. Otherwise `hhea` is used, because that is the cross-platform default
 * for line layout and is what Chrome/Firefox use for a face that does not opt into Typo metrics.
 *
 * Sign convention: ascent is returned positive, descent negative, line gap non-negative,
 * regardless of how the table stores the values (some fonts declare a positive "descender").
 */
export function verticalMetrics(font: Font, fontSizePt: number): VerticalMetrics {
  assertPositiveSize(fontSizePt);
  const unitsPerEm = font.unitsPerEm;
  const os2 = font["OS/2"];

  if (os2 && os2.fsSelection?.useTypoMetrics) {
    return {
      ascentPt: fontUnitsToPt(os2.typoAscender, unitsPerEm, fontSizePt),
      descentPt: fontUnitsToPt(-Math.abs(os2.typoDescender), unitsPerEm, fontSizePt),
      lineGapPt: fontUnitsToPt(Math.max(0, os2.typoLineGap), unitsPerEm, fontSizePt),
      source: "os2-typo",
    };
  }

  const hhea = font.hhea;
  return {
    ascentPt: fontUnitsToPt(Math.abs(hhea.ascent), unitsPerEm, fontSizePt),
    descentPt: fontUnitsToPt(-Math.abs(hhea.descent), unitsPerEm, fontSizePt),
    lineGapPt: fontUnitsToPt(Math.max(0, hhea.lineGap), unitsPerEm, fontSizePt),
    source: "hhea",
  };
}

/**
 * The face's cap height as a fraction of the em (#265).
 *
 * A drop cap is sized so that a capital letter spans an integral number of baselines, so the
 * engine needs the height of a capital — not the ascender, which includes room for accents and
 * diacritics. The value comes from the face's own `OS/2` table (`fontkit` exposes it as
 * `capHeight`); a face that omits it (fontkit reports the missing field as `0`) falls back to the
 * 0.7 em every typographer uses when a cap has not been measured.
 *
 * This is the only place a drop-cap size is derived, so the canvas and the exporter cannot
 * disagree: both read the size the layout engine already put on the run.
 */
export const DROPCAP_FALLBACK_CAP_HEIGHT_EM = 0.7;

/** {@link DROPCAP_FALLBACK_CAP_HEIGHT_EM}, read from a concrete face. */
export function capHeightRatio(font: Font): number {
  const unitsPerEm = font.unitsPerEm;
  const capHeight = font.capHeight;
  if (!Number.isFinite(capHeight) || !(capHeight > 0) || !(unitsPerEm > 0)) {
    return DROPCAP_FALLBACK_CAP_HEIGHT_EM;
  }
  return capHeight / unitsPerEm;
}

/**
 * Measures one run of text with a resolved `fontkit` face.
 *
 * The totals come from `run.advanceWidth`, not from summing the per-glyph list, so they are
 * bit-for-bit the values {@link FontRegistry.measureWithFont} returns for the same input.
 *
 * `features` is passed straight to `font.layout` (e.g. `{ liga: false, kern: false }`). The
 * object is not mutated; callers can share and freeze it.
 */
export function measureRun(
  font: Font,
  text: string,
  fontSizePt: number,
  features?: Readonly<Record<string, boolean | number>>,
): MeasuredRun {
  assertPositiveSize(fontSizePt);
  const unitsPerEm = font.unitsPerEm;
  const run = font.layout(text, features ? { ...features } : undefined);

  const advanceFontUnits = stableRound(run.advanceWidth);
  const glyphAdvances = run.positions.map((position) => position.xAdvance);
  const glyphAdvancesPt = glyphAdvances.map((units) =>
    fontUnitsToPt(units, unitsPerEm, fontSizePt),
  );

  return {
    glyphAdvances,
    glyphAdvancesPt,
    advanceFontUnits,
    advancePt: stableRound((advanceFontUnits / unitsPerEm) * fontSizePt),
    glyphCount: run.glyphs.length,
    vertical: verticalMetrics(font, fontSizePt),
  };
}

/**
 * Total advance of a run with tracking (letter spacing, #481), in points.
 *
 * Tracking is extra space **between** glyphs, never after the last one: `"AB"` at `2` pt of
 * tracking is `advance(A) + advance(B) + 2`, so the run's ink still ends exactly `widthPt` from
 * its origin. That is the property the PDF parity gate measures (a run's last glyph must land on
 * `x + widthPt`), and it is why the exporter can set `Tc` to the same number and land on the same
 * glyph positions without re-measuring: `Tc` inserts the space after every glyph, so the trailing
 * one falls outside the run's ink and outside its recorded width.
 *
 * The `glyphCount - 1` rule lives here, in one function, because the breaker's per-code-point
 * cells (`shapeText`) and the run's total must never disagree about where a tracked run ends.
 */
export function trackedAdvancePt(
  advancePt: number,
  glyphCount: number,
  letterSpacingPt: number,
): number {
  if (!(glyphCount > 1) || letterSpacingPt === 0) return advancePt;
  return stableRound(advancePt + (glyphCount - 1) * letterSpacingPt);
}

/**
 * Resolves `face` through the registry's explicit fallback chain, then measures with the face
 * that was actually selected. `exact` is false when the requested family/weight/style is not
 * registered; `resolvedFace` is the binary that produced every number in the result, which is
 * the file the PDF exporter must embed so its output matches the canvas.
 */
export function measureFace(
  registry: FontRegistry,
  face: FontFaceRef,
  text: string,
  fontSizePt: number,
): MeasuredFace {
  const { info, exact } = registry.resolveFace(face);
  const measured = measureRun(registry.getFont(info), text, fontSizePt);
  return { ...measured, resolvedFace: info, exact };
}
