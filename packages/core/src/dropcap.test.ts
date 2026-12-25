import { describe, expect, it } from "vitest";
import { type Command, applyCommand, CommandError, DocumentStore } from "./commands.js";
import { ParagraphSchema, ParagraphStyleSchema, parseDocument, type Document } from "./schema.js";

/**
 * Editorial drop caps (#265). The schema carries the *author's intent* only — how many line
 * heights the opening glyph spans. Nothing here measures: the layout engine owns the geometry.
 */

function baseDoc(overrides: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-1",
    title: "Untitled",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {
      "story-1": {
        id: "story-1",
        paragraphs: [{ id: "para-1", runs: [{ text: "Once upon a time." }] }],
      },
    },
    pages: [
      {
        id: "page-1",
        objects: [
          {
            id: "frame-1",
            type: "text",
            x: 54,
            y: 54,
            width: 200,
            height: 100,
            storyId: "story-1",
          },
        ],
      },
    ],
    ...overrides,
  });
}

describe("dropCapLines schema (#265)", () => {
  it("parses an existing document with no dropCapLines and leaves the field unset (effective default 0)", () => {
    const doc = baseDoc();
    const paragraph = doc.stories["story-1"]?.paragraphs[0];

    expect(paragraph?.dropCapLines).toBeUndefined();
    // Round-tripping an old file must not grow a key on the paragraph.
    expect(Object.keys(paragraph ?? {})).not.toContain("dropCapLines");
  });

  it("accepts 0, 2, 3 and 4 and rejects 1, 5 and a fractional value", () => {
    for (const lines of [0, 2, 3, 4]) {
      expect(ParagraphSchema.safeParse({ id: "p", runs: [], dropCapLines: lines }).success).toBe(
        true,
      );
      expect(
        ParagraphStyleSchema.safeParse({ id: "s", name: "Body", dropCapLines: lines }).success,
      ).toBe(true);
    }

    for (const lines of [1, 5, -1, 2.5, "3"]) {
      expect(ParagraphSchema.safeParse({ id: "p", runs: [], dropCapLines: lines }).success).toBe(
        false,
      );
      expect(
        ParagraphStyleSchema.safeParse({ id: "s", name: "Body", dropCapLines: lines }).success,
      ).toBe(false);
    }
  });
});

describe("SetParagraphDropCapLines command (#265)", () => {
  const setDropCap = (lines: number): Command => ({
    type: "SetParagraphDropCapLines",
    storyId: "story-1",
    paragraphId: "para-1",
    lines: lines as 0 | 2 | 3 | 4,
  });

  it("sets the field, and undo restores the paragraph byte-for-byte", () => {
    const doc = baseDoc();
    const result = applyCommand(doc, setDropCap(3));

    expect(result.document.stories["story-1"]?.paragraphs[0]?.dropCapLines).toBe(3);
    // The input document is never mutated.
    expect(doc.stories["story-1"]?.paragraphs[0]?.dropCapLines).toBeUndefined();

    const store = new DocumentStore({ initialDocument: doc, coalesceWindowMs: 10_000 });
    store.execute(setDropCap(3));
    expect(store.getDocument().stories["story-1"]?.paragraphs[0]?.dropCapLines).toBe(3);
    store.undo();
    expect(JSON.stringify(store.getDocument())).toBe(JSON.stringify(doc));
  });

  it("clearing back to 0 deletes the key so the document matches one that never had it", () => {
    const doc = baseDoc();
    const store = new DocumentStore({ initialDocument: doc, coalesceWindowMs: 10_000 });
    store.execute(setDropCap(2));
    store.execute(setDropCap(0));

    const paragraph = store.getDocument().stories["story-1"]?.paragraphs[0];
    expect(Object.keys(paragraph ?? {})).not.toContain("dropCapLines");
    expect(JSON.stringify(store.getDocument())).toBe(JSON.stringify(doc));
  });

  it("rejects an out-of-range value and a paragraph that does not exist, before touching the document", () => {
    const doc = baseDoc();

    expect(() => applyCommand(doc, setDropCap(1))).toThrow(CommandError);
    try {
      applyCommand(doc, setDropCap(1));
    } catch (error) {
      expect((error as CommandError).code).toBe("invalid-command");
    }

    try {
      applyCommand(doc, {
        type: "SetParagraphDropCapLines",
        storyId: "story-1",
        paragraphId: "nope",
        lines: 3,
      });
    } catch (error) {
      expect((error as CommandError).code).toBe("missing-paragraph");
    }

    try {
      applyCommand(doc, {
        type: "SetParagraphDropCapLines",
        storyId: "no-story",
        paragraphId: "para-1",
        lines: 3,
      });
    } catch (error) {
      expect((error as CommandError).code).toBe("missing-story");
    }

    expect(JSON.stringify(doc)).toBe(JSON.stringify(baseDoc()));
  });
});
