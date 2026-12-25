/**
 * The two placement paths must agree (#55).
 *
 * `layoutFlow` fills a frame that touches no exclusion and is not part of a chain; `layoutWrapped`
 * fills one an obstacle touches, and *always* fills a chained frame. Two implementations of one
 * rule is how #55 happened: `layoutWrapped` grew its own line breaking, its own blank-line metrics
 * and its own word-splitting rules, and each divergence was invisible until a document happened to
 * combine the feature with an obstacle. The individual repairs are pinned where they were made
 * (`wrap.test.ts`, `chains.test.ts`, `decorate.test.ts`); what this file pins is the property those
 * repairs exist to satisfy — for a story with no obstacle anywhere, the obstacle-capable filler
 * places *exactly* the lines the obstacle-free filler places.
 *
 * The wrapper is a 1 pt first frame: it cannot place a line, so it hands the story on at
 * `charOffset 0` and the second frame lays the whole story out through `layoutWrapped` with an
 * empty exclusion list. Both documents use the same box, so baselines are directly comparable.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import { layoutDocument, type FrameLayout } from "../src/index.js";

import { loadTestRegistry } from "./helpers.js";

const FONT_SIZE = 10;
const BOX = { x: 100, y: 60, width: 180, height: 900 } as const;
const LONG = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron";

interface Case {
  readonly name: string;
  readonly paragraphs: readonly Record<string, unknown>[];
}

const CASES: readonly Case[] = [
  { name: "wrapped prose", paragraphs: [{ text: LONG }] },
  {
    name: "blank hard-break line at 24 pt",
    paragraphs: [{ text: "alpha\n\nbravo", lineHeight: 1.5, fontSizePt: 24 }],
  },
  { name: "trailing hard break", paragraphs: [{ text: `${LONG}\n` }] },
  { name: "leading hard break", paragraphs: [{ text: `\n${LONG}` }] },
  { name: "consecutive hard breaks", paragraphs: [{ text: "one\n\ntwo\n\n\nthree" }] },
  { name: "justified prose", paragraphs: [{ text: LONG, align: "justify" }] },
  { name: "first-line indent", paragraphs: [{ text: LONG, firstLineIndentPt: 36 }] },
  {
    name: "space before on a later paragraph",
    paragraphs: [{ text: "short" }, { text: LONG, spaceBeforePt: 18 }],
  },
  {
    name: "mixed sizes",
    paragraphs: [{ text: LONG }, { text: "BIG WORDS", fontSizePt: 28 }, { text: LONG }],
  },
  {
    name: "mixed sizes inside one paragraph",
    paragraphs: [
      {
        runs: [
          { text: `${LONG} `, fontSizePt: 10 },
          { text: "BIG BIG BIG BIG", fontSizePt: 28 },
          { text: ` ${LONG}`, fontSizePt: 10 },
        ],
      },
    ],
  },
  {
    name: "url break opportunity",
    paragraphs: [{ text: "https://example.com/really/long/path/segment/here" }],
  },
  {
    name: "soft hyphen opportunity",
    paragraphs: [
      {
        text: "extraordi\u00ADnarily\u00ADlong\u00ADcompound\u00ADword\u00ADwith\u00ADmany\u00ADparts\u00ADand\u00ADmore\u00ADstill\u00ADhere\u00ADnow",
      },
    ],
  },
];

function makeDoc(
  objects: readonly Record<string, unknown>[],
  paragraphs: readonly Record<string, unknown>[],
): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "parity-doc",
    title: "Parity",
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
        paragraphs: paragraphs.map((paragraph, index) => ({
          id: `p${index}`,
          runs: Array.isArray(paragraph.runs)
            ? paragraph.runs
            : [
                {
                  text: String(paragraph.text ?? ""),
                  fontSizePt: Number(paragraph.fontSizePt ?? FONT_SIZE),
                },
              ],
          ...Object.fromEntries(
            Object.entries(paragraph).filter(
              ([key]) => key !== "text" && key !== "fontSizePt" && key !== "runs",
            ),
          ),
        })),
      },
    },
    masterPages: {},
    pages: [{ id: "pg", objects }],
    assets: {},
  });
}

let registry: FontRegistry;

beforeAll(async () => {
  registry = await loadTestRegistry();
});

/** Runs one case both ways and returns the frame that holds the story on each path. */
function bothPaths(paragraphs: readonly Record<string, unknown>[]): {
  flow: FrameLayout;
  wrapped: FrameLayout;
} {
  const flow = layoutDocument(
    makeDoc([{ id: "tf", type: "text", ...BOX, storyId: "s" }], paragraphs),
    registry,
  ).frames[0] as FrameLayout;

  const wrappedFrames = layoutDocument(
    makeDoc(
      [
        { id: "first", type: "text", ...BOX, height: 1, storyId: "s", nextFrameId: "second" },
        { id: "second", type: "text", ...BOX, storyId: "s", prevFrameId: "first" },
      ],
      paragraphs,
    ),
    registry,
  ).frames;

  // The 1 pt frame must place nothing, so `second` is where `layoutWrapped` runs from offset 0.
  expect(wrappedFrames[0]!.lines).toHaveLength(0);
  expect(wrappedFrames[0]!.endCursor).toEqual({ paragraphIndex: 0, charOffset: 0 });

  return { flow, wrapped: wrappedFrames[1] as FrameLayout };
}

describe("flow / wrapped placement parity (#55)", () => {
  for (const testCase of CASES) {
    it(`places identical lines for ${testCase.name}`, () => {
      const { flow, wrapped } = bothPaths(testCase.paragraphs);

      // Non-vacuous: the story was long enough to wrap, and both paths placed something.
      expect(flow.lines.length).toBeGreaterThan(1);
      expect(wrapped.lines).toHaveLength(flow.lines.length);

      const shape = (frame: FrameLayout) =>
        frame.lines.map((line) => ({
          text: line.runs.map((run) => run.text).join(""),
          x: line.x,
          widthPt: line.widthPt,
          baselineY: line.baselineY,
        }));

      expect(shape(wrapped)).toEqual(shape(flow));
    });
  }

  it("carries the same endCursor for an overflowing story", () => {
    const paragraphs = [{ text: LONG.repeat(40) }];
    const { flow, wrapped } = bothPaths(paragraphs);

    expect(flow.hasOverflow).toBe(true);
    expect(wrapped.hasOverflow).toBe(true);
    // Both stop on the same paragraph at the same character, so a chain's next frame resumes at
    // the same place whichever filler produced the cursor.
    expect(wrapped.endCursor).toEqual(flow.endCursor);
  });
});
