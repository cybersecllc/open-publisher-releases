import { beforeAll, describe, expect, it } from "vitest";
import type { FontRegistry } from "@opub/templates";

import {
  ENGINE_DEFAULTS,
  alignLine,
  breakLines,
  breakStyledLines,
  isBreakAfter,
  measureRun,
  shapeText,
  splitWordCells,
  stripSoftHyphens,
  type BreakableCell,
  type ResolvedRunStyle,
  type StyledSpan,
} from "../src/index.js";

import { INTER_REGULAR, loadTestRegistry } from "./helpers.js";

const STYLE: ResolvedRunStyle = { ...ENGINE_DEFAULTS, warnings: [] };

describe("alignLine", () => {
  it("offsets left/center/right by the leftover space and never moves a full line", () => {
    expect(alignLine(80, 100, "left")).toEqual({ xOffsetPt: 0, extraPerGapPt: 0, remainingPt: 20 });
    expect(alignLine(80, 100, "center")).toEqual({
      xOffsetPt: 10,
      extraPerGapPt: 0,
      remainingPt: 20,
    });
    expect(alignLine(80, 100, "right")).toEqual({
      xOffsetPt: 20,
      extraPerGapPt: 0,
      remainingPt: 20,
    });
    // An overfull line (a single unbreakable glyph) keeps its left edge and never shifts left.
    expect(alignLine(120, 100, "right")).toEqual({
      xOffsetPt: 0,
      extraPerGapPt: 0,
      remainingPt: 0,
    });
  });

  it("spreads justify across the inter-word gaps only", () => {
    // 20 pt of slack over 4 gaps = 5 pt per gap, positioned by the caller.
    expect(alignLine(80, 100, "justify", 4)).toEqual({
      xOffsetPt: 0,
      extraPerGapPt: 5,
      remainingPt: 20,
    });
    // No gaps (a single word) cannot be justified: it stays left aligned.
    expect(alignLine(80, 100, "justify", 0)).toEqual({
      xOffsetPt: 0,
      extraPerGapPt: 0,
      remainingPt: 20,
    });
  });
});

