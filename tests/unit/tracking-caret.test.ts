/**
 * The text-editing caret must sit on the glyphs the layout engine placed (#481).
 *
 * `runCaretX` maps a run-local character count to a page x. With tracking, the layout reserved
 * `(n - 1)` inter-glyph gaps inside `run.widthPt`, so a caret after `count` glyphs sits past
 * `count - 1` gaps — not `count`, and not zero. Getting this wrong drifts the caret inside a
 * tracked run and makes the end-of-run caret disagree with the selection highlight that the
 * layout's own width drives.
 */
import { describe, expect, it } from "vitest";

import type { LayoutRun } from "@opub/layout";

import { runCaretX, type AdvanceFn } from "../../apps/web/src/editing/textEdit.js";

/** 10 pt per glyph, whatever the text — a synthetic advance so the arithmetic is visible. */
const tenPerGlyph: AdvanceFn = (_face, text) => [...text].length * 10;

function run(overrides: Partial<LayoutRun> = {}): LayoutRun {
  return {
    text: "ABCD",
    x: 100,
    // 4 glyphs at 10 pt plus three 2 pt gaps = 46 pt, exactly what the layout reserves.
    widthPt: 46,
    fontSizePt: 12,
    letterSpacingPt: 2,
    textTransform: "none",
    resolvedFace: { file: "Test-Regular.ttf", family: "Test", style: "normal", weight: 400 },
    style: {
      fontFamily: "Test",
      fontSizePt: 12,
      fontWeight: 400,
      italic: false,
      underline: false,
      strikethrough: false,
      color: "#000000",
      letterSpacingPt: 2,
      textTransform: "none",
    },
    ...overrides,
  } as unknown as LayoutRun;
}

describe("runCaretX with tracking", () => {
  it("puts the caret at the run origin for a zero count", () => {
    expect(runCaretX(run(), 0, tenPerGlyph)).toBe(100);
  });

  it("counts only the gaps already passed: n glyphs to the left carry n - 1 gaps", () => {
    expect(runCaretX(run(), 1, tenPerGlyph)).toBe(110);
    expect(runCaretX(run(), 2, tenPerGlyph)).toBe(100 + 20 + 2);
    expect(runCaretX(run(), 3, tenPerGlyph)).toBe(100 + 30 + 4);
  });

  it("agrees with the reserved width at the end of the run", () => {
    // The end-of-run short circuit returns run.widthPt, which already carries the gaps.
    expect(runCaretX(run(), 4, tenPerGlyph)).toBe(146);
  });

  it("subtracts the gaps for negative tracking", () => {
    const tight = run({ letterSpacingPt: -1.5, widthPt: 40 - 4.5 });
    expect(runCaretX(tight, 2, tenPerGlyph)).toBe(100 + 20 - 1.5);
    // The end of the run still returns the width the layout reserved, gaps included.
    expect(runCaretX(tight, 4, tenPerGlyph)).toBe(100 + tight.widthPt);
  });

  it("is unchanged for an untracked run", () => {
    const plain = run({ letterSpacingPt: 0, widthPt: 40 });
    expect(runCaretX(plain, 1, tenPerGlyph)).toBe(110);
    expect(runCaretX(plain, 3, tenPerGlyph)).toBe(130);
    expect(runCaretX(plain, 4, tenPerGlyph)).toBe(140);
  });
});
