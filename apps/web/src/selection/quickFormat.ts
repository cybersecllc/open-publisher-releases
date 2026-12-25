/**
 * Which controls the quick-format bar offers, and what they write (#271).
 *
 * The bar under the top toolbar adapts strictly to the current selection: nothing selected shows
 * the page-size chip, text frames show the character/paragraph controls, and a single shape or
 * image frame shows its style controls. This module holds those decisions plus every command the
 * bar can issue — pure and DOM-free, so the rules are unit-tested without a browser while the
 * component (`components/QuickFormatBar.tsx`) only renders what it returns.
 *
 * Nothing here is a second formatting path: the text commands come from the same
 * `runFormatCommand` / `paragraphFormatCommand` helpers the Inspector dispatches, and the object
 * controls write the same `SetObjectStyle` fields the Inspector already exposes. `displayRun` lives
 * here because both the Inspector's character panel and the bar must pick the same run to display.
 */
import type {
  Document,
  ImageFrameObject,
  Page,
  PageSetup,
  Paragraph,
  ShapeObject,
  TextFrameObject,
  TextRun,
  UpdateText,
} from "@opub/core";
import { CHARACTER_STYLE_DEFAULTS, resolveRunStyle } from "@opub/core";
import { resolveParagraphStyle } from "@opub/layout";

import {
  mergeParagraphFormatDisplay,
  paragraphFormatCommand,
  paragraphFormatDisplay,
  type ParagraphFormatDisplay,
  type ParagraphFormatPatch,
} from "../editing/paragraphFormat.js";
import {
  caretToTextOffset,
  runFormatCommand,
  selectionBounds,
  type RunFormatPatch,
  type TextRange16,
} from "../editing/textEdit.js";
import {
  frameTextEditSession,
  type FrameTextEditSession,
  type TextEditSession,
} from "../state/documentStore.js";
import { PAGE_SIZE_PRESETS, matchPreset, type PageSizeChoice } from "../state/pageSetup.js";
import { selectedObjects } from "./objects.js";

/**
 * The bar's mode for the current selection.
 *
 * - `document` — nothing selected, or a selection with no single formatting target (mixed types,
 *   several shapes, a group): the page-size chip is the only thing to offer.
 * - `text` — every selected object is a text frame; the character/paragraph controls act on the
 *   selected frames' stories.
 * - `object` — exactly one shape or image frame is selected; its fill, stroke, opacity and corner
 *   radius are editable, and an unlocked image additionally offers Replace/Crop.
 */
export type QuickFormatMode =
  | { readonly kind: "document" }
  | { readonly kind: "text"; readonly frames: readonly TextFrameObject[] }
  | { readonly kind: "object"; readonly object: ShapeObject | ImageFrameObject };

/** Decides the bar's mode from the active page and the store's selection ids. */
export function quickFormatMode(
  page: Page | undefined,
  selectedIds: readonly string[],
): QuickFormatMode {
  if (page === undefined || selectedIds.length === 0) return { kind: "document" };

  // `selectedObjects` only returns top-level objects on this page; an id that resolves to nothing
  // (a stale selection, a group child, an object on another page) means there is no single thing to
  // format, so the chip stands in rather than formatting something the user cannot see.
  const selected = selectedObjects(page, selectedIds);
  if (selected.length !== selectedIds.length || selected.length === 0) return { kind: "document" };

  const frames = selected.filter((object): object is TextFrameObject => object.type === "text");
  if (frames.length === selected.length) return { kind: "text", frames };

  if (selected.length === 1) {
    const object = selected[0]!;
    if (object.type === "shape" || object.type === "image") return { kind: "object", object };
  }

  return { kind: "document" };
}

/** The page-size chip: which preset the document's page is, and the label to show. */
export interface PageSizeChip {
  readonly presetId: PageSizeChoice;
  readonly label: string;
}

/**
 * Reads the preset off the stored page geometry — never a display unit, never a second copy of the
 * preset table. A size that matches nothing reads as "Custom size" and still opens Page Setup.
 */
export function pageSizeChip(setup: Pick<PageSetup, "widthPt" | "heightPt">): PageSizeChip {
  const presetId = matchPreset(setup);
  const preset = PAGE_SIZE_PRESETS.find((candidate) => candidate.id === presetId);
  return { presetId, label: preset?.label ?? "Custom size" };
}

// ---------------------------------------------------------------------------------------------
// Text: what the controls show
// ---------------------------------------------------------------------------------------------

/** The toggle's state as the resolved cascade reports it (#190). */
export interface CharacterState {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strikethrough: boolean;
}

/**
 * The run whose resolved values the inputs show: the run under the range's start, or the first run
 * of the paragraph a caret sits in. `null` only for a story with no run at all.
 */
