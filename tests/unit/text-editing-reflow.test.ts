/**
 * Live linked-frame reflow while typing (issue #28).
 *
 * The overlay lays out the *real* document with only the edited story's paragraphs swapped in
 * (`layoutDraftStory`), so the engine's own chain walk moves overflow into the downstream frames
 * before the edit is committed. This pins that contract with the bundled binaries: typing extra
 * paragraphs into a full head frame must push lines into the next frame of its chain.
 */
import { describe, expect, it } from "vitest";

import { parseDocument, type Document, type Paragraph } from "@opub/core";

import { layoutDraftStory } from "../../apps/web/src/editing/textEdit.js";
import { loadTestRegistry } from "../../packages/layout/test/helpers.js";

const LINE_HEIGHT = 1.2;
const FONT_SIZE = 12;

/** A two-page document whose two text frames are linked `f1 → f2`, both bound to story `s`. */
function linkedFramesDocument(): Document {
  const paragraph = (id: string, text: string): Paragraph => ({
    id,
    lineHeight: LINE_HEIGHT,
    runs: [{ text, fontSizePt: FONT_SIZE }],
  });

  return parseDocument({
    schemaVersion: 1,
    id: "reflow-doc",
    title: "Reflow",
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
      s: { id: "s", paragraphs: [paragraph("p1", "one"), paragraph("p2", "two")] },
    },
    masterPages: {},
    pages: [
      {
        id: "pg0",
        objects: [
          {
            id: "f1",
            type: "text" as const,
            x: 50,
            y: 50,
            width: 300,
            height: 60,
            storyId: "s",
            nextFrameId: "f2",
          },
        ],
      },
      {
        id: "pg1",
        objects: [
          {
            id: "f2",
            type: "text" as const,
            x: 50,
            y: 50,
            width: 300,
            height: 200,
            storyId: "s",
            prevFrameId: "f1",
          },
        ],
      },
    ],
    assets: {},
  });
}

describe("linked-frame reflow while typing", () => {
  it("moves overflow out of a full head frame into the next frame of the chain", async () => {
    const registry = await loadTestRegistry();
    const doc = linkedFramesDocument();
    const original = doc.stories.s?.paragraphs ?? [];
    const lines = (paragraphs: readonly Paragraph[]) => {
      const result = layoutDraftStory(doc, "s", paragraphs, registry);
      expect(result).not.toBeNull();
      const frames = new Map(result?.frames.map((frame) => [frame.frameId, frame.lines.length]));
      return { head: frames.get("f1") ?? 0, tail: frames.get("f2") ?? 0 };
    };

    // Two one-line paragraphs fit the 60 pt head frame exactly; nothing has reached the tail.
    expect(lines(original)).toEqual({ head: 2, tail: 0 });

    // Three more paragraphs (five total) fit four lines in the head and push one into the tail.
    const typed = [
      ...original,
      { id: "p3", lineHeight: LINE_HEIGHT, runs: [{ text: "three", fontSizePt: FONT_SIZE }] },
      { id: "p4", lineHeight: LINE_HEIGHT, runs: [{ text: "four", fontSizePt: FONT_SIZE }] },
      { id: "p5", lineHeight: LINE_HEIGHT, runs: [{ text: "five", fontSizePt: FONT_SIZE }] },
    ];
    expect(lines(typed)).toEqual({ head: 4, tail: 1 });
  });
});
