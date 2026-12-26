/**
 * `layoutDocument` — the first pass that turns a document into positioned text.
 *
 * Scope of this pass (issues #9, #13, #14, #44): every text frame lays its own story out in a
 * single column, top aligned, flowing around the wrap exclusions declared by the objects painted
 * above it. Columns (#11) and linked chains (#12) change *which* text a frame receives, not how a
 * line is measured or broken.
 *
 * The rules this module owns, and why:
 *
 *   - **Points, top-left origin.** Frame `x`/`y` are the frame's top-left corner in page points;
 *     padding shrinks the content box; a line's `baselineY` is an absolute page coordinate.
 *   - **Nothing is drawn outside the frame.** A line is placed only when its whole line box fits
 *     inside the content box. The first line that does not fit stops the frame and sets
 *     `hasOverflow`. A frame therefore never paints over its neighbours, and overflow is reported
 *     rather than silently clipped (chains #12 will consume it).
 *   - **A line box is `lineHeight × fontSizePt` tall, but never shorter than the face's
 *     ascent−descent.** A style with `lineHeight: 1` on a face with tall metrics would otherwise
 *     paint its descenders outside the box the caller reserved for it.
 *   - **Paragraph spacing collapses.** The gap between two paragraphs is
 *     `max(previous spaceAfterPt, next spaceBeforePt)`, as in CSS. The first paragraph of a frame
 *     gets no gap: `spaceBefore` at the top of a frame would push text off a deliberate top edge.
 *   - **Justify is ragged on the last line** (and on any line ended by an explicit `\n`), which is
 *     what every word processor does; only full lines are stretched.
 *
 * Dynamic tokens (#14) are expanded on a copy of each paragraph's runs *before* shaping, so a
 * substituted value is measured and broken like the text the reader will actually see. A frame on a
 * master page expands with the page it is painted on, and is emitted as its own `FrameLayout`. So is a
 * frame inside a group (#356): it lays out standalone at the accumulated group origin (a group
 * child's `x`/`y` are group-relative), takes no wrap obstacles — exclusions live in page space and
 * would wrap against a shifted rectangle — and is not a chain node, so a `LinkFrames` link into or
 * out of one ends the chain, exactly as it does for a master-page frame.
 *
 * Embedded fonts (#44) are registered into the caller's registry before any frame is measured, so a
 * run naming a shipped family resolves `exact: true` and the exporter embeds the same bytes. A face
 * the registry cannot supply is resolved through the fallback table and reported once per requested
 * face as `font-substituted`.
 *
 * Text wrap (#13) is a second placement path, never a second breaker. A frame whose content box
 * touches no exclusion is laid out by the #9 code exactly as before, so the determinism guard keeps
 * watching identical bytes. A frame that *is* touched flows its expanded text through each
 * baseline's available segments (`lineSegments`), left to right then down; a baseline fully blocked
 * by a `top-and-bottom` obstacle consumes its pitch and is skipped.
 *
 * Drop caps (#265) are one synthetic line and one indent, never a second breaker. A paragraph that
 * asks for `dropCapLines: 2 | 3 | 4` gives its first visible code point to a cap sized so its cap
 * height spans exactly that many baselines; the code point is removed from the body text, the first
 * N lines wrap against the measure the cap leaves, and the cap itself is an ordinary `LayoutLine`
 * at the column's left edge — the same precedent as the continuation notice, so the exporter needs
 * no special case. A paragraph with `0` (the default) takes exactly the code path it always did.
 *
 * List paragraphs (`listType: "bullet" | "numbered"`) are prefixed with the glyph
 * `resolveListMarkers` assigns, plus one separating space, as ordinary text on the paragraph's
 * first line. The marker therefore goes through the same breaker and metrics as body text — one
 * measurement authority, no second geometry — and appears once, in the frame that begins the
 * paragraph (a chain continuation resumes after it). Numbering restarts per story and after any
 * non-numbered paragraph, per `resolveListMarkers`.
 *
 * Multi-column frames (#11) divide the content box into `columns` equal columns separated by
 * `columnGutterPt`: `(contentWidth − (columns − 1) × gutter) / columns` wide each. Text fills a
 * column top to bottom, then the next column, so `hasOverflow` is set only once the *last* column
 * runs out of height. A paragraph that starts a column gets no `spaceBefore`, exactly like the top
 * of a frame. Vertical alignment (`top`/`middle`/`bottom`) is applied per column, after the column's
 * lines are placed, by shifting that column's block inside the column box — except in columns that
 * intersect an active wrap exclusion, which remain top-aligned so shifted lines never move onto an
 * obstacle or away from the horizontal segments they were broken against. Both placement paths
 * honour columns: on the wrap path an exclusion is clipped horizontally to the column it overlaps,
 * so an obstacle inside column 1 never blocks column 2. `columns: 1` is the plain single-column
 * path, unchanged.
 *
 * `warnings` order is fixed: embedded-asset problems (asset id order), then one `font-substituted`
 * per requested face (first-encounter order), then unknown merge fields (page, frame id, field).
 */
import {
  autoFitOf,
  DEFAULT_TABLE_CELL_PADDING_PT,
  type Document,
  type Link,
  type PageObject,
  type Paragraph,
  type TableCell,
  type TableObject,
  type TextFrameObject,
  type TextTransform,
} from "@opub/core";
import {
  missingEmbeddedFontWarning,
  registerEmbeddedFonts,
  type EmbeddedFontAsset,
  type FontFaceInfo,
  type FontFaceRef,
  type FontRegistry,
} from "@opub/templates";

import {
  decorationSegments,
  mergeAdjacentDecorations,
  type DecorationSegment,
  type PlacedDecoration,
} from "./decorate.js";
import {
  alignLine,
  breakStyledLines,
  shapeText,
  splitWordCells,
  stripSoftHyphens,
  type BrokenLine,
  type StyledSpan,
} from "./linebreak.js";
import {
  capHeightRatio,
  measureFace,
  measureRun,
  trackedAdvancePt,
  verticalMetrics,
} from "./measure.js";
import {
  ENGINE_DEFAULTS,
  resolveListMarkers,
  resolveParagraphStyle,
  resolveRunStyles,
  type ResolvedCharacterStyle,
  type ResolvedParagraphStyle,
  type ResolvedRunStyle,
} from "./styles.js";
import { expandTokens, type TokenContext } from "./tokens.js";
import { applyTextTransform, lastCodePoint } from "./text.js";
import { exclusionsFor, lineSegments, type Exclusion, type LineSegment } from "./wrap.js";

/** Sub-point tolerance for vertical fit checks, matching the line breaker's horizontal epsilon. */
const FIT_EPSILON = 1e-6;

/**
 * Hard ceiling on the columns one text frame may be split into (#149).
 *
 * `columns` is a schema-positive integer with no upper bound, so a hostile or corrupt document can
 * ask for a million columns and `columnBoxes` would allocate a million boxes — and shape the text
 * through every one of them — before placing a glyph. Desktop publishing tops out around 63
 * columns; 64 is the engine's defensive bound, not a product limit.
 */
export const MAX_COLUMNS = 64;

/**
 * Hard ceiling on group nesting the table walk descends (#149).
 *
 * The schema describes groups recursively without a depth limit, so a crafted `.opub` can nest
 * thousands of groups. `collectTableLayouts` used to follow that tree until the stack ran out,
 * which surfaces as a `RangeError` (or a process crash) instead of a layout. Subtrees past this
 * depth contribute no table layouts; every other object type already treats a group as one box.
 */
export const MAX_GROUP_DEPTH = 100;

/**
 * The advance a layout loop substitutes when the computed one cannot move the cursor (#149).
 *
 * Both fillers terminate by moving `cursorY` down. A NaN advance — a malformed font with no em
 * square poisons every metric — spreads NaN through every baseline, and an advance at or below
 * `FIT_EPSILON` makes the blocked-band branch of `layoutWrapped` retry the same band forever.
 * One point is below any real pitch (which is at least the glyph box) and large enough that even a
 * hostily small pitch fills a page-sized column in a bounded number of bands.
 */
const MIN_LINE_ADVANCE_PT = 1;

/** Bands one column may spend fully blocked before the frame is declared full (#149). */
const MAX_BLOCKED_BANDS = 10_000;

/**
 * A line advance that is guaranteed to move the cursor: finite and above the fit epsilon.
 *
 * Exported indirectly through the fillers; see {@link MIN_LINE_ADVANCE_PT} for why a substitute is
 * preferable to a throw (layout of a hostile document must still produce a page, never hang).
 */
function safeAdvance(pitch: number): number {
  return Number.isFinite(pitch) && pitch > FIT_EPSILON ? pitch : MIN_LINE_ADVANCE_PT;
}

/**
 * Default cell padding in points, applied on all four sides of a table cell.
 *
 * This is the schema's `DEFAULT_TABLE_CELL_PADDING_PT`, re-exported rather than re-declared: a
 * per-table `cellPaddingPt` (#469) is what layout actually reads, and this constant is the value
 * such a table falls back to when a caller hands over an object the schema never parsed.
 */
export const TABLE_CELL_PADDING_PT = DEFAULT_TABLE_CELL_PADDING_PT;

/** Table cell type size in points when the cell style names none (table text is smaller than body). */
export const TABLE_CELL_FONT_SIZE_PT = 10;

/** One run of glyphs on a line, positioned in page points. */
export interface LayoutRun {
  /** The glyph text. Inter-word spaces are implied by `x`, never included. */
  readonly text: string;
  /** Absolute page x of this run's first glyph, points. */
  readonly x: number;
  /** Advance width of `text`, points. */
  readonly widthPt: number;
  /** Size `text` was shaped at, points. Renderers draw at this size; they never recover it from width. */
  readonly fontSizePt: number;
  /**
   * Tracking this run was measured with, in points (#481): extra space between glyphs, already
   * included in `widthPt`. The exporter sets PDF `Tc` to this value; the canvas passes it as the
   * SVG `letter-spacing`. Neither re-measures, and `0` means the run is untouched by the feature.
   */
  readonly letterSpacingPt: number;
  /**
   * The non-destructive case the engine applied while shaping (#481). `text` already carries the
   * transformed glyphs — this field says *why*, for a producer that needs to show the authored
   * case or report the run's transform. `"none"` means `text` is the authored string.
   */
  readonly textTransform: TextTransform;
  /**
   * The run's resolved text colour (`#RRGGBB`), after paragraph/character-style resolution. The
   * layout engine is the only place that resolves style, so the exporter paints this string instead
   * of re-deriving the colour from the document's story graph.
   */
  readonly color: string;
  /** The exact face that produced the advances, so the exporter can embed the same binary. */
  readonly resolvedFace: FontFaceInfo;
  /**
   * The hyperlink this run's glyphs carry (#486), copied verbatim from the story's `TextRun`.
   * Layout never interprets it: the PDF exporter turns it into a `/Link` annotation over
   * `x..x+widthPt`, the canvas into an anchor. Absent on every run of a link-free document, so a
   * pre-#486 layout result is unchanged.
   */
  readonly link?: Link;
  /**
   * The run's fully resolved character formatting (font family/size/weight/italic/underline/
   * strikethrough/colour). Renderers read colour and decoration flags from here instead of
   * inventing defaults; the face and point size above were already derived from it.
   */
  readonly style: ResolvedCharacterStyle;
}

/** One laid-out line inside a frame. */
export interface LayoutLine {
  /**
   * The 0-based index into `story.paragraphs` of the paragraph this line belongs to (#438, A13).
   *
   * Identity, not geometry: every line of a paragraph carries that paragraph's index, including a
   * continuation line placed in a later frame of a linked chain, so a consumer that needs
   * paragraph boundaries (the screen-reader text, `apps/web/src/a11y/pageText.ts`) reads them here
   * instead of inferring them from spacing, indents or `endCursor`. The two engine-generated lines
   * that are not story text at all — the drop cap (#265) and the continuation notice (#261) — carry
   * the index of the paragraph they sit beside.
   */
  readonly paragraphIndex: number;
  /** Absolute page x of the line box's left edge (already includes alignment), points. */
  readonly x: number;
  /** Absolute page y of the baseline, points (y grows downward, as in the document model). */
  readonly baselineY: number;
  /** Natural width of the line, excluding alignment offset and trailing space, points. */
  readonly widthPt: number;
  /** Runs in visual order; may be empty for an empty paragraph. */
  readonly runs: readonly LayoutRun[];
  /**
   * Underlines and strikeouts for this line, in page points, already merged across adjacent runs.
   * Empty when no run on the line is decorated. Renderers stroke these; they must not re-derive
   * them from CSS.
   */
  readonly decorations: readonly DecorationSegment[];
}

/**
 * A position in a story where a frame stopped consuming text, and where the next frame of a
 * linked chain resumes.
 *
 * `paragraphIndex` is a 0-based index into `story.paragraphs`. `charOffset` counts **code points**
 * from the start of that paragraph's text *as laid out* — that is, after dynamic tokens (#14) were
 * expanded — and is never a UTF-16 code-unit offset. `{ paragraphIndex: 0, charOffset: 0 }` is the
 * start of the story; a cursor past the last paragraph means the story is exhausted.
 */
export interface FrameCursor {
  readonly paragraphIndex: number;
  readonly charOffset: number;
}

/** Everything one text frame produced. */
export interface FrameLayout {
  readonly frameId: string;
  /** 0-based index into `doc.pages`. */
  readonly pageIndex: number;
  /** Placed lines in reading order. */
  readonly lines: readonly LayoutLine[];
  /** True when the story did not fit and text was left unplaced. */
  readonly hasOverflow: boolean;
  /**
   * Where the story cursor stood when this frame stopped, or `null` when the frame placed the
   * story to its end. For a chained (#12) frame this is the cursor the next frame resumes from; for
   * a standalone frame it is the position the overflow badge reports. Never consumed by the
   * renderer — it is caret and badge signal only.
   */
  readonly endCursor: FrameCursor | null;
}

/** A requested face that was not registered and resolved through the fallback table. */
export interface FontSubstitutedWarning {
  readonly code: "font-substituted";
  readonly requested: FontFaceRef;
  /** The face file that actually produced the text. */
  readonly resolved: string;
  /** Human-readable reason; every warning carries one. */
  readonly message: string;
}

/** An embedded `.opub` font asset that could not be used; layout fell back to bundled faces. */
export interface FontInvalidWarning {
  readonly code: "font-invalid";
  readonly assetId: string;
  /** Human-readable reason; every warning carries one. */
  readonly message: string;
}

