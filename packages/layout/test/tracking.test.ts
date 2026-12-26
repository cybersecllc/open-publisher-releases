/**
 * Tracking and non-destructive text case (#481).
 *
 * The contract this file pins:
 *
 *   - `letterSpacingPt` is *extra space between glyphs*, never after the last one. A run of `n`
 *     glyphs is `n - 1` gaps wider than the same run at `0`, so its ink still ends exactly
 *     `run.x + run.widthPt` from the run origin — the property the PDF parity gate measures.
 *   - Tracking is measured by the breaker (`shapeText`) and by {@link trackedAdvancePt}, never
 *     recovered by a renderer: the run's `widthPt` already contains it.
 *   - `textTransform` is non-destructive: the document's authored string is untouched, the laid-out
 *     run carries the transformed glyphs, and its width is the width of those glyphs.
 *   - `capitalize` carries across run boundaries inside a paragraph, so a word split across two runs
 *     is capitalized once, at its start.
 *   - A document that sets neither field lays out exactly as before: every run reports
 *     `letterSpacingPt: 0` / `textTransform: "none"` and its width equals `measureRun`.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import { layoutDocument, measureRun, type FrameLayout, type LayoutRun } from "../src/index.js";

import { INTER_REGULAR, loadTestRegistry } from "./helpers.js";

const FONT_SIZE = 10;

/** Matches the breaker's measurement: per-code-point advance table, no kerning or ligatures. */
const UNKERNED = { kern: false, liga: false } as const;

type RunInput = Record<string, unknown>;

/** A one-frame, one-paragraph document whose runs carry arbitrary character formatting. */
function docWithRuns(runs: RunInput[], frameWidth = 300): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-tracking",
    title: "Tracking",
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
        paragraphs: [{ id: "p1", runs }],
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
            width: frameWidth,
            height: 900,
            storyId: "s",
          },
        ],
      },
    ],
    assets: {},
  });
}

function singleFrame(doc: Document, registry: FontRegistry): FrameLayout {
  const frames = layoutDocument(doc, registry).frames;
  expect(frames).toHaveLength(1);
  return frames[0] as FrameLayout;
}

/** Every run of every line, in reading order. */
function runsOf(frame: FrameLayout): LayoutRun[] {
  return frame.lines.flatMap((line) => [...line.runs]);
}

