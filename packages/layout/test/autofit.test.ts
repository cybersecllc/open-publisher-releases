/**
 * Shrink-to-fit (#264): `autoFit: "shrink-to-fit"` on a text frame.
 *
 * The contract this file pins:
 *
 *   - An overflowing frame with `autoFit: "shrink-to-fit"` ends with `hasOverflow === false`, and
 *     every run it places carries the one shrunken point size the engine chose — the size the
 *     canvas draws and the exporter embeds, because both read the `LayoutResult`.
 *   - The search is a bounded bisection over `[MIN_SHRINK_SCALE, 1]` (`SHRINK_SEARCH_STEPS`), so
 *     the same document lays out identically in a second process.
 *   - `autoFit` applies to a standalone frame or the **last** frame of a chain, never to a middle
 *     frame: that frame is expected to stop early, and its overflow is the chain's, not its own.
 *   - When even the 40 % floor overflows the frame keeps `hasOverflow` — the badge is honest rather
 *     than a lie about text the reader cannot see.
 *
 * Geometry is derived from the frame's numbers and the face's metrics, so "six lines fit" is a
 * number this file computes, not one it reads back.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import {
  layoutDocument,
  MIN_SHRINK_SCALE,
  SHRINK_SEARCH_STEPS,
  verticalMetrics,
  type FrameLayout,
  type LayoutRun,
} from "../src/index.js";

import { INTER_REGULAR, loadTestRegistry } from "./helpers.js";

const FONT_SIZE = 10;
const LINE_HEIGHT = 1.5;
const FRAME_WIDTH = 300;

/** Ten one-line paragraphs (`p0`…`p9`) in one story, each at {@link FONT_SIZE}. */
function paragraphs(): Record<string, unknown>[] {
  return Array.from({ length: 10 }, (_unused, index) => ({
    id: `p${index}`,
    lineHeight: LINE_HEIGHT,
    runs: [{ text: `p${index}`, fontSizePt: FONT_SIZE }],
  }));
}

function parseDocumentFor(frames: readonly Record<string, unknown>[]): Document {
  const pageCount = frames.reduce((count, frame) => Math.max(count, (frame.page as number) + 1), 1);
  return parseDocument({
    schemaVersion: 1,
    id: "autofit-doc",
    title: "Shrink to fit",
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
    stories: { s: { id: "s", paragraphs: paragraphs() } },
    masterPages: {},
    pages: Array.from({ length: pageCount }, (_unused, page) => ({
      id: `pg${page}`,
      objects: frames
        .filter((frame) => frame.page === page)
        .map((frame) => ({
          id: frame.id,
          type: "text",
          x: 50,
          y: 50,
          width: FRAME_WIDTH,
          height: frame.height,
          storyId: "s",
          ...(frame.autoFit === undefined ? {} : { autoFit: frame.autoFit }),
          ...(frame.prevFrameId === undefined ? {} : { prevFrameId: frame.prevFrameId }),
          ...(frame.nextFrameId === undefined ? {} : { nextFrameId: frame.nextFrameId }),
        })),
    })),
    assets: {},
  });
}

/** Every run the frame placed, in reading order. */
function runsOf(frame: FrameLayout): LayoutRun[] {
  return frame.lines.flatMap((line) => line.runs);
}