/** A merge-field token whose field is absent from the active record. */
export interface MergeFieldWarning {
  readonly code: "unknown-merge-field";
  readonly message: string;
  /** The frame the warning belongs to. */
  readonly frameId?: string;
  /** The field name as authored (whitespace removed). */
  readonly field?: string;
}

/** A non-fatal problem found while laying out. */
export type LayoutWarning = FontSubstitutedWarning | FontInvalidWarning | MergeFieldWarning;

/** One table cell's placed text: its row/column and the run the renderer draws. */
export interface TableCellLayout {
  /** 0-based row inside the table. */
  readonly row: number;
  /** 0-based column inside the table. */
  readonly column: number;
  /**
   * The merged block this cell fills, when it is the anchor (top-left) of one. Absent on every
   * unmerged cell, so a document written before merges existed lays out byte-identically. The
   * block's width is the sum of `colWidthsPt` over `cols` tracks and its height the sum of
   * `rowHeightsPt` over `rows` tracks; `runs` were placed inside that whole box.
   */
  readonly span?: TableCellSpanLayout;
  /**
   * The cell's glyph run. A cell is one run of the authored string — cells do not wrap — so
   * `text` keeps its inter-word spaces, unlike a body `LayoutRun`.
   */
  readonly runs: readonly LayoutRun[];
  /** Total advance of the cell text, points; alignment was already applied to `runs[*].x`. */
  readonly widthPt: number;
  /** Absolute page y of the baseline, points. */
  readonly baselineY: number;
}

/** The block a merged cell covers, in grid tracks, clamped to the table it sits in. */
export interface TableCellSpanLayout {
  /** Number of grid rows the anchor's box spans, at least 1. */
  readonly rows: number;
  /** Number of grid columns the anchor's box spans, at least 1. */
  readonly cols: number;
}

/**
 * One laid-out table, keyed to the page it is painted on.
 *
 * A merge is a layout fact, not a renderer special case: the anchor cell's folded text is measured
 * once inside the full spanned box, and the cells the span covers are absent from `cells`. A
 * renderer that paints one cell box per `cells` entry therefore paints a merged block exactly once —
 * no covered cell carries lines, and none should carry a border or fill of its own.
 */
export interface TableLayout {
  /** `id` of the `TableObject` this layout belongs to. */
  readonly tableId: string;
  /** 0-based index into `doc.pages` of the page holding the table. */
  readonly pageIndex: number;
  /** Cells with non-empty text that are not covered by another cell's span, in row-major order. */
  readonly cells: readonly TableCellLayout[];
}

/** The layout engine's whole output: what the SVG canvas and the PDF exporter both consume. */
export interface LayoutResult {
  readonly frames: readonly FrameLayout[];
  readonly tables: readonly TableLayout[];
  readonly warnings: readonly LayoutWarning[];
}

/** A resolved run plus the face and style that produced it. */
interface SpanInfo extends StyledSpan {
  readonly face: FontFaceInfo;
  readonly style: ResolvedRunStyle;
  /** The run's hyperlink (#486), copied through to `LayoutRun.link`. */
  readonly link?: Link;
}

/** A warning plus the position that decides its deterministic place in `LayoutResult.warnings`. */
interface PendingWarning {
  readonly pageIndex: number;
  readonly frameId: string;
  readonly field: string;
  readonly message: string;
}

/** Vertical extent of one line box. */
interface LineMetrics {
  /** Largest font size on the line; drives `lineHeight × size`. */
  readonly fontSizePt: number;
  /** Largest ascent on the line: where the baseline sits relative to the box top. */
  readonly ascentPt: number;
  /** Smallest (most negative) descent on the line. */
  readonly descentPt: number;
}

