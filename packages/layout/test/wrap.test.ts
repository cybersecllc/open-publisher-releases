/**
 * Tests for text-wrap exclusion zones (#13).
 *
 * Geometry is asserted numerically rather than by snapshot: the expected widths are derived from
 * the face's own advance table, which is exactly what the layout path sums. That keeps the tests
 * honest (a wrong segment edge or a wrong word count changes the number) without hard-coding font
 * metrics that a bundled-face update would invalidate.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document, type PageObject } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import {
  exclusionRects,
  layoutDocument,
  lineSegments,
  verticalMetrics,
  type FrameLayout,
  type Rect,
} from "../src/index.js";

import { INTER_REGULAR, loadTestRegistry } from "./helpers.js";

const FONT_SIZE = 10;
const LINE_HEIGHT = 1.5; // 15 pt pitch: three 15 pt slices inside a 30 pt obstacle

/** The text frame every integration test wraps: 50,50 → 350,450, a 300 pt column. */
const FRAME = {
  id: "tf",
  type: "text",
  x: 50,
  y: 50,
  width: 300,
  height: 400,
  storyId: "s",
} as const;

function makeDoc(
  objects: readonly unknown[],
  paragraphs: readonly { text: string; extra?: Record<string, unknown> }[],
): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "wrap-doc",
    title: "Wrap test",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 600,
      heightPt: 800,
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
    pages: [{ id: "pg", objects }],
    assets: {},
  });
}

/** An image obstacle with a known wrap mode and no margin unless overridden. */
function imageObstacle(
  x: number,
  y: number,
  width: number,
  height: number,
  wrap: { mode: string; marginPt?: number } = { mode: "bounding-box" },
): Record<string, unknown> {
  return {
    id: "obs",
    type: "image",
    x,
    y,
    width,
    height,
    assetId: "a",
    wrap: { mode: wrap.mode, marginPt: wrap.marginPt ?? 0 },
    visible: true,
  };
}

/** A long, deterministic run of one-letter words: every line boundary is easy to predict. */
const LONG_TEXT = Array.from({ length: 400 }, () => "a").join(" ");

