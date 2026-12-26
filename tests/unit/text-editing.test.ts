/**
 * Pure text-editing helpers (issue #28).
 *
 * The overlay places its caret and selection from the *same* `LayoutResult` the canvas painted;
 * these tests pin that geometry with synthetic metrics and check the text-model mapping that turns
 * a textarea range into a typed `UpdateText` command. No DOM, no font binaries.
 */
import type { Paragraph } from "@opub/core";
import type { DecorationSegment, LayoutLine, LayoutRun } from "@opub/layout";
import type { FontFaceInfo } from "@opub/templates";
import { describe, expect, it } from "vitest";

import {
  applyTextRange,
  buildCaretModel,
  caretFromPoint,
  caretFromTextOffset,
  caretPointAtOffset,
  caretToTextOffset,
  commandForRange,
  decorationPaints,
  moveCaretOffset,
  moveSelection,
  paragraphText,
  reconcileParagraphs,
  RUN_FILL_FALLBACK,
  runPaint,
  selectionBounds,
  selectionRects,
  storyText,
  TYPING_COALESCE_WINDOW_MS,
  withinCoalesceWindow,
  type AdvanceFn,
} from "../../apps/web/src/editing/textEdit.js";

const FACE: FontFaceInfo = {
  family: "Test Sans",
  weight: 400,
  style: "normal",
  file: "TestSans-Regular.ttf",
  postscriptName: "TestSans-Regular",
  unitsPerEm: 1000,
};

/**
 * The fully resolved character style a line run carries. The caret geometry below never reads it —
 * it is here because `LayoutRun.style` is required and must agree with the run's shaped face and
 * point size, exactly as the layout engine guarantees.
 */
const STYLE: LayoutRun["style"] = {
  fontFamily: "Test Sans",
  fontSizePt: 12,
  fontWeight: 400,
  italic: false,
  underline: false,
  strikethrough: false,
  letterSpacingPt: 0,
  textTransform: "none",
  color: "#000000",
};

/** 6 points per character at 12 pt — arithmetic, not a font. */
const advance: AdvanceFn = (_face, text, sizePt) => [...text].length * (sizePt / 2);

function paragraph(id: string, text: string, style: Record<string, unknown> = {}): Paragraph {
  return {
    id,
    runs: [{ text, fontSizePt: 12, ...style }],
    styleId: "body",
  } as Paragraph;
}

function line(
  text: string,
  x: number,
  baselineY: number,
  widthPt = [...text].length * 6,
  paragraphIndex = 0,
): LayoutLine {
  return {
    paragraphIndex,
    x,
    baselineY,
    widthPt,
    runs: [
      {
        text,
        x,
        widthPt,
        fontSizePt: 12,
        letterSpacingPt: 0,
        textTransform: "none",
        resolvedFace: FACE,
        style: STYLE,
        color: "#000000",
      },
    ],
    decorations: [],
  };
}

/** "Hello world" broken after the first word: two lines from one paragraph. */
const PARAGRAPHS = [paragraph("p1", "Hello world")];
const LINES = [line("Hello", 100, 100), line("world", 100, 112)];
const MODEL = buildCaretModel(PARAGRAPHS, LINES, advance, 100);

describe("caret geometry from LayoutResult", () => {
  it("places the caret at run.x plus the advance of the characters before it", () => {
    const caret = caretPointAtOffset(MODEL, 2);
    expect(caret).not.toBeNull();
    // "He" is two 6 pt advances from run.x = 100.
    expect(caret?.x).toBe(112);
    expect(caret?.baselineY).toBe(100);
    expect(caret?.fontSizePt).toBe(12);
    expect(caret?.lineIndex).toBe(0);
    expect(caret?.heightPt).toBe(12);
    expect(caret?.y).toBeCloseTo(90.4);
  });

  it("draws the line-end caret just past the last glyph", () => {
    expect(caretPointAtOffset(MODEL, 5)?.x).toBe(130);
  });

  it("maps a page point back to a caret (double-click placement) on the nearest glyph", () => {
    expect(caretFromPoint(MODEL, PARAGRAPHS, { x: 111, y: 100 })).toEqual({
      paragraphIndex: 0,
      charOffset: 2,
    });
    // Line 2 sits 12 pt lower; the point must choose it despite x matching line 1's glyphs.
    expect(caretFromPoint(MODEL, PARAGRAPHS, { x: 114, y: 112 })).toEqual({
      paragraphIndex: 0,
      charOffset: 8,
    });
  });

  it("builds one selection rectangle per touched line", () => {
    expect(selectionRects(MODEL, 0, 0)).toEqual([]);
    const rects = selectionRects(MODEL, 0, 5);
    expect(rects).toHaveLength(1);
    expect(rects[0]).toMatchObject({ x: 100, widthPt: 30, heightPt: 12 });
    expect(rects[0]?.y).toBeCloseTo(90.4);
  });

  it("keeps a caret on an empty paragraph at its paragraph start", () => {
    const empty = [paragraph("p1", "One"), paragraph("p2", ""), paragraph("p3", "Three")];
    const emptyModel = buildCaretModel(
      empty,
      [line("One", 10, 20), { ...line("", 10, 32), runs: [] }, line("Three", 10, 44)],
      advance,
      10,
    );
    // Story: "One\n\nThree" — the empty paragraph's caret is offset 4.
    expect(caretPointAtOffset(emptyModel, 4)?.x).toBe(10);
    expect(moveCaretOffset(emptyModel, empty, 4, "end")).toBe(4);
  });
});

