/**
 * Drop caps in the layout engine (#265).
 *
 * `dropCapLines` is authored on the paragraph (schema: 0 | 2 | 3 | 4) and is pure intent until
 * `layoutDocument` turns it into geometry. These tests pin that geometry end to end:
 *
 *   - the paragraph's first visible code point leaves the body text and becomes one synthetic
 *     `LayoutLine` — the same contract as the #261 continuation notice, so the exporter needs no
 *     special case — carrying its *own* resolved point size (a renderer must never recover a size
 *     from a width);
 *   - the first N lines of the paragraph wrap against the measure the cap leaves, and line N + 1
 *     returns to the column's left margin;
 *   - a document without the field (or with `0`) lays out exactly as it did before the feature.
 *
 * The expected indent is recomputed here from the *cap line's own size* with `measureFace`, so a
 * regression that sized the cap from a width, or indented by anything other than the measured
 * advance plus the documented gap, fails these tests rather than silently drifting.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import {
  ENGINE_DEFAULTS,
  layoutDocument,
  measureFace,
  type FrameLayout,
  type LayoutLine,
} from "../src/index.js";
import { DROPCAP_GAP_EM } from "../src/layout.js";
import { capHeightRatio } from "../src/measure.js";

import { INTER_REGULAR, loadTestRegistry } from "./helpers.js";

/** Body size every fixture below authors. */
const BODY_SIZE_PT = 10;

/** The paragraph copy used by the wrapping tests: long enough to run past a 3-line cap. */
const COPY =
  "Drop caps are an old typographic flourish that tells the reader where a chapter begins, " +
  "gives the page a handsome opening, and quietly claims the first lines of the paragraph as " +
  "the headline's own space before the sentence settles back into the body measure.";

type ParagraphSpec = {
  id: string;
  text: string;
  dropCapLines?: 0 | 2 | 3 | 4;
  listType?: "none" | "bullet" | "numbered";
};

/** A single-frame document whose story is the supplied paragraphs. */
function capDoc(
  paragraphs: ParagraphSpec[],
  frame: Record<string, unknown> = {},
  extraObjects: Record<string, unknown>[] = [],
): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "dropcap",
    title: "Drop caps",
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
          runs: [{ text: paragraph.text, fontSizePt: BODY_SIZE_PT }],
          ...(paragraph.dropCapLines === undefined ? {} : { dropCapLines: paragraph.dropCapLines }),
          ...(paragraph.listType === undefined ? {} : { listType: paragraph.listType }),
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
          ...extraObjects,
        ],
      },
    ],
    assets: {},
  });
}

/** The text of a line's runs, concatenated in visual order. */
function lineText(line: LayoutLine | undefined): string {
  return line?.runs.map((run) => run.text).join("") ?? "";
}

/** The cap's resolved size, from the one line that carries it. */
function capSizePt(frame: FrameLayout): number {
  const cap = frame.lines[0];
  expect(cap?.runs).toHaveLength(1);
  return cap?.runs[0]?.fontSizePt ?? Number.NaN;
}

