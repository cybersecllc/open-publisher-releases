/**
 * Style resolution for the layout engine.
 *
 * ## Two layers, one owner each
 *
 * - **Character formatting** (`fontFamily`, `fontSizePt`, `fontWeight`, `italic`, `underline`,
 *   `strikethrough`, `color`) is resolved by `resolveRunStyle` in `@opub/core` — the one place the
 *   named-style cascade is defined (issue #51). This module calls it and never re-derives the
 *   precedence order; the cascade includes the paragraph style's own character fields and its
 *   `characterStyleId`, which a run-scoped-only resolution would silently drop.
 * - **Paragraph geometry** (`align`, `lineHeight`, `spaceBeforePt`, `spaceAfterPt`,
 *   `firstLineIndentPt`, `listType`) is resolved here, because `@opub/core` exposes no paragraph
 *   resolver and these fields are not part of a run's character style.
 *
 * The model's rule is that a field which is `undefined` means INHERIT, never "use a default"
 * (see `packages/core/src/schema.ts`). This module is where inheritance stops for paragraph
 * geometry: every value it returns is defined.
 *
 * ## Precedence for paragraph geometry (later wins)
 *
 *   1. {@link ENGINE_DEFAULTS}
 *   2. the named paragraph style `doc.styles.paragraph[paragraph.styleId]`
 *   3. the paragraph's own fields (`Paragraph.align`, `Paragraph.lineHeight`, …)
 *
 * An unknown `styleId` is not silently ignored: resolution continues with the next step of the
 * cascade and the miss is reported in `warnings` (see {@link StyleWarning}).
 */

import {
  resolveRunStyle,
  type Document,
  type Paragraph,
  type ParagraphStyle,
  type ResolvedCharacterStyle as CoreResolvedCharacterStyle,
  type Story,
  type StyleWarning as CoreStyleWarning,
  type TextTransform,
} from "@opub/core";

/** Alignment values the model allows. */
export type TextAlign = NonNullable<ParagraphStyle["align"]>;

/** List kinds the model allows. */
export type ListType = NonNullable<ParagraphStyle["listType"]>;

/** The concrete character values the layout engine shapes with (re-exported from `@opub/core`). */
export type ResolvedCharacterStyle = CoreResolvedCharacterStyle;

/** Fully resolved paragraph geometry. */
export interface ResolvedParagraphStyle {
  readonly lineHeight: number;
  readonly align: TextAlign;
  readonly spaceBeforePt: number;
  readonly spaceAfterPt: number;
  readonly firstLineIndentPt: number;
  readonly listType: ListType;
  /**
   * Line heights the paragraph's first glyph spans (#265); `0` means no drop cap. The value is the
   * author's intent only — `layout.ts` turns it into a glyph size, an indent and a box height, and
   * is the only place that measures anything.
   */
  readonly dropCapLines: number;
  /** Style ids referenced by this paragraph that do not exist in the document. */
  readonly warnings: readonly StyleWarning[];
}

/**
 * One run after the full cascade. The paragraph-scoped fields are repeated on every run because
 * line breaking needs them next to the glyphs it is measuring, and because they are constant
 * within a paragraph it is harmless duplication rather than a second source of truth.
 */
export interface ResolvedRunStyle extends ResolvedCharacterStyle {
  readonly lineHeight: number;
  readonly align: TextAlign;
  readonly spaceBeforePt: number;
  readonly spaceAfterPt: number;
  readonly firstLineIndentPt: number;
  readonly listType: ListType;
  /** Line heights this paragraph's drop cap spans; `0` when it has none (#265). */
  readonly dropCapLines: number;
  /**
   * Paragraph-level warnings followed by this run's own character-style warning, in that order.
   * A paragraph with a dangling style id reports it once per run so a caller only has to look in
   * one place.
   */
  readonly warnings: readonly StyleWarning[];
}

/** A style reference that could not be resolved. Reported, never thrown. */
export type StyleWarning = CoreStyleWarning;

/** A marker the layout engine prefixes a list paragraph's first line with. */
export interface ListMarker {
  readonly paragraphId: string;
  readonly listType: ListType;
  /** 1-based position in the story's contiguous numbered block; `null` when not numbered. */
  readonly ordinal: number | null;
  /** `"•"`, `` `${ordinal}.` `` or `null` when the paragraph is not a list item. */
  readonly glyph: string | null;
}

interface EngineDefaultValues {
  fontFamily: string;
  fontSizePt: number;
  fontWeight: 400 | 700;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  letterSpacingPt: number;
  textTransform: TextTransform;
  color: string;
  lineHeight: number;
  align: TextAlign;
  spaceBeforePt: number;
  spaceAfterPt: number;
  firstLineIndentPt: number;
  listType: ListType;
  dropCapLines: number;
}

/**
 * Engine defaults for paragraph geometry — the bottom of the paragraph cascade.
 *
 * The character defaults are `CHARACTER_STYLE_DEFAULTS` in `@opub/core` (kept identical); the
 * character fields here only feed the empty-paragraph fallback span.
 *
 * - `lineHeight` is a multiplier of the font size, > 1 so ascenders do not collide between lines.
 * - Black on white: the schema has no colour inheritance from a page or frame.
 */
