/**
 * Tests for multi-column text frames (#11).
 *
 * Geometry is asserted numerically against the contract in `docs/LAYOUT_CONTRACT.md`:
 *
 *   - column width is `(contentWidth − (columns − 1) × gutter) / columns`;
 *   - text fills column 1 top to bottom, then column 2, and so on;
 *   - `hasOverflow` is set only after the *last* column is full;
 *   - vertical alignment moves each column's block inside its own column;
 *   - on the wrap path an exclusion is clipped to the column it overlaps.
 *
 * Expected origins are derived from the frame's own numbers (never from the layout output), and the
 * line pitch is derived from the face's metrics, so a change in the engine has to change a number
 * here to pass.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import { layoutDocument, verticalMetrics, type FrameLayout } from "../src/index.js";

import { INTER_REGULAR, loadTestRegistry } from "./helpers.js";

const FONT_SIZE = 10;
const LINE_HEIGHT = 1.5;

/** 400 one-letter words: enough lines to fill three short columns with room to spare. */
const LONG_TEXT = Array.from({ length: 400 }, () => "a").join(" ");

interface FrameSpec {
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  readonly paddingPt?: { top: number; right: number; bottom: number; left: number };
  readonly columns?: number;
  readonly columnGutterPt?: number;
  readonly verticalAlign?: "top" | "middle" | "bottom";
}

/**
 * One page, one text frame with the given geometry, plus any objects painted above it (later in
 * `objects`, which is the z-order the wrap path reads).
 */
function makeDoc(
  frame: FrameSpec,
  paragraphs: readonly { text: string; extra?: Record<string, unknown> }[],
  objectsAbove: readonly unknown[] = [],
): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "columns-doc",
    title: "Columns test",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 1000,
      heightPt: 1000,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      s: {
        id: "s",
        paragraphs: paragraphs.map((paragraph, index) => ({
          id: `p${index}`,
          runs: [{ text: paragraph.text, fontSizePt: FONT_SIZE }],
          lineHeight: LINE_HEIGHT,
          ...(paragraph.extra ?? {}),
        })),
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg",
        objects: [
          {
            id: "tf",
            type: "text",
            x: frame.x ?? 50,
            y: frame.y ?? 50,
            width: frame.width ?? 300,
            height: frame.height ?? 90,
            storyId: "s",
            ...(frame.paddingPt === undefined ? {} : { paddingPt: frame.paddingPt }),
            ...(frame.columns === undefined ? {} : { columns: frame.columns }),
            ...(frame.columnGutterPt === undefined ? {} : { columnGutterPt: frame.columnGutterPt }),
            ...(frame.verticalAlign === undefined ? {} : { verticalAlign: frame.verticalAlign }),
          },
          ...objectsAbove,
        ],
      },
    ],
    assets: {},
  });
}

/** A `top-and-bottom` obstacle with no wrap margin, so its rect is exactly its box. */
function topAndBottomObstacle(
  x: number,
  y: number,
  width: number,
  height: number,
): Record<string, unknown> {
  return {
    id: "obs",
    type: "image",
    x,
    y,
    width,
    height,
    assetId: "a",
    wrap: { mode: "top-and-bottom", marginPt: 0 },
    visible: true,
  };
}

