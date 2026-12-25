/**
 * Tests for linked text-frame chains (#12).
 *
 * A chain is built by following `nextFrameId` from the frame with no `prevFrameId`; every frame of
 * one chain shares a single story, and text flows from one frame into the next — carrying the
 * paragraph index and character offset — instead of re-laying the story from the start.
 *
 * The geometry is derived from the frame's own numbers and the face's metrics (never copied from
 * the layout output), and every frame is sized to an exact number of line pitches, so "frame 1 gets
 * three lines" is a number this file computes rather than one it reads back.
 *
 * These tests also pin the two rules that are easy to get subtly wrong:
 *
 *   - `hasOverflow` belongs to the LAST frame of a chain only;
 *   - `{{pageNumber}}` is expanded once per paragraph, in the frame where the paragraph begins, so
 *     a paragraph split across pages shows the first page's number in both halves.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import { layoutDocument, verticalMetrics, type FrameLayout } from "../src/index.js";

import { INTER_REGULAR, loadTestRegistry } from "./helpers.js";

const FONT_SIZE = 10;
const LINE_HEIGHT = 1.5;

interface FrameSpec {
  readonly id: string;
  readonly page: number;
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  /** Content height, in points. */
  readonly height: number;
  readonly prevFrameId?: string | null;
  readonly nextFrameId?: string | null;
  readonly showContinuedOn?: boolean;
  readonly showContinuedFrom?: boolean;
}

/** A one-line paragraph with the shared body style. */
function oneLineParagraph(index: number): Record<string, unknown> {
  return {
    id: `p${index}`,
    lineHeight: LINE_HEIGHT,
    runs: [{ text: `p${index}`, fontSizePt: FONT_SIZE }],
  };
}

