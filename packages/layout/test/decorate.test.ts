import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";
import type { Font } from "fontkit";

import {
  DECORATION_FALLBACK,
  decorationSegments,
  layoutDocument,
  type DecorationSegment,
  type LayoutLine,
} from "../src/index.js";

import { INTER_REGULAR, loadTestRegistry } from "./helpers.js";

/** One paragraph per entry; each paragraph is a list of runs. */
interface ParagraphSpec {
  readonly id: string;
  readonly runs: { text: string; underline?: boolean; strikethrough?: boolean }[];
  readonly align?: "left" | "center" | "right" | "justify";
}

/** A single-frame document at a known position; `frame` overrides the default 300×800 box. */
function docWithParagraphs(
  paragraphs: readonly ParagraphSpec[],
  frame: Record<string, unknown> = {},
): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc",
    title: "Decoration test",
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
          runs: paragraph.runs.map((run) => ({ fontSizePt: 10, ...run })),
          ...(paragraph.align === undefined ? {} : { align: paragraph.align }),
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

/** The first (only) line of the first (only) frame. */
function firstLine(doc: Document, registry: FontRegistry): LayoutLine {
  const result = layoutDocument(doc, registry);
  const line = result.frames[0]?.lines[0];
  if (line === undefined) throw new Error("expected one line");
  return line;
}