describe("line breaking", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  const font = () => registry.getFont(INTER_REGULAR);
  const widthOf = (text: string, size = 12) => measureRun(font(), text, size).advancePt;

  it("measures a span's cells exactly like the unkerned shaped run total", () => {
    for (const text of ["Hello world", "office", "AVATAR", "12345"]) {
      const cells = shapeText(font(), text, 12);
      const sum = cells.reduce((total, cell) => total + cell.widthPt, 0);
      // Kerning/ligatures are off by design (see linebreak.ts): the advance table is what the
      // breaker measures, and it agrees with the unkerned shaper to the last font unit.
      const unkerned = measureRun(font(), text, 12, { kern: false, liga: false }).advancePt;
      expect(sum).toBeCloseTo(unkerned, 6);
      expect(cells.map((cell) => cell.ch).join("")).toBe(text);
    }
  });

  it("wraps greedily and never exceeds the column", () => {
    const text =
      "Council approves the new riverside park after a two-year campaign and work begins in spring.";
    const maxWidth = 120;
    const lines = breakLines({
      text,
      style: STYLE,
      maxWidthPt: maxWidth,
      font: font(),
      fontSizePt: 12,
    });

    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(widthOf(line)).toBeLessThanOrEqual(maxWidth + 1e-6);
    }
    // Nothing is lost except the spaces the breaks consumed.
    expect(lines.join(" ").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " "));
  });

  it("honours an explicit newline even when the text would have fitted", () => {
    const lines = breakLines({
      text: "first line\nsecond",
      style: STYLE,
      maxWidthPt: 1000,
      font: font(),
      fontSizePt: 12,
    });
    expect(lines).toEqual(["first line", "second"]);
  });

  it("breaks a long URL at a documented break opportunity", () => {
    const url = "https://example.com/some/very/long/path/to/a/resource";
    // One point wider than the prefix that ends at a slash: the next segment cannot fit.
    const maxWidth = widthOf("https://example.com/") + 1;
    const lines = breakLines({
      text: url,
      style: STYLE,
      maxWidthPt: maxWidth,
      font: font(),
      fontSizePt: 12,
    });

    expect(lines[0]).toBe("https://example.com/");
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(widthOf(line)).toBeLessThanOrEqual(maxWidth + 1e-6);
    }
    // Every break fell after a `/`, never mid-segment.
    for (const line of lines.slice(0, -1)) expect(line.endsWith("/")).toBe(true);
    expect(lines.join("")).toBe(url);
  });

  it("hard-breaks a single word only when it cannot fit a line by itself", () => {
    const word = "Supercalifragilisticexpialidocious";
    const maxWidth = 40;
    const lines = breakLines({
      text: word,
      style: STYLE,
      maxWidthPt: maxWidth,
      font: font(),
      fontSizePt: 12,
    });

    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join("")).toBe(word);
    for (const line of lines) expect(widthOf(line)).toBeLessThanOrEqual(maxWidth + 1e-6);
  });

  it("moves a word that does not fit the remainder to the next line whole", () => {
    // Equal-width words so both lines hold exactly two of them.
    const words = ["aaa", "bbb", "ccc", "ddd"];
    const maxWidth = widthOf("aaa bbb") + 1;
    const lines = breakLines({
      text: words.join(" "),
      style: STYLE,
      maxWidthPt: maxWidth,
      font: font(),
      fontSizePt: 12,
    });

    expect(lines).toEqual(["aaa bbb", "ccc ddd"]);
  });

  it("allows exactly one glyph to overflow a column too narrow for it", () => {
    const lines = breakLines({
      text: "W",
      style: STYLE,
      maxWidthPt: 1,
      font: font(),
      fontSizePt: 12,
    });
    expect(lines).toEqual(["W"]);
  });

  it("returns one empty line for empty text: an empty paragraph is still a line box", () => {
    expect(
      breakLines({ text: "", style: STYLE, maxWidthPt: 100, font: font(), fontSizePt: 12 }),
    ).toEqual([""]);
    const empty = breakStyledLines({ spans: [], maxWidthPt: 100 });
    expect(empty).toHaveLength(1);
    expect(empty[0]?.segments).toEqual([]);
    expect(empty[0]?.widthPt).toBe(0);
  });

  it("keeps a trailing newline as an empty final line", () => {
    const lines = breakLines({
      text: "a\n",
      style: STYLE,
      maxWidthPt: 100,
      font: font(),
      fontSizePt: 12,
    });
    expect(lines).toEqual(["a", ""]);
  });

  it("never renders a soft hyphen, at a break or inside a word", () => {
    const lines = breakLines({
      text: "hy\u00ADphen\u00ADation",
      style: STYLE,
      maxWidthPt: 1000,
      font: font(),
      fontSizePt: 12,
    });
    expect(lines).toEqual(["hyphenation"]);
  });
});