describe("letter spacing (#481)", () => {
  let registry: FontRegistry;
  let baseAdvancePt = 0;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    // The breaker builds one cell per code point from the face's advance table, which is
    // `measureRun(..., UNKERNED)` — kerning and ligatures are not applied by the line breaker
    // (see `shapeText` in linebreak.ts). `AV` is a kern pair, so the kerned default would
    // measure ~0.68 pt narrower than the layout and fail every assertion below for a reason
    // that has nothing to do with tracking.
    baseAdvancePt = measureRun(
      registry.getFont(INTER_REGULAR),
      "AV",
      FONT_SIZE,
      UNKERNED,
    ).advancePt;
  });

  it("adds one gap between glyphs — never after the last one", () => {
    const frame = singleFrame(
      docWithRuns([{ text: "AV", fontSizePt: FONT_SIZE, letterSpacingPt: 3 }]),
      registry,
    );
    const run = runsOf(frame)[0] as LayoutRun;

    expect(run.letterSpacingPt).toBe(3);
    // Two glyphs, one gap.
    expect(run.widthPt).toBeCloseTo(baseAdvancePt + 3, 6);
  });

  it("scales the added space by glyph count - 1", () => {
    const frame = singleFrame(
      docWithRuns([{ text: "AVAV", fontSizePt: FONT_SIZE, letterSpacingPt: 2.5 }]),
      registry,
    );
    const run = runsOf(frame)[0] as LayoutRun;
    const untracked = measureRun(
      registry.getFont(INTER_REGULAR),
      "AVAV",
      FONT_SIZE,
      UNKERNED,
    ).advancePt;

    expect(run.widthPt).toBeCloseTo(untracked + 3 * 2.5, 6);
  });

  it("places the following run after the tracked ink", () => {
    const frame = singleFrame(
      docWithRuns([
        { text: "AV", fontSizePt: FONT_SIZE, letterSpacingPt: 3 },
        { text: "W", fontSizePt: FONT_SIZE },
      ]),
      registry,
    );
    const [first, second] = runsOf(frame) as [LayoutRun, LayoutRun];

    expect(first.widthPt).toBeCloseTo(baseAdvancePt + 3, 6);
    expect(second.x).toBeCloseTo(first.x + first.widthPt, 6);
  });

  it("breaks a line earlier when tracking makes the run wider", () => {
    const text = "alpha bravo charlie delta echo foxtrot golf hotel india juliet";
    const plain = singleFrame(docWithRuns([{ text, fontSizePt: FONT_SIZE }], 150), registry);
    const tracked = singleFrame(
      docWithRuns([{ text, fontSizePt: FONT_SIZE, letterSpacingPt: 4 }], 150),
      registry,
    );

    expect(plain.lines.length).toBeGreaterThan(1);
    expect(tracked.lines.length).toBeGreaterThan(plain.lines.length);
    for (const run of runsOf(tracked)) expect(run.letterSpacingPt).toBe(4);
  });

  it("leaves a negative tracking (tightening) narrower than the untracked run", () => {
    const frame = singleFrame(
      docWithRuns([{ text: "AV", fontSizePt: FONT_SIZE, letterSpacingPt: -1.5 }]),
      registry,
    );
    const run = runsOf(frame)[0] as LayoutRun;

    expect(run.widthPt).toBeCloseTo(baseAdvancePt - 1.5, 6);
  });

  it("reports 0 and measures as before when the document sets no tracking", () => {
    const frame = singleFrame(docWithRuns([{ text: "AV", fontSizePt: FONT_SIZE }]), registry);
    const run = runsOf(frame)[0] as LayoutRun;

    expect(run.letterSpacingPt).toBe(0);
    expect(run.widthPt).toBeCloseTo(baseAdvancePt, 6);
  });
});

describe("text transform (#481)", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("lays out uppercase glyphs and measures their width, leaving the document untouched", () => {
    const doc = docWithRuns([{ text: "hello", fontSizePt: FONT_SIZE, textTransform: "uppercase" }]);
    const run = runsOf(singleFrame(doc, registry))[0] as LayoutRun;
    const upper = measureRun(
      registry.getFont(INTER_REGULAR),
      "HELLO",
      FONT_SIZE,
      UNKERNED,
    ).advancePt;

    expect(run.text).toBe("HELLO");
    expect(run.textTransform).toBe("uppercase");
    expect(run.widthPt).toBeCloseTo(upper, 6);
    // The model still holds the authored string: the transform is a rendering decision.
    expect(doc.stories.s?.paragraphs[0]?.runs[0]?.text).toBe("hello");
  });

  it("lays out lowercase glyphs for a lowercase transform", () => {
    const run = runsOf(
      singleFrame(
        docWithRuns([{ text: "Hello", fontSizePt: FONT_SIZE, textTransform: "lowercase" }]),
        registry,
      ),
    )[0] as LayoutRun;

    expect(run.text).toBe("hello");
  });

  it("capitalizes words across run boundaries and stops at punctuation", () => {
    const run = runsOf(
      singleFrame(
        docWithRuns([
          { text: "don", fontSizePt: FONT_SIZE, textTransform: "capitalize" },
          { text: "'t stop", fontSizePt: FONT_SIZE, textTransform: "capitalize" },
        ]),
        registry,
      ),
    );

    // The breaker carries an inter-word space as a *gap* between runs (the same shape a plain
    // "don't stop" lays out as), so the words are asserted run by run rather than by joining:
    // "Don" must not re-capitalize the "'t" run, and the second word starts capitalized.
    expect(run.map((entry) => entry.text)).toEqual(["Don", "'t", "Stop"]);
    expect(run.every((entry) => entry.textTransform === "capitalize")).toBe(true);
  });

  it("reports textTransform: none when the document sets no case", () => {
    const run = runsOf(
      singleFrame(docWithRuns([{ text: "Hello", fontSizePt: FONT_SIZE }]), registry),
    )[0] as LayoutRun;

    expect(run.text).toBe("Hello");
    expect(run.textTransform).toBe("none");
  });
});