export function displayRun(
  paragraphs: readonly Paragraph[],
  range: TextRange16 | null,
): { paragraph: Paragraph; run: TextRun } | null {
  if (range === null) {
    for (const paragraph of paragraphs) {
      const run = paragraph.runs[0];
      if (run !== undefined) return { paragraph, run };
    }
    return null;
  }

  const { start } = selectionBounds({ anchor: range.start16, focus: range.end16 });
  let cursor = 0;
  for (const paragraph of paragraphs) {
    const text = paragraph.runs.map((run) => run.text).join("");
    const end = cursor + text.length;
    if (start <= end) {
      const local = Math.max(0, Math.min(text.length, start - cursor));
      let runCursor = 0;
      for (const run of paragraph.runs) {
        const runEnd = runCursor + run.text.length;
        if (local <= runEnd || run === paragraph.runs[paragraph.runs.length - 1])
          return { paragraph, run };
        runCursor = runEnd;
      }
      return null;
    }
    cursor = end + 1; // the joining newline
  }
  return null;
}

/**
 * The open inline edit session, structurally — a *frame* session, so `null` means "no text edit the
 * bar can format" (which is also what a table-cell session narrows to).
 */
export type QuickTextEditLike = FrameTextEditSession;

/** The frame, range and caret paragraph the text controls read and write. */
export interface QuickTextScope {
  readonly frame: TextFrameObject;
  /** `null` formats the whole story — what a frame selection means. */
  readonly range: TextRange16 | null;
  readonly paragraphIndex: number | null;
}

/**
 * Resolves the edit scope against the selected frames.
 *
 * A live edit session on one of the selected frames scopes to its selection (or its caret when the
 * selection is collapsed). Any other selection formats every run and every paragraph of the
 * frames' stories, exactly like the Inspector's frame-selection scope.
 */
export function quickTextScope(
  document: Document,
  frames: readonly TextFrameObject[],
  session: TextEditSession | null,
  textSelection16: { readonly anchor: number; readonly focus: number } | null,
): QuickTextScope | null {
  const textEdit = frameTextEditSession(session);
  const editing =
    textEdit === null ? undefined : frames.find((frame) => frame.id === textEdit.frameId);
  const base = editing ?? frames[0];
  if (base === undefined) return null;
  if (editing === undefined || textEdit === null) {
    return { frame: base, range: null, paragraphIndex: null };
  }

  const story = document.stories[editing.storyId];
  if (story === undefined) return { frame: editing, range: null, paragraphIndex: null };

  let range: TextRange16;
  if (textSelection16 === null) {
    const offset = caretToTextOffset(story.paragraphs, textEdit.caret);
    range = { start16: offset, end16: offset };
  } else {
    range = {
      start16: Math.min(textSelection16.anchor, textSelection16.focus),
      end16: Math.max(textSelection16.anchor, textSelection16.focus),
    };
  }
  return { frame: editing, range, paragraphIndex: textEdit.caret.paragraphIndex };
}

/** Everything the bar's text controls display, resolved through the same cascade as layout. */
export interface QuickTextTarget {
  readonly frame: TextFrameObject;
  readonly range: TextRange16 | null;
  readonly paragraphIndex: number | null;
  readonly fontFamily: string;
  readonly fontSizePt: number;
  readonly color: string;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strikethrough: boolean;
  readonly align: NonNullable<Paragraph["align"]>;
  readonly listType: NonNullable<Paragraph["listType"]>;
}

/** The character/paragraph state to paint, or `null` when a frame's story is missing. */
export function quickTextTarget(
  document: Document,
  scope: QuickTextScope | null,
): QuickTextTarget | null {
  if (scope === null) return null;
  const story = document.stories[scope.frame.storyId];
  if (story === undefined) return null;

  const target = displayRun(story.paragraphs, scope.range);
  const style =
    target === null
      ? CHARACTER_STYLE_DEFAULTS
      : resolveRunStyle(document, target.paragraph, target.run);

  const paragraph = target?.paragraph ?? story.paragraphs[scope.paragraphIndex ?? 0];
  const resolved = paragraph === undefined ? null : resolveParagraphStyle(document, paragraph);

  return {
    frame: scope.frame,
    range: scope.range,
    paragraphIndex: scope.paragraphIndex,
    fontFamily: style.fontFamily,
    fontSizePt: style.fontSizePt,
    color: style.color,
    bold: style.fontWeight >= 700,
    italic: style.italic,
    underline: style.underline,
    strikethrough: style.strikethrough,
    align: resolved?.align ?? "left",
    listType: resolved?.listType ?? "none",
  };
}

/**
 * The range/index carrier for the command builders: only the frame that owns the open edit session
 * receives a range or a caret paragraph index, every other selected frame formats whole.
 */
export interface QuickTextFormatScope {
  readonly frameId: string | null;
  readonly range: TextRange16 | null;
  readonly paragraphIndex: number | null;
}

/** Builds the write scope from the same target the controls display. */
export function quickTextFormatScope(target: QuickTextTarget): QuickTextFormatScope {
  return {
    frameId: target.range === null ? null : target.frame.id,
    range: target.range,
    paragraphIndex: target.paragraphIndex,
  };
}

