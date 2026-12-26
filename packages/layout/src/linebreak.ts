/**
 * Deterministic greedy line breaker.
 *
 * The breaker owns one question only: given measured text and a horizontal budget, where do the
 * line breaks fall? It never chooses a font, never resolves a style and never moves a glyph
 * vertically — those are {@link resolveRunStyles} and `layoutDocument`'s job. Everything it returns
 * is derived from the advances `font.layout` reports, so the canvas and the PDF exporter cannot
 * disagree with it.
 *
 * ## What "measured" means here
 *
 * A line's width is the sum of the advance widths of the code points it contains, read from the
 * face's own glyph table (`shapeText`). Those numbers are exactly what
 * `measureRun(font, text, size, { kern: false, liga: false })` reports for the same text — the
 * advance table and the unkerned shaper agree to the last unit — so a line is measured with real
 * font metrics, not estimates.
 *
 * Kerning and ligatures are therefore *not* applied when breaking. That is a measured trade, not an
 * oversight: `font.layout` costs ~3 ms per call on this codebase's fontkit build (it publishes a
 * HarfBuzz run each time), and shaping every paragraph of a 5,000-word document that way costs over
 * a second against a 50 ms budget. Kerning would also make a word's width depend on the glyph
 * before it, which changes when the caller restyles a preceding run. The advance table is cached
 * per face because it is a pure function of the face (`advanceWidth` of a code point never changes).
 *
 * Consequences worth knowing: a run of text can break between any two code points, so a ligature
 * (`fi`) is never treated as one unit; and the PDF exporter must position glyphs with these same
 * advances rather than re-shaping with kerning, or its output will drift from the canvas by a few
 * thousandths of an em (see the issue report).
 *
 * ## Break opportunities
 *
 *   - a run of spaces (U+0020, U+0009) is a break opportunity and is dropped at a line end;
 *   - U+000A ends the line unconditionally;
 *   - after `-` (U+002D), `‐` (U+2010), `–` (U+2013), `/` and `­` (U+00AD soft hyphen) — the
 *     documented hyphen/soft-break set. This is what makes a long URL break after a path
 *     separator instead of running off the frame;
 *   - a soft hyphen is a zero-width opportunity: it never renders and no hyphen is substituted
 *     for it when the break happens (see "Ambiguities" in the issue report);
 *   - anything else is a hard break, used only when a single word cannot fit a line by itself.
 *
 * A word is only split when it does not fit a line on its own; if it fits a fresh line it is moved
 * there whole, which is what every word processor does and what keeps hyphenated prose readable.
 */

import type { Font } from "fontkit";

import type { ResolvedRunStyle, TextAlign } from "./styles.js";

/** Sub-point tolerance for "does it fit". Below this a line is considered exactly full. */
const FIT_EPSILON = 1e-6;

/** Characters after which a line may break without an intervening space. */
const BREAK_AFTER: ReadonlySet<string> = new Set(["-", "\u2010", "\u2013", "/", "\u00AD"]);

/** U+00AD SOFT HYPHEN: an opportunity that never renders. */
const SOFT_HYPHEN = "\u00AD";

/**
 * Unicode default-ignorable code points that a font's `cmap` often maps to a real glyph (usually
 * `.notdef`) with a non-zero advance, but which the shaper positions at zero width. Measuring them
 * from `glyphForCodePoint` alone over-reserves the line: a ZWJ sequence or a variation selector
 * would reserve `.notdef`'s advance while the runs draw at the shaper's zero, so a justified or
 * centred line shifts every run after it. These never advance text, so the breaker counts them as
 * zero — the same number the shaper returns for them.
 *
 * The set is the zero-width joining/format characters plus variation selectors and the byte-order
 * mark. U+00AD is already stripped before measurement; U+200B is included because a font may map it
 * to `.notdef` too.
 */
const DEFAULT_IGNORABLE: ReadonlySet<number> = new Set([
  0x00ad, // SOFT HYPHEN
  0x200b, // ZERO WIDTH SPACE
  0x200c, // ZERO WIDTH NON-JOINER
  0x200d, // ZERO WIDTH JOINER
  0x2060, // WORD JOINER
  0xfeff, // ZERO WIDTH NO-BREAK SPACE / BOM
  // VARIATION SELECTOR-1..16 and the Mongolian free variation selectors.
  0xfe00,
  0xfe01,
  0xfe02,
  0xfe03,
  0xfe04,
  0xfe05,
  0xfe06,
  0xfe07,
  0xfe08,
  0xfe09,
  0xfe0a,
  0xfe0b,
  0xfe0c,
  0xfe0d,
  0xfe0e,
  0xfe0f,
  0x180b,
  0x180c,
  0x180d,
]);

