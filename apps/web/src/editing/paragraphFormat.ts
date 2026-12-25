/**
 * Paragraph formatting, as one pure command builder (#191).
 *
 * Shared by the Inspector's `ParagraphFormatSection` and the selection quick-format bar (#271) so
 * both dispatch the same `UpdateText` for the same click — alignment and list are the fields the
 * bar exposes; line height, spacing and indent stay in the Inspector. The contract (which
 * paragraphs a scope targets, `null` for a no-op) is asserted by
 * `tests/unit/paragraph-format-section.test.ts`.
 */
import type { Document, Paragraph, UpdateText } from "@opub/core";
import { resolveParagraphStyle } from "@opub/layout";

import { common, isMixed, mergeMixed, type Mixed } from "./mixed.js";

/** The paragraph fields this module writes — all optional on `Paragraph`. */
export interface ParagraphFormatPatch {
  align?: Paragraph["align"];
  lineHeight?: Paragraph["lineHeight"];
  spaceBeforePt?: Paragraph["spaceBeforePt"];
  spaceAfterPt?: Paragraph["spaceAfterPt"];
  firstLineIndentPt?: Paragraph["firstLineIndentPt"];
  listType?: Paragraph["listType"];
}

/** The resolved state of every paragraph control for one scope (#178, acceptance 2). */
export interface ParagraphFormatDisplay {
  readonly align: Mixed<NonNullable<Paragraph["align"]>>;
  readonly lineHeight: Mixed<number>;
  readonly spaceBeforePt: Mixed<number>;
  readonly spaceAfterPt: Mixed<number>;
  readonly firstLineIndentPt: Mixed<number>;
  readonly listType: Mixed<NonNullable<Paragraph["listType"]>>;
  /** How many paragraphs the scope resolved against; `0` never reaches this shape. */
  readonly paragraphCount: number;
}

/**
 * Copies `paragraphs` with `patch` merged onto the targeted paragraphs.
 *
 * `paragraphIndex` is the paragraph being edited (caret scope); `null` targets the whole story,
 * which is what a frame selection means. Identity, runs and every other paragraph field are
 * preserved, so `UpdateText` changes formatting only.
 */
export function applyParagraphFormat(
  paragraphs: readonly Paragraph[],
  patch: ParagraphFormatPatch,
  paragraphIndex: number | null = null,
): Paragraph[] {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
  return paragraphs.map((paragraph, index) => {
    if (paragraphIndex !== null && index !== paragraphIndex) return structuredClone(paragraph);
    const next = structuredClone(paragraph) as Record<string, unknown>;
    for (const [key, value] of entries) next[key] = value;
    return next as Paragraph;
  });
}

/**
 * The one `UpdateText` a control issues, or `null` when the target already holds the value.
 *
 * Returning `null` for a no-op keeps undo steps equal to what the user sees change — the same
 * rule the Arrange buttons follow. A caret scope outside the story is a no-op too, never a
 * command that would rewrite every paragraph from a stale index.
 */
export function paragraphFormatCommand(
  storyId: string,
  paragraphs: readonly Paragraph[],
  patch: ParagraphFormatPatch,
  paragraphIndex: number | null = null,
): UpdateText | null {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return null;

  const targets =
    paragraphIndex === null
      ? paragraphs.map((_, index) => index)
      : paragraphs[paragraphIndex] === undefined
        ? []
        : [paragraphIndex];
  if (targets.length === 0) return null;

  const record = paragraphs as readonly Record<string, unknown>[];
  const changed = targets.some((index) =>
    entries.some(([key, value]) => record[index]?.[key] !== value),
  );
  if (!changed) return null;

  return {
    type: "UpdateText",
    storyId,
    paragraphs: applyParagraphFormat(paragraphs, patch, paragraphIndex),
  };
}

/**
 * Resolves every paragraph field over the paragraphs the same scope targets.
 *
 * `paragraphIndex === null` means "every paragraph of the story", exactly what a frame selection
 * writes; a caret index resolves that one paragraph. Values come from `resolveParagraphStyle`, the
 * cascade layout used, so a named paragraph style shows its real value rather than an unset inline
 * field, and two paragraphs disagreeing on any field reports `mixed`.
 *
 * `null` is the one case with no reading: an empty story or a stale caret index. The caller then
 * falls back to the engine defaults instead of claiming a value.
 */
export function paragraphFormatDisplay(
  document: Document,
  paragraphs: readonly Paragraph[],
  paragraphIndex: number | null = null,
): ParagraphFormatDisplay | null {
  const targets =
    paragraphIndex === null
      ? paragraphs
      : paragraphs[paragraphIndex] === undefined
        ? []
        : [paragraphs[paragraphIndex]!];
  if (targets.length === 0) return null;

  const resolved = targets.map((paragraph) => resolveParagraphStyle(document, paragraph));
  return {
    align: common(resolved.map((style) => style.align)),
    lineHeight: common(resolved.map((style) => style.lineHeight)),
    spaceBeforePt: common(resolved.map((style) => style.spaceBeforePt)),
    spaceAfterPt: common(resolved.map((style) => style.spaceAfterPt)),
    firstLineIndentPt: common(resolved.map((style) => style.firstLineIndentPt)),
    listType: common(resolved.map((style) => style.listType)),
    paragraphCount: targets.length,
  };
}

/**
 * Combines several scopes' readings — one per distinct story the bar formats — into one control
 * state. A field any scope reports as mixed stays mixed; otherwise the concrete values compare.
 */
export function mergeParagraphFormatDisplay(
  displays: readonly ParagraphFormatDisplay[],
): ParagraphFormatDisplay | null {
  if (displays.length === 0) return null;
  const field = <K extends keyof ParagraphFormatDisplay>(key: K) =>
    mergeMixed(displays.map((display) => display[key])) as ParagraphFormatDisplay[K];
  return {
    align: field("align"),
    lineHeight: field("lineHeight"),
    spaceBeforePt: field("spaceBeforePt"),
    spaceAfterPt: field("spaceAfterPt"),
    firstLineIndentPt: field("firstLineIndentPt"),
    listType: field("listType"),
    paragraphCount: displays.reduce((sum, display) => sum + display.paragraphCount, 0),
  };
}

/** Re-exported so callers can test a reading without importing the mixed helpers directly. */
export { isMixed };
export type { Mixed };