describe("drop caps in layout (#265)", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("indents the first three lines of a 3-line cap and returns line 4 to the margin", () => {
    const doc = capDoc([{ id: "p1", text: COPY, dropCapLines: 3 }]);
    const frame = layoutDocument(doc, registry).frames[0] as FrameLayout;

    // The cap is its own line, before the paragraph's first body line.
    const cap = frame.lines[0] as LayoutLine;
    expect(cap.runs[0]?.text).toBe("D");
    expect(cap.x).toBe(100);

    // Body text lost exactly that one code point.
    expect(lineText(frame.lines[1]).startsWith("rop")).toBe(true);
    expect(frame.lines.length).toBeGreaterThanOrEqual(5);

    // Indent = the cap's measured advance at the cap's own size + the documented gap.
    const sizePt = capSizePt(frame);
    const indentPt =
      measureFace(registry, INTER_REGULAR, "D", sizePt).advancePt + DROPCAP_GAP_EM * sizePt;
    expect(indentPt).toBeGreaterThan(0);
    expect(indentPt).toBeLessThan(300);

    for (const index of [1, 2, 3]) {
      expect(frame.lines[index]?.x).toBeCloseTo(100 + indentPt, 6);
    }
    // Line 4 (the first line past the cap) is back at the content box's left edge.
    expect(frame.lines[4]?.x).toBe(100);
    expect(frame.lines[5]?.x ?? 100).toBe(100);
  });

  it("sizes the cap so its cap height spans exactly dropCapLines baselines, and carries its own fontSizePt", () => {
    const doc = capDoc([{ id: "p1", text: COPY, dropCapLines: 3 }]);
    const frame = layoutDocument(doc, registry).frames[0] as FrameLayout;

    const cap = frame.lines[0] as LayoutLine;
    const capRun = cap.runs[0]!;
    const ratio = capHeightRatio(registry.getFont(registry.resolveFace(INTER_REGULAR).info));
    const pitchPt = ENGINE_DEFAULTS.lineHeight * BODY_SIZE_PT;
    const expectedPt = (3 * pitchPt) / ratio;

    expect(capRun.fontSizePt).toBeCloseTo(expectedPt, 6);
    expect(capRun.fontSizePt).toBeGreaterThan(BODY_SIZE_PT);
    // The run reports the size it was shaped at, and the cap's own style agrees.
    expect(capRun.style.fontSizePt).toBeCloseTo(capRun.fontSizePt, 6);
    expect(capRun.widthPt).toBeCloseTo(
      measureFace(registry, INTER_REGULAR, "D", capRun.fontSizePt).advancePt,
      6,
    );
    // No body run was laid out at the cap's size: the cap is one run, not a font change.
    const bodySizes = frame.lines
      .slice(1)
      .flatMap((line) => line.runs.map((run) => run.fontSizePt));
    expect(bodySizes.every((size) => size === BODY_SIZE_PT)).toBe(true);
  });

  it("lays a document without the field out exactly as one with dropCapLines: 0", () => {
    const without = layoutDocument(capDoc([{ id: "p1", text: COPY }]), registry);
    const explicitZero = layoutDocument(
      capDoc([{ id: "p1", text: COPY, dropCapLines: 0 }]),
      registry,
    );

    expect(without).toEqual(explicitZero);

    const frame = without.frames[0] as FrameLayout;
    // The paragraph opens on its own first glyph, at the body size, at the margin.
    expect(lineText(frame.lines[0]).startsWith("Drop")).toBe(true);
    expect(frame.lines[0]?.x).toBe(100);
    expect(
      frame.lines.every((line) => line.runs.every((run) => run.fontSizePt === BODY_SIZE_PT)),
    ).toBe(true);
  });

  it("draws the cap on the exclusion (wrapped) path too, at the segment's left edge", () => {
    const doc = capDoc([{ id: "p1", text: COPY, dropCapLines: 3 }], {}, [
      {
        id: "obs",
        type: "image",
        x: 130,
        y: 60,
        width: 60,
        height: 120,
        assetId: "a",
        wrap: { mode: "bounding-box", marginPt: 0 },
        visible: true,
      },
    ]);
    const frame = layoutDocument(doc, registry).frames[0] as FrameLayout;

    // Exactly one cap line, first in reading order, at the left edge of the segment its body text
    // used (the obstacle's right edge — the column's left edge is only 30 pt wide here, less than
    // the cap's indent, so the cap follows its text instead of landing beside nothing).
    const capLines = frame.lines.filter((line) => line.runs[0]?.text === "D");
    expect(capLines).toHaveLength(1);
    expect(frame.lines[0]?.runs[0]?.text).toBe("D");

    const cap = frame.lines[0] as LayoutLine;
    const sizePt = capSizePt(frame);
    const indentPt =
      measureFace(registry, INTER_REGULAR, "D", sizePt).advancePt + DROPCAP_GAP_EM * sizePt;
    expect(cap.x).toBe(190);
    expect(frame.lines[1]?.x).toBeCloseTo(190 + indentPt, 6);
    // The wrapped body text lost the cap's code point exactly once.
    expect(frame.lines[1]?.runs[0]?.text.startsWith("rop")).toBe(true);
  });

  it("lays the same drop-capped document out byte-identically twice", () => {
    // Determinism is a layout contract: the cap is measured once per layout and its size, indent
    // and synthetic line must not depend on iteration order, shared state or float summation order.
    // Serialize the whole result so key order and every last float digit are compared too.
    const doc = capDoc([{ id: "p1", text: COPY, dropCapLines: 3 }]);

    const first = JSON.stringify(layoutDocument(doc, registry));
    const second = JSON.stringify(layoutDocument(doc, registry));

    expect(second).toBe(first);
    // The fixture really did cap (otherwise this would only be re-testing the no-cap path).
    const result = JSON.parse(first) as { frames: { lines: { runs: { text: string }[] }[] }[] };
    expect(result.frames[0]?.lines[0]?.runs[0]?.text).toBe("D");
  });

  it("never caps a list item, whose marker already owns the first line", () => {
    const doc = capDoc([{ id: "p1", text: COPY, dropCapLines: 3, listType: "bullet" }]);
    const frame = layoutDocument(doc, registry).frames[0] as FrameLayout;

    expect(frame.lines[0]?.runs[0]?.text).toBe("\u2022");
    expect(
      frame.lines.every((line) => line.runs.every((run) => run.fontSizePt === BODY_SIZE_PT)),
    ).toBe(true);
    // The paragraph's first glyph is still in the body text, right after the marker.
    expect(lineText(frame.lines[0])).toContain("Drop");
  });

  it("counts the cap's code point in the chain cursor, so a continuation resumes on the right glyph", () => {
    const doc = parseDocument({
      schemaVersion: 1,
      id: "dropcap-chain",
      title: "Chained drop cap",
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
            { id: "p1", dropCapLines: 3, runs: [{ text: COPY, fontSizePt: BODY_SIZE_PT }] },
          ],
        },
      },
      masterPages: {},
      pages: [
        {
          id: "pg1",
          objects: [
            {
              id: "f1",
              type: "text",
              x: 100,
              y: 50,
              width: 300,
              height: 30,
              storyId: "s",
              nextFrameId: "f2",
            },
          ],
        },
        {
          id: "pg2",
          objects: [
            {
              id: "f2",
              type: "text",
              x: 100,
              y: 50,
              width: 300,
              height: 800,
              storyId: "s",
              prevFrameId: "f1",
            },
          ],
        },
      ],
      assets: {},
    });

    const frames = layoutDocument(doc, registry).frames;
    const first = frames.find((frame) => frame.frameId === "f1") as FrameLayout;
    const second = frames.find((frame) => frame.frameId === "f2") as FrameLayout;

    // The short frame shows the cap and one body line, then reports where it stopped.
    expect(first.lines[0]?.runs[0]?.text).toBe("D");
    const cursor = first.endCursor;
    expect(cursor).not.toBeNull();
    expect(cursor?.paragraphIndex).toBe(0);

    // The cursor counts the whole laid-out paragraph, cap included: the glyph it points at is the
    // glyph the next frame actually opens on (the continuation does not re-cap).
    const glyphs = Array.from(COPY);
    const next = cursor?.charOffset ?? -1;
    expect(second.lines[0]?.runs[0]?.text.startsWith(glyphs[next] as string)).toBe(true);
    expect(second.lines.some((line) => line.runs[0]?.text === "D")).toBe(false);
  });
});