/** Whitespace that separates words and is dropped at a line end. U+00A0 is deliberately absent. */
function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

/** Rounds to 6 decimals, matching the rest of the engine's geometry. */
function stableRound(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** Result of {@link alignLine}. */
export interface LineAlignment {
  /** Horizontal offset of the line box inside the frame's content box, in points. */
  readonly xOffsetPt: number;
  /**
   * Extra space to insert after every inter-word gap, in points. Zero for every alignment except
   * `justify`; the caller adds `extraPerGapPt * gapsBefore(word)` to each word's natural x.
   */
  readonly extraPerGapPt: number;
  /** `maxWidthPt - lineWidthPt`, clamped at zero. */
  readonly remainingPt: number;
}

/**
 * Positions a line inside its column.
 *
 * `gapCount` is only consulted for `justify`: the leftover space is divided evenly across the
 * inter-word gaps, so a single-word line (no gaps) stays left-aligned rather than stretching one
 * word across the column. `justify` with a line that already fills the column returns an extra of
 * exactly zero.
 */
export function alignLine(
  lineWidthPt: number,
  maxWidthPt: number,
  align: TextAlign,
  gapCount = 0,
): LineAlignment {
  const remainingPt = stableRound(Math.max(0, maxWidthPt - lineWidthPt));

  switch (align) {
    case "right":
      return { xOffsetPt: remainingPt, extraPerGapPt: 0, remainingPt };
    case "center":
      return { xOffsetPt: stableRound(remainingPt / 2), extraPerGapPt: 0, remainingPt };
    case "justify":
      if (gapCount <= 0 || remainingPt === 0) {
        return { xOffsetPt: 0, extraPerGapPt: 0, remainingPt };
      }
      return { xOffsetPt: 0, extraPerGapPt: stableRound(remainingPt / gapCount), remainingPt };
    case "left":
      return { xOffsetPt: 0, extraPerGapPt: 0, remainingPt };
  }
}

/** One styled stretch of text to break. `font` must be the exact face the style resolved to. */
export interface StyledSpan {
  readonly text: string;
  readonly font: Font;
  readonly fontSizePt: number;
  /** Tracking in points (#481); defaults to `0`, which is exactly the pre-#481 measurement. */
  readonly letterSpacingPt?: number;
}

/** A line produced by {@link breakStyledLines}, positioned relative to its own line box. */
export interface BrokenSegment {
  /** Index into the `spans` array this segment came from. */
  readonly runIndex: number;
  /** Segment text; never contains the inter-word spaces (those are implied by `x`). */
  readonly text: string;
  /** Horizontal position relative to the line's left edge, points. Includes justify stretch. */
  readonly x: number;
  /** Advance width of `text`, points. */
  readonly widthPt: number;
}

/** One laid-out line before vertical placement. */
export interface BrokenLine {
  readonly segments: readonly BrokenSegment[];
  /** Natural width, excluding a trailing space that was dropped at the break. */
  readonly widthPt: number;
  /** Number of inter-word gaps on the line (what `justify` spreads the remainder across). */
  readonly gapCount: number;
  /** Horizontal offset of the line box inside the column (from {@link alignLine}). */
  readonly xOffsetPt: number;
  /** True when the line ended because of an explicit `\n`, not because the text ran out. */
  readonly endsWithHardBreak: boolean;
}

/** Input for {@link breakStyledLines}. */
export interface StyledLineBreakInput {
  readonly spans: readonly StyledSpan[];
  readonly maxWidthPt: number;
  /** Defaults to `left` (ragged right). */
  readonly align?: TextAlign;
  /**
   * Extra space the first line leaves at the left edge, points. Clamped to `[0, maxWidthPt]` so
   * line 0 cannot spill outside the column on either edge.
   */
  readonly firstLineIndentPt?: number;
  /**
   * Per-line left indent, indexed by laid-out line (0-based), points (#265).
   *
   * When supplied it supersedes `firstLineIndentPt`: each line wraps against `maxWidthPt −
   * lineIndentsPt[i]`, and an index past the end of the array is flush left. The drop-cap path uses
   * it so lines 1..N wrap against the measure the cap leaves and line N+1 returns to the full
   * margin — one breaker, one measurement authority, per-line geometry. Indents are clamped exactly
   * like `firstLineIndentPt`, and omitting the field is the historical single-indent behaviour.
   */
  readonly lineIndentsPt?: readonly number[];
}

/** Input for the single-style convenience wrapper {@link breakLines}. */
export interface BreakLinesInput {
  readonly text: string;
  /** The resolved style of the run being broken; carried so callers do not re-resolve it. */
  readonly style: ResolvedRunStyle;
  readonly maxWidthPt: number;
  readonly font: Font;
  readonly fontSizePt: number;
}

interface Cell {
  readonly ch: string;
  readonly widthPt: number;
  readonly runIndex: number;
}

interface Word {
  readonly cells: readonly Cell[];
  /** Sum of `cells[*].widthPt`. */
  readonly widthPt: number;
}

interface Separator {
  readonly text: string;
  readonly widthPt: number;
  readonly count: number;
}

type Token =
  | { readonly kind: "word"; readonly word: Word }
  | { readonly kind: "space"; readonly sep: Separator }
  | { readonly kind: "hard" };

interface Piece {
  readonly runIndex: number;
  readonly text: string;
  readonly widthPt: number;
  /** Whitespace that preceded this piece on the same line, and its width. */
  readonly sepText: string;
  readonly sepWidthPt: number;
  readonly sepCount: number;
}

interface RawLine {
  readonly pieces: readonly Piece[];
  readonly widthPt: number;
  readonly gapCount: number;
  readonly endsWithHardBreak: boolean;
}

/**
 * Advance widths in font units, per face, per code point.
 *
 * A face's `hmtx`/`cmap` entries are immutable, so this is memoisation of a pure function, not a
 * cache of layout decisions: the same face and code point always return the same number regardless
 * of what was measured before. `WeakMap` so a registry that is garbage collected takes its table
 * with it. It exists because `fontkit`'s `glyphForCodePoint` walks the cmap on every call (~7 µs),
 * which over a 5,000-word document is the difference between 4 ms and 200 ms.
 */
const advanceCache = new WeakMap<Font, Map<number, number>>();

function advanceUnits(font: Font, codePoint: number): number {
  let table = advanceCache.get(font);
  if (table === undefined) {
    table = new Map();
    advanceCache.set(font, table);
  }
  const cached = table.get(codePoint);
  if (cached !== undefined) return cached;

  // Default-ignorables never advance: the shaper positions them at zero even when the cmap maps
  // them to `.notdef` (which has a real advance). See DEFAULT_IGNORABLE.
  const advance = DEFAULT_IGNORABLE.has(codePoint)
    ? 0
    : font.glyphForCodePoint(codePoint).advanceWidth;
  table.set(codePoint, advance);
  return advance;
}

/**
 * Turns one span into one measurable cell per code point.
 *
 * The widths come from the face's advance table, which is exactly what
 * `measureRun(font, text, size, { kern: false, liga: false })` sums to. See the module comment for
 * why the breaker does not run the shaper.
 *
 * `letterSpacingPt` (#481) is added to every cell but the last: tracking is space *between*
 * glyphs, so the span's cells still sum to {@link trackedAdvancePt} of its untracked advance and
 * `widthPt` of the run the renderer draws. The last cell is the whole span's last code point — a
 * span is a run, and a run split across lines by the breaker keeps its cells, so the total stays
 * exact however many lines it lands on.
 */
export function shapeText(
  font: Font,
  text: string,
  fontSizePt: number,
  letterSpacingPt = 0,
): { readonly ch: string; readonly widthPt: number }[] {
  if (text === "") return [];

  const unitsPerEm = font.unitsPerEm;
  const cells: { ch: string; widthPt: number }[] = [];
  const chars = [...text];
  const last = chars.length - 1;

  chars.forEach((ch, index) => {
    const codePoint = ch.codePointAt(0);
    const advance = codePoint === undefined ? 0 : advanceUnits(font, codePoint);
    const tracking = index === last ? 0 : letterSpacingPt;
    cells.push({ ch, widthPt: (advance / unitsPerEm) * fontSizePt + tracking });
  });

  return cells;
}

function sumWidth(cells: readonly { readonly widthPt: number }[]): number {
  let total = 0;
  for (const cell of cells) total += cell.widthPt;
  return total;
}

/**
 * True when the breaker may break a word after `ch` without an intervening space: the shared
 * hyphen/slash/soft-hyphen set (`BREAK_AFTER`).
 *
 * Exported so the wrap filler splits words at exactly the opportunities the flow breaker does
 * ({@link splitWordCells} uses it too); a second copy of this rule is what made the two paths
 * disagree, and a `/` in a URL breaking in one frame and not the other is a visible bug.
 */
export function isBreakAfter(ch: string): boolean {
  return BREAK_AFTER.has(ch);
}

/** Removes U+00AD SOFT HYPHEN: an opportunity the breaker honours and never renders. */
export function stripSoftHyphens(text: string): string {
  return text.includes(SOFT_HYPHEN) ? text.split(SOFT_HYPHEN).join("") : text;
}

/** The cell shape {@link splitWordCells} needs. Both breakers' cells (`ch` + `widthPt`) satisfy it. */
export interface BreakableCell {
  readonly ch: string;
  readonly widthPt: number;
}

/**
 * Splits one word's cells where the breaker's rules say a line may end inside a word.
 *
 * A word that already fits `availableWidthPt` is returned whole — `head` is every cell and `tail`
 * is empty — whatever `allowOverflowGlyph` says (it only governs the not-one-glyph-fits case; a
 * fitting word needs no overflow, and an empty head would stall the caller or drop the word).
 *
 * Otherwise prefers the last break opportunity ({@link isBreakAfter}) that fits; falls back to the
 * longest prefix of code points that fits. When not even one code point fits,
 * `allowOverflowGlyph` decides what happens:
 *
 *   - `true` (the flow path's rule): the head is a single code point, i.e. one glyph overflows
 *     its column rather than emitting a zero-width line — LAYOUT_CONTRACT §8.4's only overflow;
 *   - `false` (the wrap path's rule): the head is empty and the caller must place nothing. A
 *     sliver beside an exclusion is not a column: forcing a glyph into it paints over the
 *     obstacle, so the wrap filler reports overflow instead.
 *
 * Shared by `splitWord` and the wrap filler so a word breaks at the same place on both paths.
 */
export function splitWordCells<T extends BreakableCell>(
  cells: readonly T[],
  availableWidthPt: number,
  options: { readonly allowOverflowGlyph?: boolean } = {},
): { head: T[]; tail: T[] } {
  const allowOverflowGlyph = options.allowOverflowGlyph ?? true;

  // The whole word fits: keep it whole. Splitting here would return an empty head for a one-cell
  // word under `allowOverflowGlyph: false` and drop the last cell of any fitting word under either
  // setting.
  if (sumWidth(cells) <= availableWidthPt + FIT_EPSILON) {
    return { head: [...cells], tail: [] };
  }

  let best = -1;
  let accumulated = 0;
  for (let index = 0; index < cells.length - 1; index += 1) {
    accumulated += cells[index]?.widthPt ?? 0;
    if (isBreakAfter(cells[index]?.ch ?? "") && accumulated <= availableWidthPt + FIT_EPSILON) {
      best = index;
    }
  }
  if (best >= 0) return { head: cells.slice(0, best + 1), tail: cells.slice(best + 1) };

  let hard = 0;
  accumulated = 0;
  for (let index = 0; index < cells.length - 1; index += 1) {
    accumulated += cells[index]?.widthPt ?? 0;
    if (accumulated <= availableWidthPt + FIT_EPSILON) hard = index + 1;
    else break;
  }

  const count = hard > 0 ? hard : allowOverflowGlyph ? Math.min(1, cells.length) : 0;
  return { head: cells.slice(0, count), tail: cells.slice(count) };
}

function makeWord(cells: readonly Cell[]): Word {
  return { cells, widthPt: sumWidth(cells) };
}

function tokenize(cells: readonly Cell[]): Token[] {
  const tokens: Token[] = [];
  let word: Cell[] = [];
  let spaces: Cell[] = [];

  const flushWord = (): void => {
    if (word.length > 0) {
      tokens.push({ kind: "word", word: makeWord(word) });
      word = [];
    }
  };
  const flushSpaces = (): void => {
    if (spaces.length > 0) {
      tokens.push({
        kind: "space",
        sep: {
          text: spaces.map((cell) => cell.ch).join(""),
          widthPt: sumWidth(spaces),
          count: spaces.length,
        },
      });
      spaces = [];
    }
  };

  for (const cell of cells) {
    if (cell.ch === "\n") {
      flushWord();
      flushSpaces();
      tokens.push({ kind: "hard" });
      continue;
    }
    if (isSpace(cell.ch)) {
      flushWord();
      spaces.push(cell);
      continue;
    }
    flushSpaces();
    word.push(cell);
  }

  flushWord();
  flushSpaces();
  return tokens;
}

/**
 * Splits a word that does not fit `availableWidthPt`.
 *
 * Delegates the rule to {@link splitWordCells}, the same function the wrap filler uses, with the
 * flow path's permitted overflow: a lone glyph may overflow its column rather than emit a
 * zero-width line.
 */
function splitWord(word: Word, availableWidthPt: number): { head: Word; tail: Word } {
  const { head, tail } = splitWordCells(word.cells, availableWidthPt);
  return { head: makeWord(head), tail: makeWord(tail) };
}

/** Groups a run of cells into per-span pieces, preserving the `runIndex` boundaries. */
function appendCells(
  pieces: Piece[],
  cells: readonly Cell[],
  sep: Separator | null,
): { widthPt: number; gaps: number } {
  let widthPt = 0;
  let gaps = 0;
  let first = true;

  for (const cell of cells) {
    const previous = pieces[pieces.length - 1];
    const sepText = first && sep !== null ? sep.text : "";
    const sepWidthPt = first && sep !== null ? sep.widthPt : 0;
    if (first) {
      gaps += sep?.count ?? 0;
      first = false;
    }
    widthPt += sepWidthPt + cell.widthPt;

    if (previous !== undefined && sepText === "" && previous.runIndex === cell.runIndex) {
      pieces[pieces.length - 1] = {
        runIndex: previous.runIndex,
        text: previous.text + cell.ch,
        widthPt: previous.widthPt + cell.widthPt,
        sepText: previous.sepText,
        sepWidthPt: previous.sepWidthPt,
        sepCount: previous.sepCount,
      };
      continue;
    }

    pieces.push({
      runIndex: cell.runIndex,
      text: cell.ch,
      widthPt: cell.widthPt,
      sepText,
      sepWidthPt,
      sepCount: sepText === "" ? 0 : (sep?.count ?? 0),
    });
  }

  return { widthPt, gaps };
}

function placeWord(
  state: { pieces: Piece[]; widthPt: number; gapCount: number },
  word: Word,
  sep: Separator | null,
): void {
  const added = appendCells(state.pieces, word.cells, sep);
  state.widthPt += added.widthPt;
  state.gapCount += added.gaps;
}

function finalizeLine(
  raw: RawLine,
  maxWidthPt: number,
  align: TextAlign,
  isLastLine: boolean,
  indentPt = 0,
): BrokenLine {
  const budgetPt = Math.max(0, maxWidthPt - indentPt);
  const effective: TextAlign =
    align === "justify" && (isLastLine || raw.endsWithHardBreak) ? "left" : align;
  const { xOffsetPt, extraPerGapPt } = alignLine(raw.widthPt, budgetPt, effective, raw.gapCount);

  const segments: { runIndex: number; text: string; x: number; widthPt: number }[] = [];
  let naturalX = 0;
  let gapsSoFar = 0;

  // One segment per word, on every alignment path: `LAYOUT_CONTRACT.md` §5 says inter-word spaces
  // are implied by `x` and never part of `LayoutRun.text`, so adjacent words are never merged back
  // into one run (that would also make uniform 6-decimal rounding impossible to guarantee).
  for (const piece of raw.pieces) {
    naturalX += piece.sepWidthPt;
    gapsSoFar += piece.sepCount;
    const x = naturalX + extraPerGapPt * gapsSoFar;

    segments.push({
      runIndex: piece.runIndex,
      text: stripSoftHyphens(piece.text),
      x: stableRound(x),
      widthPt: stableRound(piece.widthPt),
    });
    naturalX += piece.widthPt;
  }

  return {
    segments,
    widthPt: stableRound(raw.widthPt),
    gapCount: raw.gapCount,
    xOffsetPt: stableRound(indentPt + xOffsetPt),
    endsWithHardBreak: raw.endsWithHardBreak,
  };
}

/**
 * Breaks a sequence of styled spans into positioned lines.
 *
 * Pure: shapes the spans, never mutates them, and every returned number is a function of the input
 * alone (advances are rounded to 6 decimals at the boundary).
 */
export function breakStyledLines(input: StyledLineBreakInput): BrokenLine[] {
  const align = input.align ?? "left";
  const maxWidthPt = Math.max(0, input.maxWidthPt);
  const rawIndent = input.firstLineIndentPt ?? 0;
  // Clamp against horizontal bounds: v1 has no `leftIndentPt` and LAYOUT_CONTRACT §7.4 forbids
  // painting outside the frame, so negative indents clamp to 0 and positive indents cannot exceed
  // `maxWidthPt`.
  const indent = Number.isFinite(rawIndent) ? Math.max(0, Math.min(rawIndent, maxWidthPt)) : 0;
  const clampIndent = (value: number): number =>
    Number.isFinite(value) ? Math.max(0, Math.min(value, maxWidthPt)) : 0;
  const lineIndents =
    input.lineIndentsPt === undefined ? undefined : input.lineIndentsPt.map(clampIndent);
  const indentAt = (index: number): number =>
    lineIndents === undefined ? (index === 0 ? indent : 0) : (lineIndents[index] ?? 0);

  const cells: Cell[] = [];
  input.spans.forEach((span, runIndex) => {
    for (const cell of shapeText(
      span.font,
      span.text,
      span.fontSizePt,
      span.letterSpacingPt ?? 0,
    )) {
      cells.push({ ch: cell.ch, widthPt: cell.widthPt, runIndex });
    }
  });

  const tokens = tokenize(cells);
  const raws: RawLine[] = [];
  const state = { pieces: [] as Piece[], widthPt: 0, gapCount: 0 };
  let pendingSep: Separator | null = null;
  let lastTokenWasHard = false;
  let consumed = 0;

  const limit = (): number => Math.max(0, maxWidthPt - indentAt(raws.length));

  const flush = (endsWithHardBreak: boolean): void => {
    raws.push({
      pieces: state.pieces,
      widthPt: state.widthPt,
      gapCount: state.gapCount,
      endsWithHardBreak,
    });
    state.pieces = [];
    state.widthPt = 0;
    state.gapCount = 0;
    pendingSep = null;
  };

  /** Places as much of `word` as fits; returns the remainder, or null when fully placed. */
  const place = (word: Word, sep: Separator | null): Word | null => {
    const separatorWidth = sep?.widthPt ?? 0;
    if (state.widthPt + separatorWidth + word.widthPt <= limit() + FIT_EPSILON) {
      placeWord(state, word, sep);
      return null;
    }

    if (state.pieces.length > 0) {
      // The line has content: close it and let the word try a fresh line before splitting it.
      flush(false);
      return word;
    }

    // Empty line: either the word fits the column or it must be split.
    if (word.widthPt <= limit() + FIT_EPSILON) {
      placeWord(state, word, null);
      return null;
    }

    const { head, tail } = splitWord(word, limit());
    placeWord(state, head, null);
    flush(false);
    return tail.cells.length > 0 ? tail : null;
  };

  let carry: Word | null = null;
  while (consumed < tokens.length || carry !== null) {
    if (carry === null) {
      const token = tokens[consumed];
      consumed += 1;
      if (token === undefined) break;

      if (token.kind === "hard") {
        flush(true);
        lastTokenWasHard = true;
        continue;
      }
      lastTokenWasHard = false;

      if (token.kind === "space") {
        // Leading whitespace on an empty line is dropped, exactly like trailing whitespace.
        if (state.pieces.length > 0) pendingSep = token.sep;
        continue;
      }

      carry = token.word;
    }

    const remainder = place(carry, pendingSep);
    if (remainder === null) pendingSep = null;
    carry = remainder;
  }

  if (state.pieces.length > 0 || raws.length === 0 || lastTokenWasHard) {
    flush(lastTokenWasHard);
  }

  return raws.map((raw, index) =>
    finalizeLine(raw, maxWidthPt, align, index === raws.length - 1, indentAt(index)),
  );
}

/**
 * Greedy word wrapping of one run of text.
 *
 * Returns the lines a single styled run produces at `maxWidthPt`. Spans are the multi-run form of
 * the same breaker; this wrapper exists because the overwhelming majority of callers break plain
 * text and should not have to build a span.
 */
export function breakLines(input: BreakLinesInput): string[] {
  const lines = breakStyledLines({
    spans: [
      {
        text: input.text,
        font: input.font,
        fontSizePt: input.fontSizePt,
        letterSpacingPt: input.style.letterSpacingPt,
      },
    ],
    maxWidthPt: input.maxWidthPt,
    align: "left",
  });

  return lines.map((line) =>
    line.segments.map((segment) => stripSoftHyphens(segment.text)).join(" "),
  );
}
