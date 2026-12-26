/**
 * Format Painter (#484): copy one object's resolved style, then apply it to the next compatible
 * object in one click.
 *
 * The painter is a *capture plus one command* — never a second formatting path:
 *
 *   - a shape or image frame is captured as the style fields it can paint (`fillColor`,
 *     `strokeColor`, `strokeWidthPt`, `shadow`, `opacity`, …), and applied through the existing
 *     typed `SetObjectStyle` command, so apply-then-undo is the identity and the copy is one
 *     history entry;
 *   - a text frame is captured as its *resolved* character and paragraph style (the same cascade
 *     the character and paragraph panels read) and applied as one `UpdateText` that rewrites the
 *     target story's runs and paragraphs together. A frame selection always means "the whole
 *     story", matching the quick-format bar.
 *
 * Compatibility is by kind: text paints text, shapes and images paint each other over the style
 * fields both types share (an image has no fill, so a shape's fill is simply not copied onto it).
 * A group or table of either kind is never a source and never a target.
 *
 * Locked objects: `SetObjectStyle` refuses a locked object (and a child of a locked group) through
 * `assertUnlocked`, and that is the path an object copy takes here. `UpdateText` targets a story,
 * not an object, so it has no lock guard of its own; the painter therefore refuses a locked text
 * frame itself instead of quietly editing a story the user has protected.
 */
import type { Command, Document, PageObject, Paragraph, TextFrameObject } from "@opub/core";
import { resolveRunStyle } from "@opub/core";
import { resolveParagraphStyle } from "@opub/layout";

import { applyParagraphFormat, type ParagraphFormatPatch } from "../editing/paragraphFormat.js";
import { applyRunFormat, type RunFormatPatch } from "../editing/textEdit.js";

/** The style fields a shape or image frame can carry and the painter copies. */
const OBJECT_STYLE_FIELDS = {
  shape: [
    "fillColor",
    "gradientFill",
    "strokeColor",
    "strokeWidthPt",
    "strokeDash",
    "shadow",
    "opacity",
    "cornerRadiusPt",
  ],
  image: ["strokeColor", "strokeWidthPt", "shadow", "opacity", "cornerRadiusPt", "maskShape"],
} as const satisfies Readonly<Record<"shape" | "image", readonly string[]>>;

/** A captured shape/image style: only the fields that were present on the source. */
export interface ObjectStyleCapture {
  kind: "object";
  sourceId: string;
  sourceType: "shape" | "image";
  style: Record<string, unknown>;
}

/** A captured text style: resolved character fields plus resolved paragraph fields. */
export interface TextStyleCapture {
  kind: "text";
  sourceId: string;
  run: RunFormatPatch;
  paragraph: ParagraphFormatPatch;
}

export type FormatPainterCapture = ObjectStyleCapture | TextStyleCapture;

function readField(object: PageObject, field: string): unknown {
  return (object as unknown as Record<string, unknown>)[field];
}

/** The capture list for one object type; a named helper keeps the tuple indexable by the union. */
function objectStyleFields(type: "shape" | "image"): readonly string[] {
  return OBJECT_STYLE_FIELDS[type];
}

/** Structural equality for the plain values a style field holds (hex strings, numbers, arrays). */
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Captures the style of `object`, or `null` when there is nothing a painter could copy — a group,
 * a table, an empty text story.
 *
 * The capture is plain data with no document reference, so arming the painter cannot hold a stale
 * object: applying it re-reads the target from the live document and builds its command there.
 */
export function formatPainterCapture(
  document: Document,
  object: PageObject,
): FormatPainterCapture | null {
  if (object.type === "shape" || object.type === "image") {
    const style: Record<string, unknown> = {};
    for (const field of objectStyleFields(object.type)) {
      const value = readField(object, field);
      if (value !== undefined) style[field] = value;
    }
    if (Object.keys(style).length === 0) return null;
    return { kind: "object", sourceId: object.id, sourceType: object.type, style };
  }
  if (object.type === "text") return captureTextStyle(document, object);
  return null;
}

