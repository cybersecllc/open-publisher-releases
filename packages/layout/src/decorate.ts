/**
 * Text decoration geometry — where an underline or a strikethrough line sits, in page points.
 *
 * The layout engine owns *decoration position* for the same reason it owns line position: the SVG
 * canvas and the PDF exporter must draw the rule at identical coordinates, and neither may
 * re-derive it from CSS or from a viewer's defaults. `layoutDocument` therefore emits the finished
 * segments on every {@link LayoutLine}, and the renderers only stroke them.
 *
 * ## Where the numbers come from
 *
 * The face itself, always — a decoration is a property of the typeface, not of the renderer:
 *
 *   - underline: `post.underlinePosition` / `post.underlineThickness` (font units, y up). The
 *     position is normally negative, i.e. below the baseline.
 *   - strikethrough: `OS/2.yStrikeoutPosition` / `OS/2.yStrikeoutSize` (font units, y up, position
 *     normally positive, i.e. above the baseline).
 *
 * Font units are converted to points with the face's own `unitsPerEm` at the run's size, then
 * rounded to 6 decimals — the same stabilisation every other geometry number in the engine gets,
 * so a decoration cannot introduce the one unstable float in an otherwise reproducible layout.
 *
 * ## Fallbacks (and why a zero is a missing table, not a value)
 *
 * Not every face carries both tables, and fontkit reports a missing table as `0` rather than
 * `undefined` (the `Font` type declares these fields as plain numbers for every format). A zero
 * underline position would draw the rule *through* the baseline, and a zero thickness draws
 * nothing at all, so both are treated as "table absent" and {@link DECORATION_FALLBACK} is used
 * instead — em-relative values, so the decoration still scales with the text:
 *
 * | metric                      | fallback       |
 * | --------------------------- | -------------- |
 * | underline position          | −0.1 em        |
 * | underline thickness         | 0.05 em        |
 * | strikethrough position      | 0.25 em        |
 * | strikethrough thickness     | 0.05 em        |
 * | minimum thickness           | 0.1 pt         |
 *
 * A negative strikeout position is likewise treated as missing: a strikeout below the baseline is
 * not a strikeout. The minimum thickness applies to *every* segment, including one computed from a
 * table, so a face that declares a sub-hairline rule still produces something a rasteriser can
 * paint; it is the only clamp in this module and it never moves a segment vertically.
 *
 * ## One segment per decorated stretch, not per run
 *
 * Runs are a shaping boundary (a font change, a style change), not a typographic one. An underlined
 * phrase split into three runs is one underline, so {@link mergeAdjacentDecorations} folds
 * decorations of consecutive runs into a single segment spanning both run boxes — including the
 * inter-word gap between them, which belongs to the phrase and not to either run. A run without the
 * decoration breaks the span: the rule is drawn under the words that carry it and nowhere else.
 *
 * Segments are returned in a fixed order (underline first, then strikethrough, each ascending in
 * `xStartPt`) so two runs of the engine serialise identically.
 */

import type { Font } from "fontkit";

/**
 * Fallback decoration metrics, em-relative except for the thickness floor (points).
 *
 * Exported because the contract document quotes these numbers and the contract test compares the
 * two: a fallback that changes in code without changing in prose (or the reverse) is a silent
 * behaviour change for every face that lacks a `post`/`OS/2` decoration entry.
 */
export const DECORATION_FALLBACK = Object.freeze({
  /** Underline centre, in em below the baseline (negative = below). */
  underlinePositionEm: -0.1,
  /** Underline thickness, in em. */
  underlineThicknessEm: 0.05,
  /** Strikethrough centre, in em above the baseline. */
  strikethroughPositionEm: 0.25,
  /** Strikethrough thickness, in em. */
  strikethroughThicknessEm: 0.05,
  /** No segment is ever thinner than this, in points. */
  minThicknessPt: 0.1,
});

/** The two decorations the v1 model supports. */
export type DecorationKind = "underline" | "strikethrough";

/**
 * One drawable decoration rule, in absolute page points.
 *
 * `xStartPt`/`xEndPt` are page coordinates, not run-relative ones, so a renderer can stroke the
 * segment without knowing which run produced it. `yPt` is the rule's centre line: the renderer
 * strokes from `yPt - thicknessPt / 2` to `yPt + thicknessPt / 2`.
 */