/** Rounds to 6 decimals, so the same document stringifies identically in every process. */
function stableRound(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** The character-only projection of a resolved run style, as carried on `LayoutRun.style`. */
function characterStyleOf(style: ResolvedRunStyle): ResolvedCharacterStyle {
  return {
    fontFamily: style.fontFamily,
    fontSizePt: style.fontSizePt,
    fontWeight: style.fontWeight,
    italic: style.italic,
    underline: style.underline,
    strikethrough: style.strikethrough,
    letterSpacingPt: style.letterSpacingPt,
    textTransform: style.textTransform,
    color: style.color,
  };
}

/** Reports the first resolution of a requested face that the fallback table substituted. */
type SubstitutionReporter = (requested: FontFaceRef, resolved: string) => void;

/**
 * Resolves every run of a paragraph to a concrete face plus its shaped span, in run order.
 *
 * `scale` is the shrink-to-fit factor (#264): it multiplies every run's point size, and the resolved
 * style's `fontSizePt` with it, so the breaker, the vertical metrics and the run the renderer draws
 * all see one shrunken size. `1` (the common path) returns the resolved styles untouched, which is
 * what keeps every document without `autoFit` byte-identical.
 */
function resolveSpans(
  registry: FontRegistry,
  doc: Document,
  paragraph: Paragraph,
  reportSubstitution: SubstitutionReporter,
  scale = 1,
): SpanInfo[] {
  const styles = resolveRunStyles(doc, paragraph);
  const spans: SpanInfo[] = [];
  // Case mapping is applied per run but decided across the paragraph: a run that starts in the
  // middle of a word must not be capitalized by `capitalize`, so the last laid-out code point of
  // the previous run is carried forward (#481). Only a paragraph that actually capitalizes needs
  // that bookkeeping, so a document without the feature pays nothing for it.
  const carriesCase = styles.some((style) => style.textTransform === "capitalize");
  let previous: string | undefined;

  paragraph.runs.forEach((run, index) => {
    const resolved = styles[index] as ResolvedRunStyle;
    const style = scale === 1 ? resolved : { ...resolved, fontSizePt: resolved.fontSizePt * scale };
    const requested: FontFaceRef = {
      family: style.fontFamily,
      weight: style.fontWeight,
      style: style.italic ? "italic" : "normal",
    };
    const { info, substitutedFamily } = registry.resolveFace(requested);
    if (substitutedFamily !== undefined) reportSubstitution(requested, info.file);

    const text = applyTextTransform(run.text, style.textTransform, previous);
    if (carriesCase) previous = lastCodePoint(text, previous);

    spans.push({
      text,
      font: registry.getFont(info),
      fontSizePt: style.fontSizePt,
      letterSpacingPt: style.letterSpacingPt,
      face: info,
      style,
      ...(run.link === undefined ? {} : { link: run.link }),
    });
  });

  return spans;
}

/**
 * The face used for an empty paragraph, which has no run to resolve. Prefers the engine default
 * (Inter); when a document ships only embedded faces and Inter is absent, falls back to the first
 * registered face in {@link FontRegistry.listFaces} order. An empty paragraph emits no glyphs, so
 * the choice only affects its vertical metrics and is deterministic either way.
 */
function defaultSpan(registry: FontRegistry, scale = 1): SpanInfo {
  const faceRef = {
    family: ENGINE_DEFAULTS.fontFamily,
    weight: ENGINE_DEFAULTS.fontWeight,
    style: "normal" as const,
  };
  const info = registry.has(faceRef) ? registry.resolveFace(faceRef).info : registry.listFaces()[0];
  if (info === undefined) {
    throw new Error("Layout requires at least one registered font face");
  }
  const fontSizePt = scale === 1 ? ENGINE_DEFAULTS.fontSizePt : ENGINE_DEFAULTS.fontSizePt * scale;

  return {
    text: "",
    font: registry.getFont(info),
    fontSizePt,
    face: info,
    style: {
      ...ENGINE_DEFAULTS,
      fontSizePt,
      warnings: [],
    },
  };
}

/**
 * Expands tokens on a paragraph's runs. Returns the same paragraph object when no run changed, so
 * the common no-token path allocates nothing. Never mutates `paragraph` or the document.
 */
function expandParagraph(
  paragraph: Paragraph,
  ctx: TokenContext,
  pageIndex: number,
  frameId: string,
  pending: PendingWarning[],
): Paragraph {
  if (!paragraph.runs.some((run) => run.text.includes("{{"))) return paragraph;

  let changed = false;

  const runs = paragraph.runs.map((run) => {
    const expanded = expandTokens(run.text, ctx);
    for (const warning of expanded.warnings) {
      pending.push({
        pageIndex,
        frameId,
        field: warning.field,
        message: warning.message,
      });
    }
    if (expanded.text === run.text) return run;
    changed = true;
    return { ...run, text: expanded.text };
  });

  return changed ? { ...paragraph, runs } : paragraph;
}

/**
 * The marker glyph each paragraph of `story` is prefixed with, aligned by index (`null` for a
 * paragraph whose `listType` is `none`).
 *
 * `resolveListMarkers` is the one authority on numbering (restart per story and after any
 * non-numbered paragraph), so the layout path must not re-derive ordinals itself.
 */
function listMarkerGlyphs(doc: Document, story: Document["stories"][string]): (string | null)[] {
  return resolveListMarkers(doc, story).map((marker) => marker.glyph);
}

/**
 * Prefixes a list paragraph with its marker glyph and a separating space, on a copy.
 *
 * The marker is ordinary text on the paragraph's first run, so the same breaker that measures the
 * body text measures and wraps it: the layout engine stays the only measurement authority, the
 * cursor counts the marker like any other laid-out code point, and the canvas and PDF render it as
 * a normal run with no extra geometry. A paragraph that is never placed emits no marker, and a
 * continuation frame resumes *after* the marker its first frame already placed.
 */
function withListMarker(paragraph: Paragraph, glyph: string | null): Paragraph {
  if (glyph === null) return paragraph;

  const first = paragraph.runs[0];
  if (first === undefined) {
    return { ...paragraph, runs: [{ text: `${glyph} ` }] };
  }
  return {
    ...paragraph,
    runs: [{ ...first, text: `${glyph} ${first.text}` }, ...paragraph.runs.slice(1)],
  };
}

/**
 * Largest size, largest ascent and smallest descent across the runs that actually appear.
 *
 * A line with no segments is the blank line a hard break leaves. It carries no runs of its own,
 * so it inherits the paragraph's tallest metrics instead of the engine-default fallback: a blank
 * line inside a 24 pt paragraph is 24 pt of leading, not 12. This is `layoutWrapped`'s rule
 * (`WrapParagraphPlan.ascentPt` / `pitch`), and the two placement paths must agree — the leading
 * of a hard break cannot depend on whether an exclusion happens to touch the frame.
 */
function lineMetrics(
  line: BrokenLine,
  spans: readonly SpanInfo[],
  fallback: SpanInfo,
): LineMetrics {
  let fontSizePt = 0;
  let ascentPt = 0;
  let descentPt = 0;

  const measure = (span: SpanInfo): void => {
    const vertical = verticalMetrics(span.font, span.fontSizePt);
    fontSizePt = Math.max(fontSizePt, span.fontSizePt);
    ascentPt = Math.max(ascentPt, vertical.ascentPt);
    descentPt = Math.min(descentPt, vertical.descentPt);
  };

  for (const segment of line.segments) {
    measure(spans[segment.runIndex] ?? fallback);
  }

  // Blank line: no run to measure, so the paragraph's own spans supply the leading.
  if (fontSizePt === 0) {
    for (const span of spans) measure(span);
  }

  // A paragraph with no runs at all still needs a line box: the engine default is the only face.
  if (fontSizePt === 0) {
    measure(fallback);
  }

  return { fontSizePt, ascentPt, descentPt };
}

/**
 * Space between a drop cap's right edge and the text of the lines it spans, in ems of the cap's own
 * size (#265).
 *
 * Proportional to the cap, not to the body: at a 0.5 in cap this is about 4 pt of air, which clears
 * the body text without the cap looking detached, and it stays right when the author changes the
 * cap's line count.
 */
export const DROPCAP_GAP_EM = 0.08;

/** A drop cap resolved for one paragraph: the glyph, its geometry and its resolved formatting. */
interface DropCap {
  /** The single code point taken out of the paragraph's body text. */
  readonly char: string;
  /** Size the cap is shaped at, points. */
  readonly fontSizePt: number;
  /** Advance of `char` at that size, points. */
  readonly advancePt: number;
  /** Left indent the cap's lines wrap against: `advancePt + DROPCAP_GAP_EM × fontSizePt`. */
  readonly indentPt: number;
  /** Ascent of the cap at its size: where its baseline sits inside the first line box, points. */
  readonly ascentPt: number;
  /** Vertical band the cap spans, points: `dropCapLines × paragraph pitch`. */
  readonly heightPt: number;
  /** The exact face that produced the cap, so the exporter embeds the same binary. */
  readonly face: FontFaceInfo;
  /** The cap's own character formatting, carrying the cap's resolved point size. */
  readonly style: ResolvedCharacterStyle;
}

/** The face reference a resolved character style asks for, as the registry spells it. */
function faceRefOf(style: ResolvedCharacterStyle): FontFaceRef {
  return {
    family: style.fontFamily,
    weight: style.fontWeight,
    style: style.italic ? "italic" : "normal",
  };
}

/**
 * The paragraph's first visible code point, if a drop cap may take it (#265).
 *
 * Only the very first code point can become a cap. A leading space, tab or hard break means the
 * paragraph does not open on a glyph, and taking a later one would leave the whitespace behind —
 * and make the cursor arithmetic off by more than the single code point it budgets for. Code
 * points, not UTF-16 units, so a surrogate pair is never split.
 */
function takeDropCapChar(paragraph: Paragraph): string | null {
  for (const run of paragraph.runs) {
    if (run.text.length === 0) continue;
    const first = Array.from(run.text)[0] as string;
    return first === "\n" || isWrapSpace(first) ? null : first;
  }
  return null;
}

/**
 * The same paragraph with the cap's one code point removed from its body text, on a copy.
 *
 * {@link takeDropCapChar} decides *which* code point that is; this removes exactly that one from
 * the first run that has text, so the breaker, the cursor arithmetic and the drawn runs all agree
 * that the paragraph is one code point shorter — and no run is ever emptied by more than that.
 */
function stripDropCap(paragraph: Paragraph): Paragraph {
  let stripped = false;
  return {
    ...paragraph,
    runs: paragraph.runs.map((run) => {
      if (stripped || run.text.length === 0) return run;
      stripped = true;
      return { ...run, text: Array.from(run.text).slice(1).join("") };
    }),
  };
}

/** {@link stripDropCap} for resolved spans: same code point, same run order, same faces. */
function stripDropCapSpans(spans: readonly SpanInfo[]): SpanInfo[] {
  let stripped = false;
  return spans.map((span) => {
    if (stripped || span.text.length === 0) return span;
    stripped = true;
    return { ...span, text: Array.from(span.text).slice(1).join("") };
  });
}

/**
 * Sizes and measures a drop cap for one paragraph (#265).
 *
 * The cap is sized so that its *cap height* — not its ascender, which reserves room for accents —
 * spans exactly `dropCapLines` baselines: `size × capHeightRatio = lines × pitch`, hence
 * `size = lines × pitch / capHeightRatio`. That is the same number as the conventional
 * `bodySize × (lines × pitch) / (capHeightRatio × bodySize)`, with the `bodySize` cancelled out.
 * `pitch` is the paragraph's own `lineHeight × bodySize`, so a cap always covers the lines it is
 * indented into whatever leading the author chose.
 *
 * Every number comes from {@link measureFace}, the one measurement authority: the canvas and the
 * PDF exporter read the size and advance the engine resolved here and never recover either from a
 * width.
 */
function dropCapFor(
  registry: FontRegistry,
  paragraphStyle: ResolvedParagraphStyle,
  bodySpan: SpanInfo | undefined,
  char: string,
): DropCap | null {
  const lines = paragraphStyle.dropCapLines;
  if (bodySpan === undefined || !(lines > 0)) return null;

  const bodySizePt = bodySpan.fontSizePt;
  const pitchPt = paragraphStyle.lineHeight * bodySizePt;
  const ratio = capHeightRatio(bodySpan.font);
  const fontSizePt = (lines * pitchPt) / ratio;
  // A corrupt face (no em square, non-finite metrics) must not poison every baseline below it.
  if (!(bodySizePt > 0) || !(pitchPt > 0) || !(ratio > 0) || !Number.isFinite(fontSizePt)) {
    return null;
  }

  const shaped = applyTextTransform(char, bodySpan.style.textTransform);
  const measured = measureFace(registry, faceRefOf(bodySpan.style), shaped, fontSizePt);
  const ascentPt = Number.isFinite(measured.vertical.ascentPt) ? measured.vertical.ascentPt : 0;
  const advancePt = trackedAdvancePt(
    measured.advancePt,
    measured.glyphCount,
    bodySpan.style.letterSpacingPt,
  );

  return {
    char: shaped,
    fontSizePt,
    advancePt,
    indentPt: advancePt + DROPCAP_GAP_EM * fontSizePt,
    ascentPt,
    heightPt: lines * pitchPt,
    face: measured.resolvedFace,
    style: { ...characterStyleOf(bodySpan.style), fontSizePt },
  };
}

/**
 * The cap as an ordinary {@link LayoutLine} (#265).
 *
 * Same precedent as the #261 continuation notice: the cap is text laid out by the same registry, the
 * same `measureFace` and the same resolved-face contract as body text, so the SVG canvas and the
 * PDF exporter draw it without knowing it exists. It sits at the column's — or the wrap segment's —
 * left edge with its baseline on the top of the first body line's box, so its ink hangs down into
 * the lines it spans.
 */
function dropCapLine(
  cap: DropCap,
  leftPt: number,
  lineTopPt: number,
  paragraphIndex: number,
): LayoutLine {
  const x = stableRound(leftPt);
  return {
    paragraphIndex,
    x,
    baselineY: stableRound(lineTopPt + cap.ascentPt),
    widthPt: cap.advancePt,
    runs: [
      {
        text: cap.char,
        x,
        widthPt: cap.advancePt,
        fontSizePt: cap.fontSizePt,
        letterSpacingPt: cap.style.letterSpacingPt,
        textTransform: cap.style.textTransform,
        color: cap.style.color,
        resolvedFace: cap.face,
        style: cap.style,
      },
    ],
    decorations: [],
  };
}

/** The breaker's per-line indents for a cap: `lines` lines stepping in by the cap's own indent. */
function dropCapLineIndents(cap: DropCap, lines: number): number[] {
  return Array.from({ length: lines }, () => cap.indentPt);
}

/**
 * The frame's content box, in page points, with padding already subtracted.
 *
 * `offsetX`/`offsetY` are the accumulated origin of the groups the frame is nested in: a group
 * child's own `x`/`y` are relative to its group (`apps/web/src/canvas/model.ts` recurses the same
 * way), so a grouped frame is only in page space once that origin is added. A zero offset — every
 * page-level frame — keeps the original arithmetic and therefore the original bytes.
 */
function contentBox(frame: TextFrameObject, offsetX = 0, offsetY = 0): ContentBox {
  const { paddingPt } = frame;
  const frameX = offsetX === 0 ? frame.x : frame.x + offsetX;
  const frameY = offsetY === 0 ? frame.y : frame.y + offsetY;
  return {
    left: frameX + paddingPt.left,
    top: frameY + paddingPt.top,
    width: Math.max(0, frame.width - paddingPt.left - paddingPt.right),
    height: Math.max(0, frame.height - paddingPt.top - paddingPt.bottom),
  };
}

/** A frame's content box, in page points, with padding already subtracted. */
interface ContentBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** Prefixes of the two automatic continuation notices (#261). */
const CONTINUED_ON_PREFIX = "Continued on page ";
const CONTINUED_FROM_PREFIX = "Continued from page ";

/**
 * The continuation copy a frame should print at its edges, decided from its chain neighbours.
 *
 * `layoutDocument` resolves this only for page frames in a chain of two or more, so the
 * unlinked/n=1 path never builds one and stays byte-identical. A notice is only requested when
 * the neighbouring frame sits on another page; the bottom one is dropped again if the story
 * turns out to end in this frame (nothing continues, so nothing to announce).
 */
interface ContinuedNoticeSpec {
  readonly top?: string;
  readonly bottom?: string;
}

/** One measured notice line and the vertical band it reserves, points. */
interface NoticeBand {
  readonly line: LayoutLine;
  readonly heightPt: number;
}

/**
 * Builds one automatic continuation notice as an ordinary {@link LayoutLine} (#261).
 *
 * The notice is not painted by the renderers: it is text laid out by the same registry, the same
 * `measureRun` and the same resolved-face contract as body text, so the SVG canvas and the PDF
 * exporter draw it without knowing it exists. Its face is the frame's body face requested
 * *italic*, which makes `resolvedFace.style` italic for both consumers (the canvas and the PDF
 * paint the resolved face, never a CSS slant). It reserves one line box at the frame edge it
 * announces — top for "Continued from", bottom for "Continued on" — and `layoutFrame` shrinks the
 * text content box by that band, so the notice never paints over body text.
 */
function continuationNotice(
  registry: FontRegistry,
  doc: Document,
  story: Document["stories"][string],
  content: ContentBox,
  text: string,
  edge: "top" | "bottom",
): NoticeBand {
  const paragraph = story.paragraphs[0];
  let fontSizePt: number = ENGINE_DEFAULTS.fontSizePt;
  let fontFamily: string = ENGINE_DEFAULTS.fontFamily;
  let fontWeight: 400 | 700 = ENGINE_DEFAULTS.fontWeight;
  let color: string = ENGINE_DEFAULTS.color;
  let lineHeight: number = ENGINE_DEFAULTS.lineHeight;
  let letterSpacingPt: number = ENGINE_DEFAULTS.letterSpacingPt;
  let textTransform: TextTransform = ENGINE_DEFAULTS.textTransform;

  if (paragraph !== undefined) {
    const style = resolveRunStyles(doc, paragraph)[0];
    if (style !== undefined) {
      fontSizePt = style.fontSizePt;
      fontFamily = style.fontFamily;
      fontWeight = style.fontWeight;
      color = style.color;
      letterSpacingPt = style.letterSpacingPt;
      textTransform = style.textTransform;
    }
    lineHeight = resolveParagraphStyle(doc, paragraph).lineHeight;
  }

  const requested: FontFaceRef = { family: fontFamily, weight: fontWeight, style: "italic" };
  const { info } = registry.resolveFace(requested);
  const font = registry.getFont(info);
  // A notice is a run like any other: the paragraph's own case and tracking are applied and
  // measured here, so the notice agrees with the body text it sits beside (#481).
  const shapedText = applyTextTransform(text, textTransform);
  const measured = measureRun(font, shapedText, fontSizePt);
  const advancePt = trackedAdvancePt(measured.advancePt, measured.glyphCount, letterSpacingPt);
  const ascentPt = Number.isFinite(measured.vertical.ascentPt) ? measured.vertical.ascentPt : 0;
  const heightPt = safeAdvance(
    Math.max(lineHeight * fontSizePt, ascentPt - measured.vertical.descentPt),
  );
  // Bottom-edge notices sit in the last line box of the content box, top-edge ones in the first.
  const boxTop = edge === "top" ? content.top : content.top + content.height - heightPt;
  const x = stableRound(content.left);
  const style: ResolvedCharacterStyle = {
    fontFamily: fontFamily,
    fontSizePt,
    fontWeight,
    italic: true,
    underline: false,
    strikethrough: false,
    letterSpacingPt,
    textTransform,
    color,
  };

  return {
    line: {
      // A notice is not story text: `layoutFrame` replaces this with the paragraph index of the
      // body line it sits beside, so a notice reads as part of the block it announces.
      paragraphIndex: 0,
      x,
      baselineY: stableRound(boxTop + ascentPt),
      widthPt: advancePt,
      runs: [
        {
          text: shapedText,
          x,
          widthPt: advancePt,
          fontSizePt,
          letterSpacingPt,
          textTransform,
          color,
          resolvedFace: info,
          style,
        },
      ],
      decorations: [],
    },
    heightPt,
  };
}

/** The frame's vertical alignment, as the document model declares it. */
type VerticalAlign = TextFrameObject["verticalAlign"];

/** Where one placed line sits vertically, so a column's block can be shifted afterwards. */
interface LineSlot {
  /** Index into the frame's column list. */
  readonly column: number;
  /** Top of the line box, page points. */
  readonly top: number;
  /** Height of the line box, points. */
  readonly height: number;
}

/**
 * Splits a content box into `columns` equal columns, gutter between them,
 * `(width − (columns − 1) × gutter) / columns` wide.
 *
 * `columns: 1` returns the content box itself (same reference, same numbers), which is what keeps
 * the single-column path byte-identical. A gutter wide enough to leave no column width collapses
 * every column onto the content box's left edge at zero width rather than pushing later columns
 * outside the frame: a single glyph still overflows such a column, which is the one overflow the
 * contract permits.
 */
function columnBoxes(content: ContentBox, columns: number, gutterPt: number): ContentBox[] {
  // Both inputs are attacker-controlled in a corrupt file: `columns` has no schema maximum and a
  // non-finite value would make `Array.from({ length: NaN })` return the empty array, leaving
  // `columns[0]` undefined for every caller. See `MAX_COLUMNS`.
  const requested = Number.isFinite(columns) ? Math.floor(columns) : 1;
  const count = Math.min(MAX_COLUMNS, Math.max(1, requested));
  if (count === 1) return [content];

  const width = (content.width - (count - 1) * gutterPt) / count;
  if (!(width > 0)) {
    return Array.from({ length: count }, () => ({
      left: content.left,
      top: content.top,
      width: 0,
      height: content.height,
    }));
  }

  return Array.from({ length: count }, (_unused, index) => ({
    left: content.left + index * (width + gutterPt),
    top: content.top,
    width,
    height: content.height,
  }));
}

/**
 * Clips every exclusion horizontally to `column`, dropping the ones the column does not overlap.
 *
 * `lineSegments` already clips segments to the column rect, so this only changes behaviour for
 * `top-and-bottom`, where an obstacle anywhere in the frame would otherwise block the whole
 * baseline: an object that sits in column 1 must not empty column 2.
 */
function clipExclusions(exclusions: readonly Exclusion[], column: ContentBox): Exclusion[] {
  const left = column.left;
  const right = column.left + column.width;
  const clipped: Exclusion[] = [];

  for (const exclusion of exclusions) {
    const xStart = Math.max(left, exclusion.rect.x);
    const xEnd = Math.min(right, exclusion.rect.x + exclusion.rect.width);
    if (xEnd - xStart <= FIT_EPSILON) continue;
    clipped.push({
      rect: {
        x: xStart,
        y: exclusion.rect.y,
        width: xEnd - xStart,
        height: exclusion.rect.height,
      },
      mode: exclusion.mode,
    });
  }

  return clipped;
}

/**
 * Applies the frame's vertical alignment to each column independently.
 *
 * A column's block is the span from its first line's box top to its last line's box bottom; the
 * shift is `(remaining / 2)` for `middle` and all of it for `bottom`, clamped at zero so a full or
 * overfull column is never pushed upward. Columns flagged in `skipColumns` (columns with active
 * wrap exclusions) stay top-aligned so post-hoc shifting cannot move lines onto an obstacle or away
 * from the horizontal segments they were broken against. `top` (and a single-line column that
 * already fills it) returns the lines untouched — object identity is preserved so the no-op path
 * allocates nothing and stays byte-identical.
 */
function alignColumnsVertically(
  lines: LayoutLine[],
  slots: readonly LineSlot[],
  columns: readonly ContentBox[],
  verticalAlign: VerticalAlign,
  skipColumns?: readonly boolean[],
): LayoutLine[] {
  if (verticalAlign === "top" || lines.length === 0) return lines;

  // Per column: the bottom of the lowest line box its block holds. Lines are placed top down, so
  // this is the end of the block; a column with no lines keeps −∞ and never shifts.
  const blockBottom = columns.map(() => Number.NEGATIVE_INFINITY);
  for (const slot of slots) {
    blockBottom[slot.column] = Math.max(blockBottom[slot.column] as number, slot.top + slot.height);
  }

  const deltas = columns.map((column, index) => {
    if (skipColumns?.[index] === true) return 0;
    const bottom = blockBottom[index] as number;
    if (!Number.isFinite(bottom)) return 0;
    const remaining = column.top + column.height - bottom;
    const shift = verticalAlign === "middle" ? remaining / 2 : remaining;
    return shift > FIT_EPSILON ? stableRound(shift) : 0;
  });

  if (deltas.every((delta) => delta === 0)) return lines;

  return lines.map((line, index) => {
    const delta = deltas[(slots[index] as LineSlot).column] as number;
    if (delta === 0) return line;
    return {
      ...line,
      baselineY: stableRound(line.baselineY + delta),
      decorations: line.decorations.map((decoration) => ({
        ...decoration,
        yPt: stableRound(decoration.yPt + delta),
      })),
    };
  });
}

/**
 * The no-exclusion path: breaks the whole story at the column width and stacks the lines.
 *
 * This is deliberately the #9 code, unchanged, so a document whose frames touch no wrap
 * exclusion produces exactly the numbers it did before #13 (the determinism guard is watching).
 * With `columns: 1` the column list holds the content box itself and the loop below is the same
 * single column it has always been; with more columns a line that does not fit the current column
 * moves to the top of the next one, so `hasOverflow` is set only when the last column is full.
 */
function layoutFlow(
  registry: FontRegistry,
  doc: Document,
  story: Document["stories"][string],
  markers: readonly (string | null)[],
  columns: readonly ContentBox[],
  verticalAlign: VerticalAlign,
  fallback: SpanInfo,
  ctx: TokenContext,
  pageIndex: number,
  frameId: string,
  pending: PendingWarning[],
  reportSubstitution: SubstitutionReporter,
  scale = 1,
): { lines: LayoutLine[]; hasOverflow: boolean; endCursor: FrameCursor | null } {
  const lines: LayoutLine[] = [];
  const slots: LineSlot[] = [];
  let columnIndex = 0;
  let column = columns[0] as ContentBox;
  let cursorY = column.top;
  let hasOverflow = false;
  let previousSpaceAfterPt = 0;
  let isFirstParagraph = true;
  let atColumnTop = true;
  let stopped = false;
  let endCursor: FrameCursor | null = null;

  for (let paragraphIndex = 0; paragraphIndex < story.paragraphs.length; paragraphIndex += 1) {
    if (stopped) break;

    const paragraph = story.paragraphs[paragraphIndex] as Paragraph;
    const paragraphStyle = resolveParagraphStyle(doc, paragraph);
    const marked = withListMarker(paragraph, markers[paragraphIndex] ?? null);
    const expandedParagraph = expandParagraph(marked, ctx, pageIndex, frameId, pending);
    const spans = resolveSpans(registry, doc, expandedParagraph, reportSubstitution, scale);

    // #265: a drop cap takes the paragraph's first visible code point, is sized to span
    // `dropCapLines` baselines and is removed from the body text so it is never drawn twice. A list
    // marker already owns the paragraph's first line, and a cap whose indent would leave no room for
    // text in the column is unusable — in both cases the first character stays in the body text and
    // the paragraph is laid out exactly as it was before this feature.
    const capChar =
      paragraphStyle.dropCapLines > 1 && (markers[paragraphIndex] ?? null) === null
        ? takeDropCapChar(expandedParagraph)
        : null;
    const measuredCap =
      capChar === null ? null : dropCapFor(registry, paragraphStyle, spans[0], capChar);
    const dropCap =
      measuredCap !== null && measuredCap.indentPt < column.width ? measuredCap : null;
    const bodyParagraph = dropCap === null ? expandedParagraph : stripDropCap(expandedParagraph);
    const bodySpans = dropCap === null ? spans : stripDropCapSpans(spans);

    const broken = breakStyledLines({
      spans: bodySpans,
      maxWidthPt: column.width,
      align: paragraphStyle.align,
      firstLineIndentPt: paragraphStyle.firstLineIndentPt,
      ...(dropCap === null
        ? {}
        : { lineIndentsPt: dropCapLineIndents(dropCap, paragraphStyle.dropCapLines) }),
    });

    // Paragraph spacing collapses to the larger of the two neighbours, and never applies at the
    // top of the frame or the top of a column (it would push text off a deliberate edge).
    if (!isFirstParagraph && !atColumnTop) {
      cursorY += Math.max(previousSpaceAfterPt, paragraphStyle.spaceBeforePt);
    }
    isFirstParagraph = false;
    previousSpaceAfterPt = paragraphStyle.spaceAfterPt;

    for (let lineIndex = 0; lineIndex < broken.length; lineIndex += 1) {
      const line = broken[lineIndex] as BrokenLine;
      const metrics = lineMetrics(line, spans, fallback);
      // A face with a corrupt `hhea`/`OS/2` can report non-finite vertical metrics; the baseline
      // must stay a finite number even then (the advance is guarded separately by `safeAdvance`).
      const ascentPt = Number.isFinite(metrics.ascentPt) ? metrics.ascentPt : 0;
      const lineHeightPt = safeAdvance(
        Math.max(
          paragraphStyle.lineHeight * metrics.fontSizePt,
          metrics.ascentPt - metrics.descentPt,
        ),
      );
      let lineTop = cursorY;

      // Fill order: this column top to bottom, then the next column's top, and so on.
      while (lineTop + lineHeightPt > column.top + column.height + FIT_EPSILON) {
        if (columnIndex + 1 >= columns.length) {
          hasOverflow = true;
          stopped = true;
          // Only the lines actually placed are consumed; the rest of this paragraph is the
          // cursor the chain (or the overflow badge) resumes from.
          endCursor = {
            paragraphIndex,
            charOffset:
              consumedCharOffset(bodyParagraph, broken.slice(0, lineIndex)) +
              (dropCap === null ? 0 : 1),
          };
          break;
        }
        columnIndex += 1;
        column = columns[columnIndex] as ContentBox;
        cursorY = column.top;
        lineTop = column.top;
        atColumnTop = true;
      }
      if (stopped) break;

      // #265: the cap is pushed immediately before the paragraph's first body line, in the column
      // that line actually landed in, so a paragraph that starts a later column keeps its cap at
      // that column's left edge. Its slot carries the band the cap spans, which is the only place
      // vertical alignment can learn the cap's height (the cap line itself is ink, not leading).
      if (dropCap !== null && lineIndex === 0) {
        lines.push(dropCapLine(dropCap, column.left, lineTop, paragraphIndex));
        slots.push({ column: columnIndex, top: lineTop, height: dropCap.heightPt });
      }

      const x = stableRound(column.left + line.xOffsetPt);
      const baselineY = stableRound(lineTop + ascentPt);
      const runs: LayoutRun[] = [];
      const placedDecorations: PlacedDecoration[] = [];

      line.segments.forEach((segment) => {
        // The *run's* index, not the position of the segment on the line: `mergeAdjacentDecorations`
        // merges rules of consecutive runs, and passing the array index would report an undecorated
        // run between two underlined ones as adjacent, folding one rule across a plain gap.
        const runIndex = segment.runIndex;
        const span = spans[runIndex] ?? fallback;
        const runX = stableRound(x + segment.x);
        runs.push({
          text: segment.text,
          x: runX,
          widthPt: segment.widthPt,
          fontSizePt: span.fontSizePt,
          letterSpacingPt: span.style.letterSpacingPt,
          textTransform: span.style.textTransform,
          color: span.style.color,
          resolvedFace: span.face,
          style: characterStyleOf(span.style),
          ...(span.link === undefined ? {} : { link: span.link }),
        });

        // Decorations are measured per run, then merged per line: the rule under a phrase belongs
        // to the phrase, not to the run boundaries shaping happens to produce.
        for (const decoration of decorationSegments(
          { baselineY },
          { x: runX, widthPt: segment.widthPt },
          span.font,
          span.style,
        )) {
          placedDecorations.push({ runIndex, segment: decoration });
        }
      });

      lines.push({
        paragraphIndex,
        x,
        baselineY,
        widthPt: line.widthPt,
        runs,
        decorations: mergeAdjacentDecorations(placedDecorations),
      });
      slots.push({ column: columnIndex, top: lineTop, height: lineHeightPt });

      cursorY = lineTop + lineHeightPt;
      atColumnTop = false;
    }
  }

  return {
    lines: alignColumnsVertically(lines, slots, columns, verticalAlign),
    hasOverflow,
    endCursor,
  };
}

/** One shaped code point on the wrap path, carrying the run it came from. */
interface WrapCell {
  readonly ch: string;
  readonly widthPt: number;
  readonly runIndex: number;
}

/** A word, a run of spaces, or a hard line break — the wrap path's token stream. */
type WrapToken =
  | { readonly kind: "word"; readonly cells: readonly WrapCell[]; readonly widthPt: number }
  | { readonly kind: "space"; readonly widthPt: number; readonly count: number }
  | { readonly kind: "hard" };

/** Everything the wrap path needs for one paragraph, resolved once. */
interface WrapParagraphPlan {
  readonly style: ResolvedParagraphStyle;
  /** The paragraph with tokens expanded; the chain cache keeps this text, not the plan. */
  readonly expanded: Paragraph;
  readonly spans: readonly SpanInfo[];
  readonly tokens: readonly WrapToken[];
  /** One baseline's pitch: `lineHeight × largest size`, never below the face's glyph box. */
  readonly pitch: number;
  /** Largest ascent in the paragraph; used for blank lines. */
  readonly ascentPt: number;
  /**
   * The paragraph's drop cap (#265), present only when the paragraph may show one in this frame —
   * that is, when it *starts* here and its indent leaves room for text. Its code point is already
   * removed from `spans` and `tokens`, which is why the cursor arithmetic in this filler adds one
   * back when the plan has a cap.
   */
  readonly dropCap?: DropCap;
  /**
   * Warnings the plan produced (token expansion) and faces the fallback table substituted. Held
   * here, not pushed globally, until this frame actually places a line of the paragraph: a
   * paragraph planned only to test whether it fits must not attribute its warnings to a frame that
   * never shows it.
   */
  readonly warnings: readonly PendingWarning[];
  readonly substituted: readonly { readonly requested: FontFaceRef; readonly resolved: string }[];
}

/** One word (or word fragment) placed on a line. */
interface WrapPiece {
  readonly runIndex: number;
  readonly text: string;
  readonly widthPt: number;
  /** Width of the inter-word gap before this piece (0 for the first piece or a split fragment). */
  readonly gapBeforePt: number;
  /** Number of space characters in that gap, for justify. */
  readonly gapBeforeCount: number;
}

/** What one call to the wrap-path filler placed. */
interface FillResult {
  readonly pieces: readonly WrapPiece[];
  readonly widthPt: number;
  readonly gapCount: number;
  readonly nextTokenIndex: number;
  readonly nextCellOffset: number;
  readonly hardBreak: boolean;
  readonly endedParagraph: boolean;
}

/** True for the whitespace the breaker treats as an inter-word gap. */
function isWrapSpace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

/** U+00AD SOFT HYPHEN: never rendered by the breaker, so never present in a segment's text. */
const SOFT_HYPHEN_CHAR = "\u00AD";

/** One paragraph's laid-out text, split into code points so a char offset counts code points. */
function paragraphCodePoints(paragraph: Paragraph): string[] {
  const chars: string[] = [];
  for (const run of paragraph.runs) {
    for (const ch of run.text) chars.push(ch);
  }
  return chars;
}

/**
 * Advances `pos` through `source` by the exact text of one broken line.
 *
 * The breaker drops inter-word spaces between segments, trailing whitespace at a break, soft
 * hyphens and the `\n` that ends a hard break, so the line's `segments[*].text` is a subsequence of
 * the source. Walking the source and skipping anything the line omitted recovers the source offset
 * at the line's end without re-breaking — the flow path's cursor is exact for ordinary prose, and a
 * skipped whitespace, soft hyphen or newline can only leave the cursor on a character boundary,
 * never mid-glyph.
 *
 * The newline matters: a line ended by `\n` carries `endsWithHardBreak`, and the `\n` itself
 * belongs to no segment. Consuming it here (with the whitespace the breaker dropped before it) is
 * what stops `endCursor.charOffset` stalling *on* the break, which would make the next frame
 * resume by emitting the line it should have started after.
 */
function advanceOverLine(source: readonly string[], pos: number, line: BrokenLine): number {
  let cursor = pos;
  for (const segment of line.segments) {
    for (const ch of segment.text) {
      while (
        cursor < source.length &&
        source[cursor] !== ch &&
        (isWrapSpace(source[cursor] as string) || source[cursor] === SOFT_HYPHEN_CHAR)
      ) {
        cursor += 1;
      }
      if (cursor < source.length && source[cursor] === ch) cursor += 1;
    }
  }
  // Trailing whitespace and soft hyphens the breaker dropped, then the hard break itself. Only a
  // line the breaker actually ended on a `\n` may consume one: a soft break stops before a space
  // or word, and eating a newline there would swallow the next line's first character.
  while (
    cursor < source.length &&
    (isWrapSpace(source[cursor] as string) || source[cursor] === SOFT_HYPHEN_CHAR)
  ) {
    cursor += 1;
  }
  if (line.endsWithHardBreak && cursor < source.length && source[cursor] === "\n") cursor += 1;
  return cursor;
}

/** The cursor after `placed` lines of `paragraph`, trailing whitespace skipped. */
function consumedCharOffset(paragraph: Paragraph, placed: readonly BrokenLine[]): number {
  const source = paragraphCodePoints(paragraph);
  let pos = 0;
  for (const line of placed) pos = advanceOverLine(source, pos, line);
  while (
    pos < source.length &&
    (isWrapSpace(source[pos] as string) || source[pos] === SOFT_HYPHEN_CHAR)
  ) {
    pos += 1;
  }
  return pos;
}

/** Code points a wrap token occupies in its paragraph's laid-out text. */
function tokenLength(token: WrapToken): number {
  switch (token.kind) {
    case "word":
      return token.cells.length;
    case "space":
      return token.count;
    case "hard":
      return 1;
  }
}

/** The character offset a `(tokenIndex, cellOffset)` filler position corresponds to. */
function tokenCharOffset(
  tokens: readonly WrapToken[],
  tokenIndex: number,
  cellOffset: number,
): number {
  let offset = 0;
  for (let index = 0; index < tokenIndex && index < tokens.length; index += 1) {
    offset += tokenLength(tokens[index] as WrapToken);
  }
  return offset + cellOffset;
}

/** The inverse of {@link tokenCharOffset}: where a filler should resume in a paragraph. */
function tokenPositionAt(
  tokens: readonly WrapToken[],
  charOffset: number,
): { tokenIndex: number; cellOffset: number } {
  let remaining = charOffset;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as WrapToken;
    if (remaining <= 0) return { tokenIndex: index, cellOffset: 0 };
    const length = tokenLength(token);
    if (remaining < length) {
      // Only a word can be entered mid-token; entering whitespace means sitting before the next.
      return token.kind === "word"
        ? { tokenIndex: index, cellOffset: remaining }
        : { tokenIndex: index + 1, cellOffset: 0 };
    }
    remaining -= length;
  }
  return { tokenIndex: tokens.length, cellOffset: 0 };
}

/** Per-frame state carried down a linked chain (#12). */
interface ChainLayoutContext {
  /** Where this frame resumes. `paragraphIndex` past the last paragraph means the story is done. */
  readonly start: FrameCursor;
  /**
   * Expanded paragraphs, keyed by index, cached for the whole chain: a paragraph is expanded once,
   * in the frame where it begins, and a later frame reuses that text (see the token rule above).
   */
  readonly expanded: Map<number, Paragraph>;
}

/** Shapes a paragraph into word/space/hard-break tokens, preserving run boundaries. */
function wrapTokens(spans: readonly SpanInfo[]): WrapToken[] {
  const tokens: WrapToken[] = [];
  let word: WrapCell[] = [];
  let spaces: WrapCell[] = [];

  const flushWord = (): void => {
    if (word.length === 0) return;
    let widthPt = 0;
    for (const cell of word) widthPt += cell.widthPt;
    tokens.push({ kind: "word", cells: word, widthPt });
    word = [];
  };
  const flushSpaces = (): void => {
    if (spaces.length === 0) return;
    let widthPt = 0;
    for (const cell of spaces) widthPt += cell.widthPt;
    tokens.push({ kind: "space", widthPt, count: spaces.length });
    spaces = [];
  };

  spans.forEach((span, runIndex) => {
    for (const cell of shapeText(
      span.font,
      span.text,
      span.fontSizePt,
      span.letterSpacingPt ?? 0,
    )) {
      const wrapCell: WrapCell = { ch: cell.ch, widthPt: cell.widthPt, runIndex };
      if (wrapCell.ch === "\n") {
        flushWord();
        flushSpaces();
        tokens.push({ kind: "hard" });
      } else if (isWrapSpace(wrapCell.ch)) {
        flushWord();
        spaces.push(wrapCell);
      } else {
        flushSpaces();
        word.push(wrapCell);
      }
    }
  });

  flushWord();
  flushSpaces();
  return tokens;
}

/**
 * Fills one horizontal segment with as much of the paragraph as fits.
 *
 * Greedy at word granularity: a word moves to the next segment (or baseline) rather than being
 * split, and is only split when it cannot fit a segment on its own — the same policy as
 * `breakStyledLines`.
 */
function fillSegment(
  plan: WrapParagraphPlan,
  tokenIndex: number,
  cellOffset: number,
  availableWidthPt: number,
): FillResult {
  const pieces: WrapPiece[] = [];
  let widthPt = 0;
  let gapCount = 0;
  let pendingGap: { widthPt: number; count: number } | null = null;
  let hardBreak = false;

  const addCells = (
    cells: readonly WrapCell[],
    gap: { widthPt: number; count: number } | null,
  ): void => {
    cells.forEach((cell, index) => {
      const gapBeforePt = index === 0 && gap !== null ? gap.widthPt : 0;
      const gapBeforeCount = index === 0 && gap !== null ? gap.count : 0;
      if (index === 0) {
        widthPt += gapBeforePt;
        gapCount += gapBeforeCount;
      }
      const previous = pieces[pieces.length - 1];
      if (previous !== undefined && gapBeforePt === 0 && previous.runIndex === cell.runIndex) {
        pieces[pieces.length - 1] = {
          runIndex: previous.runIndex,
          text: previous.text + cell.ch,
          widthPt: previous.widthPt + cell.widthPt,
          gapBeforePt: previous.gapBeforePt,
          gapBeforeCount: previous.gapBeforeCount,
        };
      } else {
        pieces.push({
          runIndex: cell.runIndex,
          text: cell.ch,
          widthPt: cell.widthPt,
          gapBeforePt,
          gapBeforeCount,
        });
      }
      widthPt += cell.widthPt;
    });
  };

  while (tokenIndex < plan.tokens.length) {
    const token = plan.tokens[tokenIndex];
    if (token === undefined) break;

    if (token.kind === "hard") {
      tokenIndex += 1;
      hardBreak = true;
      break;
    }

    if (token.kind === "space") {
      // Leading whitespace on an empty line is dropped, exactly like trailing whitespace.
      if (pieces.length > 0) pendingGap = { widthPt: token.widthPt, count: token.count };
      tokenIndex += 1;
      continue;
    }

    const remaining = token.cells.slice(cellOffset);
    let remainingWidthPt = 0;
    for (const cell of remaining) remainingWidthPt += cell.widthPt;
    const gap = pieces.length > 0 ? pendingGap : null;
    const gapWidthPt = gap?.widthPt ?? 0;

    if (widthPt + gapWidthPt + remainingWidthPt <= availableWidthPt + FIT_EPSILON) {
      addCells(remaining, gap);
      pendingGap = null;
      tokenIndex += 1;
      cellOffset = 0;
      continue;
    }

    if (pieces.length === 0) {
      // A word that cannot fit an empty segment is split with the flow breaker's own rules
      // (`splitWordCells`: last `BREAK_AFTER` opportunity, then the longest prefix that fits), so a
      // URL breaks after `/` and a soft hyphen is an opportunity here exactly as it is there.
      // Unlike the flow path, no glyph is forced in: a sliver beside an exclusion is not a column,
      // and painting one glyph into it would draw over the obstacle. Nothing is placed, the caller
      // skips this segment (or advances the baseline when none can take a glyph), and a frame whose
      // text never lands reports `hasOverflow`.
      const { head, tail } = splitWordCells(remaining, availableWidthPt, {
        allowOverflowGlyph: false,
      });
      if (head.length === 0) break;
      addCells(head, null);
      const consumed = cellOffset + head.length;
      if (tail.length === 0) {
        tokenIndex += 1;
        cellOffset = 0;
      } else {
        cellOffset = consumed;
      }
      break;
    }

    // The line has content: leave the word for the next segment/baseline.
    break;
  }

  return {
    pieces,
    widthPt,
    gapCount,
    nextTokenIndex: tokenIndex,
    nextCellOffset: cellOffset,
    hardBreak,
    endedParagraph: tokenIndex >= plan.tokens.length && cellOffset === 0,
  };
}

/** Intersects two sorted segment lists, keeping the overlap of every pair. */
function intersectSegments(a: readonly LineSegment[], b: readonly LineSegment[]): LineSegment[] {
  const out: LineSegment[] = [];
  for (const left of a) {
    for (const right of b) {
      const xStart = Math.max(left.xStart, right.xStart);
      const xEnd = Math.min(left.xEnd, right.xEnd);
      if (xEnd - xStart > FIT_EPSILON) out.push({ xStart, xEnd });
    }
  }
  return out;
}

/** True when an exclusion can affect any line inside this content box. */
function exclusionTouches(rect: Exclusion["rect"], content: ContentBox): boolean {
  return (
    rect.x + rect.width > content.left + FIT_EPSILON &&
    rect.x < content.left + content.width - FIT_EPSILON &&
    rect.y + rect.height > content.top + FIT_EPSILON &&
    rect.y < content.top + content.height - FIT_EPSILON
  );
}

/**
 * The exclusion path: text flows left-to-right through each baseline's segments, then down.
 *
 * Each segment gets one baseline's worth of text. If a word does not fit the current segment it is
 * offered to the next segment on the same baseline; when no segment on that baseline can take it,
 * the next baseline is tried. A baseline completely blocked by a `top-and-bottom` exclusion is
 * skipped (its pitch is still consumed), which is what keeps text above and below the object.
 *
 * Paragraphs are expanded (#14) before they are shaped, so the wrap measures the text the reader
 * will see. Plans are built on first use, so a paragraph after an overflow point reports no
 * merge-field warnings, exactly like the flow path.
 */
function layoutWrapped(
  registry: FontRegistry,
  doc: Document,
  story: Document["stories"][string],
  markers: readonly (string | null)[],
  columns: readonly ContentBox[],
  verticalAlign: VerticalAlign,
  fallback: SpanInfo,
  exclusions: readonly Exclusion[],
  ctx: TokenContext,
  pageIndex: number,
  frameId: string,
  pending: PendingWarning[],
  reportSubstitution: SubstitutionReporter,
  chain?: ChainLayoutContext,
  scale = 1,
): { lines: LayoutLine[]; hasOverflow: boolean; endCursor: FrameCursor | null } {
  // Exclusions are clipped to each column once, up front: a `top-and-bottom` object inside column
  // 1 must not empty column 2. With a single column they are used verbatim, so that path is the
  // #13 code unchanged.
  const perColumn = columns.map((column) => {
    const clipped = columns.length === 1 ? exclusions : clipExclusions(exclusions, column);
    return {
      rect: { x: column.left, y: column.top, width: column.width, height: column.height },
      boundingBoxRects: clipped
        .filter((exclusion) => exclusion.mode === "bounding-box")
        .map((exclusion) => exclusion.rect),
      topAndBottomRects: clipped
        .filter((exclusion) => exclusion.mode === "top-and-bottom")
        .map((exclusion) => exclusion.rect),
    };
  });

  type ColumnSetup = (typeof perColumn)[number];

  const plans = new Map<number, WrapParagraphPlan>();
  /**
   * Builds (once per paragraph) the wrap plan for `index`.
   *
   * `startWidthPt` is the width the paragraph's first line will be offered — its column's width.
   * It decides only whether a drop cap (#265) is usable: a cap whose indent would leave no room
   * for text is not placed, and its code point stays in the body text. The first call for a
   * paragraph wins (the cache ignores the width), which is exactly right — a paragraph begins in
   * one column per frame, and a chain continuation passes `0` so it never re-caps a paragraph whose
   * cap an earlier frame already placed.
   */
  const planAt = (index: number, startWidthPt: number): WrapParagraphPlan => {
    const cached = plans.get(index);
    if (cached !== undefined) return cached;

    const paragraph = story.paragraphs[index] as Paragraph;
    const style = resolveParagraphStyle(doc, paragraph);
    // On a chain, a paragraph is expanded once — in the frame where it *first places a line* — and
    // every later frame reuses that text, which is what makes a split paragraph show one page
    // number. Caching here would be wrong: this paragraph may not fit this frame at all.
    //
    // Planning is also the only step that can warn (unknown merge field, substituted face), and a
    // plan exists before the vertical fit test: so both are buffered on the plan and flushed by
    // `flushPlanWarnings` when a line actually places. Otherwise a frame that cannot show the
    // paragraph at all still claims its warnings.
    const bufferedWarnings: PendingWarning[] = [];
    const substituted: { requested: FontFaceRef; resolved: string }[] = [];
    const marked = withListMarker(paragraph, markers[index] ?? null);
    const expanded =
      chain?.expanded.get(index) ??
      expandParagraph(marked, ctx, pageIndex, frameId, bufferedWarnings);
    const spans = resolveSpans(
      registry,
      doc,
      expanded,
      (requested, resolved) => substituted.push({ requested, resolved }),
      scale,
    );

    let fontSizePt = 0;
    let ascentPt = 0;
    let descentPt = 0;
    for (const span of spans) {
      const vertical = verticalMetrics(span.font, span.fontSizePt);
      fontSizePt = Math.max(fontSizePt, span.fontSizePt);
      ascentPt = Math.max(ascentPt, vertical.ascentPt);
      descentPt = Math.min(descentPt, vertical.descentPt);
    }
    if (fontSizePt === 0) {
      const vertical = verticalMetrics(fallback.font, fallback.fontSizePt);
      fontSizePt = fallback.fontSizePt;
      ascentPt = vertical.ascentPt;
      descentPt = vertical.descentPt;
    }

    // #265, same rules as the flow path: a marker owns the first line, and a cap that would not
    // leave room for text in the width the paragraph starts in is unusable (its code point stays
    // in the body text). `pitch` is measured from the unstripped spans; the cap never changes the
    // paragraph's leading, only the glyph it takes out and the indent of its first lines.
    const capChar =
      style.dropCapLines > 1 && (markers[index] ?? null) === null
        ? takeDropCapChar(expanded)
        : null;
    const measuredCap = capChar === null ? null : dropCapFor(registry, style, spans[0], capChar);
    const dropCap =
      measuredCap !== null && measuredCap.indentPt < startWidthPt ? measuredCap : undefined;
    // `expanded` stays whole: it is what the chain cache stores and what a later frame resumes in,
    // so its character offsets keep counting the cap. Only the shaped text and its tokens lose the
    // code point.
    const shapedSpans = dropCap === undefined ? spans : stripDropCapSpans(spans);

    const plan: WrapParagraphPlan = {
      style,
      expanded,
      spans: shapedSpans,
      tokens: wrapTokens(shapedSpans),
      pitch: safeAdvance(Math.max(style.lineHeight * fontSizePt, ascentPt - descentPt)),
      ascentPt,
      ...(dropCap === undefined ? {} : { dropCap }),
      warnings: bufferedWarnings,
      substituted,
    };
    plans.set(index, plan);
    return plan;
  };

  /**
   * Publishes a plan's buffered warnings, once, at the moment the frame first places a line of it.
   * A plan that never places anything stays silent (its warnings belong to the frame that does).
   */
  const flushedPlans = new Set<number>();
  const flushPlanWarnings = (index: number, plan: WrapParagraphPlan): void => {
    if (flushedPlans.has(index)) return;
    flushedPlans.add(index);
    pending.push(...plan.warnings);
    for (const substitution of plan.substituted) {
      reportSubstitution(substitution.requested, substitution.resolved);
    }
  };

  const segmentsAt = (index: number, yTopPt: number, yBottomPt: number): LineSegment[] => {
    const setup = perColumn[index] as ColumnSetup;
    const bounding = lineSegments(
      yTopPt,
      yBottomPt,
      setup.rect,
      setup.boundingBoxRects,
      "bounding-box",
    );
    if (setup.topAndBottomRects.length === 0) return bounding;
    const topAndBottom = lineSegments(
      yTopPt,
      yBottomPt,
      setup.rect,
      setup.topAndBottomRects,
      "top-and-bottom",
    );
    return intersectSegments(bounding, topAndBottom);
  };

  const lines: LayoutLine[] = [];
  const slots: LineSlot[] = [];
  let columnIndex = 0;
  let column = columns[0] as ContentBox;
  let cursorY = column.top;
  let paragraphIndex = chain?.start.paragraphIndex ?? 0;
  let tokenIndex = 0;
  let cellOffset = 0;
  let previousSpaceAfterPt = 0;
  let isFirstParagraph = true;
  let atColumnTop = true;
  let hasOverflow = false;
  // Fully blocked bands spent in the current column; see `MAX_BLOCKED_BANDS`.
  let blockedBands = 0;

  // Resuming mid-paragraph: convert the character cursor back into a filler position, and do not
  // treat this continuation line as the paragraph's first (no first-line indent, no spaceBefore).
  let isContinuation = false;
  if (
    chain !== undefined &&
    chain.start.charOffset > 0 &&
    paragraphIndex < story.paragraphs.length
  ) {
    // `0` width: a continuation must never re-cap a paragraph whose cap an earlier frame placed, so
    // this plan is built with its tokens whole and the chain cursor is used as it stands.
    const startPlan = planAt(paragraphIndex, 0);
    const position = tokenPositionAt(startPlan.tokens, chain.start.charOffset);
    tokenIndex = position.tokenIndex;
    cellOffset = position.cellOffset;
    isContinuation = true;
  }

  outer: while (paragraphIndex < story.paragraphs.length) {
    // The column's width is what the paragraph's first line is offered; it decides whether a drop
    // cap (#265) leaves room for text beside it.
    const plan = planAt(paragraphIndex, column.width);

    if (!isFirstParagraph && !atColumnTop) {
      cursorY += Math.max(previousSpaceAfterPt, plan.style.spaceBeforePt);
    }
    isFirstParagraph = false;
    previousSpaceAfterPt = plan.style.spaceAfterPt;
    let firstLine = !isContinuation;
    // Baselines this paragraph has placed in this frame; the cap's indent applies to the first
    // `dropCapLines` of them, counted per baseline (a band split by an exclusion still advances
    // the paragraph by one line, exactly like `layoutFlow`'s line index).
    let paragraphLineIndex = 0;
    let capDrawn = false;

    for (;;) {
      // The slice an exclusion is asked about is the tallest line this paragraph can produce
      // (`plan.pitch`), because the line's own leading is only known once its text is filled — and
      // it can never exceed that pitch. A slice that fits therefore keeps any placed line inside
      // the column and clear of every obstacle the slice avoids. The cursor then advances by the
      // line's *own* leading (see `lineHeightPt` below), which is `layoutFlow`'s rule.
      const bandBottomPt = cursorY + plan.pitch;
      if (bandBottomPt > column.top + column.height + FIT_EPSILON) {
        // This column is full: continue at the top of the next one, or overflow on the last.
        if (columnIndex + 1 < columns.length) {
          columnIndex += 1;
          column = columns[columnIndex] as ContentBox;
          cursorY = column.top;
          atColumnTop = true;
          blockedBands = 0;
          continue;
        }
        hasOverflow = true;
        break outer;
      }

      const segments = segmentsAt(columnIndex, cursorY, bandBottomPt);
      if (segments.length === 0) {
        // Fully blocked band: consume its pitch and try the next one. `MIN_LINE_ADVANCE_PT` makes
        // that terminate, but a corrupt frame thousands of points tall could still ask for a very
        // large number of bands, so one column may spend only `MAX_BLOCKED_BANDS` of them before
        // the frame is declared full.
        blockedBands += 1;
        if (blockedBands > MAX_BLOCKED_BANDS) {
          hasOverflow = true;
          break outer;
        }
        cursorY += plan.pitch;
        continue;
      }

      let paragraphDone = false;
      let placedAny = false;
      // Tallest line placed on this baseline, across the segments it used; 0 means none landed.
      let baselineHeightPt = 0;

      for (const segment of segments) {
        const segmentWidthPt = segment.xEnd - segment.xStart;
        // #265: the cap's indent governs the paragraph's first `dropCapLines` baselines and
        // supersedes `firstLineIndentPt` (the cap already owns the first line's left edge). A
        // segment narrower than the indent is skipped by the clamp below, exactly as before, and
        // the cap line is only drawn where the text beside it actually landed.
        const capIndentPt =
          plan.dropCap !== undefined && paragraphLineIndex < plan.style.dropCapLines
            ? plan.dropCap.indentPt
            : 0;
        const rawIndentPt =
          capIndentPt > 0 ? capIndentPt : firstLine ? plan.style.firstLineIndentPt : 0;
        const indentPt = Number.isFinite(rawIndentPt)
          ? Math.max(0, Math.min(rawIndentPt, segmentWidthPt))
          : 0;
        const availableWidthPt = segmentWidthPt - indentPt;
        if (availableWidthPt <= FIT_EPSILON) continue;

        const filled = fillSegment(plan, tokenIndex, cellOffset, availableWidthPt);
        tokenIndex = filled.nextTokenIndex;
        cellOffset = filled.nextCellOffset;
        // A hard break ends this baseline (and leaves justify ragged) without ending the
        // paragraph: any text after `\n` continues on the next baseline, and a trailing `\n`
        // leaves `tokenIndex === plan.tokens.length` so the next baseline emits a trailing empty
        // line matching `layoutFlow`.
        const lineEnded = filled.hardBreak || filled.endedParagraph;
        if (filled.pieces.length === 0 && !lineEnded) continue;

        const effectiveAlign =
          plan.style.align === "justify" && lineEnded ? "left" : plan.style.align;
        const alignment = alignLine(
          filled.widthPt,
          availableWidthPt,
          effectiveAlign,
          filled.gapCount,
        );

        const lineX = stableRound(segment.xStart + indentPt + alignment.xOffsetPt);
        let naturalX = 0;
        let gapsSoFar = 0;
        let usedFontSizePt = 0;
        let usedAscentPt = 0;
        let usedDescentPt = 0;

        for (const piece of filled.pieces) {
          const span = plan.spans[piece.runIndex] ?? fallback;
          const vertical = verticalMetrics(span.font, span.fontSizePt);
          usedFontSizePt = Math.max(usedFontSizePt, span.fontSizePt);
          usedAscentPt = Math.max(usedAscentPt, vertical.ascentPt);
          usedDescentPt = Math.min(usedDescentPt, vertical.descentPt);
        }
        // A blank line (a hard break with nothing on it) has no text to measure: it keeps the
        // paragraph's tallest ascent and pitch, so it never shrinks to the fallback's metrics.
        const blankLine = usedFontSizePt === 0;
        if (usedAscentPt === 0 || !Number.isFinite(usedAscentPt)) usedAscentPt = plan.ascentPt;
        if (!Number.isFinite(usedAscentPt)) usedAscentPt = 0;

        // The line advances by its own leading — its largest size times the paragraph's line
        // height, never below its own glyph box — exactly as `layoutFlow` measures a line. The
        // paragraph's `plan.pitch` is only the bound the exclusion slice above is asked with.
        const lineHeightPt = blankLine
          ? plan.pitch
          : safeAdvance(
              Math.max(plan.style.lineHeight * usedFontSizePt, usedAscentPt - usedDescentPt),
            );

        const baselineY = stableRound(cursorY + usedAscentPt);
        const runs: LayoutRun[] = [];
        const placedDecorations: PlacedDecoration[] = [];

        for (const piece of filled.pieces) {
          naturalX += piece.gapBeforePt;
          gapsSoFar += piece.gapBeforeCount;
          const runX = stableRound(lineX + naturalX + alignment.extraPerGapPt * gapsSoFar);
          naturalX += piece.widthPt;
          const span = plan.spans[piece.runIndex] ?? fallback;

          runs.push({
            // The soft hyphen is an opportunity, never a glyph: the breaker honours it, the reader
            // never sees it (the flow path strips it in `finalizeLine`; this is the same rule).
            text: stripSoftHyphens(piece.text),
            x: runX,
            widthPt: stableRound(piece.widthPt),
            fontSizePt: span.fontSizePt,
            letterSpacingPt: span.style.letterSpacingPt,
            textTransform: span.style.textTransform,
            color: span.style.color,
            resolvedFace: span.face,
            style: characterStyleOf(span.style),
            ...(span.link === undefined ? {} : { link: span.link }),
          });

          for (const decoration of decorationSegments(
            { baselineY },
            { x: runX, widthPt: piece.widthPt },
            span.font,
            span.style,
          )) {
            placedDecorations.push({ runIndex: piece.runIndex, segment: decoration });
          }
        }

        // #265: the cap sits beside the first line of body text that actually landed on this band,
        // at the segment's left edge (the column's own left edge when no exclusion split it), with
        // its baseline on the band's box top — the same geometry as the flow path's cap line. It is
        // pushed first so it precedes line 0 in reading order.
        if (plan.dropCap !== undefined && !capDrawn) {
          lines.push(dropCapLine(plan.dropCap, segment.xStart, cursorY, paragraphIndex));
          slots.push({ column: columnIndex, top: cursorY, height: plan.dropCap.heightPt });
          capDrawn = true;
        }

        lines.push({
          paragraphIndex,
          x: lineX,
          baselineY,
          widthPt: stableRound(filled.widthPt),
          runs,
          decorations: mergeAdjacentDecorations(placedDecorations),
        });
        slots.push({ column: columnIndex, top: cursorY, height: lineHeightPt });
        baselineHeightPt = Math.max(baselineHeightPt, lineHeightPt);

        placedAny = true;
        firstLine = false;
        atColumnTop = false;
        blockedBands = 0;
        // The paragraph is visible here, so its plan's warnings belong to this frame.
        flushPlanWarnings(paragraphIndex, plan);
        // First line of this paragraph placed anywhere in the chain: freeze the expansion now.
        if (chain !== undefined && !chain.expanded.has(paragraphIndex)) {
          chain.expanded.set(paragraphIndex, plan.expanded);
        }

        if (filled.hardBreak) {
          break;
        }
        if (filled.endedParagraph) {
          paragraphDone = true;
          break;
        }
      }

      // One baseline advances by the leading of the tallest line it placed — the same rule
      // `layoutFlow` applies per line, so a paragraph's tallest line only pads the slices asked
      // about, never the vertical rhythm of the short lines below it. If nothing landed, the whole
      // pitch is consumed to keep the loop moving.
      cursorY += baselineHeightPt > 0 ? baselineHeightPt : plan.pitch;
      // The cap's band is counted per baseline that actually carried text (#265).
      if (placedAny) paragraphLineIndex += 1;

      if (paragraphDone) {
        paragraphIndex += 1;
        tokenIndex = 0;
        cellOffset = 0;
        isContinuation = false;
        break;
      }
      if (!placedAny) {
        // Every segment was narrower than the indent; the pitch advance above prevents a spin.
        continue;
      }
    }
  }

  let endCursor: FrameCursor | null = null;
  if (paragraphIndex < story.paragraphs.length) {
    // Only a paragraph this frame actually entered has a plan; a paragraph it never reached starts
    // at offset 0, and planning it here would expand its tokens with the wrong page's context.
    let charOffset = 0;
    if (tokenIndex > 0 || cellOffset > 0) {
      const plan = planAt(paragraphIndex, column.width);
      // #265: the plan's tokens lost the cap's code point, but the chain cursor counts the
      // paragraph as laid out — with its cap — so one code point is added back here. A paragraph
      // whose plan has no cap was never stripped, and needs no adjustment.
      charOffset =
        tokenCharOffset(plan.tokens, tokenIndex, cellOffset) + (plan.dropCap === undefined ? 0 : 1);
    }
    endCursor = { paragraphIndex, charOffset };
  }

  // Columns with active wrap exclusions stay top-aligned so vertical shifting never moves placed
  // lines onto an obstacle or away from the horizontal segments they were broken against.
  const hasColumnExclusion = perColumn.map(
    (setup) => setup.boundingBoxRects.length > 0 || setup.topAndBottomRects.length > 0,
  );

  return {
    lines: alignColumnsVertically(lines, slots, columns, verticalAlign, hasColumnExclusion),
    hasOverflow,
    endCursor,
  };
}

/**
 * Lays out one text frame.
 *
 * Without wrap exclusions this is exactly #9's behaviour. When an object above the frame in
 * z-order reserves space inside the frame, the wrap path flows text through each baseline's
 * available segments instead.
 *
 * `autoFit: "shrink-to-fit"` (#264) is an *alternative placement path*, chosen only after the
 * ordinary one reports overflow: the same filler is re-run at smaller uniform font scales until the
 * story fits. A frame that fits at full size — and every frame that does not ask for `autoFit` — is
 * laid out exactly once at scale 1, so the common path allocates nothing extra and stays
 * byte-identical. `allowShrink` is false for a non-final frame of a linked chain: an intermediate
 * frame is expected to stop early, and its overflow is not the chain's.
 *
 * `offset` is the accumulated origin of the groups `frame` is nested in, `{0, 0}` (the default) for
 * a page-level frame. A grouped frame is translated by it — its content box, columns, notices and
 * every placed line are page coordinates — while `frameId` stays the child's own id, which is the
 * key the canvas model looks layouts up by.
 */
function layoutFrame(
  registry: FontRegistry,
  doc: Document,
  frame: TextFrameObject,
  pageIndex: number,
  ctx: TokenContext,
  pending: PendingWarning[],
  reportSubstitution: SubstitutionReporter,
  obstacles: readonly Exclusion[],
  chain?: ChainLayoutContext,
  continued?: ContinuedNoticeSpec,
  allowShrink = true,
  offset: FrameOffset = { x: 0, y: 0 },
): FrameLayout {
  const story = doc.stories[frame.storyId];
  if (story === undefined) {
    throw new Error(`text frame "${frame.id}" references missing story "${frame.storyId}"`);
  }

  const content = contentBox(frame, offset.x, offset.y);
  // #261: a continuation notice owns a line box at the edge it announces. Reserving that band
  // before the text is broken keeps the notice and the body from overlapping — the body simply
  // flows in the smaller box, exactly as if the frame were shorter. With no notice this is the
  // same `content` reference the frame has always used, so the byte-identical path is untouched.
  const topNotice =
    continued?.top === undefined
      ? undefined
      : continuationNotice(registry, doc, story, content, continued.top, "top");
  const bottomNotice =
    continued?.bottom === undefined
      ? undefined
      : continuationNotice(registry, doc, story, content, continued.bottom, "bottom");
  const topReservePt = topNotice?.heightPt ?? 0;
  const bottomReservePt = bottomNotice?.heightPt ?? 0;
  const textContent: ContentBox =
    topReservePt === 0 && bottomReservePt === 0
      ? content
      : {
          left: content.left,
          top: content.top + topReservePt,
          width: content.width,
          height: Math.max(0, content.height - topReservePt - bottomReservePt),
        };
  const columns = columnBoxes(textContent, frame.columns, frame.columnGutterPt);
  const verticalAlign = frame.verticalAlign;
  const active = obstacles.filter((obstacle) => exclusionTouches(obstacle.rect, content));
  const markers = listMarkerGlyphs(doc, story);

  // A chained frame always takes the cursor-capable (wrap) filler, even when it touches no
  // exclusion: only that path can report where it stopped to the character. A standalone frame
  // keeps the exact path it had before #12, so its bytes are unchanged.
  const layoutAt = (scale: number): FrameLayoutContent => {
    const fallback = defaultSpan(registry, scale);
    if (chain !== undefined) {
      return layoutWrapped(
        registry,
        doc,
        story,
        markers,
        columns,
        verticalAlign,
        fallback,
        active,
        ctx,
        pageIndex,
        frame.id,
        pending,
        reportSubstitution,
        chain,
        scale,
      );
    }
    if (active.length === 0) {
      return layoutFlow(
        registry,
        doc,
        story,
        markers,
        columns,
        verticalAlign,
        fallback,
        ctx,
        pageIndex,
        frame.id,
        pending,
        reportSubstitution,
        scale,
      );
    }
    return layoutWrapped(
      registry,
      doc,
      story,
      markers,
      columns,
      verticalAlign,
      fallback,
      active,
      ctx,
      pageIndex,
      frame.id,
      pending,
      reportSubstitution,
      undefined,
      scale,
    );
  };

  const result = layoutAt(1);
  const fitted =
    allowShrink && autoFitOf(frame) === "shrink-to-fit" && result.hasOverflow
      ? shrinkToFit(layoutAt)
      : result;

  // Reading order: "Continued from" sits above the first body line, "Continued on" below the
  // last one. They are ordinary layout lines, so both renderers draw them without a special
  // case; they are appended after vertical alignment so the body's alignment cannot drag them
  // off their edge. Shrink-to-fit (#264) only rescales the body runs — the notices keep their
  // own face and size, and wrapping the fitted lines in them cannot reintroduce overflow because
  // the notice bands were reserved out of the box the body was fitted into.
  //
  // A notice is not story text (#438): it takes the `paragraphIndex` of the body line it sits
  // beside, so the readable text reads it with the block it announces instead of opening a block
  // of its own. Only a frame that needs a notice pays for these two copies; the common path still
  // returns `fitted.lines` untouched, which keeps its bytes identical.
  const firstBodyIndex = fitted.lines[0]?.paragraphIndex ?? 0;
  const lastBodyIndex = fitted.lines.at(-1)?.paragraphIndex ?? 0;
  return {
    frameId: frame.id,
    pageIndex,
    lines: [
      ...(topNotice === undefined ? [] : [{ ...topNotice.line, paragraphIndex: firstBodyIndex }]),
      ...fitted.lines,
      ...(bottomNotice === undefined
        ? []
        : [{ ...bottomNotice.line, paragraphIndex: lastBodyIndex }]),
    ],
    hasOverflow: fitted.hasOverflow,
    endCursor: fitted.endCursor,
  };
}

/** The three fields every filler returns; `layoutFrame` copies them into a {@link FrameLayout}. */
interface FrameLayoutContent {
  readonly lines: LayoutLine[];
  readonly hasOverflow: boolean;
  readonly endCursor: FrameCursor | null;
}

/**
 * Smallest uniform scale shrink-to-fit will try (#264). Below 40 % a headline is no longer the
 * document's typography; Publisher's Best Fit stops shrinking around the same point.
 */
export const MIN_SHRINK_SCALE = 0.4;

/**
 * Bisection steps the shrink search may spend (#264). The scale it converges on is monotone in
 * `hasOverflow` — smaller text wraps into fewer lines and a shorter column — so a bounded bisection
 * finds the largest scale that fits without ever being asked to widen the layout budget. Eight
 * steps resolve `[0.4, 1]` to ~0.002, and every attempt is a deterministic function of the document.
 */
export const SHRINK_SEARCH_STEPS = 8;

/**
 * Binary-searches the largest uniform font scale in `[MIN_SHRINK_SCALE, 1)` whose layout does not
 * overflow.
 *
 * The caller already knows scale 1 overflows. If even the floor overflows (a frame too small for a
 * single glyph, or one with no height at all) the floor's layout is returned as-is: the frame keeps
 * its `hasOverflow` badge rather than pretending to fit, exactly like a frame without `autoFit`.
 */
function shrinkToFit(layoutAt: (scale: number) => FrameLayoutContent): FrameLayoutContent {
  let best: FrameLayoutContent | null = null;
  let low = MIN_SHRINK_SCALE;
  let high = 1;

  for (let step = 0; step < SHRINK_SEARCH_STEPS; step += 1) {
    const scale = (low + high) / 2;
    const attempt = layoutAt(scale);
    if (attempt.hasOverflow) {
      high = scale;
    } else {
      best = attempt;
      low = scale;
    }
  }

  return best ?? layoutAt(MIN_SHRINK_SCALE);
}

/** The mail-merge record currently previewed, if the document has one selected. */
function activeMailMergeRecord(doc: Document): Record<string, string> | undefined {
  const merge = doc.mailMerge;
  if (merge === undefined) return undefined;
  const index = merge.activePreviewRowIndex;
  if (index === null || index === undefined) return undefined;
  return merge.rows[index];
}

/**
 * Turns pending warnings into the public list: ordered by page, frame id, field; one warning per
 * field name across the whole layout, so a field misspelt in ten frames is still one report.
 */
function renderWarnings(pending: readonly PendingWarning[]): LayoutWarning[] {
  const ordered = [...pending].sort((a, b) => {
    if (a.pageIndex !== b.pageIndex) return a.pageIndex - b.pageIndex;
    if (a.frameId !== b.frameId) return a.frameId < b.frameId ? -1 : 1;
    if (a.field !== b.field) return a.field < b.field ? -1 : 1;
    return 0;
  });

  const seen = new Set<string>();
  const warnings: LayoutWarning[] = [];
  for (const warning of ordered) {
    if (seen.has(warning.field)) continue;
    seen.add(warning.field);
    warnings.push({
      code: "unknown-merge-field",
      message: warning.message,
      frameId: warning.frameId,
      field: warning.field,
    });
  }
  return warnings;
}

/** Everything a caller can supply beyond the document and its registry. */
export interface LayoutOptions {
  /**
   * Raw `.opub` asset bytes keyed by asset id, exactly as `deserializeOpub` returns them. Entries
   * the document declares with `font/ttf` / `font/otf` are registered into `registry` first, so a
   * run naming a shipped family resolves `exact: true`. Unknown or corrupt bytes are reported as
   * `font-invalid` warnings and never abort layout.
   *
   * Registration happens on a per-call fork of the registry (see `layoutDocument`), so the caller's
   * registry is never mutated and a document's embedded faces do not leak into the next document
   * laid out with the same registry. Within the call an embedded face beats the bundled face of the
   * same family.
   */
  readonly assets?: Readonly<Record<string, Uint8Array | ArrayBuffer>>;

  /**
   * The mail-merge record for this pass. When omitted, the active preview row in `doc.mailMerge`
   * is used, which is what the editor shows by default.
   */
  readonly record?: Record<string, string>;
}

/** Page-space origin of the groups a frame is nested in; `{0, 0}` for a page-level frame. */
interface FrameOffset {
  readonly x: number;
  readonly y: number;
}

/** A top-level text frame together with where it sits, used to build linked chains (#12). */
interface PageFrameRef {
  readonly frame: TextFrameObject;
  readonly pageIndex: number;
  /** Index of the frame inside the page's `objects` array (master objects excluded). */
  readonly objectIndex: number;
}

/**
 * Rejects a document whose `nextFrameId` links form a cycle.
 *
 * The schema cannot rule a cycle out (a hand-built or corrupted document can contain one) and a
 * naive `while (next)` walk would spin forever. Every frame is visited once, so the check is linear
 * in the number of frames and independent of where the walk starts — a cycle with no root (every
 * member has a `prevFrameId`) is caught too.
 */
function assertAcyclicChains(frames: readonly PageFrameRef[]): void {
  const byId = new Map(frames.map((ref) => [ref.frame.id, ref]));
  const status = new Map<string, "visiting" | "done">();

  for (const seed of frames) {
    if (status.get(seed.frame.id) === "done") continue;
    const path: string[] = [];
    let current: PageFrameRef | undefined = seed;

    while (current !== undefined) {
      const id = current.frame.id;
      const state = status.get(id);
      if (state === "done") break;
      if (state === "visiting") {
        const start = path.indexOf(id);
        const cycle = [...path.slice(start), id];
        throw new Error(`text-frame chain contains a cycle: ${cycle.join(" → ")}`);
      }
      status.set(id, "visiting");
      path.push(id);

      const nextId: string | null | undefined = current.frame.nextFrameId;
      current = nextId === undefined || nextId === null ? undefined : byId.get(nextId);
    }

    for (const id of path) status.set(id, "done");
  }
}

/**
 * Groups linked frames into chains by following `nextFrameId` from every frame that has no
 * resolvable `prevFrameId`. Only chains of two or more frames are returned; a lone frame is an
 * ordinary frame and takes the unchanged layout path.
 */
function collectChains(frames: readonly PageFrameRef[]): PageFrameRef[][] {
  const byId = new Map(frames.map((ref) => [ref.frame.id, ref]));
  const chains: PageFrameRef[][] = [];

  for (const ref of frames) {
    const prevId = ref.frame.prevFrameId;
    if (prevId !== undefined && prevId !== null && byId.has(prevId)) continue;

    const chain: PageFrameRef[] = [];
    const seen = new Set<string>();
    let current: PageFrameRef | undefined = ref;
    while (current !== undefined && !seen.has(current.frame.id)) {
      seen.add(current.frame.id);
      chain.push(current);
      const nextId: string | null | undefined = current.frame.nextFrameId;
      current = nextId === undefined || nextId === null ? undefined : byId.get(nextId);
    }

    if (chain.length > 1) chains.push(chain);
  }

  return chains;
}

/**
 * The automatic notices one chain frame should print (#261), from its neighbours' pages.
 *
 * "Continued from" needs text to be arriving: a frame at the head of a chain (or one whose
 * predecessor exhausted the story) has nothing to continue. "Continued on" needs a next frame on
 * another page; whether text actually reaches it is decided by the layout itself (a story that
 * ends here has nothing to announce, and `layoutDocument` gives the reserved band back). Both use
 * the page numbers of the *neighbouring frames*, so inserting, deleting or reordering pages
 * updates the copy the next time the document is laid out — there is no stored number.
 */
function continuedNoticesFor(
  chain: readonly PageFrameRef[],
  chainIndex: number,
  cursor: FrameCursor,
  paragraphCount: number,
): ContinuedNoticeSpec | undefined {
  const ref = chain[chainIndex] as PageFrameRef;
  const prev = chainIndex > 0 ? (chain[chainIndex - 1] as PageFrameRef) : undefined;
  const next = chainIndex + 1 < chain.length ? (chain[chainIndex + 1] as PageFrameRef) : undefined;

  const top =
    ref.frame.showContinuedFrom === true &&
    prev !== undefined &&
    prev.pageIndex !== ref.pageIndex &&
    cursor.paragraphIndex < paragraphCount
      ? `${CONTINUED_FROM_PREFIX}${prev.pageIndex + 1}`
      : undefined;
  const bottom =
    ref.frame.showContinuedOn === true && next !== undefined && next.pageIndex !== ref.pageIndex
      ? `${CONTINUED_ON_PREFIX}${next.pageIndex + 1}`
      : undefined;

  return top === undefined && bottom === undefined ? undefined : { top, bottom };
}

/**
 * The block a cell anchors, clamped to the grid it sits in; `undefined` when the cell is unmerged.
 *
 * A 1 × 1 span is not a merge — the schema accepts the shape but `MergeTableCells` never writes it —
 * so it is treated as an ordinary cell and the layout emits no `span` for it.
 */
function spanOf(
  table: TableObject,
  cell: TableCell | undefined,
  row: number,
  column: number,
): TableCellSpanLayout | undefined {
  const span = cell?.span;
  if (span === undefined) return undefined;
  const rows = Math.max(1, Math.min(span.rows, table.rows - row));
  const cols = Math.max(1, Math.min(span.cols, table.cols - column));
  return rows === 1 && cols === 1 ? undefined : { rows, cols };
}

/**
 * Lays out one table's cell text from the same registry and metrics the body text uses.
 *
 * A table cell is authored as a plain string and never wraps, so its layout is one run of that
 * string at the cell's resolved size, aligned inside the cell with the document model's padding.
 * Measuring here — not in the exporter — is what keeps the canvas and the PDF on one engine: the
 * exporter only draws `runs[*].x`, `baselineY` and `fontSizePt`.
 *
 * A merged cell (#168) is laid out once, as its anchor: the anchor's folded text is measured inside
 * the full spanned box (`cols` column tracks wide, `rows` row tracks tall) and the cells the span
 * covers are left out of `cells` entirely. So a merge costs the same single measurement it did
 * before the merge, and no covered cell can contribute a line for a renderer to draw.
 */
function layoutTable(
  registry: FontRegistry,
  table: TableObject,
  pageIndex: number,
  offsetX: number,
  offsetY: number,
  reportSubstitution: SubstitutionReporter,
): TableLayout {
  const columnLefts: number[] = [];
  let columnLeft = table.x + offsetX;
  for (const width of table.colWidthsPt) {
    columnLefts.push(stableRound(columnLeft));
    columnLeft += width;
  }
  const rowTops: number[] = [];
  let rowTop = table.y + offsetY;
  for (const height of table.rowHeightsPt) {
    rowTops.push(stableRound(rowTop));
    rowTop += height;
  }

  // Every grid position a merge covers, except the anchor that owns it. A covered cell keeps its
  // authored text in the document (splitting restores it) but contributes nothing to the layout.
  const covered = new Set<string>();
  for (let row = 0; row < table.rows; row += 1) {
    const rowCells = table.cells[row] ?? [];
    for (let column = 0; column < table.cols; column += 1) {
      const span = spanOf(table, rowCells[column], row, column);
      if (span === undefined) continue;
      for (let coveredRow = row; coveredRow < row + span.rows; coveredRow += 1) {
        for (let coveredColumn = column; coveredColumn < column + span.cols; coveredColumn += 1) {
          if (coveredRow === row && coveredColumn === column) continue;
          covered.add(`${String(coveredRow)}:${String(coveredColumn)}`);
        }
      }
    }
  }

  const cells: TableCellLayout[] = [];
  for (let row = 0; row < table.rows; row += 1) {
    const rowCells = table.cells[row] ?? [];
    for (let column = 0; column < table.cols; column += 1) {
      const cell: TableCell | undefined = rowCells[column];
      if (cell === undefined || cell.text.length === 0) continue;
      if (covered.has(`${String(row)}:${String(column)}`)) continue;

      const span = spanOf(table, cell, row, column);
      const spanRows = span?.rows ?? 1;
      const spanCols = span?.cols ?? 1;

      const requested: FontFaceRef = {
        family: cell.style.fontFamily ?? ENGINE_DEFAULTS.fontFamily,
        weight: cell.style.fontWeight ?? ENGINE_DEFAULTS.fontWeight,
        style: cell.style.italic === true ? "italic" : "normal",
      };
      const { info, substitutedFamily } = registry.resolveFace(requested);
      if (substitutedFamily !== undefined) reportSubstitution(requested, info.file);

      const fontSizePt = cell.style.fontSizePt ?? TABLE_CELL_FONT_SIZE_PT;
      const font = registry.getFont(info);
      // A table cell is a one-run paragraph with no style cascade: its overrides are already the
      // resolved values, and the engine defaults fill the rest (#481).
      const letterSpacingPt = cell.style.letterSpacingPt ?? ENGINE_DEFAULTS.letterSpacingPt;
      const textTransform = cell.style.textTransform ?? ENGINE_DEFAULTS.textTransform;
      const shapedText = applyTextTransform(cell.text, textTransform);
      const measured = measureRun(font, shapedText, fontSizePt);
      const widthPt = trackedAdvancePt(measured.advancePt, measured.glyphCount, letterSpacingPt);
      const left = columnLefts[column] as number;
      const top = rowTops[row] as number;

      // The box the text is aligned in: one track for an ordinary cell, the whole block for an
      // anchor. A merge widens and deepens the box; it never re-measures the string.
      let columnWidth = 0;
      for (let index = column; index < column + spanCols; index += 1) {
        columnWidth += table.colWidthsPt[index] ?? 0;
      }
      let rowHeight = 0;
      for (let index = row; index < row + spanRows; index += 1) {
        rowHeight += table.rowHeightsPt[index] ?? 0;
      }
      // The table's own inset (#469), clamped so a padding larger than the cell cannot push the
      // text outside the box it is aligned in. Painters never re-apply this: `x` below already
      // includes it, and both renderers draw `runs[*].x` verbatim.
      const padding = Math.min(
        table.cellPaddingPt ?? TABLE_CELL_PADDING_PT,
        columnWidth / 2,
        rowHeight / 2,
      );

      let x = left + padding;
      if (cell.align === "center") x = left + (columnWidth - widthPt) / 2;
      if (cell.align === "right") x = left + columnWidth - padding - widthPt;

      // Centre the face's line box in the row (or block), so ascenders and descenders sit evenly
      // and no hardcoded cap-height factor is needed.
      const vertical = measured.vertical;
      const lineBoxPt = vertical.ascentPt - vertical.descentPt;
      const baselineY = stableRound(top + (rowHeight - lineBoxPt) / 2 + vertical.ascentPt);
      const runStyle: ResolvedCharacterStyle = {
        fontFamily: requested.family,
        fontSizePt,
        fontWeight: requested.weight,
        italic: cell.style.italic === true,
        underline: cell.style.underline === true,
        strikethrough: cell.style.strikethrough === true,
        letterSpacingPt,
        textTransform,
        color: cell.style.color ?? ENGINE_DEFAULTS.color,
      };

      cells.push({
        row,
        column,
        ...(span === undefined ? {} : { span }),
        runs: [
          {
            text: shapedText,
            x: stableRound(x),
            widthPt,
            fontSizePt,
            letterSpacingPt,
            textTransform,
            color: cell.style.color ?? ENGINE_DEFAULTS.color,
            resolvedFace: info,
            style: runStyle,
          },
        ],
        widthPt,
        baselineY,
      });
    }
  }

  return { tableId: table.id, pageIndex, cells };
}

/** Walks page objects (and group children) collecting one {@link TableLayout} per table. */
function collectTableLayouts(
  objects: readonly PageObject[],
  pageIndex: number,
  offsetX: number,
  offsetY: number,
  registry: FontRegistry,
  reportSubstitution: SubstitutionReporter,
  out: TableLayout[],
  depth = 0,
): void {
  if (depth > MAX_GROUP_DEPTH) return;

  for (const object of objects) {
    if (object.type === "table") {
      out.push(layoutTable(registry, object, pageIndex, offsetX, offsetY, reportSubstitution));
    } else if (object.type === "group") {
      collectTableLayouts(
        object.children,
        pageIndex,
        offsetX + object.x,
        offsetY + object.y,
        registry,
        reportSubstitution,
        out,
        depth + 1,
      );
    }
  }
}

/**
 * Lays out every text frame on every page, in document order.
 *
 * Master-page objects are laid out first on each page that names a master, as their own frames, so
 * a footer's `{{pageNumber}}` is the number of the page it is painted on. Tokens expand before
 * measurement; the document is never mutated.
 *
 * Pure: the document and the registry are read, never written, and the result depends only on its
 * inputs (advances are stabilised to 6 decimals, iteration order is array order — no `Object.keys`
 * walk anywhere in the measurement path; asset ids are sorted before registration).
 */
export function layoutDocument(
  doc: Document,
  registry: FontRegistry,
  options: LayoutOptions = {},
): LayoutResult {
  const fontWarnings: LayoutWarning[] = [];

  // Embedded faces are registered on a per-call fork of the registry: LAYOUT_CONTRACT §7.5 says
  // `layoutDocument` never mutates the registry, and a document's own faces must not leak into a
  // caller's registry (or into the next document laid out with it).
  const activeRegistry = options.assets === undefined ? registry : registry.fork();

  if (options.assets !== undefined) {
    for (const assetId of Object.keys(doc.assets).sort()) {
      const entry = doc.assets[assetId];
      if (entry === undefined) continue;
      if (entry.mimeType !== "font/ttf" && entry.mimeType !== "font/otf") continue;

      const data = options.assets[assetId];
      if (data === undefined) {
        fontWarnings.push(missingEmbeddedFontWarning(assetId));
        continue;
      }

      const asset: EmbeddedFontAsset = { assetId, mimeType: entry.mimeType, data };
      fontWarnings.push(...registerEmbeddedFonts(activeRegistry, [asset]));
    }
  }

  // Deduplicated per requested face (first occurrence wins), so a face used by ten paragraphs is
  // reported once and the warning list does not depend on paragraph count.
  const substitutions = new Map<string, FontSubstitutedWarning>();
  const reportSubstitution: SubstitutionReporter = (requested, resolved) => {
    const key = `${requested.family}\u0000${requested.weight}\u0000${requested.style}`;
    if (!substitutions.has(key)) {
      substitutions.set(key, {
        code: "font-substituted",
        requested,
        resolved,
        message: `font "${requested.family} ${requested.weight} ${requested.style}" is not bundled; used "${resolved}"`,
      });
    }
  };

  const frames: FrameLayout[] = [];
  const pending: PendingWarning[] = [];
  const activeRecord = options.record ?? activeMailMergeRecord(doc);
  const pageCount = doc.pages.length;

  const tokenContextFor = (pageIndex: number): TokenContext => ({
    pageNumber: pageIndex + 1,
    pageCount,
    ...(activeRecord === undefined ? {} : { record: activeRecord }),
  });

  const pageObjects = (page: Document["pages"][number]): readonly PageObject[] => {
    const master =
      page.masterPageId === null || page.masterPageId === undefined
        ? undefined
        : doc.masterPages[page.masterPageId];
    return master === undefined ? page.objects : [...master.objects, ...page.objects];
  };

  // Page-level text frames are the chain graph's nodes. Master frames are painted per page and are
  // deliberately outside chains (#12 covers page frames); a link into one simply ends a chain.
  const pageFrames: PageFrameRef[] = [];
  doc.pages.forEach((page, pageIndex) => {
    page.objects.forEach((object, objectIndex) => {
      if (object.type === "text") pageFrames.push({ frame: object, pageIndex, objectIndex });
    });
  });

  assertAcyclicChains(pageFrames);

  // Lay each chain once, in chain order, carrying the cursor from frame to frame. Layouts are keyed
  // by frame id and emitted later in document order, so `frames` stays ordered page by page.
  const chainLayouts = new Map<string, FrameLayout>();
  for (const chain of collectChains(pageFrames)) {
    const storyId = (chain[0] as PageFrameRef).frame.storyId;
    const story = doc.stories[storyId];
    const paragraphCount = story?.paragraphs.length ?? 0;
    const expanded = new Map<number, Paragraph>();
    let cursor: FrameCursor = { paragraphIndex: 0, charOffset: 0 };

    chain.forEach((ref, chainIndex) => {
      const page = doc.pages[ref.pageIndex] as Document["pages"][number];
      const objects = pageObjects(page);
      const masterCount = objects.length - page.objects.length;
      const obstacles = exclusionsFor(
        objects.slice(masterCount + ref.objectIndex + 1),
        doc.pageSetup,
      );
      // Overflow belongs to the last frame only; a frame that stops early in a chain is just a
      // "keep reading" marker, not an error badge. Only that last frame may shrink to fit (#264).
      const isLast = chainIndex === chain.length - 1;
      const notices = continuedNoticesFor(chain, chainIndex, cursor, paragraphCount);
      let layout: FrameLayout;
      if (notices?.bottom === undefined) {
        // The common path, notices or not: no "Continued on" band can be given back, so one pass
        // is final and the chain's expansion cache is written directly.
        layout = layoutFrame(
          activeRegistry,
          doc,
          ref.frame,
          ref.pageIndex,
          tokenContextFor(ref.pageIndex),
          pending,
          reportSubstitution,
          obstacles,
          { start: cursor, expanded },
          notices,
          isLast,
        );
      } else {
        // "Continued on" is only true if text is still left when the frame stops. Lay out on a
        // scratch expansion cache so a retry cannot leak paragraphs expanded under a reservation
        // that was given back; the winning pass's expansions are merged once, below.
        let working = new Map(expanded);
        layout = layoutFrame(
          activeRegistry,
          doc,
          ref.frame,
          ref.pageIndex,
          tokenContextFor(ref.pageIndex),
          pending,
          reportSubstitution,
          obstacles,
          { start: cursor, expanded: working },
          notices,
          isLast,
        );
        if (layout.endCursor === null) {
          // The story ends in this frame: nothing continues, so announce nothing and restore the
          // one line box the bottom notice had reserved.
          working = new Map(expanded);
          layout = layoutFrame(
            activeRegistry,
            doc,
            ref.frame,
            ref.pageIndex,
            tokenContextFor(ref.pageIndex),
            pending,
            reportSubstitution,
            obstacles,
            { start: cursor, expanded: working },
            notices.top === undefined ? undefined : { top: notices.top },
            isLast,
          );
        }
        for (const [index, paragraph] of working) {
          if (!expanded.has(index)) expanded.set(index, paragraph);
        }
      }
      const hasRemaining = layout.endCursor !== null;
      chainLayouts.set(ref.frame.id, {
        ...layout,
        hasOverflow: isLast && hasRemaining,
      });
      cursor = layout.endCursor ?? { paragraphIndex: paragraphCount, charOffset: 0 };
    });
  }

  doc.pages.forEach((page, pageIndex) => {
    const ctx = tokenContextFor(pageIndex);

    /**
     * Emits one layout per text frame in `objects`, descending into groups (#356).
     *
     * Group children carry group-relative coordinates, so the accumulated group origin travels down
     * the walk and `layoutFrame` translates the frame by it — the same recursion
     * `apps/web/src/canvas/model.ts` paints with. `MAX_GROUP_DEPTH` bounds a crafted document's
     * nesting exactly as it does for tables.
     *
     * A grouped frame is not a chain node (the rule master-page frames already follow), so it lays
     * out standalone: a `LinkFrames` link into or out of one simply ends the chain. It is also laid
     * out with no wrap obstacles — exclusions are computed in page space, while the frame's
     * coordinates only become page space once the group origin is added, so applying them would
     * wrap the text against a rectangle shifted by the group's position.
     */
    const emitTextFrames = (
      objects: readonly PageObject[],
      offset: FrameOffset,
      chainable: boolean,
      depth: number,
    ): void => {
      if (depth > MAX_GROUP_DEPTH) return;

      objects.forEach((object: PageObject, objectIndex: number) => {
        if (object.type === "group") {
          emitTextFrames(
            object.children,
            { x: offset.x + object.x, y: offset.y + object.y },
            false,
            depth + 1,
          );
          return;
        }
        if (object.type !== "text") return;

        // Objects are ordered bottom-to-top, so only the ones after this frame can wrap its text.
        const obstacles = chainable
          ? exclusionsFor(objects.slice(objectIndex + 1), doc.pageSetup)
          : [];
        frames.push(
          (chainable ? chainLayouts.get(object.id) : undefined) ??
            layoutFrame(
              activeRegistry,
              doc,
              object,
              pageIndex,
              ctx,
              pending,
              reportSubstitution,
              obstacles,
              undefined,
              undefined,
              true,
              offset,
            ),
        );
      });
    };

    emitTextFrames(pageObjects(page), { x: 0, y: 0 }, true, 0);
  });

  // Tables are laid out with the same registry and metrics as body text. A master table repeats
  // on every page that names the master, so a table layout is keyed by `(pageIndex, tableId)`.
  const tables: TableLayout[] = [];
  doc.pages.forEach((page, pageIndex) => {
    collectTableLayouts(
      pageObjects(page),
      pageIndex,
      0,
      0,
      activeRegistry,
      reportSubstitution,
      tables,
    );
  });

  return {
    frames,
    tables,
    warnings: [...fontWarnings, ...substitutions.values(), ...renderWarnings(pending)],
  };
}