function makeDoc(
  frameSpecs: readonly FrameSpec[],
  paragraphs: readonly Record<string, unknown>[],
  pageCount = Math.max(...frameSpecs.map((frame) => frame.page + 1)),
): Document {
  const pages = Array.from({ length: pageCount }, (_unused, page) => ({
    id: `pg${page}`,
    objects: frameSpecs
      .filter((frame) => frame.page === page)
      .map((frame) => ({
        id: frame.id,
        type: "text" as const,
        x: frame.x ?? 50,
        y: frame.y ?? 50,
        width: frame.width,
        height: frame.height,
        storyId: "s",
        ...(frame.prevFrameId === undefined ? {} : { prevFrameId: frame.prevFrameId }),
        ...(frame.nextFrameId === undefined ? {} : { nextFrameId: frame.nextFrameId }),
        ...(frame.showContinuedOn === undefined ? {} : { showContinuedOn: frame.showContinuedOn }),
        ...(frame.showContinuedFrom === undefined
          ? {}
          : { showContinuedFrom: frame.showContinuedFrom }),
      })),
  }));

  return parseDocument({
    schemaVersion: 1,
    id: "chain-doc",
    title: "Chain test",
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

describe("linked text-frame chains", () => {
  let registry: FontRegistry;
  let pitch = 0;
  let ascent = 0;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    const vertical = verticalMetrics(registry.getFont(INTER_REGULAR), FONT_SIZE);
    pitch = Math.max(LINE_HEIGHT * FONT_SIZE, vertical.ascentPt - vertical.descentPt);
    ascent = vertical.ascentPt;
  });

  /** Height that fits exactly `lines` line boxes, with a sliver of slack against float drift. */
  const heightFor = (lines: number): number => lines * pitch + 0.01;

  const byId = (doc: Document): Map<string, FrameLayout> => {
    const result = layoutDocument(doc, registry);
    return new Map(result.frames.map((frame) => [frame.frameId, frame]));
  };

  /** One placed line per paragraph: joins a line's runs with a space (runs omit gaps). */
  const lineText = (frame: FrameLayout): string[] =>
    frame.lines.map((line) => line.runs.map((run) => run.text).join(" "));

  it("flows a three-frame chain across two pages, without overflow before the last frame", () => {
    const doc = makeDoc(
      [
        {
          id: "f1",
          page: 0,
          width: 300,
          height: heightFor(3),
          nextFrameId: "f2",
        },
        {
          id: "f2",
          page: 0,
          width: 300,
          height: heightFor(2),
          prevFrameId: "f1",
          nextFrameId: "f3",
        },
        {
          id: "f3",
          page: 1,
          width: 300,
          height: heightFor(4),
          prevFrameId: "f2",
        },
      ],
      Array.from({ length: 8 }, (_unused, index) => oneLineParagraph(index)),
    );

    const frames = byId(doc);
    const f1 = frames.get("f1") as FrameLayout;
    const f2 = frames.get("f2") as FrameLayout;
    const f3 = frames.get("f3") as FrameLayout;

    // The break points are exact: 3 + 2 + 3 lines for an 8-paragraph story.
    expect(lineText(f1)).toEqual(["p0", "p1", "p2"]);
    expect(lineText(f2)).toEqual(["p3", "p4"]);
    expect(lineText(f3)).toEqual(["p5", "p6", "p7"]);

    expect(f1.endCursor).toEqual({ paragraphIndex: 3, charOffset: 0 });
    expect(f2.endCursor).toEqual({ paragraphIndex: 5, charOffset: 0 });
    expect(f3.endCursor).toBeNull();

    // A frame that stops early is not an overflow: only the last frame can report one.
    expect(f1.hasOverflow).toBe(false);
    expect(f2.hasOverflow).toBe(false);
    expect(f3.hasOverflow).toBe(false);

    // The third frame really did move to the second page.
    expect(f3.pageIndex).toBe(1);
  });

  it("sets hasOverflow only on the last frame when the story outruns the whole chain", () => {
    const doc = makeDoc(
      [
        { id: "f1", page: 0, width: 300, height: heightFor(3), nextFrameId: "f2" },
        {
          id: "f2",
          page: 0,
          width: 300,
          height: heightFor(3),
          prevFrameId: "f1",
          nextFrameId: "f3",
        },
        { id: "f3", page: 0, width: 300, height: heightFor(3), prevFrameId: "f2" },
      ],
      Array.from({ length: 20 }, (_unused, index) => oneLineParagraph(index)),
    );

    const frames = byId(doc);
    const f1 = frames.get("f1") as FrameLayout;
    const f2 = frames.get("f2") as FrameLayout;
    const f3 = frames.get("f3") as FrameLayout;

    expect(f1.hasOverflow).toBe(false);
    expect(f2.hasOverflow).toBe(false);
    expect(f3.hasOverflow).toBe(true);
    expect(f3.endCursor).toEqual({ paragraphIndex: 9, charOffset: 0 });
    // The tail of the story is still unplaced: nothing after p8 reached a frame.
    expect(lineText(f3)).toEqual(["p6", "p7", "p8"]);
  });

  it("moves the break and flips hasOverflow when the middle frame is resized", () => {
    const paragraphs = Array.from({ length: 9 }, (_unused, index) => oneLineParagraph(index));

    const small = byId(
      makeDoc(
        [
          { id: "f1", page: 0, width: 300, height: heightFor(3), nextFrameId: "f2" },
          {
            id: "f2",
            page: 0,
            width: 300,
            height: heightFor(2),
            prevFrameId: "f1",
            nextFrameId: "f3",
          },
          { id: "f3", page: 0, width: 300, height: heightFor(3), prevFrameId: "f2" },
        ],
        paragraphs,
      ),
    );

    const tall = byId(
      makeDoc(
        [
          { id: "f1", page: 0, width: 300, height: heightFor(3), nextFrameId: "f2" },
          {
            id: "f2",
            page: 0,
            width: 300,
            height: heightFor(4),
            prevFrameId: "f1",
            nextFrameId: "f3",
          },
          { id: "f3", page: 0, width: 300, height: heightFor(3), prevFrameId: "f2" },
        ],
        paragraphs,
      ),
    );

    // Growing the middle frame takes two paragraphs from the last one.
    expect(lineText(small.get("f2") as FrameLayout)).toEqual(["p3", "p4"]);
    expect(lineText(small.get("f3") as FrameLayout)).toEqual(["p5", "p6", "p7"]);
    expect((small.get("f3") as FrameLayout).hasOverflow).toBe(true);
    expect((small.get("f3") as FrameLayout).endCursor).toEqual({
      paragraphIndex: 8,
      charOffset: 0,
    });

    expect(lineText(tall.get("f2") as FrameLayout)).toEqual(["p3", "p4", "p5", "p6"]);
    expect(lineText(tall.get("f3") as FrameLayout)).toEqual(["p7", "p8"]);
    expect((tall.get("f3") as FrameLayout).hasOverflow).toBe(false);
    expect((tall.get("f3") as FrameLayout).endCursor).toBeNull();
  });

  it("rejects a hand-built cycle with a clear error instead of looping", () => {
    const doc = makeDoc(
      [
        {
          id: "a",
          page: 0,
          width: 300,
          height: heightFor(2),
          prevFrameId: "b",
          nextFrameId: "b",
        },
        {
          id: "b",
          page: 0,
          width: 300,
          height: heightFor(2),
          prevFrameId: "a",
          nextFrameId: "a",
        },
      ],
      [oneLineParagraph(0)],
    );

    expect(() => layoutDocument(doc, registry)).toThrow(/cycle/i);
  });

  it("expands {{pageNumber}} per paragraph, with the page each part lands on", () => {
    const doc = makeDoc(
      [
        { id: "f1", page: 0, width: 300, height: heightFor(1), nextFrameId: "f2" },
        { id: "f2", page: 1, width: 300, height: heightFor(2), prevFrameId: "f1" },
      ],
      [
        {
          id: "p0",
          lineHeight: LINE_HEIGHT,
          runs: [{ text: "first {{pageNumber}}", fontSizePt: FONT_SIZE }],
        },
        {
          id: "p1",
          lineHeight: LINE_HEIGHT,
          runs: [{ text: "second {{pageNumber}}", fontSizePt: FONT_SIZE }],
        },
      ],
    );

    const frames = byId(doc);
    expect(lineText(frames.get("f1") as FrameLayout)).toEqual(["first 1"]);
    // The second paragraph begins on page 2, so it expands with that page's number.
    expect(lineText(frames.get("f2") as FrameLayout)).toEqual(["second 2"]);
  });

  it("keeps one page number for a paragraph split across pages", () => {
    // Five short words then the token; a 55 pt column fits four words, so the token starts the
    // second line — which lands on page 2.
    const doc = makeDoc(
      [
        { id: "f1", page: 0, width: 55, height: heightFor(1), nextFrameId: "f2" },
        { id: "f2", page: 1, width: 55, height: heightFor(2), prevFrameId: "f1" },
      ],
      [
        {
          id: "p0",
          lineHeight: LINE_HEIGHT,
          runs: [{ text: "aa aa aa aa aa {{pageNumber}} zz", fontSizePt: FONT_SIZE }],
        },
      ],
    );

    const frames = byId(doc);
    const first = frames.get("f1") as FrameLayout;
    const second = frames.get("f2") as FrameLayout;

    // The continuation line is expanded from the same text as the first half: page 1, not page 2.
    const tail = lineText(second).join(" ");
    expect(tail).toContain("1");
    expect(tail).not.toContain("2");
    expect(first.endCursor?.paragraphIndex).toBe(0);
  });

  it("preserves every line across explicit newlines in a linked chain", () => {
    const doc = makeDoc(
      [
        { id: "f1", page: 0, width: 300, height: heightFor(2), nextFrameId: "f2" },
        { id: "f2", page: 0, width: 300, height: heightFor(2), prevFrameId: "f1" },
      ],
      [
        {
          id: "p0",
          lineHeight: LINE_HEIGHT,
          runs: [{ text: "Line1\nLine2\nLine3", fontSizePt: FONT_SIZE }],
        },
      ],
    );

    const frames = byId(doc);
    const f1 = frames.get("f1") as FrameLayout;
    const f2 = frames.get("f2") as FrameLayout;

    expect(lineText(f1)).toEqual(["Line1", "Line2"]);
    expect(lineText(f2)).toEqual(["Line3"]);
    expect(f2.hasOverflow).toBe(false);
    expect(f2.endCursor).toBeNull();
  });

  it("carries the cursor past a hard newline so the next frame starts the following line", () => {
    // Frame 1 holds exactly one line. "first\nsecond" must leave the cursor at char offset 6 —
    // after the newline — so frame 2 places "second" and not a blank line where the break was.
    const doc = makeDoc(
      [
        { id: "f1", page: 0, width: 300, height: heightFor(1), nextFrameId: "f2" },
        { id: "f2", page: 0, width: 300, height: heightFor(2), prevFrameId: "f1" },
      ],
      [
        {
          id: "p0",
          lineHeight: LINE_HEIGHT,
          runs: [{ text: "first\nsecond", fontSizePt: FONT_SIZE }],
        },
      ],
    );

    const frames = byId(doc);
    const f1 = frames.get("f1") as FrameLayout;
    const f2 = frames.get("f2") as FrameLayout;

    expect(lineText(f1)).toEqual(["first"]);
    expect(f1.endCursor).toEqual({ paragraphIndex: 0, charOffset: 6 });
    expect(lineText(f2)).toEqual(["second"]);
    expect(f2.endCursor).toBeNull();
  });

  it("flushes a paragraph plan's warnings in the frame that places it, not the one that planned it", () => {
    // `f1` holds exactly two lines of p0, so p1 is *planned* for f1 (which is where token
    // expansion happens) but has no pitch left to place anything. Its warning must travel with
    // the plan to f2, not be attributed to f1 and not be lost.
    const doc = makeDoc(
      [
        { id: "f1", page: 0, width: 300, height: heightFor(2), nextFrameId: "f2" },
        { id: "f2", page: 1, width: 300, height: heightFor(3), prevFrameId: "f1" },
      ],
      [
        {
          id: "p0",
          lineHeight: LINE_HEIGHT,
          runs: [
            { text: Array.from({ length: 20 }, () => "aaaa").join(" "), fontSizePt: FONT_SIZE },
          ],
        },
        {
          id: "p1",
          lineHeight: LINE_HEIGHT,
          runs: [{ text: "Hello {{Missing}}", fontSizePt: FONT_SIZE }],
        },
      ],
    );

    const frames = byId(doc);
    const f1 = frames.get("f1") as FrameLayout;
    const f2 = frames.get("f2") as FrameLayout;

    expect(lineText(f1)).toHaveLength(2);
    expect(f1.endCursor).toEqual({ paragraphIndex: 1, charOffset: 0 });
    expect(lineText(f2)).toEqual(["Hello {{Missing}}"]);

    const result = layoutDocument(doc, registry);
    expect(result.warnings).toHaveLength(1);
    const [warning] = result.warnings;
    expect(warning?.code).toBe("unknown-merge-field");
    if (warning?.code !== "unknown-merge-field") throw new Error("expected a merge-field warning");
    expect(warning.field).toBe("Missing");
    expect(warning.frameId).toBe("f2");
  });

  it("keeps justified hard-break lines ragged and emits a trailing empty line for trailing newline", () => {
    const doc = makeDoc(
      [
        { id: "f1", page: 0, width: 300, height: heightFor(4), nextFrameId: "f2" },
        { id: "f2", page: 0, width: 300, height: heightFor(2), prevFrameId: "f1" },
      ],
      [
        {
          id: "p0",
          align: "justify",
          lineHeight: LINE_HEIGHT,
          runs: [{ text: "one two\nthree\n", fontSizePt: FONT_SIZE }],
        },
      ],
    );

    const frames = byId(doc);
    const f1 = frames.get("f1") as FrameLayout;

    expect(lineText(f1)).toEqual(["one two", "three", ""]);
    expect(f1.lines[2]?.runs).toEqual([]);
    // Line 0 ended with `\n`, so justify must leave it ragged rather than stretching to x = 350.
    const firstLineRuns = f1.lines[0]?.runs ?? [];
    const lastRun = firstLineRuns[firstLineRuns.length - 1];
    expect((lastRun?.x ?? 0) + (lastRun?.widthPt ?? 0)).toBeLessThan(50 + 300 - 50);
  });

  // -------------------------------------------------------------------------------------------
  // Automatic "Continued on/from page N" notices (#261)
  // -------------------------------------------------------------------------------------------

  /** The three one-line paragraphs a cross-page two-frame chain needs. */
  const noticeDoc = (flags: { on?: boolean; from?: boolean }, heightLines = 4): Document =>
    makeDoc(
      [
        {
          id: "f1",
          page: 0,
          width: 300,
          height: heightFor(heightLines),
          nextFrameId: "f2",
          showContinuedOn: flags.on ?? false,
        },
        {
          id: "f2",
          page: 1,
          width: 300,
          height: heightFor(heightLines),
          prevFrameId: "f1",
          showContinuedFrom: flags.from ?? false,
        },
      ],
      Array.from({ length: 6 }, (_unused, index) => oneLineParagraph(index)),
    );

  it("emits Continued on/from page N on cross-page linked frames, italic and at the frame edge", () => {
    const frames = byId(noticeDoc({ on: true, from: true }));
    const f1 = frames.get("f1") as FrameLayout;
    const f2 = frames.get("f2") as FrameLayout;

    // The notice owns a line box, so a four-line frame shows three body lines + the notice.
    expect(lineText(f1)).toEqual(["p0", "p1", "p2", "Continued on page 2"]);
    expect(lineText(f2)).toEqual(["Continued from page 1", "p3", "p4", "p5"]);
    expect(f1.endCursor).toEqual({ paragraphIndex: 3, charOffset: 0 });
    expect(f2.endCursor).toBeNull();
    expect(f2.hasOverflow).toBe(false);

    const bottom = f1.lines[3]!;
    const top = f2.lines[0]!;
    // Bottom notice: last line box of the content box. Top notice: first one. Each baseline is
    // the box top plus the face's ascent, exactly as body lines place theirs.
    expect(bottom.baselineY).toBeCloseTo(50 + heightFor(4) - pitch + ascent, 5);
    expect(top.baselineY).toBeCloseTo(50 + ascent, 5);
    expect(bottom.x).toBe(50);
    expect(top.x).toBe(50);

    // Italic comes from the *resolved face* both renderers paint, not from a CSS slant.
    for (const notice of [bottom, top]) {
      const run = notice.runs[0]!;
      expect(run.resolvedFace.style).toBe("italic");
      expect(run.style.italic).toBe(true);
      expect(run.fontSizePt).toBe(FONT_SIZE);
    }
  });

  it("moves the notice page numbers when pages are reordered, without rewriting the frames", () => {
    const doc = noticeDoc({ on: true, from: true });
    // Swap the page array: f1 (which announces "on") lands on page 2 and f2 on page 1.
    const reordered: Document = { ...doc, pages: [doc.pages[1]!, doc.pages[0]!] };

    const frames = byId(reordered);
    const f1 = frames.get("f1") as FrameLayout;
    const f2 = frames.get("f2") as FrameLayout;

    expect(f1.pageIndex).toBe(1);
    expect(f2.pageIndex).toBe(0);
    expect(lineText(f1)).toEqual(["p0", "p1", "p2", "Continued on page 1"]);
    expect(lineText(f2)).toEqual(["Continued from page 2", "p3", "p4", "p5"]);
  });

  it("prints no notice when the flags are off or the chain never leaves its page", () => {
    // Flags off: exactly the pre-#261 body lines.
    const off = byId(noticeDoc({}));
    expect(lineText(off.get("f1") as FrameLayout)).toEqual(["p0", "p1", "p2", "p3"]);
    expect(lineText(off.get("f2") as FrameLayout)).toEqual(["p4", "p5"]);

    // Flags on, same page: a same-page continuation is not a page announcement.
    const samePage = makeDoc(
      [
        {
          id: "f1",
          page: 0,
          width: 300,
          height: heightFor(2),
          nextFrameId: "f2",
          showContinuedOn: true,
        },
        {
          id: "f2",
          page: 0,
          width: 300,
          height: heightFor(2),
          prevFrameId: "f1",
          showContinuedFrom: true,
        },
      ],
      Array.from({ length: 4 }, (_unused, index) => oneLineParagraph(index)),
    );
    const sameFrames = byId(samePage);
    expect(lineText(sameFrames.get("f1") as FrameLayout)).toEqual(["p0", "p1"]);
    expect(lineText(sameFrames.get("f2") as FrameLayout)).toEqual(["p2", "p3"]);
  });

  it("gives the reserved band back when the story ends in the frame", () => {
    // Two paragraphs fit a four-line frame, so nothing continues: no "Continued on" line, and the
    // frame keeps its full height instead of losing a line to a notice that would be a lie.
    const frames = byId(
      makeDoc(
        [
          {
            id: "f1",
            page: 0,
            width: 300,
            height: heightFor(4),
            nextFrameId: "f2",
            showContinuedOn: true,
          },
          { id: "f2", page: 1, width: 300, height: heightFor(4), prevFrameId: "f1" },
        ],
        [oneLineParagraph(0), oneLineParagraph(1)],
      ),
    );
    expect(lineText(frames.get("f1") as FrameLayout)).toEqual(["p0", "p1"]);
    expect((frames.get("f1") as FrameLayout).endCursor).toBeNull();
    expect(lineText(frames.get("f2") as FrameLayout)).toEqual([]);
  });

  it("labels every frame of a three-page chain from its own neighbours", () => {
    // f1 (page 1) -> f2 (page 2) -> f3 (page 3), eight one-line paragraphs and four-line frames:
    // three body lines on the outer frames, two in the middle one (it reserves a band at each
    // edge). Each frame names the page it actually hands off to and takes text from.
    const frames = byId(
      makeDoc(
        [
          {
            id: "f1",
            page: 0,
            width: 300,
            height: heightFor(4),
            nextFrameId: "f2",
            showContinuedOn: true,
          },
          {
            id: "f2",
            page: 1,
            width: 300,
            height: heightFor(4),
            prevFrameId: "f1",
            nextFrameId: "f3",
            showContinuedOn: true,
            showContinuedFrom: true,
          },
          {
            id: "f3",
            page: 2,
            width: 300,
            height: heightFor(4),
            prevFrameId: "f2",
            showContinuedFrom: true,
          },
        ],
        Array.from({ length: 8 }, (_unused, index) => oneLineParagraph(index)),
        3,
      ),
    );

    const f1 = frames.get("f1") as FrameLayout;
    const f2 = frames.get("f2") as FrameLayout;
    const f3 = frames.get("f3") as FrameLayout;

    expect(lineText(f1)).toEqual(["p0", "p1", "p2", "Continued on page 2"]);
    expect(lineText(f2)).toEqual(["Continued from page 1", "p3", "p4", "Continued on page 3"]);
    expect(lineText(f3)).toEqual(["Continued from page 2", "p5", "p6", "p7"]);

    // The chain is consumed exactly once: the middle frame is not the tail and must not claim
    // overflow, and the tail is the only frame whose cursor is null.
    expect(f1.hasOverflow).toBe(false);
    expect(f2.hasOverflow).toBe(false);
    expect(f3.hasOverflow).toBe(false);
    expect(f1.endCursor).toEqual({ paragraphIndex: 3, charOffset: 0 });
    expect(f2.endCursor).toEqual({ paragraphIndex: 5, charOffset: 0 });
    expect(f3.endCursor).toBeNull();

    // No frame announces both a "from" it does not have and an "on" it does not have.
    expect(lineText(f1).some((line) => line.startsWith("Continued from"))).toBe(false);
    expect(lineText(f3).some((line) => line.startsWith("Continued on"))).toBe(false);
  });

  it("prints no notice on a single frame or on unlinked frames with both flags on", () => {
    // One frame, both flags: a frame with no chain neighbours has nothing to hand off to or take
    // text from, so neither notice exists no matter what the frame asks for.
    const single = byId(
      makeDoc(
        [
          {
            id: "solo",
            page: 0,
            width: 300,
            height: heightFor(4),
            showContinuedOn: true,
            showContinuedFrom: true,
          },
        ],
        Array.from({ length: 3 }, (_unused, index) => oneLineParagraph(index)),
      ),
    );
    const solo = single.get("solo") as FrameLayout;
    expect(lineText(solo)).toEqual(["p0", "p1", "p2"]);
    expect(solo.endCursor).toBeNull();

    // Two frames that merely share a page but are not linked: nothing continues between them, so
    // each lays out its whole story and appends nothing.
    const unlinked = byId(
      makeDoc(
        [
          { id: "a", page: 0, width: 300, height: heightFor(4), showContinuedOn: true },
          { id: "b", page: 1, width: 300, height: heightFor(4), showContinuedFrom: true },
        ],
        [oneLineParagraph(0)],
      ),
    );
    expect(lineText(unlinked.get("a") as FrameLayout)).toEqual(["p0"]);
    expect(lineText(unlinked.get("b") as FrameLayout)).toEqual(["p0"]);
  });
});