describe("text wrap exclusion zones", () => {
  let registry: FontRegistry;
  let wordAdvancePt = 0;
  let spaceWidthPt = 0;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    const font = registry.getFont(INTER_REGULAR);
    wordAdvancePt = (font.glyphForCodePoint(0x61).advanceWidth / font.unitsPerEm) * FONT_SIZE;
    spaceWidthPt = (font.glyphForCodePoint(0x20).advanceWidth / font.unitsPerEm) * FONT_SIZE;
  });

  /** Largest `n` with `n·word + (n−1)·space` inside `width` — the filler's own rule. */
  const wordsThatFit = (width: number): number => {
    let count = 0;
    while ((count + 1) * wordAdvancePt + count * spaceWidthPt <= width + 1e-9) {
      count += 1;
    }
    return count;
  };

  const widthOfWords = (count: number): number =>
    count * wordAdvancePt + Math.max(0, count - 1) * spaceWidthPt;

  const only = (frames: readonly FrameLayout[]): FrameLayout => {
    expect(frames).toHaveLength(1);
    return frames[0] as FrameLayout;
  };

  describe("lineSegments", () => {
    const content: Rect = { x: 50, y: 0, width: 300, height: 100 };

    it("a baseline straddling an obstacle yields two segments with exact edges", () => {
      const segments = lineSegments(
        15,
        25,
        content,
        [{ x: 150, y: 10, width: 50, height: 20 }],
        "bounding-box",
      );

      expect(segments).toEqual([
        { xStart: 50, xEnd: 150 },
        { xStart: 200, xEnd: 350 },
      ]);
    });

    it("a slice that only touches an obstacle's top edge is not affected", () => {
      const segments = lineSegments(
        0,
        10,
        content,
        [{ x: 150, y: 10, width: 50, height: 20 }],
        "bounding-box",
      );

      expect(segments).toEqual([{ xStart: 50, xEnd: 350 }]);
    });

    it("top-and-bottom returns no segment while the slice overlaps the obstacle", () => {
      const rects: Rect[] = [{ x: 100, y: 10, width: 200, height: 20 }];

      expect(lineSegments(5, 15, content, rects, "top-and-bottom")).toEqual([]);
      expect(lineSegments(0, 10, content, rects, "top-and-bottom")).toEqual([
        { xStart: 50, xEnd: 350 },
      ]);
    });
  });

  describe("exclusionRects", () => {
    it("expands the object's bounds by wrap.marginPt", () => {
      const doc = makeDoc(
        [FRAME, imageObstacle(100, 100, 40, 20, { mode: "bounding-box", marginPt: 6 })],
        [],
      );
      const rects = exclusionRects(doc.pages[0]?.objects ?? [], doc.pageSetup);

      expect(rects).toEqual([{ x: 94, y: 94, width: 52, height: 32 }]);
    });

    it("excludes the rotated axis-aligned bounding box: 100×20 at 90° is 20×100", () => {
      const rotated: Record<string, unknown> = {
        ...imageObstacle(100, 100, 100, 20, { mode: "bounding-box", marginPt: 5 }),
        rotationDeg: 90,
      };
      const doc = makeDoc([FRAME, rotated], []);
      const rects = exclusionRects(doc.pages[0]?.objects ?? [], doc.pageSetup);

      expect(rects).toHaveLength(1);
      const rect = rects[0] as Rect;
      // Centre stays (150, 110); 20 × 100 grows to 30 × 110 with a 5 pt margin.
      expect(rect.x).toBeCloseTo(135, 6);
      expect(rect.y).toBeCloseTo(55, 6);
      expect(rect.width).toBeCloseTo(30, 6);
      expect(rect.height).toBeCloseTo(110, 6);
    });

    it("ignores invisible objects and objects with wrap.mode 'none'", () => {
      const hidden: Record<string, unknown> = {
        ...imageObstacle(100, 100, 40, 20, { mode: "bounding-box" }),
        visible: false,
      };
      const transparent = imageObstacle(200, 200, 40, 20, { mode: "none" });
      const doc = makeDoc([FRAME, hidden, transparent], []);

      expect(exclusionRects(doc.pages[0]?.objects ?? [], doc.pageSetup)).toEqual([]);
    });
  });

  describe("layoutDocument integration", () => {
    it("wraps around a centred obstacle at two exact segment edges", () => {
      const doc = makeDoc([FRAME, imageObstacle(150, 104, 100, 30)], [{ text: LONG_TEXT }]);
      const frame = only(layoutDocument(doc, registry).frames);

      const fullLineWords = wordsThatFit(300);
      const leftWords = wordsThatFit(100);
      const rightWords = wordsThatFit(100);

      // Three full-width lines clear the obstacle's top edge (50, 65, 80).
      expect(frame.lines[0]?.x).toBe(50);
      expect(frame.lines[0]?.widthPt).toBeCloseTo(widthOfWords(fullLineWords), 6);

      // The fourth baseline (95..110) straddles it: one line in each side segment.
      const left = frame.lines[3];
      const right = frame.lines[4];
      expect(left?.x).toBe(50);
      expect(right?.x).toBe(250);
      expect(left?.widthPt).toBeCloseTo(widthOfWords(leftWords), 6);
      expect(right?.widthPt).toBeCloseTo(widthOfWords(rightWords), 6);
      expect(left?.baselineY).toBe(right?.baselineY);
    });

    it("advances each wrapped line by its own leading, as layoutFlow does, in a mixed-size paragraph", () => {
      // The paragraph's tallest span (20 pt) sets `plan.pitch` = 30 pt. Only the line carrying
      // that span is 30 pt tall; the 10 pt lines around it must stay on their own 15 pt leading.
      // The obstacle sits inside the frame so the wrap path is taken, but below every line, so
      // wrapping can change nothing about where the text sits.
      const mixedRuns = (): readonly { text: string; fontSizePt: number }[] => {
        const small = Array.from({ length: 90 }, () => "a").join(" ");
        return [
          { text: `${small} `, fontSizePt: FONT_SIZE },
          { text: "Big", fontSizePt: FONT_SIZE * 2 },
          { text: ` ${small}`, fontSizePt: FONT_SIZE },
        ];
      };
      const flowDoc = makeDoc([FRAME], [{ text: "" }]);
      const withMixedRuns = (document: Document): Document => {
        const paragraph = document.stories.s?.paragraphs[0];
        if (paragraph === undefined) throw new Error("fixture paragraph missing");
        (paragraph as { runs: readonly unknown[] }).runs = mixedRuns();
        return document;
      };
      const flow = only(layoutDocument(withMixedRuns(flowDoc), registry).frames);
      const wrapped = only(
        layoutDocument(
          withMixedRuns(makeDoc([FRAME, imageObstacle(150, 420, 100, 20)], [{ text: "" }])),
          registry,
        ).frames,
      );

      // Same text, same breaker, so the same lines: only the vertical rhythm was in question.
      expect(wrapped.lines).toHaveLength(flow.lines.length);
      expect(wrapped.lines.map((line) => line.baselineY)).toEqual(
        flow.lines.map((line) => line.baselineY),
      );
      // The lines before the tall word are one 10 pt leading apart, not the paragraph's 30 pt.
      const firstTwo = (wrapped.lines[1]?.baselineY ?? 0) - (wrapped.lines[0]?.baselineY ?? 0);
      expect(firstTwo).toBeCloseTo(FONT_SIZE * LINE_HEIGHT, 6);
      // …and the tall line is the only one that takes the 30 pt pitch.
      const tall = wrapped.lines.find((line) =>
        line.runs.some((run) => run.fontSizePt === FONT_SIZE * 2),
      );
      expect(tall).toBeDefined();
      expect((tall?.baselineY ?? 0) - (wrapped.lines[1]?.baselineY ?? 0)).toBeGreaterThan(
        FONT_SIZE * LINE_HEIGHT,
      );
    });

    it("wraps around a right-aligned obstacle using the narrowed segment", () => {
      const doc = makeDoc([FRAME, imageObstacle(250, 104, 100, 30)], [{ text: LONG_TEXT }]);
      const frame = only(layoutDocument(doc, registry).frames);

      const narrowedWords = wordsThatFit(200);
      const fullLineWords = wordsThatFit(300);

      expect(frame.lines[0]?.widthPt).toBeCloseTo(widthOfWords(fullLineWords), 6);

      // The first line that meets the obstacle only gets 50..250; there is no segment beside it.
      const narrowed = frame.lines[3];
      expect(narrowed?.x).toBe(50);
      expect(narrowed?.widthPt).toBeCloseTo(widthOfWords(narrowedWords), 6);
      expect(narrowed?.widthPt).toBeLessThan(widthOfWords(fullLineWords));
    });

    it("does not wrap around an object below the text in z-order", () => {
      const withoutObstacle = makeDoc([FRAME], [{ text: LONG_TEXT }]);
      const belowText = makeDoc([imageObstacle(150, 104, 100, 30), FRAME], [{ text: LONG_TEXT }]);

      const baseline = only(layoutDocument(withoutObstacle, registry).frames);
      const under = only(layoutDocument(belowText, registry).frames);

      expect(under.lines).toEqual(baseline.lines);
    });

    it("top-and-bottom leaves no baseline inside the expanded exclusion", () => {
      const doc = makeDoc(
        [FRAME, imageObstacle(100, 104, 200, 30, { mode: "top-and-bottom" })],
        [{ text: LONG_TEXT }],
      );
      const frame = only(layoutDocument(doc, registry).frames);

      const exclusionTop = 104;
      const exclusionBottom = 134;
      for (const line of frame.lines) {
        expect(
          line.baselineY <= exclusionTop + 1e-6 || line.baselineY >= exclusionBottom - 1e-6,
        ).toBe(true);
      }

      // Text exists both above and below the blocked band.
      expect(frame.lines.some((line) => line.baselineY < exclusionTop)).toBe(true);
      expect(frame.lines.some((line) => line.baselineY > exclusionBottom)).toBe(true);
    });

    it("treats a text frame with a declared wrap mode as an obstacle", () => {
      const doc = makeDoc([FRAME, imageObstacle(150, 104, 100, 30)], [{ text: LONG_TEXT }]);
      const pageObjects = doc.pages[0]?.objects ?? [];
      const textObstacle = pageObjects[1] as PageObject;
      expect(textObstacle.type).toBe("image");

      // A text frame with wrap.mode none is transparent (the baseline doc has no obstruction).
      const transparentText: Record<string, unknown> = {
        id: "tf2",
        type: "text",
        x: 150,
        y: 104,
        width: 100,
        height: 30,
        storyId: "s",
        wrap: { mode: "none", marginPt: 0 },
      };
      const mainFrame = (frames: readonly FrameLayout[]): FrameLayout =>
        frames.find((frame) => frame.frameId === "tf") as FrameLayout;

      const noWrap = makeDoc([FRAME, transparentText], [{ text: LONG_TEXT }]);
      expect(mainFrame(layoutDocument(noWrap, registry).frames).lines).toEqual(
        only(layoutDocument(makeDoc([FRAME], [{ text: LONG_TEXT }]), registry).frames).lines,
      );

      const wrappingText: Record<string, unknown> = {
        ...transparentText,
        wrap: { mode: "bounding-box", marginPt: 0 },
      };
      const wrapped = mainFrame(
        layoutDocument(makeDoc([FRAME, wrappingText], [{ text: LONG_TEXT }]), registry).frames,
      );
      expect(wrapped.lines[3]?.x).toBe(50);
      expect(wrapped.lines[4]?.x).toBe(250);
    });

    it("is pure: wrapping leaves the document untouched", () => {
      const doc = makeDoc([FRAME, imageObstacle(150, 104, 100, 30)], [{ text: LONG_TEXT }]);
      const snapshot = JSON.stringify(doc);

      layoutDocument(doc, registry);
      layoutDocument(doc, registry);

      expect(JSON.stringify(doc)).toBe(snapshot);
    });

    it("preserves lines after explicit newlines around a wrap obstacle, stays ragged on justify, and emits trailing empty line", () => {
      // Obstacle straddles the first baseline (50..65) leaving two segments: 50..150 and 250..350.
      const doc = makeDoc(
        [FRAME, imageObstacle(150, 50, 100, 30)],
        [{ text: "one two\nLine2\nLine3\n", extra: { align: "justify" } }],
      );
      const frame = only(layoutDocument(doc, registry).frames);
      const texts = frame.lines.map((line) => line.runs.map((run) => run.text).join(" "));

      expect(texts).toEqual(["one two", "Line2", "Line3", ""]);
      expect(frame.lines[3]?.runs).toEqual([]);
      // Hard break stops filling the remaining segment on baseline 0 and moves to the next baseline.
      expect(frame.lines[1]?.baselineY).toBeGreaterThan(frame.lines[0]?.baselineY ?? 0);
      expect(frame.lines[1]?.x).toBe(50);
      // Justified line ended by `\n` must stay ragged inside the 100 pt segment (50..150).
      const firstLineRuns = frame.lines[0]?.runs ?? [];
      const lastRun = firstLineRuns[firstLineRuns.length - 1];
      expect((lastRun?.x ?? 0) + (lastRun?.widthPt ?? 0)).toBeLessThan(150 - 10);
    });

    it("shifts line 0 x and stays inside segment bounds for positive and negative firstLineIndentPt on layoutWrapped", () => {
      // Right-aligned obstacle at x = 230..350 leaves segment 50..230 (180 pt wide) on the top baselines.
      const obstacle = imageObstacle(230, 50, 120, 60);
      const segLeft = 50;
      const segRight = 230;
      const segWidth = segRight - segLeft;
      const indent = 24;
      const text =
        "Council approves the new riverside park after a two-year campaign and work begins in spring for residents.";

      const lineRight = (line: FrameLayout["lines"][number]) => {
        const last = line.runs[line.runs.length - 1];
        return (last?.x ?? 0) + (last?.widthPt ?? 0);
      };

      // Positive indent — left
      const left = only(
        layoutDocument(
          makeDoc(
            [FRAME, obstacle],
            [{ text, extra: { align: "left", firstLineIndentPt: indent } }],
          ),
          registry,
        ).frames,
      );
      expect(left.lines[0]?.x).toBe(segLeft + indent);
      expect(lineRight(left.lines[0]!)).toBeLessThanOrEqual(segRight + 1e-6);
      expect(left.lines[1]?.x).toBe(segLeft);

      // Positive indent — justify
      const justified = only(
        layoutDocument(
          makeDoc(
            [FRAME, obstacle],
            [{ text, extra: { align: "justify", firstLineIndentPt: indent } }],
          ),
          registry,
        ).frames,
      );
      expect(justified.lines[0]?.x).toBe(segLeft + indent);
      expect(lineRight(justified.lines[0]!)).toBeCloseTo(segRight, 3);
      expect(justified.lines[1]?.x).toBe(segLeft);

      // Positive indent — right
      const right = only(
        layoutDocument(
          makeDoc(
            [FRAME, obstacle],
            [{ text, extra: { align: "right", firstLineIndentPt: indent } }],
          ),
          registry,
        ).frames,
      );
      expect(right.lines[0]?.x).toBeGreaterThanOrEqual(segLeft + indent - 1e-6);
      expect(lineRight(right.lines[0]!)).toBeCloseTo(segRight, 3);

      // Positive indent — center
      const center = only(
        layoutDocument(
          makeDoc(
            [FRAME, obstacle],
            [{ text, extra: { align: "center", firstLineIndentPt: indent } }],
          ),
          registry,
        ).frames,
      );
      expect(center.lines[0]?.x).toBeCloseTo(
        segLeft + indent + (segWidth - indent - (center.lines[0]?.widthPt ?? 0)) / 2,
        5,
      );
      expect(lineRight(center.lines[0]!)).toBeLessThanOrEqual(segRight + 1e-6);

      // Negative hanging indent: must never overflow onto the obstacle at x = 230 or left of x = 50
      for (const align of ["left", "right", "center", "justify"] as const) {
        const neg = only(
          layoutDocument(
            makeDoc([FRAME, obstacle], [{ text, extra: { align, firstLineIndentPt: -30 } }]),
            registry,
          ).frames,
        );
        expect(neg.lines[0]?.x, align).toBeGreaterThanOrEqual(segLeft - 1e-6);
        expect(lineRight(neg.lines[0]!), align).toBeLessThanOrEqual(segRight + 1e-6);
      }
    });

    it("never shifts wrapped lines onto top-and-bottom or bounding-box obstacles under middle/bottom verticalAlign", () => {
      const vertical = verticalMetrics(registry.getFont(INTER_REGULAR), FONT_SIZE);
      const ascent = vertical.ascentPt;
      const pitch = Math.max(LINE_HEIGHT * FONT_SIZE, vertical.ascentPt - vertical.descentPt);

      const obsTop = 120;
      const obsBottom = 200;
      const obsLeft = 150;
      const obsRight = 250;

      // Short frame (y = 50..215) so bottom-aligning 2 lines would land directly inside y = 120..200.
      const shortFrame = (verticalAlign: "middle" | "bottom") => ({
        ...FRAME,
        height: 165,
        verticalAlign,
      });

      const overlapsY = (lineTop: number) =>
        lineTop + pitch > obsTop + 1e-6 && lineTop < obsBottom - 1e-6;

      for (const verticalAlign of ["middle", "bottom"] as const) {
        // top-and-bottom obstacle at y = 120..200
        const tbDoc = makeDoc(
          [
            shortFrame(verticalAlign),
            imageObstacle(100, obsTop, 200, obsBottom - obsTop, { mode: "top-and-bottom" }),
          ],
          [{ text: "Line above obstacle one" }, { text: "Line above obstacle two" }],
        );
        const tbFrame = only(layoutDocument(tbDoc, registry).frames);
        expect(tbFrame.lines).toHaveLength(2);
        for (const line of tbFrame.lines) {
          expect(overlapsY(line.baselineY - ascent), `top-and-bottom ${verticalAlign}`).toBe(false);
        }

        // bounding-box obstacle at x = 150..250, y = 120..200 with full-width lines above it
        const bbDoc = makeDoc(
          [
            shortFrame(verticalAlign),
            imageObstacle(obsLeft, obsTop, obsRight - obsLeft, obsBottom - obsTop, {
              mode: "bounding-box",
            }),
          ],
          [{ text: Array.from({ length: 40 }, () => "word").join(" ") }],
        );
        const bbFrame = only(layoutDocument(bbDoc, registry).frames);
        expect(bbFrame.lines.length).toBeGreaterThan(0);
        for (const line of bbFrame.lines) {
          const lineTop = line.baselineY - ascent;
          if (!overlapsY(lineTop)) continue;
          const lastRun = line.runs[line.runs.length - 1];
          const lineRight = (lastRun?.x ?? line.x) + (lastRun?.widthPt ?? 0);
          const overlapsX = lineRight > obsLeft + 1e-6 && line.x < obsRight - 1e-6;
          expect(overlapsX, `bounding-box ${verticalAlign}`).toBe(false);
        }
      }
    });

    // #55: `layoutWrapped` used to re-implement line breaking. It now splits a word through the
    // same `splitWordCells` the flow breaker uses, so both paths break at the same opportunity.

    it("breaks a long URL after `/` on the wrap path exactly as layoutFlow does", () => {
      const text = "https://example.com/really/long/path/segment/that/keeps/going";
      // Obstacle at x = 200..350 leaves the 150 pt segment 50..200 on the top baselines.
      const wrapped = only(
        layoutDocument(makeDoc([FRAME, imageObstacle(200, 50, 150, 60)], [{ text }]), registry)
          .frames,
      );
      // The same 150 pt of horizontal budget, with no obstacle at all: the flow breaker's answer.
      const flow = only(
        layoutDocument(makeDoc([{ ...FRAME, width: 150 }], [{ text }]), registry).frames,
      );

      const firstText = (frame: FrameLayout): string =>
        (frame.lines[0]?.runs ?? []).map((run) => run.text).join("");

      expect(firstText(wrapped)).toBe(firstText(flow));
      // A break opportunity, not an arbitrary code-point slice: the line ends after a `/`.
      expect(firstText(wrapped).endsWith("/")).toBe(true);
      const last = wrapped.lines[0]?.runs[wrapped.lines[0].runs.length - 1];
      expect((last?.x ?? 0) + (last?.widthPt ?? 0)).toBeLessThanOrEqual(200 + 1e-6);
    });

    it("treats a soft hyphen as a break opportunity and never draws it on the wrap path", () => {
      const soft = "\u00AD";
      const text = `extraordinarily${soft}long${soft}compoundword`;
      const wrapped = only(
        layoutDocument(makeDoc([FRAME, imageObstacle(200, 50, 150, 60)], [{ text }]), registry)
          .frames,
      );
      const flow = only(
        layoutDocument(makeDoc([{ ...FRAME, width: 150 }], [{ text }]), registry).frames,
      );

      const lineText = (frame: FrameLayout): string[] =>
        frame.lines.map((line) => line.runs.map((run) => run.text).join(""));

      // The opportunity never renders: no run, on any line, carries U+00AD.
      for (const piece of lineText(wrapped)) expect(piece).not.toContain(soft);
      // And the wrap path breaks where the flow path breaks.
      expect(lineText(wrapped)).toEqual(lineText(flow));

      // The break sits at a soft hyphen (not mid-word): the first line is the text before one.
      const stripped = (value: string): string => value.split(soft).join("");
      const opportunitiesAt = [...text]
        .map((ch, index) => ({ ch, index }))
        .filter((entry) => entry.ch === soft)
        .map((entry) => stripped([...text].slice(0, entry.index).join("")));
      expect(opportunitiesAt).toContain(lineText(wrapped)[0]);
    });

    it("refuses to place a glyph in a sliver narrower than one and reports overflow", () => {
      // 2 pt sliver at x = 50..52 for the whole frame height: narrower than any glyph at 10 pt.
      expect(wordAdvancePt).toBeGreaterThan(2);
      const frame = only(
        layoutDocument(
          makeDoc([FRAME, imageObstacle(52, 50, 298, 400)], [{ text: LONG_TEXT }]),
          registry,
        ).frames,
      );

      // Nothing is painted over the obstacle — overflow is reported instead.
      expect(frame.lines).toEqual([]);
      expect(frame.hasOverflow).toBe(true);
    });

    it("skips sliver baselines it cannot fill and resumes below the obstacle", () => {
      const vertical = verticalMetrics(registry.getFont(INTER_REGULAR), FONT_SIZE);
      const obstacleTop = 50;
      const obstacleBottom = 110; // four 15 pt baselines
      const frame = only(
        layoutDocument(
          makeDoc(
            [FRAME, imageObstacle(52, obstacleTop, 298, obstacleBottom - obstacleTop)],
            [{ text: LONG_TEXT }],
          ),
          registry,
        ).frames,
      );

      expect(frame.lines.length).toBeGreaterThan(0);
      // Not one glyph forced into the 2 pt sliver: the first line starts below the obstacle.
      for (const line of frame.lines) {
        expect(line.baselineY - vertical.ascentPt).toBeGreaterThanOrEqual(obstacleBottom - 1e-6);
        expect(line.x).toBe(50);
      }
      // The text is not lost: it resumes at the full content width once the obstacle ends, so the
      // first line holds many one-letter words rather than the single glyph a sliver allowed.
      expect(frame.lines[0]?.runs[0]?.text).toBe("a");
      expect(frame.lines[0]?.runs.length).toBeGreaterThan(10);
      const last = frame.lines[0]?.runs[frame.lines[0].runs.length - 1];
      expect((last?.x ?? 0) + (last?.widthPt ?? 0)).toBeLessThanOrEqual(350 + 1e-6);
    });

    // #55: the sliver guard above is only half the story. A *multi-segment* baseline — an obstacle
    // cutting the frame in the middle, leaving two segments side by side — must not force a glyph
    // into a narrow segment either. `layoutWrapped` used to fill the first segment before it knew
    // the segment was a sliver; the fix splits each segment through `splitWordCells` with
    // `allowOverflowGlyph: false`, so a segment too narrow for one glyph places nothing and the
    // text flows into the wide segment beside it.
    it("paints no ink into a mid-frame obstacle that leaves a narrow segment beside it", () => {
      // An obstacle at x = 52..150 for the top baselines cuts the 50..350 content box into a 2 pt
      // left sliver and a 200 pt right segment on every intersecting baseline.
      const frame = only(
        layoutDocument(
          makeDoc([FRAME, imageObstacle(52, 50, 98, 120)], [{ text: LONG_TEXT }]),
          registry,
        ).frames,
      );
      const vertical = verticalMetrics(registry.getFont(INTER_REGULAR), FONT_SIZE);
      const obstacle = { left: 52, right: 150, top: 50, bottom: 170 };

      expect(frame.lines.length).toBeGreaterThan(0);
      const intruders: string[] = [];
      for (const line of frame.lines) {
        const bandTop = line.baselineY - vertical.ascentPt;
        const bandBottom = line.baselineY + Math.abs(vertical.descentPt);
        const overlapsY = bandTop < obstacle.bottom - 1e-6 && bandBottom > obstacle.top + 1e-6;
        if (!overlapsY) continue;
        for (const run of line.runs) {
          const overlapsX =
            run.x < obstacle.right - 1e-6 && run.x + run.widthPt > obstacle.left + 1e-6;
          if (overlapsX)
            intruders.push(`${run.text}@${run.x.toFixed(2)}+${run.widthPt.toFixed(2)}`);
        }
      }
      // No glyph is forced into the 2 pt sliver and over its edge: the wide segment carries the
      // text instead. A one-glyph intrusion here is the "overflow risk on multi-segment baselines"
      // the issue names.
      expect(intruders).toEqual([]);
      // Non-vacuous: a baseline in the obstacle's band was laid out, and the wide right-hand
      // segment is where its ink went (dropping the text entirely would also leave no intruders).
      expect(
        frame.lines.some((line) => line.baselineY - vertical.ascentPt < obstacle.bottom - 1e-6),
      ).toBe(true);
      expect(
        frame.lines.some((line) => line.runs.some((run) => run.x >= obstacle.right - 1e-6)),
      ).toBe(true);
    });
  });
});