describe("multi-column text frames", () => {
  let registry: FontRegistry;
  let ascent10 = 0;
  let pitch = 0;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    const vertical = verticalMetrics(registry.getFont(INTER_REGULAR), FONT_SIZE);
    ascent10 = vertical.ascentPt;
    pitch = Math.max(LINE_HEIGHT * FONT_SIZE, vertical.ascentPt - vertical.descentPt);
  });

  const only = (frames: readonly FrameLayout[]): FrameLayout => {
    expect(frames).toHaveLength(1);
    return frames[0] as FrameLayout;
  };

  const layoutOf = (doc: Document): FrameLayout => only(layoutDocument(doc, registry).frames);

  /** Reads the page x of every line, in reading order. */
  const lineXs = (frame: FrameLayout): number[] => frame.lines.map((line) => line.x);

  it("fills two 140 pt columns with six lines each, in column order", () => {
    // 300 pt content, 20 pt gutter → (300 − 20) / 2 = 140 pt columns at x = 50 and x = 210.
    const frame = layoutOf(makeDoc({ columns: 2, columnGutterPt: 20 }, [{ text: LONG_TEXT }]));
    const perColumn = Math.floor(90 / pitch);

    expect(perColumn).toBe(6);
    const xs = lineXs(frame);
    expect(xs).toHaveLength(perColumn * 2);
    expect(xs.slice(0, perColumn).every((x) => x === 50)).toBe(true);
    expect(xs.slice(perColumn).every((x) => x === 210)).toBe(true);
    // The story is far longer than two columns: overflow is reported only now, after the last one.
    expect(frame.hasOverflow).toBe(true);
  });

  it("fills three 90 pt columns with six lines each, in column order", () => {
    // 300 pt content, 15 pt gutter → (300 − 30) / 3 = 90 pt columns at x = 50, 155, 260.
    const frame = layoutOf(makeDoc({ columns: 3, columnGutterPt: 15 }, [{ text: LONG_TEXT }]));
    const perColumn = Math.floor(90 / pitch);
    const xs = lineXs(frame);

    expect(xs).toHaveLength(perColumn * 3);
    for (let column = 0; column < 3; column += 1) {
      const expectedOrigin = 50 + column * (90 + 15);
      const group = xs.slice(column * perColumn, (column + 1) * perColumn);
      expect(group.every((x) => x === expectedOrigin)).toBe(true);
    }
    expect(frame.hasOverflow).toBe(true);
  });

  it("keeps every line inside its column: column width = (content − gutters) / columns", () => {
    const frame = layoutOf(makeDoc({ columns: 3, columnGutterPt: 15 }, [{ text: LONG_TEXT }]));
    const columnWidth = (300 - 2 * 15) / 3;
    const origins = [50, 50 + columnWidth + 15, 50 + 2 * (columnWidth + 15)];

    expect(columnWidth).toBe(90);
    for (const line of frame.lines) {
      expect(origins).toContain(line.x);
      // Every run ends inside its own column: nothing spills across the 15 pt gutter.
      const lastRun = line.runs[line.runs.length - 1];
      expect((lastRun?.x ?? 0) + (lastRun?.widthPt ?? 0)).toBeLessThanOrEqual(
        line.x + columnWidth + 1e-6,
      );
    }
  });

  it("leaves exactly columnGutterPt between the content boxes, padding included", () => {
    // Content box 60..340 (10 pt padding each side): (280 − 20) / 2 = 130 pt columns.
    const frame = layoutOf(
      makeDoc(
        { columns: 2, columnGutterPt: 20, paddingPt: { top: 10, right: 10, bottom: 10, left: 10 } },
        [{ text: LONG_TEXT }],
      ),
    );

    const contentLeft = 60;
    const contentRight = 340;
    const columnWidth = (contentRight - contentLeft - 20) / 2;
    expect(columnWidth).toBe(130);

    const origins = [...new Set(lineXs(frame))].sort((a, b) => a - b);
    expect(origins).toEqual([contentLeft, contentLeft + columnWidth + 20]);
    // The gap between the first column's right content edge and the second's left is the gutter.
    const gutter = (origins[1] as number) - ((origins[0] as number) + columnWidth);
    expect(gutter).toBe(20);
  });

  it("places at least one glyph per line in a column narrower than a single word", () => {
    // 24 pt content, 6 pt gutter → (24 − 12) / 3 = 4 pt columns: narrower than one glyph at 10 pt.
    const frame = layoutOf(
      makeDoc({ x: 0, y: 0, width: 24, height: 200, columns: 3, columnGutterPt: 6 }, [
        { text: "Supercalifragilistic" },
      ]),
    );

    const word = "Supercalifragilistic";
    expect(frame.lines.length).toBeGreaterThan(0);
    // Bounded: never more lines than code points, and never a layout that fails to terminate.
    expect(frame.lines.length).toBeLessThanOrEqual(word.length);
    for (const line of frame.lines) {
      expect([0, 10, 20]).toContain(line.x);
      expect(line.runs.length).toBeGreaterThan(0);
    }
    // Every glyph still reaches the page: a narrow column drops no text.
    const placed = frame.lines.flatMap((line) => line.runs.map((run) => run.text)).join("");
    expect(placed).toBe(word);
    // And the text really did spill into a second 4 pt column, not sit in one wide one.
    expect(new Set(frame.lines.map((line) => line.x)).size).toBeGreaterThan(1);
  });

  it("aligns each column independently: middle and bottom move the block, not the frame", () => {
    // Seven one-line paragraphs: six fill column 1, one sits alone in column 2.
    const paragraphs = Array.from({ length: 7 }, (_unused, index) => ({ text: `Line ${index}` }));
    const top = layoutOf(makeDoc({ columns: 2, columnGutterPt: 20 }, paragraphs));
    const middle = layoutOf(
      makeDoc({ columns: 2, columnGutterPt: 20, verticalAlign: "middle" }, paragraphs),
    );
    const bottom = layoutOf(
      makeDoc({ columns: 2, columnGutterPt: 20, verticalAlign: "bottom" }, paragraphs),
    );

    const firstColumnLines = (frame: FrameLayout): number[] =>
      frame.lines.filter((line) => line.x === 50).map((line) => line.baselineY);
    const secondColumnLine = (frame: FrameLayout): number => {
      const lines = frame.lines.filter((line) => line.x === 210);
      expect(lines).toHaveLength(1);
      return (lines[0] as { baselineY: number }).baselineY;
    };

    // The full first column is untouched by either alignment.
    expect(firstColumnLines(middle)).toEqual(firstColumnLines(top));
    expect(firstColumnLines(bottom)).toEqual(firstColumnLines(top));

    // The lone line in column 2 moves inside column 2, and only there.
    const columnTop = 50;
    const columnHeight = 90;
    const topOfBlock = columnTop + ascent10;
    expect(secondColumnLine(top)).toBeCloseTo(topOfBlock, 6);
    expect(secondColumnLine(middle)).toBeCloseTo(
      columnTop + (columnHeight - pitch) / 2 + ascent10,
      6,
    );
    expect(secondColumnLine(bottom)).toBeCloseTo(columnTop + columnHeight - pitch + ascent10, 6);
  });

  it("clips a wrap exclusion to the column it overlaps", () => {
    // Two 140 pt columns at x = 0 and x = 160; the obstacle sits entirely inside column 1.
    const doc = makeDoc(
      { x: 0, y: 0, width: 300, height: 200, columns: 2, columnGutterPt: 20 },
      Array.from({ length: 30 }, (_unused, index) => ({ text: `Line ${index}` })),
      [topAndBottomObstacle(20, 30, 100, 30)],
    );
    const frame = layoutOf(doc);
    const blockedTop = 30;
    const blockedBottom = 60;

    const inBlockedBand = (lineTop: number): boolean =>
      lineTop + pitch > blockedTop + 1e-6 && lineTop < blockedBottom - 1e-6;

    const firstColumn = frame.lines.filter((line) => line.x === 0);
    const secondColumn = frame.lines.filter((line) => line.x === 160);

    // Column 1 skips the two baselines the obstacle covers.
    expect(firstColumn.length).toBeGreaterThan(0);
    for (const line of firstColumn) {
      expect(inBlockedBand(line.baselineY - ascent10)).toBe(false);
    }

    // Column 2 never sees the obstacle: it has text at the very same baselines column 1 skipped.
    expect(secondColumn.length).toBeGreaterThan(0);
    expect(secondColumn.some((line) => inBlockedBand(line.baselineY - ascent10))).toBe(true);
  });

  it("keeps a column with an active exclusion top-aligned while vertically aligning an unobstructed sibling column", () => {
    // Two 140 pt columns at x = 0 and x = 160, height 100.
    // Obstacle blocks y = 60..90 inside column 1 only: 4 lines (0..60) fit in column 1 before the
    // blocked band leaves only 10 pt (< 15 pt pitch), spilling the 5th paragraph to column 2.
    // Without exclusion-aware alignment, bottom-aligning column 1 would shift those 4 lines down 40 pt
    // straight onto the obstacle at y = 60..90.
    const doc = makeDoc(
      {
        x: 0,
        y: 0,
        width: 300,
        height: 100,
        columns: 2,
        columnGutterPt: 20,
        verticalAlign: "bottom",
      },
      Array.from({ length: 5 }, (_unused, index) => ({ text: `Line ${index}` })),
      [topAndBottomObstacle(20, 60, 100, 30)],
    );
    const frame = layoutOf(doc);

    const firstColumn = frame.lines.filter((line) => line.x === 0);
    const secondColumn = frame.lines.filter((line) => line.x === 160);

    expect(firstColumn.length).toBe(4);
    for (const line of firstColumn) {
      const lineTop = line.baselineY - ascent10;
      const inBlockedBand = lineTop + pitch > 60 + 1e-6 && lineTop < 90 - 1e-6;
      expect(inBlockedBand).toBe(false);
    }

    // Column 2 has no exclusion touching it, so verticalAlign: "bottom" still moves its line to the bottom.
    expect(secondColumn).toHaveLength(1);
    expect(secondColumn[0]?.baselineY).toBeCloseTo(100 - pitch + ascent10, 6);
  });
});