describe("styled line breaking", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  const span = (text: string, sizePt = 12): StyledSpan => ({
    text,
    font: registry.getFont(INTER_REGULAR),
    fontSizePt: sizePt,
  });

  it("splits a line into per-span segments at the run boundary", () => {
    const lines = breakStyledLines({
      spans: [span("Hello "), span("bold"), span(" world")],
      maxWidthPt: 1000,
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]?.segments).toEqual([
      expect.objectContaining({ runIndex: 0, text: "Hello", x: 0 }),
      expect.objectContaining({ runIndex: 1, text: "bold" }),
      expect.objectContaining({ runIndex: 2, text: "world" }),
    ]);
    // Spaces are implied by x, so each segment's x is where its first glyph sits.
    const segments = lines[0]?.segments ?? [];
    expect(segments[1]?.x).toBeCloseTo(measureRun(span("Hello ").font, "Hello ", 12).advancePt, 6);
  });

  it("carries a run across a line break without losing text", () => {
    const text = "one two three four five six seven eight nine ten";
    const broken = breakStyledLines({ spans: [span(text)], maxWidthPt: 80 });
    const rejoined = broken
      .flatMap((line) => line.segments.map((segment) => segment.text))
      .join(" ");
    expect(rejoined).toBe(text);
  });

  it("leaves the last line ragged and stretches the full lines", () => {
    const text =
      "Council approves the new riverside park after a two-year campaign and work begins in spring.";
    const broken = breakStyledLines({ spans: [span(text)], maxWidthPt: 140, align: "justify" });
    const rightEdge = 140;

    expect(broken.length).toBeGreaterThan(2);
    for (const line of broken.slice(0, -1)) {
      const last = line.segments[line.segments.length - 1];
      expect((last?.x ?? 0) + (last?.widthPt ?? 0)).toBeCloseTo(rightEdge, 4);
      expect(line.gapCount).toBeGreaterThan(0);
    }
    const lastLine = broken[broken.length - 1];
    const lastSegment = lastLine?.segments[lastLine.segments.length - 1];
    expect((lastSegment?.x ?? 0) + (lastSegment?.widthPt ?? 0)).toBeLessThan(rightEdge - 1);
  });

  it("applies the first-line indent to the first line only", () => {
    const text = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima";
    const font12 = span(text).font;
    // Wide enough for three words; with a 20 pt indent only two fit on the first line.
    const maxWidth = measureRun(font12, "alpha bravo charlie", 12).advancePt + 1;
    const plain = breakStyledLines({ spans: [span(text)], maxWidthPt: maxWidth });
    const indented = breakStyledLines({
      spans: [span(text)],
      maxWidthPt: maxWidth,
      firstLineIndentPt: 20,
    });

    const textOf = (line: { segments: readonly { text: string }[] } | undefined) =>
      (line?.segments ?? []).map((segment) => segment.text).join(" ");

    expect(textOf(plain[0])).toBe("alpha bravo charlie");
    expect(textOf(indented[0])).toBe("alpha bravo");
    expect(indented[0]?.widthPt).toBeLessThanOrEqual(maxWidth - 20 + 1e-6);
    // Continuation lines ignore the indent.
    expect(indented[1]?.segments[0]?.x).toBe(0);
    expect(textOf(indented[1])).toBe("charlie delta echo");
  });

  it("offsets line 0 xOffsetPt and constrains right edge across alignments for positive and negative firstLineIndentPt", () => {
    const text =
      "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november";
    const maxWidth = 140;
    const indent = 24;

    const rightEdgeOf = (line: {
      readonly xOffsetPt: number;
      readonly segments: readonly { readonly x: number; readonly widthPt: number }[];
    }) => {
      const last = line.segments[line.segments.length - 1];
      return line.xOffsetPt + (last?.x ?? 0) + (last?.widthPt ?? 0);
    };

    // Positive indent — left
    const left = breakStyledLines({
      spans: [span(text)],
      maxWidthPt: maxWidth,
      align: "left",
      firstLineIndentPt: indent,
    });
    expect(left.length).toBeGreaterThan(1);
    expect(left[0]?.xOffsetPt).toBe(indent);
    expect(rightEdgeOf(left[0]!)).toBeLessThanOrEqual(maxWidth + 1e-6);
    expect(left[1]?.xOffsetPt).toBe(0);

    // Positive indent — justify: first line keeps left indent and stretches to maxWidth
    const justified = breakStyledLines({
      spans: [span(text)],
      maxWidthPt: maxWidth,
      align: "justify",
      firstLineIndentPt: indent,
    });
    expect(justified.length).toBeGreaterThan(1);
    expect(justified[0]?.xOffsetPt).toBe(indent);
    expect(rightEdgeOf(justified[0]!)).toBeCloseTo(maxWidth, 4);
    expect(justified[1]?.xOffsetPt).toBe(0);

    // Positive indent — right: ends at maxWidth, starts at or right of indent
    const right = breakStyledLines({
      spans: [span(text)],
      maxWidthPt: maxWidth,
      align: "right",
      firstLineIndentPt: indent,
    });
    expect(right[0]?.xOffsetPt).toBeGreaterThanOrEqual(indent - 1e-6);
    expect(rightEdgeOf(right[0]!)).toBeCloseTo(maxWidth, 4);

    // Positive indent — center: centred within [indent, maxWidth]
    const center = breakStyledLines({
      spans: [span(text)],
      maxWidthPt: maxWidth,
      align: "center",
      firstLineIndentPt: indent,
    });
    expect(center[0]?.xOffsetPt).toBeCloseTo(
      indent + (maxWidth - indent - (center[0]?.widthPt ?? 0)) / 2,
      5,
    );
    expect(rightEdgeOf(center[0]!)).toBeLessThanOrEqual(maxWidth + 1e-6);

    // Negative hanging indent: clamped against column left edge so line never spills left or right
    for (const align of ["left", "right", "center", "justify"] as const) {
      const neg = breakStyledLines({
        spans: [span(text)],
        maxWidthPt: maxWidth,
        align,
        firstLineIndentPt: -30,
      });
      expect(neg.length).toBeGreaterThan(1);
      expect(neg[0]?.xOffsetPt, align).toBeGreaterThanOrEqual(0);
      expect(rightEdgeOf(neg[0]!), align).toBeLessThanOrEqual(maxWidth + 1e-6);
    }
  });
});

