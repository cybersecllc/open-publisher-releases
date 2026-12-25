/**
 * Paragraph identity on every laid-out line (#438, audit row A13).
 *
 * `LayoutLine.paragraphIndex` is the layout's own answer to "which paragraph is this line part of",
 * 0-based into `story.paragraphs`. These tests pin the three properties a consumer (the page's
 * screen-reader text, `apps/web/src/a11y/pageText.ts`) relies on:
 *
 *   - a single-paragraph story is one paragraph, index 0, on every line;
 *   - a multi-paragraph story counts paragraphs, not lines: the index is non-decreasing in reading
 *     order, each paragraph's lines share one index, and the next paragraph's index is exactly one
 *     more;
 *   - a paragraph that a linked chain splits across frames keeps its index in the continuation
 *     frame, so the boundary never moves to a frame edge.
 *
 * The numbers asserted here are paragraph indices the fixture authored, never geometry read back
 * from the engine.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import { layoutDocument, verticalMetrics, type FrameLayout } from "../src/index.js";

import { INTER_REGULAR, loadTestRegistry } from "./helpers.js";

const FONT_SIZE = 10;
const LINE_HEIGHT = 1.5;
/** Narrow enough that each twenty-word paragraph wraps into several lines. */
const WIDTH = 180;

interface FrameSpec {
  readonly id: string;
  readonly page?: number;
  readonly y?: number;
  readonly height: number;
  readonly nextFrameId?: string;
  readonly prevFrameId?: string;
}

/** A paragraph of numbered words, so wrapping and identity can be told apart. */
function wordsParagraph(index: number): Record<string, unknown> {
  const words = Array.from({ length: 20 }, (_unused, word) => `p${index}w${String(word)}`);
  return {
    id: `para-${index}`,
    lineHeight: LINE_HEIGHT,
    runs: [{ text: words.join(" "), fontSizePt: FONT_SIZE }],
  };
}

function makeDoc(
  frameSpecs: readonly FrameSpec[],
  paragraphs: readonly Record<string, unknown>[],
): Document {
  const pageCount = Math.max(...frameSpecs.map((frame) => frame.page ?? 0)) + 1;
  const pages = Array.from({ length: pageCount }, (_unused, page) => ({
    id: `pg${page}`,
    objects: frameSpecs
      .filter((frame) => (frame.page ?? 0) === page)
      .map((frame) => ({
        id: frame.id,
        type: "text" as const,
        x: 50,
        y: frame.y ?? 50,
        width: WIDTH,
        height: frame.height,
        storyId: "s",
        ...(frame.prevFrameId === undefined ? {} : { prevFrameId: frame.prevFrameId }),
        ...(frame.nextFrameId === undefined ? {} : { nextFrameId: frame.nextFrameId }),
      })),
  }));

  return parseDocument({
    schemaVersion: 1,
    id: "paragraph-index-doc",
    title: "Paragraph index",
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
    stories: { s: { id: "s", paragraphs } },
    masterPages: {},
    pages,
    assets: {},
  });
}

describe("LayoutLine.paragraphIndex (#438 A13)", () => {
  let registry: FontRegistry;
  let pitch = 0;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    const vertical = verticalMetrics(registry.getFont(INTER_REGULAR), FONT_SIZE);
    pitch = Math.max(LINE_HEIGHT * FONT_SIZE, vertical.ascentPt - vertical.descentPt);
  });

  /** Height that fits exactly `lines` line boxes, with a sliver of slack against float drift. */
  const heightFor = (lines: number): number => lines * pitch + 0.01;

  const only = (doc: Document): FrameLayout => {
    const frames = layoutDocument(doc, registry).frames;
    expect(frames).toHaveLength(1);
    const frame = frames[0];
    if (frame === undefined) throw new Error("no frame laid out");
    return frame;
  };

  it("reports index 0 for every line of a single-paragraph story", () => {
    const frame = only(makeDoc([{ id: "f", height: heightFor(12) }], [wordsParagraph(0)]));

    // Precondition: the paragraph really wrapped, so this is not one line agreeing with itself.
    expect(frame.lines.length).toBeGreaterThan(1);
    expect(new Set(frame.lines.map((line) => line.paragraphIndex))).toEqual(new Set([0]));
    // ...and the story was placed to its end, so no line came from a later frame.
    expect(frame.endCursor).toBeNull();
  });

  it("increments across paragraphs, and only across paragraphs", () => {
    const frame = only(
      makeDoc(
        [{ id: "f", height: heightFor(20) }],
        [wordsParagraph(0), wordsParagraph(1), wordsParagraph(2)],
      ),
    );

    // Each paragraph wrapped, or "one index per paragraph" would be indistinguishable from
    // "one index per line".
    expect(frame.lines.length).toBeGreaterThan(3);

    const indices = frame.lines.map((line) => line.paragraphIndex);
    // Reading order never goes back to an earlier paragraph.
    expect(indices).toEqual([...indices].sort((left, right) => left - right));
    // Each paragraph's lines form one contiguous run, and the runs are 0, 1, 2 in that order.
    expect([...new Set(indices)]).toEqual([0, 1, 2]);
    // A line's index changes only where a paragraph was already fully placed: every index change
    // is a +1 step, never a jump.
    const steps = indices.slice(1).map((index, position) => index - (indices[position] as number));
    expect(new Set(steps)).toEqual(new Set([0, 1]));
  });

  it("keeps a paragraph's index in the continuation frame of a linked chain", () => {
    const doc = makeDoc(
      [
        { id: "head", height: heightFor(2), nextFrameId: "tail" },
        { id: "tail", y: 400, height: heightFor(20), prevFrameId: "head" },
      ],
      [wordsParagraph(0), wordsParagraph(1)],
    );
    const frames = new Map(
      layoutDocument(doc, registry).frames.map((frame) => [frame.frameId, frame]),
    );
    const head = frames.get("head");
    const tail = frames.get("tail");
    if (head === undefined || tail === undefined) throw new Error("both frames were laid out");

    // Preconditions: the head stopped with text left, and the tail placed some of it.
    expect(head.endCursor).not.toBeNull();
    expect(tail.lines.length).toBeGreaterThan(0);

    const headLast = head.lines.at(-1);
    const tailFirst = tail.lines[0];
    if (headLast === undefined || tailFirst === undefined) throw new Error("fixture has lines");

    // The split is mid-paragraph, so the boundary must not move to the frame edge: the first line
    // of the tail is the *same* paragraph the head stopped in, whichever one that was.
    expect(headLast.paragraphIndex).toBe(0);
    expect(tailFirst.paragraphIndex).toBe(headLast.paragraphIndex);
    expect(head.endCursor?.paragraphIndex).toBe(headLast.paragraphIndex);

    // ...and the tail is free to move on: it reaches paragraph 1 after finishing paragraph 0.
    expect(new Set(tail.lines.map((line) => line.paragraphIndex))).toEqual(new Set([0, 1]));
    const indices = tail.lines.map((line) => line.paragraphIndex);
    expect(indices).toEqual([...indices].sort((left, right) => left - right));
  });
});
