/**
 * Text editing geometry and text-model helpers (issue #28).
 *
 * This module is deliberately DOM-free: the overlay component in `TextEditingOverlay.tsx` owns the
 * `<textarea>` and the caret chrome, and everything it needs to *place* that chrome comes from the
 * numbers here. The rule the canvas already follows — never measure text in CSS, never call
 * `getBoundingClientRect` on text — holds for the caret too. A caret's `x` is the run's own `x`
 * plus the advance of the characters before it, its baseline is the line's `baselineY`, and its
 * size is the run's `fontSizePt`.
 *
 * The advance function is injected (`AdvanceFn`) so tests can exercise the mapping with synthetic
 * metrics and the app can pass the same `FontRegistry.measure` the layout engine used. That is a
 * deterministic font table, not a CSS measurement.
 *
 * A `LayoutLine` carries no paragraph index and `LayoutRun.text` drops inter-word spaces (the gaps
 * are implied by `x`), so the caret model reconstructs the line → paragraph character mapping by
 * walking the story text: every run is a word, so its characters are the next non-space characters
 * of the story. This is the inverse of the breaker's contract and stays correct because the layout
 * we place the caret against is the layout of the *same* draft text.
 */
import {
  MAX_LETTER_SPACING_PT,
  MIN_LETTER_SPACING_PT,
  type Command,
  type Document,
  type Paragraph,
  type TextFrameObject,
  type TextRun,
  type TextTransform,
  type UpdateText,
} from "@opub/core";
import {
  layoutDocument,
  type FrameCursor,
  type FrameLayout,
  type LayoutLine,
  type LayoutResult,
  type LayoutRun,
} from "@opub/layout";
import type { FontFaceInfo, FontRegistry } from "@opub/templates";

/** A caret position in story coordinates. `charOffset` counts code points, like `FrameCursor`. */
export interface TextCaret {
  readonly paragraphIndex: number;
  readonly charOffset: number;
}

/** A caret/flash rectangle in page points, top-left origin. */
export interface CaretPoint {
  /** Left edge of the caret, page points. */
  readonly x: number;
  /** Top edge of the caret box, page points (derived from the line baseline and the size). */
  readonly y: number;
  /** Baseline the caret sits on, page points — carried so callers never re-derive it. */
  readonly baselineY: number;
  /** Height of the caret box, page points. */
  readonly heightPt: number;
  /** Point size of the run under the caret, page points. */
  readonly fontSizePt: number;
  /** Index into `FrameLayout.lines` the caret sits on. */
  readonly lineIndex: number;
}

/** A selected-text rectangle in page points. */
export interface SelectionRect {
  readonly x: number;
  readonly y: number;
  readonly widthPt: number;
  readonly heightPt: number;
}

/**
 * Advance of `text` for a resolved face at `sizePt`, in points. The app passes
 * `(face, text, size) => registry.measure(face, text, size).advanceWidthPt`; tests pass arithmetic.
 */
export type AdvanceFn = (face: FontFaceInfo, text: string, sizePt: number) => number;

/** Typing-burst coalescing window, matching the command engine's default. */
export const TYPING_COALESCE_WINDOW_MS = 300;

/** The advance function backed by a loaded font registry (the same table layout measured with). */
export function registryAdvance(registry: FontRegistry): AdvanceFn {
  return (face, text, sizePt) =>
    text.length === 0 ? 0 : registry.measure(face, text, sizePt).advanceWidthPt;
}

// ---------------------------------------------------------------------------------------------
// Paragraph / story text
// ---------------------------------------------------------------------------------------------

/** The plain text of one paragraph: its runs concatenated, spaces preserved. */
export function paragraphText(paragraph: Paragraph): string {
  return paragraph.runs.map((run) => run.text).join("");
}

/** One string per paragraph. */
export function paragraphTexts(paragraphs: readonly Paragraph[]): string[] {
  return paragraphs.map(paragraphText);
}

/**
 * The story as the editor's `<textarea>` sees it: paragraphs joined with `\n`. UTF-16 offsets into
 * this string are what `selectionStart`/`selectionEnd` report.
 */
export function storyText(paragraphs: readonly Paragraph[]): string {
  return paragraphTexts(paragraphs).join("\n");
}

/** Number of UTF-16 code units in the first `codePoints` code points of `text`. */
function utf16LengthOfCodePoints(text: string, codePoints: number): number {
  let units = 0;
  let seen = 0;
  for (const ch of text) {
    if (seen >= codePoints) break;
    units += ch.length;
    seen += 1;
  }
  return units;
}

/** UTF-16 offset of a caret in `paragraphs` (as reported by a textarea's selection). */
export function caretToTextOffset(paragraphs: readonly Paragraph[], caret: TextCaret): number {
  const texts = paragraphTexts(paragraphs);
  const index = clampInt(caret.paragraphIndex, 0, texts.length);
  let offset = 0;
  for (let i = 0; i < index; i += 1) offset += (texts[i] ?? "").length + 1;
  return offset + utf16LengthOfCodePoints(texts[index] ?? "", caret.charOffset);
}

/** Inverse of {@link caretToTextOffset}; offsets past the end clamp to the story end. */
export function caretFromTextOffset(paragraphs: readonly Paragraph[], offset16: number): TextCaret {
  const texts = paragraphTexts(paragraphs);
  let remaining = Math.max(0, Math.trunc(offset16));
  for (let i = 0; i < texts.length; i += 1) {
    const text = texts[i] ?? "";
    if (remaining <= text.length) {
      return { paragraphIndex: i, charOffset: codePointCount(text.slice(0, remaining)) };
    }
    remaining -= text.length + 1;
  }
  const last = Math.max(0, texts.length - 1);
  return { paragraphIndex: last, charOffset: codePointCount(texts[last] ?? "") };
}

