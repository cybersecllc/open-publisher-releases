/**
 * Keyboard control of guides (issue #40, audit item A9).
 *
 * The decisions are pure, so these tests pin them exactly: which arrow moves which axis, how far,
 * what removes the guide and where a keyboard-created guide lands. Nothing here touches the DOM —
 * `Pasteboard` and `Ruler` call the same functions, so the components cannot drift from the rule
 * these tests hold.
 */
import { describe, expect, it } from "vitest";

import {
  clampGuidePosition,
  GUIDE_NUDGE_LARGE_PT,
  GUIDE_NUDGE_PT,
  guideCreatePosition,
  guideKeyboardIntent,
  guideLabel,
  type GuideKeyContext,
} from "../../apps/web/src/selection/guideKeyboard.js";

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;

/** A vertical guide (`axis: "x"`, a line running down the page) parked mid-page. */
const vertical: GuideKeyContext = {
  axis: "x",
  guideId: "guide-1",
  positionPt: 200,
  pageLengthPt: PAGE_WIDTH,
};

/** A horizontal guide (`axis: "y"`), parked mid-page. */
const horizontal: GuideKeyContext = {
  axis: "y",
  guideId: "guide-2",
  positionPt: 300,
  pageLengthPt: PAGE_HEIGHT,
};

describe("guideKeyboardIntent", () => {
  it("moves a vertical guide 1 pt along the page on ArrowRight / ArrowLeft", () => {
    expect(guideKeyboardIntent({ key: "ArrowRight" }, vertical)).toEqual({
      kind: "move",
      guideId: "guide-1",
      positionPt: 200 + GUIDE_NUDGE_PT,
    });
    expect(guideKeyboardIntent({ key: "ArrowLeft" }, vertical)).toEqual({
      kind: "move",
      guideId: "guide-1",
      positionPt: 200 - GUIDE_NUDGE_PT,
    });
  });

  it("moves 10 pt with Shift, and only 1 pt without it", () => {
    const shifted = guideKeyboardIntent({ key: "ArrowLeft", shiftKey: true }, vertical);
    expect(shifted).toEqual({
      kind: "move",
      guideId: "guide-1",
      positionPt: 200 - GUIDE_NUDGE_LARGE_PT,
    });
    expect(GUIDE_NUDGE_LARGE_PT).toBe(10);
    expect(GUIDE_NUDGE_PT).toBe(1);
    expect(guideKeyboardIntent({ key: "ArrowLeft", shiftKey: false }, vertical)).toEqual({
      kind: "move",
      guideId: "guide-1",
      positionPt: 199,
    });
  });

  it("moves a horizontal guide on ArrowUp / ArrowDown and leaves the cross-axis arrows alone", () => {
    expect(guideKeyboardIntent({ key: "ArrowDown" }, horizontal)).toEqual({
      kind: "move",
      guideId: "guide-2",
      positionPt: 301,
    });
    expect(guideKeyboardIntent({ key: "ArrowUp", shiftKey: true }, horizontal)).toEqual({
      kind: "move",
      guideId: "guide-2",
      positionPt: 290,
    });
    // A vertical guide does not own Up/Down; neither axis owns the cross arrows.
    expect(guideKeyboardIntent({ key: "ArrowUp" }, vertical)).toBeNull();
    expect(guideKeyboardIntent({ key: "ArrowDown" }, vertical)).toBeNull();
    expect(guideKeyboardIntent({ key: "ArrowLeft" }, horizontal)).toBeNull();
    expect(guideKeyboardIntent({ key: "ArrowRight" }, horizontal)).toBeNull();
  });

  it("yields no intent for Ctrl, Meta or Alt chords", () => {
    expect(guideKeyboardIntent({ key: "ArrowRight", ctrlKey: true }, vertical)).toBeNull();
    expect(guideKeyboardIntent({ key: "ArrowRight", metaKey: true }, vertical)).toBeNull();
    expect(guideKeyboardIntent({ key: "ArrowRight", altKey: true }, vertical)).toBeNull();
    expect(guideKeyboardIntent({ key: "Delete", ctrlKey: true }, vertical)).toBeNull();
  });

  it("yields no intent for keys that are neither a nudge nor a removal", () => {
    expect(guideKeyboardIntent({ key: "a" }, vertical)).toBeNull();
    expect(guideKeyboardIntent({ key: "Enter" }, vertical)).toBeNull();
    expect(guideKeyboardIntent({ key: "Tab" }, vertical)).toBeNull();
  });

  it("removes the guide on Delete and on Backspace", () => {
    expect(guideKeyboardIntent({ key: "Delete" }, vertical)).toEqual({
      kind: "remove",
      guideId: "guide-1",
    });
    expect(guideKeyboardIntent({ key: "Backspace" }, horizontal)).toEqual({
      kind: "remove",
      guideId: "guide-2",
    });
  });

  it("clamps a move to the page, so an arrow never steps the guide onto the pasteboard", () => {
    const atOrigin: GuideKeyContext = { ...vertical, positionPt: 0 };
    const atEnd: GuideKeyContext = { ...vertical, positionPt: PAGE_WIDTH };
    expect(guideKeyboardIntent({ key: "ArrowLeft" }, atOrigin)).toEqual({
      kind: "move",
      guideId: "guide-1",
      positionPt: 0,
    });
    expect(guideKeyboardIntent({ key: "ArrowRight", shiftKey: true }, atEnd)).toEqual({
      kind: "move",
      guideId: "guide-1",
      positionPt: PAGE_WIDTH,
    });
    // ...and the clamp holds for the other axis too.
    expect(
      guideKeyboardIntent({ key: "ArrowDown" }, { ...horizontal, positionPt: PAGE_HEIGHT }),
    ).toEqual({ kind: "move", guideId: "guide-2", positionPt: PAGE_HEIGHT });
  });

  it("clamps a move that starts inside the page to its near edge", () => {
    expect(
      guideKeyboardIntent({ key: "ArrowLeft", shiftKey: true }, { ...vertical, positionPt: 4 }),
    ).toEqual({ kind: "move", guideId: "guide-1", positionPt: 0 });
  });
});

