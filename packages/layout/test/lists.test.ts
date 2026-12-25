/**
 * List markers in the layout output (#55).
 *
 * `resolveListMarkers` has been exported and unit-tested since #10, but `layoutDocument` never
 * called it, so a `listType: "bullet"` / `"numbered"` paragraph laid out as plain prose. These
 * tests pin the wiring: the marker is part of the paragraph's laid-out text, placed on the
 * paragraph's first line only, measured by the same breaker that measures the body text (so the
 * canvas and the PDF draw it with no extra geometry).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import { layoutDocument, type FrameLayout, type LayoutLine } from "../src/index.js";

import { loadTestRegistry } from "./helpers.js";

type ParagraphSpec = {
  id: string;
  text: string;
  listType?: "none" | "bullet" | "numbered";
};

/** A single-frame document whose story is the supplied paragraphs. */
function listDoc(
  paragraphs: ParagraphSpec[],
  frame: Record<string, unknown> = {},
  extraObjects: Record<string, unknown>[] = [],
): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "lists",
    title: "List markers",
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

/** The text of a line's runs, in order. */
function runTexts(line: LayoutLine | undefined): string[] {
  return line?.runs.map((run) => run.text) ?? [];
}

/** Every marker-looking run on every line, with its line index. */
function markRuns(frame: FrameLayout, glyph: string): { line: number; text: string }[] {
  const hits: { line: number; text: string }[] = [];
  frame.lines.forEach((line, lineIndex) => {
    for (const run of line.runs) {
      if (run.text === glyph) hits.push({ line: lineIndex, text: run.text });
    }
  });
  return hits;
}

describe("list markers in layout", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("prefixes a bullet paragraph's first line with the bullet glyph", () => {
    const doc = listDoc([{ id: "p1", text: "Fresh bread", listType: "bullet" }]);
    const frame = layoutDocument(doc, registry).frames[0] as FrameLayout;

    expect(frame.lines).toHaveLength(1);
    // The marker is its own run; the inter-word gap is implied by x, as for any word.
    expect(runTexts(frame.lines[0])[0]).toBe("\u2022");
    expect(runTexts(frame.lines[0])).toContain("Fresh");
  });

  it("numbers consecutive list paragraphs and restarts after a non-numbered paragraph", () => {
    const doc = listDoc([
      { id: "p1", text: "First", listType: "numbered" },
      { id: "p2", text: "Second", listType: "numbered" },
      { id: "p3", text: "Break", listType: "none" },
      { id: "p4", text: "Again", listType: "numbered" },
    ]);
    const frame = layoutDocument(doc, registry).frames[0] as FrameLayout;
    const markers = frame.lines.map((line) => line.runs[0]?.text);

    expect(markers).toEqual(["1.", "2.", "Break", "1."]);
  });

  it("places the marker on the first line only when a list item wraps", () => {
    const long = Array.from({ length: 40 }, () => "word").join(" ");
    const doc = listDoc([{ id: "p1", text: long, listType: "bullet" }]);
    const frame = layoutDocument(doc, registry).frames[0] as FrameLayout;

    expect(frame.lines.length).toBeGreaterThan(1);
    const bullets = markRuns(frame, "\u2022");
    expect(bullets).toHaveLength(1);
    expect(bullets[0]?.line).toBe(0);
  });

  it("does not prefix a paragraph whose list type is none", () => {
    const doc = listDoc([{ id: "p1", text: "Plain prose", listType: "none" }]);
    const frame = layoutDocument(doc, registry).frames[0] as FrameLayout;

    expect(frame.lines[0]?.runs[0]?.text).toBe("Plain");
  });

  it("keeps the marker in the frame that begins a chained paragraph, not the continuation", () => {
    const doc = parseDocument({
      schemaVersion: 1,
      id: "chain-list",
      title: "Chained list",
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
              id: "p1",
              listType: "numbered",
              runs: [
                {
                  text: Array.from({ length: 60 }, () => "word").join(" "),
                  fontSizePt: 10,
                },
              ],
            },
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
              height: 60,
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

    expect(first.hasOverflow).toBe(false);
    expect(runTexts(first.lines[0])[0]).toBe("1.");
    expect(markRuns(second, "1.")).toHaveLength(0);
  });

  // #55: `resolveListMarkers` is wired into BOTH placement paths. The flow path is covered above;
  // this pins the exclusion path (`layoutWrapped`), which builds its paragraphs from a separate
  // plan. An obstacle that touches the frame selects that path, and the marker must still be the
  // paragraph's first run — the two paths disagreeing on it is the class of bug this issue is
  // about.
  it("emits the list marker on the exclusion (wrapped) path, not just the flow path", () => {
    const doc = listDoc([{ id: "p1", text: "Fresh bread", listType: "bullet" }], {}, [
      {
        id: "obs",
        type: "image",
        x: 140,
        y: 60,
        width: 60,
        height: 120,
        assetId: "a",
        wrap: { mode: "bounding-box", marginPt: 0 },
        visible: true,
      },
    ]);
    const frame = layoutDocument(doc, registry).frames[0] as FrameLayout;
    // The obstacle cuts the first baselines into segments, so this frame took the wrap path:
    // "bread" is pushed past the obstacle's right edge (x = 200), which the flow path never does.
    expect(frame.lines.length).toBeGreaterThan(0);
    expect(runTexts(frame.lines[0])[0]).toBe("\u2022");
    expect(runTexts(frame.lines[0])).toContain("Fresh");
    expect(frame.lines[1]?.runs[0]?.x).toBe(200);
  });
});