describe("decorations", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("draws exactly one underline at the face's post table position and thickness", () => {
    const font = registry.getFont(INTER_REGULAR);
    const line = firstLine(
      docWithParagraphs([{ id: "p1", runs: [{ text: "underlined", underline: true }] }]),
      registry,
    );

    expect(line.decorations).toHaveLength(1);
    const [segment] = line.decorations as [DecorationSegment];
    const expectedPosition = (font.underlinePosition / font.unitsPerEm) * 10;

    expect(segment.kind).toBe("underline");
    expect(segment.thicknessPt).toBeCloseTo((font.underlineThickness / font.unitsPerEm) * 10, 6);
    // `post.underlinePosition` is negative (below the baseline); page y grows downward.
    expect(segment.yPt).toBeCloseTo(line.baselineY - expectedPosition, 6);
    expect(segment.yPt).toBeGreaterThan(line.baselineY);
    expect(segment.xStartPt).toBe(line.runs[0]?.x);
    expect(segment.xEndPt).toBeCloseTo((line.runs[0]?.x ?? 0) + (line.runs[0]?.widthPt ?? 0), 6);
  });

  it("draws exactly one strikethrough above the baseline at the face's OS/2 metrics", () => {
    const font = registry.getFont(INTER_REGULAR);
    const os2 = font["OS/2"];
    const line = firstLine(
      docWithParagraphs([{ id: "p1", runs: [{ text: "struck", strikethrough: true }] }]),
      registry,
    );

    expect(line.decorations).toHaveLength(1);
    const [segment] = line.decorations as [DecorationSegment];

    expect(segment.kind).toBe("strikethrough");
    expect(segment.thicknessPt).toBeCloseTo((os2.yStrikeoutSize / font.unitsPerEm) * 10, 6);
    expect(segment.yPt).toBeCloseTo(
      line.baselineY - (os2.yStrikeoutPosition / font.unitsPerEm) * 10,
      6,
    );
    expect(segment.yPt).toBeLessThan(line.baselineY);
  });

  it("draws nothing for a plain run", () => {
    const line = firstLine(
      docWithParagraphs([{ id: "p1", runs: [{ text: "plain text" }] }]),
      registry,
    );

    expect(line.decorations).toEqual([]);
  });

  it("splits a run that spans a line break into one segment per line", () => {
    const text = Array.from({ length: 40 }, () => "word").join(" ");
    const result = layoutDocument(
      docWithParagraphs([{ id: "p1", runs: [{ text, underline: true }] }]),
      registry,
    );
    const lines = result.frames[0]?.lines ?? [];

    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      const underlines = line.decorations.filter((segment) => segment.kind === "underline");
      expect(underlines).toHaveLength(1);
      const [segment] = underlines as [DecorationSegment];
      // The rule stays inside the line's own run extent — it never spans the break.
      expect(segment.xStartPt).toBeGreaterThanOrEqual(line.x - 1e-6);
      const last = line.runs[line.runs.length - 1];
      expect(segment.xEndPt).toBeLessThanOrEqual((last?.x ?? 0) + (last?.widthPt ?? 0) + 1e-6);
    }
  });

  it("merges adjacent runs carrying the same decoration into one segment", () => {
    const line = firstLine(
      docWithParagraphs([
        {
          id: "p1",
          runs: [
            { text: "very ", underline: true },
            { text: "good", underline: true },
          ],
        },
      ]),
      registry,
    );

    const underlines = line.decorations.filter((segment) => segment.kind === "underline");
    expect(underlines).toHaveLength(1);
    const [segment] = underlines as [DecorationSegment];
    expect(segment.xStartPt).toBe(line.runs[0]?.x);
    expect(segment.xEndPt).toBeCloseTo((line.runs[1]?.x ?? 0) + (line.runs[1]?.widthPt ?? 0), 6);
  });

  it("does not merge across a run that lacks the decoration", () => {
    const line = firstLine(
      docWithParagraphs([
        {
          id: "p1",
          runs: [
            { text: "under", underline: true },
            { text: " no " },
            { text: "line", underline: true },
          ],
        },
      ]),
      registry,
    );

    const underlines = line.decorations.filter((segment) => segment.kind === "underline");
    expect(underlines).toHaveLength(2);
  });

  it("keeps each decoration on its own run when a whitespace-only run intervenes", () => {
    // The middle run is a bare space: the breaker emits no segment for it, so its position on the
    // line is skipped. If decoration merging keys off a segment's array index instead of its run
    // index, runs 0 and 3 look adjacent and their rules fold together across the gap.
    const line = firstLine(
      docWithParagraphs([
        {
          id: "p1",
          runs: [
            { text: "very ", underline: true },
            { text: "good", underline: true },
            { text: " " },
            { text: "line", underline: true },
          ],
        },
      ]),
      registry,
    );

    const underlines = line.decorations.filter((segment) => segment.kind === "underline");
    expect(underlines).toHaveLength(2);
    const [first, second] = underlines as [DecorationSegment, DecorationSegment];
    // Runs 0 and 1 are genuinely adjacent, so their underline still merges into one rule…
    expect(first.xStartPt).toBe(line.runs[0]?.x);
    expect(first.xEndPt).toBeCloseTo((line.runs[1]?.x ?? 0) + (line.runs[1]?.widthPt ?? 0), 6);
    // …but the rule after the plain gap starts on its own run and is not folded into it.
    expect(second.xStartPt).toBe(line.runs[2]?.x);
    expect(second.xEndPt).toBeCloseTo((line.runs[2]?.x ?? 0) + (line.runs[2]?.widthPt ?? 0), 6);
  });

  it("falls back to the documented em metrics when the tables are absent", () => {
    const blank = {
      unitsPerEm: 1000,
      underlinePosition: 0,
      underlineThickness: 0,
      "OS/2": { yStrikeoutPosition: 0, yStrikeoutSize: 0 },
    } as unknown as Font;

    const segments = decorationSegments({ baselineY: 100 }, { x: 10, widthPt: 50 }, blank, {
      fontSizePt: 10,
      underline: true,
      strikethrough: true,
      color: "#000000",
    });

    expect(segments).toHaveLength(2);
    const underline = segments.find((segment) => segment.kind === "underline");
    const strike = segments.find((segment) => segment.kind === "strikethrough");
    expect(underline?.yPt).toBeCloseTo(100 - DECORATION_FALLBACK.underlinePositionEm * 10, 6);
    expect(underline?.thicknessPt).toBeCloseTo(DECORATION_FALLBACK.underlineThicknessEm * 10, 6);
    expect(strike?.yPt).toBeCloseTo(100 - DECORATION_FALLBACK.strikethroughPositionEm * 10, 6);
    expect(strike?.thicknessPt).toBeCloseTo(DECORATION_FALLBACK.strikethroughThicknessEm * 10, 6);
    expect(underline?.xStartPt).toBe(10);
    expect(underline?.xEndPt).toBe(60);
  });

  it("never emits a rule thinner than the documented floor", () => {
    const blank = {
      unitsPerEm: 1000,
      underlinePosition: -75,
      underlineThickness: 0,
      "OS/2": { yStrikeoutPosition: 300, yStrikeoutSize: 0 },
    } as unknown as Font;

    const segments = decorationSegments({ baselineY: 0 }, { x: 0, widthPt: 1 }, blank, {
      fontSizePt: 1,
      underline: true,
      strikethrough: true,
      color: "#000000",
    });

    for (const segment of segments) {
      expect(segment.thicknessPt).toBe(DECORATION_FALLBACK.minThicknessPt);
      expect(segment.thicknessPt).toBeGreaterThan(0);
    }
  });

  it("returns no segments for an empty run box", () => {
    const font = registry.getFont(INTER_REGULAR);
    expect(
      decorationSegments({ baselineY: 10 }, { x: 5, widthPt: 0 }, font, {
        fontSizePt: 10,
        underline: true,
        strikethrough: true,
        color: "#000000",
      }),
    ).toEqual([]);
  });
});