describe("splitWordCells (shared by the flow breaker and the wrap filler)", () => {
  /** One cell per character at a round 10 pt advance, so every expected count is obvious. */
  const cells = (text: string): BreakableCell[] =>
    [...text].map((ch) => ({ ch, widthPt: ch === "\u00AD" ? 0 : 10 }));

  const textOf = (list: readonly BreakableCell[]): string => list.map((cell) => cell.ch).join("");

  it("recognises exactly the documented break set", () => {
    for (const ch of ["-", "\u2010", "\u2013", "/", "\u00AD"]) {
      expect(isBreakAfter(ch), ch).toBe(true);
    }
    for (const ch of ["a", " ", ".", "_", "\u2014"]) {
      expect(isBreakAfter(ch), ch).toBe(false);
    }
  });

  it("breaks after the last break opportunity that fits", () => {
    const { head, tail } = splitWordCells(cells("ab/cd/ef"), 45);
    // "ab/cd/" is 50 pt — too wide; "ab/" is 30 pt and fits.
    expect(textOf(head)).toBe("ab/");
    expect(textOf(tail)).toBe("cd/ef");
  });

  it("falls back to the longest prefix of code points when no opportunity fits", () => {
    const { head, tail } = splitWordCells(cells("abcdef"), 25);
    expect(textOf(head)).toBe("ab");
    expect(textOf(tail)).toBe("cdef");
  });

  it("keeps a one-cell word whole when it fits, whatever the overflow policy", () => {
    for (const options of [{}, { allowOverflowGlyph: false }]) {
      const { head, tail } = splitWordCells(cells("a"), 10, options);
      expect(textOf(head), JSON.stringify(options)).toBe("a");
      expect(tail, JSON.stringify(options)).toEqual([]);
    }
  });

  it("keeps a multi-cell word whole when it fits, whatever the overflow policy", () => {
    for (const options of [{}, { allowOverflowGlyph: false }]) {
      // 30 pt of cells in a 30 pt budget: every cell fits, including the last.
      const { head, tail } = splitWordCells(cells("abc"), 30, options);
      expect(textOf(head), JSON.stringify(options)).toBe("abc");
      expect(tail, JSON.stringify(options)).toEqual([]);
    }
  });

  it("still places one glyph when nothing fits — the flow path's only permitted overflow", () => {
    const { head, tail } = splitWordCells(cells("abcdef"), 1e-6);
    expect(textOf(head)).toBe("a");
    expect(textOf(tail)).toBe("bcdef");
  });

  it("returns an empty head when the caller forbids that overflow — the wrap path's rule", () => {
    const { head, tail } = splitWordCells(cells("abcdef"), 1e-6, { allowOverflowGlyph: false });
    expect(head).toEqual([]);
    expect(textOf(tail)).toBe("abcdef");
  });

  it("strips soft hyphens without touching anything else", () => {
    expect(stripSoftHyphens("hy\u00ADphen")).toBe("hyphen");
    expect(stripSoftHyphens("plain")).toBe("plain");
    expect(stripSoftHyphens("\u00AD")).toBe("");
  });
});