describe("clampGuidePosition", () => {
  it("keeps a position inside the page", () => {
    expect(clampGuidePosition(-5, PAGE_WIDTH)).toBe(0);
    expect(clampGuidePosition(PAGE_WIDTH + 5, PAGE_WIDTH)).toBe(PAGE_WIDTH);
    expect(clampGuidePosition(120, PAGE_WIDTH)).toBe(120);
  });

  it("treats a non-finite position or extent as the origin", () => {
    expect(clampGuidePosition(Number.NaN, PAGE_WIDTH)).toBe(0);
    expect(clampGuidePosition(Number.POSITIVE_INFINITY, PAGE_WIDTH)).toBe(0);
    expect(clampGuidePosition(120, Number.NaN)).toBe(0);
    expect(clampGuidePosition(120, 0)).toBe(0);
  });
});

describe("guideCreatePosition", () => {
  it("is the page centre along the guide's axis", () => {
    expect(guideCreatePosition(PAGE_WIDTH)).toBe(PAGE_WIDTH / 2);
    expect(guideCreatePosition(PAGE_HEIGHT)).toBe(PAGE_HEIGHT / 2);
  });

  it("survives a page with no extent", () => {
    expect(guideCreatePosition(0)).toBe(0);
    expect(guideCreatePosition(Number.NaN)).toBe(0);
  });
});

describe("guideLabel", () => {
  it("names the orientation and the position, rounded to two decimals", () => {
    expect(guideLabel({ axis: "x", positionPt: 200 })).toBe("Vertical guide at 200 pt");
    expect(guideLabel({ axis: "y", positionPt: 33.333 })).toBe("Horizontal guide at 33.33 pt");
  });
});