describe("shrink-to-fit layout", () => {
  let registry: FontRegistry;
  let pitch10 = 0;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    const vertical = verticalMetrics(registry.getFont(INTER_REGULAR), FONT_SIZE);
    // Same rule as the engine: a line box is `lineHeight × fontSizePt`, never shorter than the
    // face's ascent−descent.
    pitch10 = Math.max(LINE_HEIGHT * FONT_SIZE, vertical.ascentPt - vertical.descentPt);
  });

  it("a frame without autoFit overflows at the authored size, five full line boxes", () => {
    const doc = parseDocumentFor([{ id: "tf", page: 0, height: 100 }]);
    const frame = layoutDocument(doc, registry).frames[0] as FrameLayout;

    expect(frame.hasOverflow).toBe(true);
    expect(frame.lines).toHaveLength(Math.floor(100 / pitch10));
    expect(runsOf(frame).every((run) => run.fontSizePt === FONT_SIZE)).toBe(true);
    expect(frame.endCursor).not.toBeNull();
  });

  it("autoFit shrink-to-fit clears overflow by shrinking every run to one uniform size", () => {
    const doc = parseDocumentFor([{ id: "tf", page: 0, height: 100, autoFit: "shrink-to-fit" }]);
    const frame = layoutDocument(doc, registry).frames[0] as FrameLayout;
    const runs = runsOf(frame);

    expect(frame.hasOverflow).toBe(false);
    // The whole story placed: ten paragraphs of one line each.
    expect(frame.lines).toHaveLength(10);
    expect(frame.endCursor).toBeNull();

    const sizes = new Set(runs.map((run) => run.fontSizePt));
    expect(sizes.size).toBe(1);
    const size = [...sizes][0] as number;
    expect(size).toBeLessThan(FONT_SIZE);
    expect(size).toBeGreaterThanOrEqual(MIN_SHRINK_SCALE * FONT_SIZE);

    // Ten line boxes must fit in 100 pt: the largest fitting scale sits just under 100/150. The
    // bisection resolves the interval to 0.6 / 2^8, so the chosen size is within that step.
    // Ten line boxes must fit in 100 pt, and a line box is the frame's own pitch (line-height ×
    // size, never shorter than ascent−descent) — not the nominal line-height alone. The bisection
    // resolves the interval to (1 − MIN_SHRINK_SCALE) / SHRINK_SEARCH_STEPS, so the chosen size is
    // within that step of the largest fitting scale.
    const expected = (100 / (10 * pitch10)) * FONT_SIZE;
    const step = (FONT_SIZE * (1 - MIN_SHRINK_SCALE)) / SHRINK_SEARCH_STEPS;
    expect(size).toBeGreaterThan(expected - step - 0.01);
    expect(size).toBeLessThanOrEqual(expected + 0.01);
    for (const run of runs) expect(run.fontSizePt).toBe(size);
  });

  it("lays a shrink-to-fit document out identically twice", () => {
    const doc = parseDocumentFor([{ id: "tf", page: 0, height: 100, autoFit: "shrink-to-fit" }]);
    const first = layoutDocument(doc, registry);
    const second = layoutDocument(parseDocument(JSON.parse(JSON.stringify(doc))), registry);
    expect(second).toEqual(first);
    expect(SHRINK_SEARCH_STEPS).toBeLessThanOrEqual(8);
  });

  it("shrinks only the last frame of a chain, never a frame that is expected to stop early", () => {
    const doc = parseDocumentFor([
      { id: "f1", page: 0, height: 45, autoFit: "shrink-to-fit", nextFrameId: "f2" },
      { id: "f2", page: 1, height: 60, autoFit: "shrink-to-fit", prevFrameId: "f1" },
    ]);
    const [first, second] = layoutDocument(doc, registry).frames as [FrameLayout, FrameLayout];

    // Frame 1 places three lines and hands the rest on: its text keeps the authored size.
    expect(first.hasOverflow).toBe(false);
    expect(first.lines).toHaveLength(3);
    expect(runsOf(first).every((run) => run.fontSizePt === FONT_SIZE)).toBe(true);

    // Frame 2 is the chain tail, so it is the frame that may — and must — shrink to fit.
    expect(second.hasOverflow).toBe(false);
    expect(second.endCursor).toBeNull();
    expect(second.lines).toHaveLength(7);
    const tailSizes = new Set(runsOf(second).map((run) => run.fontSizePt));
    expect(tailSizes.size).toBe(1);
    const tailSize = [...tailSizes][0] as number;
    expect(tailSize).toBeLessThan(FONT_SIZE);
    expect(tailSize).toBeGreaterThanOrEqual(MIN_SHRINK_SCALE * FONT_SIZE);
  });

  it("keeps hasOverflow when even the 40 % floor cannot place a line", () => {
    // 5 pt of height fits no line box at any permitted scale: pruning the search at 0.4 must not
    // turn into a false "it fits" badge.
    const doc = parseDocumentFor([{ id: "tf", page: 0, height: 5, autoFit: "shrink-to-fit" }]);
    const frame = layoutDocument(doc, registry).frames[0] as FrameLayout;

    expect(frame.hasOverflow).toBe(true);
    expect(frame.lines).toHaveLength(0);
    expect(frame.endCursor).not.toBeNull();
  });
});
