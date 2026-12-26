/**
 * Tracking and text-case schema + cascade (#481).
 *
 * Zod is the single source of truth for shape: `letterSpacingPt` is a bounded number and
 * `textTransform` is one of four enum values, on a text run and on every character-style layer.
 * The cascade itself lives in `resolveRunStyle` and is tested here at the model boundary: a run
 * inherits tracking/case from the nearest layer that sets it, and the resolved defaults are `0` and
 * `"none"`.
 */
import { describe, expect, it } from "vitest";
import {
  CHARACTER_STYLE_DEFAULTS,
  MAX_LETTER_SPACING_PT,
  MIN_LETTER_SPACING_PT,
  parseDocument,
  resolveRunStyle,
  type Document,
} from "@opub/core";

function baseDoc(overrides: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-tracking",
    title: "Tracking",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [{ id: "page-1", objects: [] }],
    ...overrides,
  });
}

/** One story with one paragraph and one run, so a resolved style can be read back. */
function docWithRun(
  run: Record<string, unknown>,
  paragraphExtra: Record<string, unknown> = {},
): Document {
  return baseDoc({
    stories: {
      s: {
        id: "s",
        paragraphs: [
          { id: "p1", runs: [{ text: "Hello", fontSizePt: 12, ...run }], ...paragraphExtra },
        ],
      },
    },
  });
}

function resolved(doc: Document) {
  const paragraph = doc.stories.s?.paragraphs[0];
  const run = paragraph?.runs[0];
  if (paragraph === undefined || run === undefined) throw new Error("fixture lost its run");
  return resolveRunStyle(doc, paragraph, run);
}

describe("letterSpacingPt schema (#481)", () => {
  it("accepts the inclusive bounds", () => {
    for (const value of [MIN_LETTER_SPACING_PT, 0, MAX_LETTER_SPACING_PT]) {
      expect(() => docWithRun({ letterSpacingPt: value })).not.toThrow();
    }
  });

  it("rejects a value outside the bounds", () => {
    for (const value of [MIN_LETTER_SPACING_PT - 1, MAX_LETTER_SPACING_PT + 1]) {
      expect(() => docWithRun({ letterSpacingPt: value })).toThrow();
    }
  });

  it("rejects a non-finite value", () => {
    expect(() => docWithRun({ letterSpacingPt: Infinity })).toThrow();
  });
});

describe("textTransform schema (#481)", () => {
  it("accepts the four cases", () => {
    for (const value of ["none", "uppercase", "lowercase", "capitalize"]) {
      expect(() => docWithRun({ textTransform: value })).not.toThrow();
    }
  });

  it("rejects anything else", () => {
    for (const value of ["Upper", "titlecase", ""]) {
      expect(() => docWithRun({ textTransform: value })).toThrow();
    }
  });
});

describe("tracking and case cascade (#481)", () => {
  it("defaults to 0 pt of tracking and no transform", () => {
    const style = resolved(docWithRun({}));

    expect(style.letterSpacingPt).toBe(0);
    expect(style.textTransform).toBe("none");
    expect(CHARACTER_STYLE_DEFAULTS.letterSpacingPt).toBe(0);
    expect(CHARACTER_STYLE_DEFAULTS.textTransform).toBe("none");
  });

  it("takes the nearest layer that sets the field", () => {
    const doc = baseDoc({
      styles: {
        paragraph: {
          body: {
            id: "body",
            name: "Body",
            characterStyleId: "para-char",
            letterSpacingPt: 1,
            textTransform: "lowercase",
          },
        },
        character: {
          "para-char": {
            id: "para-char",
            name: "Paragraph character",
            letterSpacingPt: 2,
            textTransform: "uppercase",
          },
          "run-char": {
            id: "run-char",
            name: "Run character",
            letterSpacingPt: 3,
          },
        },
      },
      stories: {
        s: {
          id: "s",
          paragraphs: [
            {
              id: "p1",
              styleId: "body",
              runs: [{ text: "Hello", fontSizePt: 12, styleId: "run-char" }],
            },
          ],
        },
      },
    });
    const style = resolved(doc);

    // Run character style wins for tracking; the transform falls through to the paragraph
    // character style because the run character style does not set it.
    expect(style.letterSpacingPt).toBe(3);
    expect(style.textTransform).toBe("uppercase");
  });

  it("lets a direct run override beat every style layer", () => {
    const doc = baseDoc({
      styles: {
        paragraph: {
          body: {
            id: "body",
            name: "Body",
            characterStyleId: "para-char",
          },
        },
        character: {
          "para-char": {
            id: "para-char",
            name: "Paragraph character",
            letterSpacingPt: 2,
            textTransform: "lowercase",
          },
        },
      },
      stories: {
        s: {
          id: "s",
          paragraphs: [
            {
              id: "p1",
              styleId: "body",
              runs: [
                {
                  text: "Hello",
                  fontSizePt: 12,
                  letterSpacingPt: 5,
                  textTransform: "capitalize",
                },
              ],
            },
          ],
        },
      },
    });
    const style = resolved(doc);

    expect(style.letterSpacingPt).toBe(5);
    expect(style.textTransform).toBe("capitalize");
  });
});
