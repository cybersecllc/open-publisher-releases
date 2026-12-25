import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import { layoutDocument, measureRun, verticalMetrics, type FrameLayout } from "../src/index.js";

import { INTER_REGULAR, loadTestRegistry } from "./helpers.js";

/** A page with one text frame at a known position and a single-column body. */
function oneFrameDoc(
  frame: Record<string, unknown>,
  paragraphs: { id: string; text: string; extra?: Record<string, unknown> }[],
): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc",
    title: "Layout test",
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
        paragraphs: paragraphs.map((paragraph) => ({
          id: paragraph.id,
          runs: [{ text: paragraph.text, fontSizePt: 10 }],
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
            x: 100,
            y: 50,
            width: 300,
            height: 800,
            storyId: "s",
            ...frame,
          },
        ],
      },
    ],
    assets: {},
  });
}

describe("layoutDocument", () => {
  let registry: FontRegistry;
  let ascent10 = 0;
  let descent10 = 0;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    const vertical = verticalMetrics(registry.getFont(INTER_REGULAR), 10);
    ascent10 = vertical.ascentPt;
    descent10 = vertical.descentPt;
  });

  const only = (frames: readonly FrameLayout[]): FrameLayout => {
    expect(frames).toHaveLength(1);
    return frames[0] as FrameLayout;
  };

  it("places the first baseline one ascent below the padded top edge", () => {
    const doc = oneFrameDoc({ paddingPt: { top: 10, right: 10, bottom: 10, left: 10 } }, [
      { id: "p1", text: "One" },
    ]);
    const frame = only(layoutDocument(doc, registry).frames);

    expect(frame.lines).toHaveLength(1);
    expect(frame.lines[0]?.baselineY).toBeCloseTo(50 + 10 + ascent10, 6);
    expect(frame.lines[0]?.x).toBe(110);
    expect(frame.hasOverflow).toBe(false);
  });

  it("uses lineHeight × fontSizePt as the line pitch", () => {
    const doc = oneFrameDoc({}, [
      {
        id: "p1",
        text: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu",
        extra: { lineHeight: 2 },
      },
    ]);
    const frame = only(layoutDocument(doc, registry).frames);
    const pitch = Math.max(2 * 10, ascent10 - descent10);

    expect(frame.lines.length).toBeGreaterThan(1);
    const baselines = frame.lines.map((line) => line.baselineY);
    for (let index = 1; index < baselines.length; index += 1) {
      expect((baselines[index] as number) - (baselines[index - 1] as number)).toBeCloseTo(pitch, 4);
    }
  });

  it("collapses paragraph spacing to max(spaceAfter, spaceBefore) and skips it at the top", () => {
    const doc = oneFrameDoc({}, [
      { id: "p1", text: "One", extra: { lineHeight: 2, spaceAfterPt: 6 } },
      { id: "p2", text: "Two", extra: { lineHeight: 2, spaceBeforePt: 3 } },
      { id: "p3", text: "Three", extra: { lineHeight: 2, spaceBeforePt: 20 } },
    ]);
    const frame = only(layoutDocument(doc, registry).frames);
    const pitch = Math.max(2 * 10, ascent10 - descent10);
    const baselines = frame.lines.map((line) => line.baselineY);
    const first = baselines[0] ?? Number.NaN;
    const second = baselines[1] ?? Number.NaN;
    const third = baselines[2] ?? Number.NaN;

    // No spaceBefore at the top of the frame.
    expect(first).toBeCloseTo(50 + ascent10, 6);
    // max(6, 3) = 6 between paragraphs one and two.
    expect(second - first).toBeCloseTo(pitch + 6, 4);
    // max(6, 20) = 20 between paragraphs two and three.
    expect(third - second).toBeCloseTo(pitch + 20, 4);
  });

  it("keeps the line box at least as tall as ascent − descent", () => {
    const doc = oneFrameDoc({}, [
      {
        id: "p1",
        text: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima",
        extra: { lineHeight: 0.5 },
      },
    ]);
    const frame = only(layoutDocument(doc, registry).frames);
    const baselines = frame.lines.map((line) => line.baselineY);

    expect(baselines.length).toBeGreaterThan(1);
    const expectedPitch = Math.max(0.5 * 10, ascent10 - descent10);
    expect((baselines[1] as number) - (baselines[0] as number)).toBeCloseTo(expectedPitch, 4);
    // The line box never shrinks below the glyph box, so descenders stay inside the frame.
    expect(expectedPitch).toBeCloseTo(ascent10 - descent10, 6);
  });

  it("justifies full lines to the frame's right edge and leaves the last line ragged", () => {
    const text =
      "Council approves the new riverside park after a two-year campaign and work begins in spring.";
    const justified = only(
      layoutDocument(oneFrameDoc({}, [{ id: "p1", text, extra: { align: "justify" } }]), registry)
        .frames,
    );
    const ragged = only(
      layoutDocument(oneFrameDoc({}, [{ id: "p1", text, extra: { align: "left" } }]), registry)
        .frames,
    );

    const rightEdge = 100 + 300;
    for (const line of justified.lines.slice(0, -1)) {
      const last = line.runs[line.runs.length - 1];
      expect((last?.x ?? 0) + (last?.widthPt ?? 0)).toBeCloseTo(rightEdge, 3);
    }
    const justifiedLast = justified.lines[justified.lines.length - 1];
    const raggedLast = ragged.lines[ragged.lines.length - 1];
    expect(justifiedLast?.widthPt).toBeCloseTo(raggedLast?.widthPt ?? -1, 6);

    // Left-aligned lines all start at the content edge and stay inside it.
    for (const line of ragged.lines) {
      expect(line.x).toBe(100);
      const last = line.runs[line.runs.length - 1];
      expect((last?.x ?? 0) + (last?.widthPt ?? 0)).toBeLessThanOrEqual(rightEdge + 1e-6);
    }
  });

  it("reports overflow instead of drawing outside a frame that is too short", () => {
    const paragraphs = Array.from({ length: 24 }, (_, index) => ({
      id: `p${index}`,
      text: `Paragraph ${index + 1}. Text keeps arriving and the frame is far too small to hold it.`,
    }));
    const frame = only(layoutDocument(oneFrameDoc({ height: 60 }, paragraphs), registry).frames);

    expect(frame.hasOverflow).toBe(true);
    expect(frame.lines.length).toBeGreaterThan(0);
    const bottom = 50 + 60;
    for (const line of frame.lines) {
      const pitch = Math.max(1.2 * 10, ascent10 - descent10);
      expect(line.baselineY + Math.abs(descent10)).toBeLessThanOrEqual(bottom + 1e-6);
      expect(line.baselineY).toBeLessThanOrEqual(bottom - (pitch - ascent10) + 1e-6);
    }
  });

  it("consumes a hard newline in the overflow cursor so continuation resumes after it", () => {
    // One line of room: "first" places, "second" overflows. The `\n` itself belongs to no segment,
    // so the cursor must move one past it — a cursor left *on* the break would make the next frame
    // re-emit the line it should have started after.
    const pitch = Math.max(1.5 * 10, ascent10 - descent10);
    const frame = only(
      layoutDocument(
        oneFrameDoc({ height: pitch + 0.01 }, [
          { id: "p1", text: "first\nsecond", extra: { lineHeight: 1.5 } },
        ]),
        registry,
      ).frames,
    );

    expect(frame.hasOverflow).toBe(true);
    expect(frame.lines.map((line) => line.runs.map((run) => run.text).join(" "))).toEqual([
      "first",
    ]);
    expect(frame.endCursor).toEqual({ paragraphIndex: 0, charOffset: 6 });
  });

  it("produces no lines for a story with no paragraphs", () => {
    const doc = parseDocument({
      schemaVersion: 1,
      id: "doc",
      title: "Empty",
      displayUnit: "pt",
      pageSetup: {
        widthPt: 612,
        heightPt: 792,
        facingPages: false,
        margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
        bleedPt: 0,
        columns: { count: 1, gutterPt: 12 },
      },
      styles: { paragraph: {}, character: {} },
      stories: { empty: { id: "empty", paragraphs: [] } },
      masterPages: {},
      pages: [
        {
          id: "pg",
          objects: [
            { id: "tf", type: "text", x: 0, y: 0, width: 200, height: 200, storyId: "empty" },
          ],
        },
      ],
      assets: {},
    });

    const frame = only(layoutDocument(doc, registry).frames);
    expect(frame.lines).toEqual([]);
    expect(frame.hasOverflow).toBe(false);
  });

  it("keeps a line with multiple runs in visual order and reports the resolved faces", () => {
    const doc = parseDocument({
      schemaVersion: 1,
      id: "doc",
      title: "Runs",
      displayUnit: "pt",
      pageSetup: {
        widthPt: 612,
        heightPt: 792,
        facingPages: false,
        margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
        bleedPt: 0,
        columns: { count: 1, gutterPt: 12 },
      },
      styles: {
        paragraph: {},
        character: {
          bold: { id: "bold", name: "Bold", fontWeight: 700 },
        },
      },
      stories: {
        s: {
          id: "s",
          paragraphs: [
            {
              id: "p1",
              runs: [{ text: "plain " }, { text: "bold", styleId: "bold" }, { text: " plain" }],
            },
          ],
        },
      },
      masterPages: {},
      pages: [
        {
          id: "pg",
          objects: [{ id: "tf", type: "text", x: 0, y: 0, width: 400, height: 100, storyId: "s" }],
        },
      ],
      assets: {},
    });

    const frame = only(layoutDocument(doc, registry).frames);
    expect(frame.lines).toHaveLength(1);
    const runs = frame.lines[0]?.runs ?? [];
    expect(runs.map((run) => run.text)).toEqual(["plain", "bold", "plain"]);
    expect(runs.map((run) => run.resolvedFace.weight)).toEqual([400, 700, 400]);
    expect(runs[0]?.x).toBe(0);
    // The trailing space of the first run is a gap, not part of its segment text.
    const gapWidth = measureRun(registry.getFont(INTER_REGULAR), "plain ", 12).advancePt;
    expect(runs[1]?.x).toBeCloseTo(gapWidth, 3);
  });

  it("emits one run per word with 6-decimal widths and no spaces in run text", () => {
    // BLOCKER 4 regression: the non-justified path used to merge adjacent words of one run into a
    // single `LayoutRun.text` with spaces and an unrounded accumulated width.
    const doc = oneFrameDoc({ width: 300, height: 200 }, [
      { id: "p1", text: "alpha bravo charlie delta" },
    ]);
    const frame = only(layoutDocument(doc, registry).frames);
    const line = frame.lines[0];
    expect(line?.runs.map((run) => run.text)).toEqual(["alpha", "bravo", "charlie", "delta"]);

    const font = registry.getFont(INTER_REGULAR);
    for (const run of line?.runs ?? []) {
      expect(run.text).not.toMatch(/\s/u);
      // Rounded, not merely close: an unrounded accumulated width is a different number.
      expect(run.widthPt).toBe(Math.round(run.widthPt * 1e6) / 1e6);
      expect(run.widthPt).toBeCloseTo(
        measureRun(font, run.text, 10, { kern: false, liga: false }).advancePt,
        6,
      );
    }

    const spacePt = measureRun(font, " ", 10, { kern: false, liga: false }).advancePt;
    const runs = line?.runs ?? [];
    for (let index = 1; index < runs.length; index += 1) {
      const previous = runs[index - 1] as (typeof runs)[number];
      const current = runs[index] as (typeof runs)[number];
      expect(current.x).toBeCloseTo(previous.x + previous.widthPt + spacePt, 4);
    }
  });

  it("is pure: laying out twice leaves the document untouched", () => {
    const doc = oneFrameDoc({}, [{ id: "p1", text: "One two three" }]);
    const snapshot = JSON.stringify(doc);
    layoutDocument(doc, registry);
    layoutDocument(doc, registry);
    expect(JSON.stringify(doc)).toBe(snapshot);
  });

  it("shifts line 0 x and constrains right edge for positive and negative firstLineIndentPt across alignments", () => {
    const text =
      "Council approves the new riverside park after a two-year campaign and work begins in spring for residents.";
    const frameX = 100;
    const frameWidth = 180;
    const rightEdge = frameX + frameWidth;
    const indent = 24;

    const lineRight = (line: FrameLayout["lines"][number]) => {
      const last = line.runs[line.runs.length - 1];
      return (last?.x ?? 0) + (last?.widthPt ?? 0);
    };

    // Positive indent across all four alignments
    const left = only(
      layoutDocument(
        oneFrameDoc({ x: frameX, width: frameWidth }, [
          { id: "p1", text, extra: { align: "left", firstLineIndentPt: indent } },
        ]),
        registry,
      ).frames,
    );
    expect(left.lines.length).toBeGreaterThan(1);
    expect(left.lines[0]?.x).toBe(frameX + indent);
    expect(lineRight(left.lines[0]!)).toBeLessThanOrEqual(rightEdge + 1e-6);
    expect(left.lines[1]?.x).toBe(frameX);

    const justified = only(
      layoutDocument(
        oneFrameDoc({ x: frameX, width: frameWidth }, [
          { id: "p1", text, extra: { align: "justify", firstLineIndentPt: indent } },
        ]),
        registry,
      ).frames,
    );
    expect(justified.lines[0]?.x).toBe(frameX + indent);
    expect(lineRight(justified.lines[0]!)).toBeCloseTo(rightEdge, 3);
    expect(justified.lines[1]?.x).toBe(frameX);

    const right = only(
      layoutDocument(
        oneFrameDoc({ x: frameX, width: frameWidth }, [
          { id: "p1", text, extra: { align: "right", firstLineIndentPt: indent } },
        ]),
        registry,
      ).frames,
    );
    expect(right.lines[0]?.x).toBeGreaterThanOrEqual(frameX + indent - 1e-6);
    expect(lineRight(right.lines[0]!)).toBeCloseTo(rightEdge, 3);

    const center = only(
      layoutDocument(
        oneFrameDoc({ x: frameX, width: frameWidth }, [
          { id: "p1", text, extra: { align: "center", firstLineIndentPt: indent } },
        ]),
        registry,
      ).frames,
    );
    expect(center.lines[0]?.x).toBeCloseTo(
      frameX + indent + (frameWidth - indent - (center.lines[0]?.widthPt ?? 0)) / 2,
      5,
    );
    expect(lineRight(center.lines[0]!)).toBeLessThanOrEqual(rightEdge + 1e-6);

    // Negative indent never spills outside [frameX, rightEdge]
    for (const align of ["left", "right", "center", "justify"] as const) {
      const neg = only(
        layoutDocument(
          oneFrameDoc({ x: frameX, width: frameWidth }, [
            { id: "p1", text, extra: { align, firstLineIndentPt: -30 } },
          ]),
          registry,
        ).frames,
      );
      expect(neg.lines[0]?.x, align).toBeGreaterThanOrEqual(frameX - 1e-6);
      expect(lineRight(neg.lines[0]!), align).toBeLessThanOrEqual(rightEdge + 1e-6);
    }
  });
});
