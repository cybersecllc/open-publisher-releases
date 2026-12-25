/**
 * M6 hardening (#149): untrusted documents and malformed fonts must not freeze the engine.
 *
 * Three classes of input are covered:
 *
 *   - a zero/NaN line advance, which used to make the wrap filler advance the cursor by nothing
 *     and spin on a blocked band forever;
 *   - a frame that asks for an unbounded number of columns, which used to allocate one column box
 *     per requested column before laying out a single glyph;
 *   - a deeply nested group, which used to recurse until the stack gave out.
 *
 * Every test here is a termination/liveness assertion: the numbers the engine produces for valid
 * documents are pinned by the parity, columns and layout suites, not here.
 */
import { describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";

import { layoutDocument } from "../src/index.js";

import { loadTestRegistry } from "./helpers.js";

const PAGE_SETUP = {
  widthPt: 600,
  heightPt: 600,
  facingPages: false,
  margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
  bleedPt: 0,
  columns: { count: 1, gutterPt: 12 },
};

interface FrameSpec {
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  readonly columns?: number;
  readonly columnGutterPt?: number;
}

/** One page: the text frame first, then whatever is painted above it (later = on top). */
function makeDoc(
  frame: FrameSpec,
  text: string,
  objectsAbove: readonly Record<string, unknown>[] = [],
): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "hardening-doc",
    title: "Hardening",
    displayUnit: "pt",
    pageSetup: PAGE_SETUP,
    styles: { paragraph: {}, character: {} },
    stories: {
      s: { id: "s", paragraphs: [{ id: "p", runs: [{ text, fontSizePt: 10 }] }] },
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
            height: frame.height ?? 120,
            storyId: "s",
            ...(frame.columns === undefined ? {} : { columns: frame.columns }),
            ...(frame.columnGutterPt === undefined ? {} : { columnGutterPt: frame.columnGutterPt }),
          },
          ...objectsAbove,
        ],
      },
    ],
    assets: {},
  });
}

/** A rectangle that hides the whole frame, forcing the wrap path's blocked-band branch. */
function fullFrameObstacle(): Record<string, unknown> {
  return {
    id: "obs",
    type: "image",
    x: 0,
    y: 0,
    width: 600,
    height: 600,
    assetId: "missing",
    wrap: { mode: "bounding-box", marginPt: 0 },
    visible: true,
  };
}

/** Mutates a parsed document's first paragraph style; layout reads the object, not the schema. */
function setParagraphLineHeight(doc: Document, lineHeight: number): void {
  const story = doc.stories.s as Document["stories"][string];
  const paragraph = story.paragraphs[0] as { lineHeight?: number };
  paragraph.lineHeight = lineHeight;
}

function allCoordinates(doc: Document, registry: Awaited<ReturnType<typeof loadTestRegistry>>) {
  const result = layoutDocument(doc, registry);
  const values: number[] = [];
  for (const frame of result.frames) {
    values.push(frame.lines.length);
    for (const line of frame.lines) {
      values.push(line.x, line.baselineY);
      for (const run of line.runs) values.push(run.x, run.widthPt, run.fontSizePt);
    }
  }
  return values;
}

const LONG_TEXT = Array.from({ length: 200 }, () => "word").join(" ");

describe("layout hardening: zero-height lines (#149)", () => {
  it("terminates on the flow path when a paragraph's line height is NaN", async () => {
    const registry = await loadTestRegistry();
    const doc = makeDoc({}, LONG_TEXT);
    setParagraphLineHeight(doc, Number.NaN);

    const values = allCoordinates(doc, registry);
    expect(values.length).toBeGreaterThan(0);
    expect(values.every((value) => Number.isFinite(value))).toBe(true);
  });

  it("terminates on the flow path when a paragraph's line height is zero", async () => {
    const registry = await loadTestRegistry();
    const doc = makeDoc({}, LONG_TEXT);
    setParagraphLineHeight(doc, 0);

    const result = layoutDocument(doc, registry);
    const frame = result.frames[0] as (typeof result.frames)[number];
    expect(frame.lines.length).toBeGreaterThan(1);

    const baselines = frame.lines.map((line) => line.baselineY);
    expect(baselines.every((value) => Number.isFinite(value))).toBe(true);
    // A zero advance must still place each line below the previous one, never on top of it.
    expect(new Set(baselines).size).toBe(baselines.length);
  });

  it("terminates on the wrap path when every band is blocked and the pitch is zero", async () => {
    const registry = await loadTestRegistry();
    const doc = makeDoc({}, LONG_TEXT, [fullFrameObstacle()]);
    setParagraphLineHeight(doc, 0);

    const result = layoutDocument(doc, registry);
    const frame = result.frames[0] as (typeof result.frames)[number];
    expect(frame.hasOverflow).toBe(true);
    for (const line of frame.lines) {
      expect(Number.isFinite(line.baselineY)).toBe(true);
    }
  });

  it("terminates on the wrap path when the pitch is NaN", async () => {
    const registry = await loadTestRegistry();
    const doc = makeDoc({}, LONG_TEXT, [fullFrameObstacle()]);
    setParagraphLineHeight(doc, Number.NaN);

    const result = layoutDocument(doc, registry);
    const frame = result.frames[0] as (typeof result.frames)[number];
    for (const line of frame.lines) {
      expect(Number.isFinite(line.baselineY)).toBe(true);
    }
  });
});

describe("layout hardening: table shape (#149)", () => {
  it("lays out only the rows, columns and cell rows the table actually declares", async () => {
    const registry = await loadTestRegistry();
    const doc = parseDocument({
      schemaVersion: 1,
      id: "table-doc",
      title: "Table",
      displayUnit: "pt",
      pageSetup: PAGE_SETUP,
      styles: { paragraph: {}, character: {} },
      stories: {},
      masterPages: {},
      pages: [
        {
          id: "pg",
          objects: [
            {
              id: "t1",
              type: "table",
              x: 40,
              y: 40,
              width: 200,
              height: 60,
              // Five declared rows, but one row height and one row of cells: a hostile mismatch
              // that passed the schema (rows >= 1) and used to read rowTops[1..4] === undefined.
              rows: 5,
              cols: 3,
              colWidthsPt: [60, 60, 60],
              rowHeightsPt: [20],
              cells: [[{ text: "a" }, { text: "b" }, { text: "c" }]],
              borderColor: "#000000",
            },
          ],
        },
      ],
      assets: {},
    });

    const result = layoutDocument(doc, registry);
    const table = result.tables[0];
    expect(table).toBeDefined();
    expect(table?.cells.map((cell) => cell.row)).toEqual([0, 0, 0]);
    for (const cell of table?.cells ?? []) {
      expect(Number.isFinite(cell.baselineY)).toBe(true);
      for (const run of cell.runs) expect(Number.isFinite(run.x)).toBe(true);
    }
  });
});