export interface DecorationSegment {
  readonly kind: DecorationKind;
  /** Absolute page x of the segment's left end, points. */
  readonly xStartPt: number;
  /** Absolute page x of the segment's right end, points; always ≥ `xStartPt`. */
  readonly xEndPt: number;
  /** Absolute page y of the rule's centre line, points (y grows downward). */
  readonly yPt: number;
  /** Stroke thickness, points; always > 0. */
  readonly thicknessPt: number;
  /** `#RRGGBB`/`#RRGGBBAA` stroke colour, taken from the run's resolved style. */
  readonly color: string;
}

/** The part of a laid-out line a decoration needs: only the baseline. */
export interface DecorationLine {
  readonly baselineY: number;
}

/** The part of a run box a decoration needs: where it starts and how wide it is. */
export interface DecorationRunBox {
  readonly x: number;
  readonly widthPt: number;
}

/** The part of a resolved run style a decoration needs. `ResolvedRunStyle` satisfies this. */
export interface DecorationStyle {
  readonly fontSizePt: number;
  readonly underline: boolean;
  readonly strikethrough: boolean;
  /** The run's resolved text colour, painted on the rule as on the glyphs. */
  readonly color: string;
}

/** Rounds to 6 decimals, matching the rest of the engine's geometry. */
function stableRound(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** True when a table value is usable: finite and strictly positive/negative as required. */
function isUsable(value: number, sign: "positive" | "negative"): boolean {
  if (!Number.isFinite(value)) return false;
  return sign === "positive" ? value > 0 : value < 0;
}

/** Font units to points at `fontSizePt`, stabilised. */
function unitsToPt(units: number, unitsPerEm: number, fontSizePt: number): number {
  return stableRound((units / unitsPerEm) * fontSizePt);
}

/** Converts a y-up font position to a y-down page coordinate relative to the baseline. */
function positionToPageY(baselineY: number, positionPt: number): number {
  return stableRound(baselineY - positionPt);
}

/** Thickness from a table (or em fallback), never below the documented floor. */
function thicknessPt(rawPt: number, emFallback: number, fontSizePt: number): number {
  const value = isUsable(rawPt, "positive") ? rawPt : emFallback * fontSizePt;
  return stableRound(Math.max(DECORATION_FALLBACK.minThicknessPt, value));
}

/** The underline rule for one run box, or `null` when the run is not underlined. */
function underlineSegment(
  line: DecorationLine,
  runBox: DecorationRunBox,
  font: Font,
  fontSizePt: number,
  color: string,
): DecorationSegment | null {
  const positionPt = isUsable(font.underlinePosition, "negative")
    ? unitsToPt(font.underlinePosition, font.unitsPerEm, fontSizePt)
    : stableRound(DECORATION_FALLBACK.underlinePositionEm * fontSizePt);

  return {
    kind: "underline",
    xStartPt: stableRound(runBox.x),
    xEndPt: stableRound(runBox.x + runBox.widthPt),
    yPt: positionToPageY(line.baselineY, positionPt),
    thicknessPt: thicknessPt(
      unitsToPt(font.underlineThickness, font.unitsPerEm, fontSizePt),
      DECORATION_FALLBACK.underlineThicknessEm,
      fontSizePt,
    ),
    color,
  };
}

/** The strikethrough rule for one run box, or `null` when the run is not struck through. */
function strikethroughSegment(
  line: DecorationLine,
  runBox: DecorationRunBox,
  font: Font,
  fontSizePt: number,
  color: string,
): DecorationSegment | null {
  const os2 = font["OS/2"];
  const position = os2?.yStrikeoutPosition ?? 0;
  const size = os2?.yStrikeoutSize ?? 0;

  const positionPt = isUsable(position, "positive")
    ? unitsToPt(position, font.unitsPerEm, fontSizePt)
    : stableRound(DECORATION_FALLBACK.strikethroughPositionEm * fontSizePt);

  return {
    kind: "strikethrough",
    xStartPt: stableRound(runBox.x),
    xEndPt: stableRound(runBox.x + runBox.widthPt),
    yPt: positionToPageY(line.baselineY, positionPt),
    thicknessPt: thicknessPt(
      unitsToPt(size, font.unitsPerEm, fontSizePt),
      DECORATION_FALLBACK.strikethroughThicknessEm,
      fontSizePt,
    ),
    color,
  };
}

/**
 * The decoration segments one run contributes to one line, in page points.
 *
 * `line` supplies the baseline, `runBox` the horizontal extent of the run on that line, `font` the
 * decoration tables and `style` the size plus the two on/off flags. Returns `[]` for an undecorated
 * run, and for a zero-width box (an empty run has nothing to underline). Returns at most two
 * segments, underline first.
 *
 * Pure: reads its arguments, never mutates them, and every number it returns is a function of them.
 */
export function decorationSegments(
  line: DecorationLine,
  runBox: DecorationRunBox,
  font: Font,
  style: DecorationStyle,
): DecorationSegment[] {
  if (!(style.fontSizePt > 0)) {
    throw new Error(`fontSizePt must be > 0 (got ${style.fontSizePt})`);
  }
  if (!(runBox.widthPt > 0) || !Number.isFinite(runBox.x)) return [];

  const segments: DecorationSegment[] = [];
  if (style.underline) {
    const segment = underlineSegment(line, runBox, font, style.fontSizePt, style.color);
    if (segment !== null) segments.push(segment);
  }
  if (style.strikethrough) {
    const segment = strikethroughSegment(line, runBox, font, style.fontSizePt, style.color);
    if (segment !== null) segments.push(segment);
  }
  return segments;
}

/** A decoration segment plus the index of the run on the line that produced it. */
export interface PlacedDecoration {
  readonly runIndex: number;
  readonly segment: DecorationSegment;
}

/** Coincidence tolerance for merging two rules into one, in points. */
const MERGE_EPSILON = 1e-6;

/** Fixed output order: underline before strikethrough, each by ascending `xStartPt`. */
const KIND_ORDER: readonly DecorationKind[] = ["underline", "strikethrough"];

/**
 * Folds the per-run decorations of one line into drawable segments.
 *
 * Two decorations merge when they are the same kind, come from the same run or from consecutive
 * runs on the line, and agree on `yPt`, `thicknessPt` and `color` (a different size, face or text
 * colour moves or recolours the rule, so the line has to break there). The merged segment spans
 * from the first segment's `xStartPt` to the second's `xEndPt`, which also covers the inter-word
 * gap between them — that is what makes a multi-run underlined phrase read as one rule instead of
 * dashes, and what keeps a justified line's stretched gaps from chopping the rule into pieces.
 *
 * Input order does not matter: the result is grouped by kind and sorted by `xStartPt`, so the
 * output is deterministic for any input permutation.
 */
export function mergeAdjacentDecorations(placed: readonly PlacedDecoration[]): DecorationSegment[] {
  const merged: DecorationSegment[] = [];

  for (const kind of KIND_ORDER) {
    /** Run index of the last segment folded into `merged`, or -1 at the start of a kind. */
    let lastRunIndex = -1;
    const ofKind = placed
      .filter((entry) => entry.segment.kind === kind)
      .sort((a, b) => a.runIndex - b.runIndex || a.segment.xStartPt - b.segment.xStartPt);

    for (const entry of ofKind) {
      const segment = entry.segment;
      const previous: DecorationSegment | undefined = merged[merged.length - 1];

      if (
        previous !== undefined &&
        previous.kind === kind &&
        (entry.runIndex === lastRunIndex || entry.runIndex === lastRunIndex + 1) &&
        Math.abs(previous.yPt - segment.yPt) <= MERGE_EPSILON &&
        Math.abs(previous.thicknessPt - segment.thicknessPt) <= MERGE_EPSILON &&
        previous.color === segment.color
      ) {
        merged[merged.length - 1] = {
          kind,
          xStartPt: previous.xStartPt,
          xEndPt: Math.max(previous.xEndPt, segment.xEndPt),
          yPt: previous.yPt,
          thicknessPt: previous.thicknessPt,
          color: previous.color,
        };
        lastRunIndex = entry.runIndex;
        continue;
      }
      merged.push(segment);
      lastRunIndex = entry.runIndex;
    }
  }

  return merged;
}