function captureTextStyle(document: Document, frame: TextFrameObject): TextStyleCapture | null {
  const story = document.stories[frame.storyId];
  if (story === undefined || story.paragraphs.length === 0) return null;
  const paragraph = story.paragraphs[0]!;
  // An empty story still resolves: the cascade answers with the frame's paragraph style and the
  // engine defaults, which is what a painter should paint onto a fresh target.
  const run = paragraph.runs[0] ?? { text: "" };
  const character = resolveRunStyle(document, paragraph, run);
  const resolved = resolveParagraphStyle(document, paragraph);
  return {
    kind: "text",
    sourceId: frame.id,
    run: {
      fontFamily: character.fontFamily,
      fontSizePt: character.fontSizePt,
      fontWeight: character.fontWeight,
      italic: character.italic,
      underline: character.underline,
      strikethrough: character.strikethrough,
      color: character.color,
    },
    paragraph: {
      align: resolved.align,
      lineHeight: resolved.lineHeight,
      spaceBeforePt: resolved.spaceBeforePt,
      spaceAfterPt: resolved.spaceAfterPt,
      firstLineIndentPt: resolved.firstLineIndentPt,
      listType: resolved.listType,
    },
  };
}

/**
 * Whether `capture` can be painted onto `target`: text onto text, a shape or image onto either of
 * the other kind. Used by the banner, the bar's pressed state and the canvas click.
 */
export function formatPainterApplies(capture: FormatPainterCapture, target: PageObject): boolean {
  if (capture.kind === "text") return target.type === "text";
  if (target.type !== "shape" && target.type !== "image") return false;
  return sharedStyleFields(capture, target.type).length > 0;
}

/** The captured fields the target's schema accepts, in capture order. */
function sharedStyleFields(capture: ObjectStyleCapture, targetType: "shape" | "image"): string[] {
  const allowed = objectStyleFields(targetType);
  return Object.keys(capture.style).filter((field) => allowed.includes(field));
}

export interface FormatPainterContext {
  /** The page the target lives on; `SetObjectStyle` addresses objects through it. */
  readonly pageId: string;
  /** The target text frame's story paragraphs; required for a text capture. */
  readonly paragraphs?: readonly Paragraph[];
  /**
   * True when the target is locked, directly or through a locked ancestor group. `@opub/core`
   * derives the object case itself; the caller supplies it for text frames, whose `UpdateText` has
   * no lock guard.
   */
  readonly targetLocked?: boolean;
}

/**
 * The ONE command a painter click issues, or `null` when the pair is incompatible, the target is
 * locked, or the target already holds the captured style (a no-op records no history, the same
 * rule every control follows).
 *
 * A shape/image pair yields `SetObjectStyle`; a text pair yields a single `UpdateText` that applies
 * the character and paragraph patches to the target story together — one command, one undo step.
 */
export function formatPainterCommand(
  capture: FormatPainterCapture,
  target: PageObject,
  context: FormatPainterContext,
): Command | null {
  if (capture.kind === "text") return textCommand(capture, target, context);

  if (target.type !== "shape" && target.type !== "image") return null;
  const style: Record<string, unknown> = {};
  for (const field of sharedStyleFields(capture, target.type)) {
    const value = capture.style[field];
    if (value !== undefined && !sameValue(value, readField(target, field))) style[field] = value;
  }
  if (Object.keys(style).length === 0) return null;
  // A locked target is refused by `applySetObjectStyle`'s `assertUnlocked` — the one lock rule in
  // the engine — rather than by a second check here.
  return { type: "SetObjectStyle", pageId: context.pageId, objectId: target.id, style };
}

function textCommand(
  capture: TextStyleCapture,
  target: PageObject,
  context: FormatPainterContext,
): Command | null {
  if (target.type !== "text") return null;
  // `UpdateText` edits a story shared by every frame in a chain and has no lock guard: refusing
  // here is what keeps a locked frame's text from being restyled through a command that would not
  // have noticed the lock.
  if (context.targetLocked ?? target.locked) return null;
  const paragraphs = context.paragraphs;
  if (paragraphs === undefined) return null;
  const withRun = applyRunFormat(paragraphs, capture.run);
  const next = applyParagraphFormat(withRun, capture.paragraph);
  if (sameValue(paragraphs, next)) return null;
  return { type: "UpdateText", storyId: target.storyId, paragraphs: next };
}
