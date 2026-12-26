/**
 * Mixed-range resolution for the character-formatting controls (issue #178, acceptance 2).
 *
 * A range can cover runs whose *resolved* styles disagree — half a paragraph retyped bold, a word
 * recoloured, a selection spanning two named styles. The controls must then report `mixed` for that
 * field instead of painting the first run's value as if the whole range shared it (which would make
 * a Bold button read "off" beside bold text, and a click would quietly un-bold it).
 *
 * Resolution uses the one cascade (`resolveRunStyle` from `@opub/core`) over every run the range
 * actually targets, so named styles are honoured without re-deriving the order here. Targeting
 * mirrors `applyRunFormat` in `editing/textEdit.ts` exactly:
 *
 *   - `range === null` — every run of every paragraph (a frame selection);
 *   - a collapsed range — every run of the paragraph the caret sits in;
 *   - a character range — the runs that overlap it, split boundaries included as overlaps.
 *
 * Pure and DOM-free: the Inspector and the quick-format bar both import this, and the unit test
 * asserts the mixed/concrete outcomes without a browser.
 */
import type { Document, Paragraph, TextRun, TextTransform } from "@opub/core";
import { CHARACTER_STYLE_DEFAULTS, resolveRunStyle } from "@opub/core";

import { caretFromTextOffset, storyText, type TextRange16 } from "../editing/textEdit.js";
import { common, isMixed, type Mixed } from "../editing/mixed.js";

/** A control value: the shared value, or the schema's own marker for "several values". */
export type { Mixed };
/** `true` when a control should render as mixed rather than as `value`. */
export { isMixed };

/** The resolved state of every character control for one range. */
export interface CharacterFormatDisplay {
  readonly fontFamily: Mixed<string>;
  readonly fontSizePt: Mixed<number>;
  readonly fontWeight: Mixed<number>;
  readonly italic: Mixed<boolean>;
  readonly underline: Mixed<boolean>;
  readonly strikethrough: Mixed<boolean>;
  /** Tracking in points (#481): the resolved value, so a named style's tracking is what is shown. */
  readonly letterSpacingPt: Mixed<number>;
  /** Non-destructive text case (#481) — resolved, never the raw run field. */
  readonly textTransform: Mixed<TextTransform>;
  readonly color: Mixed<string>;
  /** How many runs the range resolved against; `0` never reaches this shape. */
  readonly runCount: number;
}

/** A run together with the paragraph that carries it, as the cascade needs both. */
interface TargetedRun {
  readonly paragraph: Paragraph;
  readonly run: TextRun;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

/**
 * The runs a character range targets, in story order.
 *
 * The newline bookkeeping matches `applyRunFormat`: `storyText` joins paragraphs with `\n`, so a
 * paragraph starts one character after the previous one ends. A range that touches only the
 * joining newline has no run overlap — it formats nothing, and the caller reports no runs rather
 * than the first run of the next paragraph.
 */
function targetedRuns(
  paragraphs: readonly Paragraph[],
  range: TextRange16 | null,
): readonly TargetedRun[] {
  if (range === null) {
    return paragraphs.flatMap((paragraph) => paragraph.runs.map((run) => ({ paragraph, run })));
  }

  const story = storyText(paragraphs);
  const start = clampInt(Math.min(range.start16, range.end16), 0, story.length);
  const end = clampInt(Math.max(range.start16, range.end16), 0, story.length);

  if (start === end) {
    // A caret has no character range; its bold key means "this paragraph", exactly as the command
    // builder reads it.
    const { paragraphIndex } = caretFromTextOffset(paragraphs, start);
    const paragraph = paragraphs[paragraphIndex];
    return paragraph === undefined ? [] : paragraph.runs.map((run) => ({ paragraph, run }));
  }

  const targeted: TargetedRun[] = [];
  let cursor = 0;
  for (const paragraph of paragraphs) {
    const text = paragraph.runs.map((run) => run.text).join("");
    const paragraphStart = cursor;
    cursor += text.length + 1; // the joining newline

    const from = Math.max(0, start - paragraphStart);
    const to = Math.min(text.length, end - paragraphStart);
    if (from >= to) continue;

    let runCursor = 0;
    for (const run of paragraph.runs) {
      const runEnd = runCursor + run.text.length;
      if (Math.max(from, runCursor) < Math.min(to, runEnd)) targeted.push({ paragraph, run });
      runCursor = runEnd;
    }
  }
  return targeted;
}

/**
 * Resolves every character field over the runs the range targets.
 *
 * `null` means no run is targeted (an empty story, or a range on a story boundary), which is the
 * one case where the panel falls back to its schema defaults instead of claiming a value.
 */
export function characterFormatDisplay(
  document: Document,
  paragraphs: readonly Paragraph[],
  range: TextRange16 | null = null,
): CharacterFormatDisplay | null {
  const targeted = targetedRuns(paragraphs, range);
  if (targeted.length === 0) return null;

  // `resolveRunStyle` is the only source of run text style (styles.ts); this module never
  // re-derives the cascade order.
  const resolved = targeted.map(({ paragraph, run }) => resolveRunStyle(document, paragraph, run));

  return {
    fontFamily: common(resolved.map((style) => style.fontFamily)),
    fontSizePt: common(resolved.map((style) => style.fontSizePt)),
    fontWeight: common(resolved.map((style) => style.fontWeight)),
    italic: common(resolved.map((style) => style.italic)),
    underline: common(resolved.map((style) => style.underline)),
    strikethrough: common(resolved.map((style) => style.strikethrough)),
    letterSpacingPt: common(resolved.map((style) => style.letterSpacingPt)),
    textTransform: common(resolved.map((style) => style.textTransform)),
    color: common(resolved.map((style) => style.color)),
    runCount: targeted.length,
  };
}

/** The concrete value of a control, preferring the range's result and falling back to defaults. */
export function shownValue<T>(value: Mixed<T> | undefined, fallback: T): Mixed<T> {
  return value ?? fallback;
}

/** The defaults the panel paints when no run is targetable (mirrors the cascade's first layer). */
export const CHARACTER_DISPLAY_DEFAULTS = CHARACTER_STYLE_DEFAULTS;