describe("caret movement", () => {
  it("moves one code point left/right and stops at the story ends", () => {
    expect(moveCaretOffset(MODEL, PARAGRAPHS, 4, "left")).toBe(3);
    expect(moveCaretOffset(MODEL, PARAGRAPHS, 4, "right")).toBe(5);
    expect(moveCaretOffset(MODEL, PARAGRAPHS, 0, "left")).toBe(0);
    expect(moveCaretOffset(MODEL, PARAGRAPHS, storyText(PARAGRAPHS).length, "right")).toBe(
      storyText(PARAGRAPHS).length,
    );
  });

  it("steps over a surrogate pair as one character", () => {
    const emoji = [paragraph("p1", "a😀b")];
    const model = buildCaretModel(emoji, [line("a😀b", 0, 10, 18)], advance, 0);
    expect(moveCaretOffset(model, emoji, 3, "left")).toBe(1);
    expect(moveCaretOffset(model, emoji, 1, "right")).toBe(3);
  });

  it("Home/End use the painted line boundaries", () => {
    expect(moveCaretOffset(MODEL, PARAGRAPHS, 8, "home")).toBe(6);
    expect(moveCaretOffset(MODEL, PARAGRAPHS, 8, "end")).toBe(11);
  });

  it("extends backwards with repeated Shift+ArrowLeft from the moving focus end", () => {
    // Regression: anchoring on the selection *bounds* made the second Shift+ArrowLeft re-derive
    // from `selection.end`, so the range collapsed back to one character and stuck there.
    let selection = { anchor: 11, focus: 11 };
    for (let press = 0; press < 4; press += 1) {
      selection = moveSelection(MODEL, PARAGRAPHS, selection, "left", true);
      const bounds = selectionBounds(selection);
      expect(bounds.end).toBe(11);
      expect(bounds.start).toBe(10 - press);
    }
    // Seven presses walk past the space into the first word: run boundaries do not reset it.
    for (let press = 0; press < 7; press += 1) {
      selection = moveSelection(MODEL, PARAGRAPHS, selection, "left", true);
    }
    expect(selectionBounds(selection)).toEqual({ start: 0, end: 11 });
    expect(selection.focus).toBe(0);
    expect(selection.anchor).toBe(11);
  });

  it("extends forwards again from a backwards selection without collapsing it", () => {
    // Focus at 7, anchor at 11: pressing Shift+ArrowRight shrinks the range from the left.
    let selection = { anchor: 11, focus: 7 };
    selection = moveSelection(MODEL, PARAGRAPHS, selection, "right", true);
    expect(selectionBounds(selection)).toEqual({ start: 8, end: 11 });
    expect(selection.anchor).toBe(11);
    // A plain arrow collapses to the focus side, and the next Shift press re-anchors there.
    selection = moveSelection(MODEL, PARAGRAPHS, selection, "left", false);
    expect(selection).toEqual({ anchor: 8, focus: 8 });
    selection = moveSelection(MODEL, PARAGRAPHS, selection, "left", true);
    expect(selectionBounds(selection)).toEqual({ start: 7, end: 8 });
  });

  it("collapses a selection to the arrow's own edge, like a textarea", () => {
    expect(moveSelection(MODEL, PARAGRAPHS, { anchor: 5, focus: 2 }, "right", false)).toEqual({
      anchor: 5,
      focus: 5,
    });
    expect(moveSelection(MODEL, PARAGRAPHS, { anchor: 2, focus: 5 }, "left", false)).toEqual({
      anchor: 2,
      focus: 2,
    });
  });

  it("Up/Down keep the nearest x on the neighbouring line", () => {
    // Offset 8 in "world" is x = 112; on line 1 that is offset 2.
    expect(moveCaretOffset(MODEL, PARAGRAPHS, 8, "up")).toBe(2);
    expect(moveCaretOffset(MODEL, PARAGRAPHS, 2, "down")).toBe(8);
    // There is no line above the first: stay put.
    expect(moveCaretOffset(MODEL, PARAGRAPHS, 2, "up")).toBe(2);
  });
});