export const ENGINE_DEFAULTS = Object.freeze({
  fontFamily: "Inter",
  fontSizePt: 12,
  fontWeight: 400,
  italic: false,
  underline: false,
  strikethrough: false,
  letterSpacingPt: 0,
  textTransform: "none",
  color: "#000000",
  lineHeight: 1.2,
  align: "left",
  spaceBeforePt: 0,
  spaceAfterPt: 0,
  firstLineIndentPt: 0,
  listType: "none",
  dropCapLines: 0,
} as const satisfies EngineDefaultValues);

/** The glyph used for every bullet list item in v1 (U+2022 BULLET). */
export const BULLET_GLYPH = "\u2022";

/** First argument that is not `undefined` — the mechanical form of "undefined means inherit". */
function firstDefined<T>(...values: readonly (T | undefined)[]): T | undefined {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

function missingParagraphStyle(styleId: string): StyleWarning {
  return {
    code: "missing-paragraph-style",
    styleId,
    message: `missing paragraph style "${styleId}"; inheriting the engine defaults`,
  };
}

/** Looks up a named paragraph style, reporting (not hiding) a dangling id. */
function lookupParagraphStyle(
  doc: Document,
  styleId: string | undefined,
  warnings: StyleWarning[],
): ParagraphStyle | undefined {
  if (styleId === undefined) return undefined;
  const style = doc.styles.paragraph[styleId];
  if (style === undefined) warnings.push(missingParagraphStyle(styleId));
  return style;
}

/**
 * Resolves a paragraph's geometry through the full paragraph cascade.
 *
 * Never mutates `doc` or `paragraph`; the returned object (including `warnings`) is freshly built
 * on every call, so callers can compare two resolutions with deep equality.
 */
export function resolveParagraphStyle(doc: Document, paragraph: Paragraph): ResolvedParagraphStyle {
  const warnings: StyleWarning[] = [];
  const style = lookupParagraphStyle(doc, paragraph.styleId, warnings);

  return {
    lineHeight: firstDefined(paragraph.lineHeight, style?.lineHeight) ?? ENGINE_DEFAULTS.lineHeight,
    align: firstDefined(paragraph.align, style?.align) ?? ENGINE_DEFAULTS.align,
    spaceBeforePt:
      firstDefined(paragraph.spaceBeforePt, style?.spaceBeforePt) ?? ENGINE_DEFAULTS.spaceBeforePt,
    spaceAfterPt:
      firstDefined(paragraph.spaceAfterPt, style?.spaceAfterPt) ?? ENGINE_DEFAULTS.spaceAfterPt,
    firstLineIndentPt:
      firstDefined(paragraph.firstLineIndentPt, style?.firstLineIndentPt) ??
      ENGINE_DEFAULTS.firstLineIndentPt,
    listType: firstDefined(paragraph.listType, style?.listType) ?? ENGINE_DEFAULTS.listType,
    dropCapLines:
      firstDefined(paragraph.dropCapLines, style?.dropCapLines) ?? ENGINE_DEFAULTS.dropCapLines,
    warnings,
  };
}

/**
 * One {@link ResolvedRunStyle} per run, in run order: the character cascade from
 * `@opub/core`'s `resolveRunStyle` (engine defaults → paragraph style character fields → the
 * paragraph style's named character style → the run's named character style → run overrides),
 * with this paragraph's geometry attached.
 *
 * A run whose `styleId` names a missing character style is resolved as if the run had no style
 * id (its own fields still apply) and the miss appears in that run's `warnings`. The warning list
 * is the core resolver's own, so a paragraph style's fields and `characterStyleId` take part in
 * the cascade instead of being ignored.
 */
export function resolveRunStyles(doc: Document, paragraph: Paragraph): ResolvedRunStyle[] {
  const paragraphStyle = resolveParagraphStyle(doc, paragraph);

  return paragraph.runs.map((run) => {
    const character = resolveRunStyle(doc, paragraph, run);
    return {
      ...character,
      lineHeight: paragraphStyle.lineHeight,
      align: paragraphStyle.align,
      spaceBeforePt: paragraphStyle.spaceBeforePt,
      spaceAfterPt: paragraphStyle.spaceAfterPt,
      firstLineIndentPt: paragraphStyle.firstLineIndentPt,
      listType: paragraphStyle.listType,
      dropCapLines: paragraphStyle.dropCapLines,
      warnings: character.warnings,
    };
  });
}

/**
 * One marker per paragraph in `story`, so the layout engine can render `1.` `2.` / `•`.
 *
 * Numbering restarts at 1 at the start of every story (each story is an independent list, per
 * issue #10) and after any paragraph that is not numbered: a contiguous numbered block is one
 * list, and a bullet or unlisted paragraph ends it. That choice is deliberate — the schema has
 * no list ids or `startAt`, so contiguity is the only restart signal the model offers. Bullets
 * carry no ordinal.
 */
export function resolveListMarkers(doc: Document, story: Story): ListMarker[] {
  let ordinal = 0;

  return story.paragraphs.map((paragraph) => {
    const { listType } = resolveParagraphStyle(doc, paragraph);

    if (listType !== "numbered") {
      ordinal = 0;
      return {
        paragraphId: paragraph.id,
        listType,
        ordinal: null,
        glyph: listType === "bullet" ? BULLET_GLYPH : null,
      };
    }

    ordinal += 1;
    return {
      paragraphId: paragraph.id,
      listType,
      ordinal,
      glyph: `${ordinal}.`,
    };
  });
}
