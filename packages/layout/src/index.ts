/**
 * `@opub/layout` — deterministic layout engine (text shaping, line breaking, linked frame reflow,
 * wrap-around geometry, snapping).
 *
 * The single source of positions for both the SVG canvas and the PDF exporter. Implemented in M2.
 */

import { POINTS_PER_INCH } from "@opub/core";

export {
  measureRun,
  verticalMetrics,
  measureFace,
  type MeasuredRun,
  type MeasuredFace,
  type VerticalMetrics,
} from "./measure.js";

export * from "./snap.js";

export { starVertices, type PolygonPoint, type StarGeometry } from "./star-geometry.js";

export {
  exclusionRects,
  exclusionsFor,
  lineSegments,
  type Exclusion,
  type LineSegment,
  type WrapMode,
} from "./wrap.js";

export {
  alignLine,
  breakLines,
  breakStyledLines,
  isBreakAfter,
  shapeText,
  splitWordCells,
  stripSoftHyphens,
  type BreakableCell,
  type BreakLinesInput,
  type BrokenLine,
  type BrokenSegment,
  type LineAlignment,
  type StyledLineBreakInput,
  type StyledSpan,
} from "./linebreak.js";

export {
  layoutDocument,
  MIN_SHRINK_SCALE,
  SHRINK_SEARCH_STEPS,
  TABLE_CELL_FONT_SIZE_PT,
  TABLE_CELL_PADDING_PT,
  type FontInvalidWarning,
  type FontSubstitutedWarning,
  type FrameCursor,
  type FrameLayout,
  type LayoutLine,
  type LayoutOptions,
  type LayoutResult,
  type LayoutRun,
  type LayoutWarning,
  type TableCellLayout,
  type TableCellSpanLayout,
  type TableLayout,
} from "./layout.js";

export {
  expandTokens,
  type ExpandedTokens,
  type TokenContext,
  type TokenWarning,
} from "./tokens.js";

export {
  decorationSegments,
  mergeAdjacentDecorations,
  DECORATION_FALLBACK,
  type DecorationKind,
  type DecorationLine,
  type DecorationRunBox,
  type DecorationSegment,
  type DecorationStyle,
  type PlacedDecoration,
} from "./decorate.js";

export {
  ENGINE_DEFAULTS,
  BULLET_GLYPH,
  resolveParagraphStyle,
  resolveRunStyles,
  resolveListMarkers,
  type TextAlign,
  type ListType,
  type ResolvedCharacterStyle,
  type ResolvedParagraphStyle,
  type ResolvedRunStyle,
  type StyleWarning,
  type ListMarker,
} from "./styles.js";

/** Package identity, used by the app shell to prove workspace wiring. */
export const LAYOUT_PACKAGE = "@opub/layout" as const;

/** True when the layout engine can see the core package (workspace alias smoke check). */
export const layoutSeesCore = POINTS_PER_INCH === 72;