describe("text model ↔ story text", () => {
  it("round-trips UTF-16 offsets across paragraphs", () => {
    const paragraphs = [paragraph("p1", "alpha"), paragraph("p2", "beta")];
    const caret = { paragraphIndex: 1, charOffset: 2 };
    const offset = caretToTextOffset(paragraphs, caret);
    expect(offset).toBe(6 + 2);
    expect(caretFromTextOffset(paragraphs, offset)).toEqual(caret);
  });

  it("replaces a selection range and keeps the run style", () => {
    const paragraphs = [paragraph("p1", "Hello world", { fontSizePt: 18 })];
    const next = applyTextRange(paragraphs, 0, 5, "Hi");
    expect(paragraphText(next[0]!)).toBe("Hi world");
    expect(next[0]?.runs[0]).toMatchObject({ text: "Hi world", fontSizePt: 18 });
    // Unchanged paragraphs keep their identity so React/layout see a stable object.
    expect(reconcileParagraphs(paragraphs, ["Hello world"])[0]).toBe(paragraphs[0]);
  });

  it("splits a paragraph on Enter and preserves paragraph properties", () => {
    const paragraphs = [paragraph("p1", "Hello world", { fontSizePt: 18 })];
    const next = applyTextRange(paragraphs, 5, 5, "\n");
    expect(next.map(paragraphText)).toEqual(["Hello", " world"]);
    expect(next[1]?.styleId).toBe("body");
  });

  it("turns a selection range into a typed UpdateText command", () => {
    const command = commandForRange("story-1", [paragraph("p1", "Hello world")], 6, 11, "there");
    expect(command.type).toBe("UpdateText");
    if (command.type !== "UpdateText") throw new Error("unreachable");
    expect(command.storyId).toBe("story-1");
    expect(command.paragraphs.map(paragraphText)).toEqual(["Hello there"]);
  });
});

describe("typing-burst coalescing window", () => {
  it("merges keystrokes inside the window and splits past it", () => {
    expect(withinCoalesceWindow(1000, 1000 + TYPING_COALESCE_WINDOW_MS)).toBe(true);
    expect(withinCoalesceWindow(1000, 1000 + TYPING_COALESCE_WINDOW_MS + 1)).toBe(false);
    expect(withinCoalesceWindow(1000, 900)).toBe(false);
    expect(withinCoalesceWindow(Number.NaN, 1000)).toBe(false);
  });

  it("uses the engine's own 300 ms default", () => {
    expect(TYPING_COALESCE_WINDOW_MS).toBe(300);
  });
});

describe("run paint attributes (#181)", () => {
  it("paints each run in its own resolved colour, not one hardcoded fill", () => {
    // The #181 regression: white copy on a dark banner must stay white while being edited.
    expect(runPaint({ color: "#ffffff" }).fill).toBe("#ffffff");
    expect(runPaint({ color: "#0f172a" }).fill).toBe("#0f172a");
  });

  it("falls back to the overlay default only when the layout carries no colour", () => {
    expect(RUN_FILL_FALLBACK).toBe("#111827");
    expect(runPaint({ color: "" }).fill).toBe(RUN_FILL_FALLBACK);
    expect(runPaint({ color: "   " }).fill).toBe(RUN_FILL_FALLBACK);
    // A malformed run (no colour property at all) still paints something visible.
    expect(runPaint({} as Pick<LayoutRun, "color">).fill).toBe(RUN_FILL_FALLBACK);
  });

  it("carries no width or size signal: the fill is the colour the engine resolved", () => {
    // A renderer never recovers a look from geometry — the run's own numbers are irrelevant here.
    const run = { color: "#c0392b" };
    expect(runPaint(run)).toEqual({ fill: "#c0392b" });
  });
});

describe("decoration geometry (#181)", () => {
  /** Underline then strikethrough, as the engine orders them. */
  const DECORATIONS: readonly DecorationSegment[] = [
    {
      kind: "underline",
      xStartPt: 100,
      xEndPt: 148,
      yPt: 104.4,
      thicknessPt: 0.6,
      color: "#ffffff",
    },
    {
      kind: "strikethrough",
      xStartPt: 100,
      xEndPt: 124.5,
      yPt: 96.75,
      thicknessPt: 0.6,
      color: "#c0392b",
    },
  ];

  it("strokes the engine's merged segments at the engine's coordinates and colours", () => {
    expect(decorationPaints({ decorations: DECORATIONS })).toEqual([
      { kind: "underline", x1: 100, x2: 148, y: 104.4, strokeWidthPt: 0.6, stroke: "#ffffff" },
      {
        kind: "strikethrough",
        x1: 100,
        x2: 124.5,
        y: 96.75,
        strokeWidthPt: 0.6,
        stroke: "#c0392b",
      },
    ]);
  });

  it("draws nothing on an undecorated line", () => {
    expect(decorationPaints({ decorations: [] })).toEqual([]);
  });
});