function codePointCount(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

// ---------------------------------------------------------------------------------------------
// Editing the text model (selection range → command)
// ---------------------------------------------------------------------------------------------

/** Character-level style of a paragraph's first run, reused for a paragraph rewritten by an edit. */
function firstRunStyle(paragraph: Paragraph): Record<string, unknown> {
  const run = paragraph.runs[0] ?? { text: "" };
  const style: Record<string, unknown> = {};
  for (const key of [
    "styleId",
    "fontFamily",
    "fontSizePt",
    "fontWeight",
    "italic",
    "underline",
    "strikethrough",
    "letterSpacingPt",
    "textTransform",
    "color",
  ] as const) {
    if (run[key] !== undefined) style[key] = run[key];
  }
  return style;
}

/** A fresh paragraph id. Deterministic by default so reconcile stays pure for tests. */
export type ParagraphIdFactory = (index: number, text: string) => string;

/** The paragraph id generator the editor uses (unique enough for one document). */
export const defaultParagraphIdFactory: ParagraphIdFactory = (index, text) =>
  `p_${index}_${hashText(text)}`;

function hashText(text: string): string {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

/**
 * Rebuilds `paragraphs` from a new set of paragraph lines, preserving the style and identity of
 * every paragraph whose text did not change and of the paragraph a line replaced at the same index.
 * A split/normalised paragraph keeps its paragraph properties and its first run's character style,
 * collapsed into a single run — enough for the overlay to round-trip typing without losing the
 * document's type size, weight or paragraph spacing.
 */
export function reconcileParagraphs(
  original: readonly Paragraph[],
  lines: readonly string[],
  idFactory: ParagraphIdFactory = defaultParagraphIdFactory,
): Paragraph[] {
  return lines.map((text, index) => {
    const existing = original[index];
    if (existing !== undefined && paragraphText(existing) === text) return existing;

    const base = existing ?? original[original.length - 1];
    const id =
      existing !== undefined && idOrFallback(existing.id, "") !== ""
        ? existing.id
        : idFactory(index, text);
    const paragraph: Paragraph = {
      id,
      runs: [{ ...firstRunStyle(base ?? { id: id, runs: [{ text: "" }] }), text }],
    };
    if (base !== undefined) {
      for (const key of [
        "styleId",
        "align",
        "lineHeight",
        "spaceBeforePt",
        "spaceAfterPt",
        "firstLineIndentPt",
        "listType",
      ] as const) {
        if (base[key] !== undefined) (paragraph as Record<string, unknown>)[key] = base[key];
      }
    }
    return paragraph;
  });
}

function idOrFallback(id: unknown, fallback: string): string {
  return typeof id === "string" && id.length > 0 ? id : fallback;
}

/**
 * Applies a replacement over the text range `[start16, end16)` (a textarea selection) and returns
 * the resulting paragraphs. This is the "selection range → text model" step; `commandForRange`
 * wraps it in the typed `UpdateText` command the store's engine consumes.
 */
export function applyTextRange(
  paragraphs: readonly Paragraph[],
  start16: number,
  end16: number,
  replacement: string,
  idFactory: ParagraphIdFactory = defaultParagraphIdFactory,
): Paragraph[] {
  const text = storyText(paragraphs);
  const start = clampInt(start16, 0, text.length);
  const end = clampInt(Math.max(start16, end16), start, text.length);
  const next = `${text.slice(0, start)}${replacement}${text.slice(end)}`;
  return reconcileParagraphs(paragraphs, next.split("\n"), idFactory);
}

/** Builds the `UpdateText` command for a full set of paragraphs. */
export function buildUpdateTextCommand(storyId: string, paragraphs: readonly Paragraph[]): Command {
  return { type: "UpdateText", storyId, paragraphs: paragraphs.map((p) => structuredClone(p)) };
}

/** Selection range + replacement → the typed command the store's engine records. */
export function commandForRange(
  storyId: string,
  paragraphs: readonly Paragraph[],
  start16: number,
  end16: number,
  replacement: string,
  idFactory: ParagraphIdFactory = defaultParagraphIdFactory,
): Command {
  return buildUpdateTextCommand(
    storyId,
    applyTextRange(paragraphs, start16, end16, replacement, idFactory),
  );
}

/**
 * True when two edits belong to the same coalesced typing burst. The overlay uses this to decide
 * that a keystroke continues the current burst (rather than starting a fresh undo entry); the
 * command engine applies the same window when it merges `UpdateText` entries.
 */
export function withinCoalesceWindow(
  previousMs: number,
  nextMs: number,
  windowMs: number = TYPING_COALESCE_WINDOW_MS,
): boolean {
  if (!Number.isFinite(previousMs) || !Number.isFinite(nextMs)) return false;
  const delta = nextMs - previousMs;
  return delta >= 0 && delta <= windowMs;
}

// ---------------------------------------------------------------------------------------------
// Character (run) formatting — issue #190
// ---------------------------------------------------------------------------------------------

/**
 * A UTF-16 range into `storyText(paragraphs)` — exactly what a textarea's `selectionStart`/
 * `selectionEnd` report, so the overlay's live selection addresses the same units. A collapsed
 * range (`start16 === end16`) is a caret.
 */
export interface TextRange16 {
  readonly start16: number;
  readonly end16: number;
}

/** The run fields the character panel writes. All optional on `TextRun`; `undefined` = inherit. */
export interface RunFormatPatch {
  fontFamily?: TextRun["fontFamily"];
  fontSizePt?: TextRun["fontSizePt"];
  fontWeight?: TextRun["fontWeight"];
  italic?: TextRun["italic"];
  underline?: TextRun["underline"];
  strikethrough?: TextRun["strikethrough"];
  /** Tracking in points (#481); `0` is the resolved default and widens nothing. */
  letterSpacingPt?: TextRun["letterSpacingPt"];
  /** Non-destructive text case (#481); the glyphs are shaped, the story text is never rewritten. */
  textTransform?: TextRun["textTransform"];
  color?: TextRun["color"];
}

/**
 * The size band the character panel offers, in points. The schema accepts 0.1–2000 pt; the panel is
 * deliberately narrower (a control, not a constraint) and snaps to whole points.
 */
export const CHARACTER_SIZE_MIN_PT = 1;
export const CHARACTER_SIZE_MAX_PT = 400;

/** Clamps to the panel's band. Whole points: the input advertises `step=1` and text is not measured. */
export function normalizeFontSizePt(value: number): number {
  if (!Number.isFinite(value)) return CHARACTER_SIZE_MIN_PT;
  const clamped = Math.min(CHARACTER_SIZE_MAX_PT, Math.max(CHARACTER_SIZE_MIN_PT, value));
  return Math.round(clamped);
}

/**
 * The tracking band the controls offer, in points — the schema's own inclusive bounds (#481), not a
 * narrower editorial choice. A control that clamped to something wider would send a value the
 * validator rejects, and the edit would vanish with no undo step to blame.
 */
export const LETTER_SPACING_MIN_PT = MIN_LETTER_SPACING_PT;
export const LETTER_SPACING_MAX_PT = MAX_LETTER_SPACING_PT;

/**
 * Clamps tracking into the schema's band and keeps two decimals, so a typed `1.25` pt stays `1.25`
 * instead of carrying binary-float noise into the document. A non-finite entry reads as `0` — the
 * resolved default — rather than as an out-of-range number.
 */
export function normalizeLetterSpacingPt(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(LETTER_SPACING_MAX_PT, Math.max(LETTER_SPACING_MIN_PT, value));
  return Math.round(clamped * 100) / 100;
}

/**
 * The four cases the schema accepts, in picker order (#481). The labels are the user-facing names
 * the issue asks for; the values are exactly `TextTransformSchema`'s enum, so a selection can be
 * written without a translation table.
 */
export const TEXT_TRANSFORM_OPTIONS = [
  { value: "none", label: "Normal" },
  { value: "uppercase", label: "UPPERCASE" },
  { value: "lowercase", label: "lowercase" },
  { value: "capitalize", label: "Title Case" },
] as const satisfies readonly { readonly value: TextTransform; readonly label: string }[];

/** A `TextTransform` for a picker value, or `null` when it is not one of the four. */
export function normalizeTextTransform(value: string): TextTransform | null {
  const match = TEXT_TRANSFORM_OPTIONS.find((option) => option.value === value);
  return match === undefined ? null : match.value;
}

/**
 * The one colour format a run fill accepts: opaque lowercase `#rrggbb` (`ColorSchema` in
 * `@opub/core`). Anything else — a named colour, `rgb()`, an 8-digit value — is rejected rather
 * than coerced, because a wrong string would be refused by the command and silently lose the edit.
 */
export function normalizeRunColour(value: string): string | null {
  return /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
}

/** The fields of `patch` that are actually set. `undefined` means "inherit", never "write". */
function presentFields(patch: RunFormatPatch): [string, unknown][] {
  return Object.entries(patch).filter(([, value]) => value !== undefined);
}

/** A copy of `run` with every present field of the patch written onto it; identity preserved. */
function patchedRun(run: TextRun, entries: readonly [string, unknown][]): TextRun {
  const next = { ...run } as Record<string, unknown>;
  for (const [key, value] of entries) next[key] = value;
  return next as TextRun;
}

/**
 * Copies `paragraphs`, writing `patch` onto the runs that `range` covers.
 *
 * - `range === null` targets every run of every paragraph: what a frame selection means.
 * - a collapsed range targets the paragraph the caret sits in — there is no character range to
 *   split, and a caret's bold key is understood as "this paragraph" (the same scope the paragraph
 *   panel gives a caret).
 * - a character range splits runs at its boundaries, so a half-selected word keeps the formatting
 *   before and after the range untouched.
 *
 * Pure and lossless: paragraph ids, other paragraph fields, run `styleId`s and the text itself are
 * preserved, so `UpdateText` changes character formatting only.
 */
export function applyRunFormat(
  paragraphs: readonly Paragraph[],
  patch: RunFormatPatch,
  range: TextRange16 | null = null,
): Paragraph[] {
  const entries = presentFields(patch);
  if (entries.length === 0) return paragraphs.map((paragraph) => structuredClone(paragraph));

  if (range === null) {
    return paragraphs.map((paragraph) => ({
      ...structuredClone(paragraph),
      runs: paragraph.runs.map((run) => patchedRun(run, entries)),
    }));
  }

  const story = storyText(paragraphs);
  const start = clampInt(Math.min(range.start16, range.end16), 0, story.length);
  const end = clampInt(Math.max(range.start16, range.end16), 0, story.length);
  const collapsed = start === end ? caretFromTextOffset(paragraphs, start).paragraphIndex : null;

  let cursor = 0;
  return paragraphs.map((paragraph, index) => {
    const text = paragraphText(paragraph);
    const paragraphStart = cursor;
    cursor += text.length + 1; // the joining newline

    if (collapsed !== null) {
      return collapsed === index
        ? {
            ...structuredClone(paragraph),
            runs: paragraph.runs.map((run) => patchedRun(run, entries)),
          }
        : structuredClone(paragraph);
    }

    const from = Math.max(0, start - paragraphStart);
    const to = Math.min(text.length, end - paragraphStart);
    if (from >= to) return structuredClone(paragraph);

    // Walk the paragraph's runs, splitting the two the range cuts through.
    const runs: TextRun[] = [];
    let runCursor = 0;
    for (const run of paragraph.runs) {
      const runEnd = runCursor + run.text.length;
      const pieceFrom = Math.max(from, runCursor);
      const pieceTo = Math.min(to, runEnd);
      if (pieceFrom >= pieceTo) {
        runs.push({ ...run });
        runCursor = runEnd;
        continue;
      }
      const localFrom = pieceFrom - runCursor;
      const localTo = pieceTo - runCursor;
      if (localFrom > 0) runs.push({ ...run, text: run.text.slice(0, localFrom) });
      runs.push(patchedRun({ ...run, text: run.text.slice(localFrom, localTo) }, entries));
      if (localTo < run.text.length) runs.push({ ...run, text: run.text.slice(localTo) });
      runCursor = runEnd;
    }
    return { ...structuredClone(paragraph), runs };
  });
}

/** `true` when two paragraph lists serialise identically — a formatting edit that changed nothing. */
function sameStory(a: readonly Paragraph[], b: readonly Paragraph[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The one `UpdateText` a character control issues, or `null` when nothing would change.
 *
 * `null` for a no-op is what keeps one undo step equal to one visible change (the rule the
 * paragraph panel and the Arrange buttons follow), and it is also the undo-identity guarantee: a
 * command that would rewrite the story without altering a targeted run is never recorded. A range
 * entirely outside the story is a no-op too, never a whole-story rewrite from a stale offset.
 */
export function runFormatCommand(
  storyId: string,
  paragraphs: readonly Paragraph[],
  patch: RunFormatPatch,
  range: TextRange16 | null = null,
): UpdateText | null {
  if (presentFields(patch).length === 0) return null;
  if (range !== null) {
    const text = storyText(paragraphs);
    const start = Math.min(range.start16, range.end16);
    const end = Math.max(range.start16, range.end16);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    if (end < 0 || start > text.length) return null;
  }
  const next = applyRunFormat(paragraphs, patch, range);
  if (sameStory(paragraphs, next)) return null;
  return { type: "UpdateText", storyId, paragraphs: next };
}

// ---------------------------------------------------------------------------------------------
// Live text-edit bridge
// ---------------------------------------------------------------------------------------------

/**
 * The overlay's handle on the session it owns, for controls that live outside it (the Inspector's
 * character panel, issue #190).
 *
 * Those controls press a toolbar button while the `<textarea>` holds the caret. They must (a) let
 * the overlay commit any typing it has debounced, (b) read the story *after* that commit so their
 * `UpdateText` starts from the current paragraphs, and (c) hand focus and the selection back
 * afterwards. A module-level slot is enough for that: exactly one session is open at a time, and
 * the overlay clears it on unmount so a stale closure can never be called.
 */
export interface ActiveTextEditBridge {
  /** Emits the overlay's debounced `UpdateText` immediately. */
  readonly flush: () => void;
  /** Returns focus to the textarea, restoring the UTF-16 selection when given. */
  readonly focus: (start16?: number, end16?: number) => void;
}

let activeBridge: ActiveTextEditBridge | null = null;

/** Registers (or clears, with `null`) the open session's bridge. Called by the overlay only. */
export function setActiveTextEditBridge(bridge: ActiveTextEditBridge | null): void {
  activeBridge = bridge;
}

/** Commits pending typing in the open session, if any. A no-op outside a session. */
export function flushActiveTextEdit(): void {
  activeBridge?.flush();
}

/** Restores focus + selection to the open session's textarea, if any. A no-op outside a session. */
export function focusActiveTextEdit(start16?: number, end16?: number): void {
  activeBridge?.focus(start16, end16);
}

/** True while a canvas text-edit session is open (the Inspector uses it to pick its scope). */
export function hasActiveTextEdit(): boolean {
  return activeBridge !== null;
}

// ---------------------------------------------------------------------------------------------
// Draft layout against the real document
// ---------------------------------------------------------------------------------------------

/**
 * Lays out the *real* document with the edited story replaced by the draft paragraphs.
 *
 * The overlay used to hand the engine a one-frame document. That was cheap but wrong: a linked
 * chain lost its downstream frames, so nothing typed in frame 1 ever reflowed into frame 2, and a
 * page wrap exclusion was invisible because the obstacle objects were not in the document. The
 * draft therefore replaces only the story's paragraphs and leaves every page, object, master and
 * other story in place; the engine's own chain walk (#12) and wrap path (#13) then decide where
 * each line lands, exactly as the canvas will once the edit is committed.
 */
export function layoutDraftStory(
  document: Document,
  storyId: string,
  paragraphs: readonly Paragraph[],
  registry: FontRegistry,
): LayoutResult | null {
  const existing = document.stories[storyId];
  if (existing === undefined) return null;
  const stories: Document["stories"] = {
    ...document.stories,
    [storyId]: {
      ...existing,
      paragraphs: paragraphs.map((paragraph) => structuredClone(paragraph)),
    },
  };
  return layoutDocument({ ...document, stories }, registry);
}

/** The layout of one frame inside a full-document result, or `null` when it placed no lines. */
export function frameLayoutFor(result: LayoutResult, frameId: string): FrameLayout | null {
  return result.frames.find((candidate) => candidate.frameId === frameId) ?? null;
}

/** The frame a `prevFrameId`/`nextFrameId` link names, anywhere in the document. */
function findTextFrame(document: Document, frameId: string): TextFrameObject | null {
  for (const page of document.pages) {
    for (const object of page.objects) {
      if (object.id === frameId && object.type === "text") return object;
    }
  }
  return null;
}

/**
 * Where this frame's slice of the story begins: the cursor its predecessor in the linked chain
 * stopped at. A frame that is not the head of its chain must offset every caret and selection by
 * the text the earlier frames consumed, or its first glyph would map to story offset 0.
 *
 * `endCursor` counts code points of the *expanded* text (dynamic tokens), which is what the layout
 * placed — the caret model walks the same laid-out text, so the two agree.
 */
export function startCursorForFrame(
  document: Document,
  frame: TextFrameObject,
  result: LayoutResult,
): FrameCursor {
  const seen = new Set<string>([frame.id]);
  let prevId: string | null | undefined = frame.prevFrameId ?? null;
  while (prevId !== null && prevId !== undefined && !seen.has(prevId)) {
    seen.add(prevId);
    const previous = findTextFrame(document, prevId);
    const previousLayout = frameLayoutFor(result, prevId);
    if (previousLayout !== null) {
      if (previousLayout.endCursor !== null) return previousLayout.endCursor;
      // The predecessor consumed the whole story: this frame starts past its last paragraph.
      return {
        paragraphIndex: document.stories[frame.storyId]?.paragraphs.length ?? 0,
        charOffset: 0,
      };
    }
    if (previous === null) break;
    prevId = previous.prevFrameId ?? null;
  }
  return { paragraphIndex: 0, charOffset: 0 };
}

/**
 * The caret model for one frame of the *real* document's layout, offset by whatever the earlier
 * frames of its chain consumed. Both the double-click caret placement and the overlay use this, so
 * they cannot disagree about a mid-story frame.
 */
export function frameCaretModel(
  paragraphs: readonly Paragraph[],
  document: Document,
  frame: TextFrameObject,
  result: LayoutResult,
  advance: AdvanceFn,
): CaretModel {
  const layout = frameLayoutFor(result, frame.id);
  const fallbackX = frame.x + (frame.paddingPt?.left ?? 0);
  return buildCaretModel(
    paragraphs,
    layout?.lines ?? [],
    advance,
    fallbackX,
    startCursorForFrame(document, frame, result),
  );
}

// ---------------------------------------------------------------------------------------------
// Caret model
// ---------------------------------------------------------------------------------------------

/** One caret boundary on a line: a story text offset and the page x of that boundary. */
interface LineBoundary {
  /** UTF-16 offset into `storyText`. */
  readonly offset16: number;
  readonly x: number;
  /** True for a space the breaker dropped between words: a caret position, but not a line start. */
  readonly implied?: boolean;
}

/** One line's caret boundaries plus the vertical geometry the caret is drawn against. */
interface LineGeometry {
  readonly baselineY: number;
  readonly fontSizePt: number;
  readonly boundaries: readonly LineBoundary[];
}

/** Per-line caret geometry for a laid-out frame and the paragraphs that produced it. */
export interface CaretModel {
  readonly lines: readonly LineGeometry[];
  /** Fallback x for a caret on an empty line (the frame content box's left edge). */
  readonly fallbackX: number;
}

interface StoryChar {
  readonly offset16: number;
  readonly paragraphIndex: number;
  readonly ch: string;
}

/** Flattens the story into UTF-16 addressed characters, remembering paragraph boundaries. */
function storyChars(paragraphs: readonly Paragraph[]): {
  chars: StoryChar[];
  paragraphStarts: number[];
  paragraphLengths: number[];
} {
  const chars: StoryChar[] = [];
  const paragraphStarts: number[] = [];
  const paragraphLengths: number[] = [];
  let offset16 = 0;
  paragraphs.forEach((paragraph, paragraphIndex) => {
    const text = paragraphText(paragraph);
    paragraphStarts.push(offset16);
    paragraphLengths.push(text.length);
    for (let index = 0; index < text.length; index += 1) {
      chars.push({ offset16: offset16 + index, paragraphIndex, ch: text[index] ?? "" });
      // Advance by the code point, not the surrogate half, so `offset16` addresses textarea units.
      const code = text.codePointAt(index);
      if (code !== undefined && code > 0xffff) index += 1;
    }
    offset16 += text.length + 1; // the joining newline
  });
  return { chars, paragraphStarts, paragraphLengths };
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

/** Advance from the start of `run` to the caret after `count` code points. */
export function runCaretX(run: LayoutRun, count: number, advance: AdvanceFn): number {
  if (count <= 0) return run.x;
  if (count >= codePointCount(run.text)) return run.x + run.widthPt;
  const prefix = [...run.text].slice(0, count).join("");
  // Tracking adds one gap between each pair of glyphs, so `count` glyphs to the left of the caret
  // carry `count - 1` gaps — the same `(n - 1)` convention the layout uses when it reserves the
  // run's width. The end-of-run case above already returns that reserved width.
  const gaps = Math.max(0, count - 1) * run.letterSpacingPt;
  return run.x + advance(run.resolvedFace, prefix, run.fontSizePt) + gaps;
}

/**
 * Builds the caret model from the paragraphs and the frame layout they produced. Pure over its
 * inputs (the font table is injected), so the mapping is unit-tested with synthetic metrics.
 */
export function buildCaretModel(
  paragraphs: readonly Paragraph[],
  lines: readonly LayoutLine[],
  advance: AdvanceFn,
  fallbackX = 0,
  start: TextCaret = { paragraphIndex: 0, charOffset: 0 },
): CaretModel {
  const { chars } = storyChars(paragraphs);
  // A frame that is not the head of its chain starts part-way into the story. Walk the flattened
  // story to that absolute offset so every boundary this frame produces is a story offset, not a
  // frame-local one — the textarea's selection is always story-wide.
  let cursor = 0;
  const startOffset16 = caretToTextOffset(paragraphs, start);
  while (cursor < chars.length && (chars[cursor]?.offset16 ?? 0) < startOffset16) cursor += 1;
  const geometry: LineGeometry[] = lines.map((line) => {
    const boundaries: LineBoundary[] = [];
    let previousEndX = line.x;
    let firstCharOffset: number | null = null;

    for (const run of line.runs) {
      const runChars = [...run.text];
      if (runChars.length === 0) continue;

      // Skip the whitespace the breaker dropped between words, interpolating each skipped space
      // across the gap the engine implied (`previousEndX` → `run.x`).
      let matchStart = cursor;
      while (matchStart < chars.length && isWhitespace(chars[matchStart]?.ch ?? "")) {
        matchStart += 1;
      }
      if ((chars[matchStart]?.ch ?? "") !== runChars[0]) {
        // A shaped substitution we cannot map (tokens/ligatures): fall back to the cursor so the
        // caret still lands on a sane boundary instead of vanishing.
        matchStart = cursor;
      }
      const gap = matchStart - cursor;
      for (let index = 0; index < gap; index += 1) {
        const char = chars[cursor + index];
        if (char === undefined) break;
        const t = gap === 1 ? 0.5 : (index + 0.5) / gap;
        boundaries.push({
          offset16: char.offset16,
          x: previousEndX + (run.x - previousEndX) * t,
          implied: true,
        });
      }

      if (firstCharOffset === null && chars[matchStart] !== undefined) {
        firstCharOffset = chars[matchStart]!.offset16;
      }

      for (let count = 0; count < runChars.length; count += 1) {
        const char = chars[matchStart + count];
        if (char !== undefined && char.ch === runChars[count]) {
          boundaries.push({ offset16: char.offset16, x: runCaretX(run, count, advance) });
        }
      }
      cursor = matchStart + runChars.length;
      previousEndX = run.x + run.widthPt;
    }

    // A caret at the end of the line sits just past the last glyph. An empty line (an empty
    // paragraph) has no glyph to stand behind, so its single boundary is the paragraph start: one
    // before the first character of the next paragraph, or the story end for a trailing empty
    // paragraph.
    const lineEndOffset =
      boundaries.length > 0
        ? (boundaries[boundaries.length - 1]!.offset16 ?? 0) + 1
        : chars[cursor] !== undefined
          ? chars[cursor]!.offset16 - 1
          : storyText(paragraphs).length;
    boundaries.push({ offset16: lineEndOffset, x: previousEndX });

    boundaries.sort((a, b) => a.offset16 - b.offset16);
    return { baselineY: line.baselineY, fontSizePt: lineFontSize(line), boundaries };
  });

  return { lines: geometry, fallbackX };
}

function lineFontSize(line: LayoutLine): number {
  let size = 0;
  for (const run of line.runs) size = Math.max(size, run.fontSizePt);
  return size > 0 ? size : 12;
}

/** Height of the caret box for a line: one em of the run's point size. */
function caretHeight(fontSizePt: number): number {
  return fontSizePt > 0 ? fontSizePt : 12;
}

/** Index of the laid-out line a caret at `offset16` belongs to (clamped to the first line). */
function lineIndexAtOffset(model: CaretModel, offset16: number): number {
  for (let index = 0; index < model.lines.length; index += 1) {
    const line = model.lines[index]!;
    const first = line.boundaries[0];
    const last = line.boundaries[line.boundaries.length - 1];
    if (first === undefined || last === undefined) continue;
    if (offset16 < first.offset16) continue;
    if (offset16 > last.offset16 && index < model.lines.length - 1) continue;
    return index;
  }
  return 0;
}

/** The caret position for a UTF-16 offset, or `null` when there is no line to draw against. */
export function caretPointAtOffset(model: CaretModel, offset16: number): CaretPoint | null {
  if (model.lines.length === 0) return null;
  const chosenLine = lineIndexAtOffset(model, offset16);
  const x =
    model.lines[chosenLine] === undefined
      ? null
      : interpolateX(model.lines[chosenLine]!.boundaries, offset16);

  const line = model.lines[chosenLine];
  if (line === undefined) return null;
  const resolvedX = x ?? line.boundaries[0]?.x ?? model.fallbackX;
  const heightPt = caretHeight(line.fontSizePt);
  return {
    x: resolvedX,
    y: line.baselineY - heightPt * 0.8,
    baselineY: line.baselineY,
    heightPt,
    fontSizePt: line.fontSizePt,
    lineIndex: chosenLine,
  };
}

function interpolateX(boundaries: readonly LineBoundary[], offset16: number): number {
  if (boundaries.length === 0) return 0;
  let previous = boundaries[0]!;
  for (const boundary of boundaries) {
    if (boundary.offset16 === offset16) return boundary.x;
    if (boundary.offset16 > offset16) {
      const span = boundary.offset16 - previous.offset16;
      if (span <= 0) return boundary.x;
      const t = (offset16 - previous.offset16) / span;
      return previous.x + (boundary.x - previous.x) * t;
    }
    previous = boundary;
  }
  return previous.x;
}

/**
 * The caret closest to a page-space point — used to place the caret where a double-click landed.
 * This is the inverse of {@link caretPointAtOffset}: it chooses the line whose baseline band
 * contains `point.y`, then the boundary whose x is nearest `point.x`.
 */
export function caretFromPoint(
  model: CaretModel,
  paragraphs: readonly Paragraph[],
  point: { readonly x: number; readonly y: number },
): TextCaret {
  if (model.lines.length === 0) return { paragraphIndex: 0, charOffset: 0 };

  let chosen = model.lines[0]!;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const line of model.lines) {
    const size = caretHeight(line.fontSizePt);
    const top = line.baselineY - size;
    const bottom = line.baselineY + size * 0.35;
    const inBand = point.y >= top && point.y <= bottom;
    const distance = inBand ? 0 : Math.min(Math.abs(point.y - top), Math.abs(point.y - bottom));
    if (distance < bestDistance) {
      bestDistance = distance;
      chosen = line;
    }
  }

  let nearest = chosen.boundaries[0];
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const boundary of chosen.boundaries) {
    const distance = Math.abs(boundary.x - point.x);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = boundary;
    }
  }
  if (nearest === undefined) return { paragraphIndex: 0, charOffset: 0 };
  return caretFromTextOffset(paragraphs, nearest.offset16);
}

/** Keys the overlay moves the caret with; each maps to one laid-out boundary or neighbour. */
export type CaretMoveKey = "left" | "right" | "up" | "down" | "home" | "end";

/** Moves one UTF-16 unit left, stepping over a surrogate pair as a single character. */
function stepLeft(text: string, offset: number): number {
  if (offset <= 0) return 0;
  const before = text.charCodeAt(offset - 1);
  const beforeBefore = offset >= 2 ? text.charCodeAt(offset - 2) : 0;
  const isLow = before >= 0xdc00 && before <= 0xdfff;
  const isHigh = beforeBefore >= 0xd800 && beforeBefore <= 0xdbff;
  return isLow && isHigh ? offset - 2 : offset - 1;
}

/** Moves one UTF-16 unit right, stepping over a surrogate pair as a single character. */
function stepRight(text: string, offset: number): number {
  if (offset >= text.length) return text.length;
  const code = text.codePointAt(offset);
  return offset + (code !== undefined && code > 0xffff ? 2 : 1);
}

/** The boundary of `line` whose x is nearest `x` (its offset), for vertical caret moves. */
function nearestBoundaryOffset(line: LineGeometry, x: number): number {
  let nearest = line.boundaries[0];
  let distance = Number.POSITIVE_INFINITY;
  for (const boundary of line.boundaries) {
    const next = Math.abs(boundary.x - x);
    if (next < distance) {
      distance = next;
      nearest = boundary;
    }
  }
  return nearest?.offset16 ?? 0;
}

/**
 * The UTF-16 offset the caret moves to for an arrow / Home / End key (`shift` is the caller's
 * concern — it only decides whether the previous anchor is kept). Pure over the same layout the
 * overlay paints, so the caret lands on a real boundary and never on a CSS line box.
 */
export function moveCaretOffset(
  model: CaretModel,
  paragraphs: readonly Paragraph[],
  offset16: number,
  key: CaretMoveKey,
): number {
  const text = storyText(paragraphs);
  const offset = clampInt(offset16, 0, text.length);
  if (model.lines.length === 0) return offset;

  const lineIndex = lineIndexAtOffset(model, offset);
  const line = model.lines[lineIndex]!;

  switch (key) {
    case "left":
      return stepLeft(text, offset);
    case "right":
      return stepRight(text, offset);
    case "home": {
      // A wrapped line starts at its first real glyph, not at the space the breaker dropped.
      const first = line.boundaries.find((boundary) => boundary.implied !== true);
      return first?.offset16 ?? line.boundaries[0]?.offset16 ?? 0;
    }
    case "end":
      return line.boundaries[line.boundaries.length - 1]?.offset16 ?? text.length;
    case "up":
    case "down": {
      const targetIndex = lineIndex + (key === "up" ? -1 : 1);
      const target = model.lines[targetIndex];
      if (target === undefined) return offset;
      const caret = caretPointAtOffset(model, offset);
      const x = caret?.x ?? line.boundaries[0]?.x ?? 0;
      return nearestBoundaryOffset(target, x);
    }
  }
}

/** A textarea-shaped caret selection: `anchor` is the fixed end, `focus` is the moving end. */
export interface CaretSelection {
  readonly anchor: number;
  readonly focus: number;
}

/** `[start, end)` of a caret selection, in either direction. */
export function selectionBounds(selection: CaretSelection): { start: number; end: number } {
  return {
    start: Math.min(selection.anchor, selection.focus),
    end: Math.max(selection.anchor, selection.focus),
  };
}

/**
 * Applies one arrow / Home / End key to a selection.
 *
 * The *focus* end is what moves; the anchor is what Shift pins. Anchoring on the selection bounds
 * instead would make a backwards Shift+ArrowLeft re-derive its start from the old focus every time,
 * so the selection would grow by one character and then stick. With the focus carried here, left
 * and right extension both accumulate and can cross a run/word boundary in a single run.
 */
export function moveSelection(
  model: CaretModel,
  paragraphs: readonly Paragraph[],
  selection: CaretSelection,
  key: CaretMoveKey,
  extend: boolean,
): CaretSelection {
  const { start, end } = selectionBounds(selection);
  if (!extend && start !== end && (key === "left" || key === "right")) {
    // A plain arrow collapses a range to the edge it points at, exactly like a textarea.
    const collapsed = key === "left" ? start : end;
    return { anchor: collapsed, focus: collapsed };
  }
  const next = moveCaretOffset(model, paragraphs, selection.focus, key);
  return extend ? { anchor: selection.anchor, focus: next } : { anchor: next, focus: next };
}

/** The selected rectangles for a UTF-16 range, one per line the range touches. */
export function selectionRects(model: CaretModel, start16: number, end16: number): SelectionRect[] {
  const start = Math.min(start16, end16);
  const end = Math.max(start16, end16);
  if (start === end) return [];

  const rects: SelectionRect[] = [];
  for (const line of model.lines) {
    const first = line.boundaries[0];
    const last = line.boundaries[line.boundaries.length - 1];
    if (first === undefined || last === undefined) continue;
    if (end < first.offset16 || start > last.offset16) continue;
    const xStart = interpolateX(line.boundaries, Math.max(start, first.offset16));
    const xEnd = interpolateX(line.boundaries, Math.min(end, last.offset16));
    if (xEnd <= xStart) continue;
    const heightPt = caretHeight(line.fontSizePt);
    rects.push({
      x: xStart,
      y: line.baselineY - heightPt * 0.8,
      widthPt: xEnd - xStart,
      heightPt,
    });
  }
  return rects;
}

/** True when `paragraphs` produce any non-empty text. Empty frames still get a caret. */
export function storyIsEmpty(paragraphs: readonly Paragraph[]): boolean {
  return paragraphs.every((paragraph) => paragraphText(paragraph).length === 0);
}

// ---------------------------------------------------------------------------------------------
// Run paint (#181)
// ---------------------------------------------------------------------------------------------

/**
 * Colour a run paints with when the layout placed none (an empty `color`).
 *
 * A frame has no single text colour — the engine resolves one per run — so the overlay's paint
 * path must read `LayoutRun.color` exactly as `PageCanvas` and the PDF exporter do. This is the
 * only default: a run the engine coloured is *always* painted in that colour, including white on a
 * dark banner, which is what issue #181 broke by hardcoding one near-black fill for every run.
 */
export const RUN_FILL_FALLBACK = "#111827";

/** The SVG attributes that paint one run's glyphs. */
export interface RunPaint {
  /** `fill` for the run's `<text>`: the run's resolved colour, or {@link RUN_FILL_FALLBACK}. */
  readonly fill: string;
}

/**
 * The paint attributes for one laid-out run.
 *
 * Pure and layout-driven: colour comes from `LayoutRun.color` only. Nothing here inspects the
 * story, the paragraph or a CSS computed style, so the overlay cannot drift from the canvas.
 */
export function runPaint(run: Pick<LayoutRun, "color">): RunPaint {
  const color = typeof run.color === "string" ? run.color.trim() : "";
  return { fill: color.length > 0 ? color : RUN_FILL_FALLBACK };
}

/** One decoration rule, ready to stroke, in absolute page points. */
export interface DecorationPaint {
  readonly kind: "underline" | "strikethrough";
  /** Left end of the rule, page points. */
  readonly x1: number;
  /** Right end of the rule, page points. */
  readonly x2: number;
  /** Centre line of the rule, page points. */
  readonly y: number;
  /** Stroke width, points. */
  readonly strokeWidthPt: number;
  /** Stroke colour: the resolved colour of the run the rule decorates. */
  readonly stroke: string;
}

/**
 * The drawable decoration rules of one line, straight from the engine.
 *
 * Underline/strikethrough are geometry the *layout* owns (`LayoutLine.decorations`), merged across
 * adjacent runs and positioned from the face's `post`/`OS-2` metrics. The overlay strokes these
 * exactly as `PageCanvas` does — it never asks CSS for a `text-decoration`, which would put the
 * rule at a browser-chosen height and thickness instead of the exporter's.
 */
export function decorationPaints(
  line: Pick<LayoutLine, "decorations">,
): readonly DecorationPaint[] {
  return line.decorations.map((decoration) => ({
    kind: decoration.kind,
    x1: decoration.xStartPt,
    x2: decoration.xEndPt,
    y: decoration.yPt,
    strokeWidthPt: decoration.thicknessPt,
    // The rule takes the colour of the run it decorates, as the canvas and exporter do (#190).
    stroke: decoration.color,
  }));
}