/**
 * The two placement paths must agree on vertical rhythm (#55).
 *
 * `layoutFlow` fills an obstacle-free (or unchained) frame; `layoutWrapped` fills one touched by an
 * exclusion or continued from a chained frame. The wrap path documents that a blank line — the
 * empty line a hard break produces — keeps the paragraph's tallest ascent and pitch, "so it never
 * shrinks to the fallback's metrics". The flow path measured such a line with the engine-default
 * 12 pt span, so the same 24 pt paragraph collapsed its blank line on a standalone frame and kept
 * it on a chained one. A hard break is document content, not a formatting hint: it must not
 * depend on whether an obstacle happens to sit in the frame.
 */
describe("flow / wrapped vertical parity", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  const PARAGRAPH_SIZE = 24;
  const PARAGRAPH_LINE_HEIGHT = 1.5;

  /** One story, laid out in either a standalone frame or a two-frame chain of the same box. */
  function hardBreakDoc(objects: readonly unknown[]): Document {
    return parseDocument({
      schemaVersion: 1,
      id: "parity-doc",
      title: "Parity test",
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
          paragraphs: [
            {
              id: "p0",
              lineHeight: PARAGRAPH_LINE_HEIGHT,
              runs: [{ text: "alpha\n\nbravo", fontSizePt: PARAGRAPH_SIZE }],
            },
          ],
        },
      },
      masterPages: {},
      pages: [{ id: "pg", objects }],
      assets: {},
    });
  }

  const box = { x: 100, y: 50, width: 400, height: 900 } as const;

  it("gives a blank hard-break line the paragraph's leading on both paths", () => {
    const flow = layoutDocument(
      hardBreakDoc([{ id: "tf", type: "text", ...box, storyId: "s" }]),
      registry,
    ).frames[0] as FrameLayout;

    // A 1 pt frame cannot place a line, so the chain hands the story to the second frame at
    // charOffset 0: the second frame lays out the same paragraph through `layoutWrapped`.
    const chained = layoutDocument(
      hardBreakDoc([
        { id: "first", type: "text", ...box, height: 1, storyId: "s", nextFrameId: "second" },
        { id: "second", type: "text", ...box, storyId: "s", prevFrameId: "first" },
      ]),
      registry,
    ).frames[1] as FrameLayout;

    expect(flow.lines).toHaveLength(3);
    expect(chained.lines).toHaveLength(3);
    expect(flow.lines[1]?.runs).toEqual([]);

    // The blank line advances by the paragraph's own pitch (24 × 1.5), not the 12 pt default.
    const pitch = PARAGRAPH_SIZE * PARAGRAPH_LINE_HEIGHT;
    expect(flow.lines[1]!.baselineY - flow.lines[0]!.baselineY).toBeCloseTo(pitch, 6);
    expect(chained.lines[1]!.baselineY - chained.lines[0]!.baselineY).toBeCloseTo(pitch, 6);

    // And the paths agree line for line. A failure here is a divergence between them, not a
    // tolerance: `layoutWrapped` is the reference for a blank line's metrics.
    expect(flow.lines.map((line) => line.baselineY)).toEqual(
      chained.lines.map((line) => line.baselineY),
    );
  });
});