/** One frame per story, preferring the frame that owns the open edit session's range. */
function framesByStory(
  frames: readonly TextFrameObject[],
  scope: QuickTextFormatScope,
): TextFrameObject[] {
  const byStory = new Map<string, TextFrameObject>();
  for (const frame of frames) {
    const existing = byStory.get(frame.storyId);
    if (existing === undefined || frame.id === scope.frameId) byStory.set(frame.storyId, frame);
  }
  return [...byStory.values()];
}

/**
 * The `UpdateText` commands a character control issues for the selected frames — one per distinct
 * story, no-op stories skipped. Linked frames share a story, so a chain is formatted once.
 */
export function quickRunCommands(
  document: Document,
  frames: readonly TextFrameObject[],
  patch: RunFormatPatch,
  scope: QuickTextFormatScope,
): UpdateText[] {
  const commands: UpdateText[] = [];
  for (const frame of framesByStory(frames, scope)) {
    const story = document.stories[frame.storyId];
    if (story === undefined) continue;
    const range = frame.id === scope.frameId ? scope.range : null;
    const command = runFormatCommand(frame.storyId, story.paragraphs, patch, range);
    if (command !== null) commands.push(command);
  }
  return commands;
}

/** The `UpdateText` commands an alignment or list control issues, one per distinct story. */
export function quickParagraphCommands(
  document: Document,
  frames: readonly TextFrameObject[],
  patch: ParagraphFormatPatch,
  scope: QuickTextFormatScope,
): UpdateText[] {
  const commands: UpdateText[] = [];
  for (const frame of framesByStory(frames, scope)) {
    const story = document.stories[frame.storyId];
    if (story === undefined) continue;
    const index = frame.id === scope.frameId ? scope.paragraphIndex : null;
    const command = paragraphFormatCommand(frame.storyId, story.paragraphs, patch, index);
    if (command !== null) commands.push(command);
  }
  return commands;
}

/**
 * The paragraph controls' state across every story the bar formats.
 *
 * A live edit session scopes its own frame to the caret's paragraph; every other selected frame
 * reads (and writes) its whole story. When the selected frames disagree — a caret paragraph at 1.35
 * beside another frame's 1.2, or one story whose own paragraphs differ — the field reads `mixed`.
 */
export function quickParagraphDisplay(
  document: Document,
  frames: readonly TextFrameObject[],
  scope: QuickTextFormatScope,
): ParagraphFormatDisplay | null {
  const displays: ParagraphFormatDisplay[] = [];
  for (const frame of framesByStory(frames, scope)) {
    const story = document.stories[frame.storyId];
    if (story === undefined) continue;
    const index = frame.id === scope.frameId ? scope.paragraphIndex : null;
    const display = paragraphFormatDisplay(document, story.paragraphs, index);
    if (display !== null) displays.push(display);
  }
  return mergeParagraphFormatDisplay(displays);
}

/** The list type a bullet/numbered toggle click writes: pressing it again returns to no list. */
export function listTogglePatch(
  current: NonNullable<Paragraph["listType"]>,
  next: "bullet" | "numbered",
): ParagraphFormatPatch {
  return { listType: current === next ? "none" : next };
}

// ---------------------------------------------------------------------------------------------
// Objects: fill, stroke, opacity, corner radius
// ---------------------------------------------------------------------------------------------

/** `true` when the object paints an interior a solid fill colour can change. */
export function supportsFill(object: ShapeObject | ImageFrameObject): boolean {
  if (object.type !== "shape") return false;
  if (object.shapeKind === "line" || object.shapeKind === "arrow") return false;
  // A gradient fill paints instead of `fillColor` (#266); the gradient editor stays in the Inspector.
  return object.gradientFill === null || object.gradientFill === undefined;
}

/** `true` when the object has a corner radius the schema accepts and the painters honour. */
export function supportsCornerRadius(object: ShapeObject | ImageFrameObject): boolean {
  return object.type === "image" || object.shapeKind === "rect";
}

/** Opacity as the 0–100 percentage the slider shows. */
export function opacityPercent(object: { readonly opacity: number }): number {
  return Math.round(object.opacity * 100);
}

/** Clamps a slider percentage onto the schema's `0..1` opacity, rounded to two decimals. */
export function opacityPatch(percent: number): { readonly opacity: number } {
  if (!Number.isFinite(percent)) return { opacity: 1 };
  const clamped = Math.min(100, Math.max(0, percent));
  return { opacity: Math.round(clamped) / 100 };
}

/** Stroke width in points: non-negative, two decimals (the schema's `NonNegativePt`). */
export function normalizeStrokeWidth(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value * 100) / 100);
}

/**
 * The style patch a stroke-colour change writes.
 *
 * A colour on a zero-width stroke would be invisible, so the same command gives it the default 1 pt
 * width — one undo step for what the user sees change, and the Inspector agrees with the result.
 */
export function strokeColourPatch(
  object: { readonly strokeColor?: string | null; readonly strokeWidthPt: number },
  colour: string,
): { readonly strokeColor: string; readonly strokeWidthPt?: number } {
  return object.strokeWidthPt > 0
    ? { strokeColor: colour }
    : { strokeColor: colour, strokeWidthPt: 1 };
}
