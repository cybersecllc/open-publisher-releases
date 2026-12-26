import { describe, expect, it } from "vitest";
import {
  CHARACTER_STYLE_DEFAULTS,
  parseDocument,
  resolveRunStyle,
  type Document,
  type Paragraph,
  type TextRun,
} from "@opub/core";

function baseDoc(overrides: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-1",
    title: "Named styles",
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

/** All four layers of the cascade, each setting a distinguishable value. */
function cascadeDoc(): Document {
  return baseDoc({
    styles: {
      paragraph: {
        body: {
          id: "body",
          name: "Body",
          characterStyleId: "para-char",
          fontFamily: "ParaFace",
          fontSizePt: 18,
          fontWeight: 400,
          color: "#111111",
        },
      },
      character: {
        "para-char": {
          id: "para-char",
          name: "Paragraph character",
          fontFamily: "ParaCharFace",
          fontSizePt: 10,
          fontWeight: 700,
          italic: true,
          color: "#222222",
        },
        "run-char": {
          id: "run-char",
          name: "Run character",
          fontFamily: "RunCharFace",
          fontSizePt: 14,
          underline: true,
          italic: false,
          color: "#333333",
        },
      },
    },
    stories: {
      s1: {
        id: "s1",
        paragraphs: [{ id: "p1", styleId: "body", runs: [] }],
      },
    },
  });
}

function paragraphOf(doc: Document): Paragraph {
  return doc.stories["s1"]!.paragraphs[0]!;
}

function stripWarnings(doc: Document, run: TextRun) {
  const { warnings: _warnings, ...values } = resolveRunStyle(doc, paragraphOf(doc), run);
  return values;
}

describe("resolveRunStyle — resolution order matrix", () => {
  // Precedence, weakest to strongest, uniform across every field:
  // CHARACTER_STYLE_DEFAULTS → paragraph style fields → paragraph style's character style →
  // run's character style → run overrides.
  it("paragraph style fields lose to the paragraph style's character style", () => {
    const doc = cascadeDoc();
    expect(stripWarnings(doc, { text: "plain" })).toEqual({
      fontFamily: "ParaCharFace", // para-char beats ParaFace
      fontSizePt: 10, // para-char beats 18
      fontWeight: 700, // para-char beats 400
      italic: true,
      underline: false, // set by nobody → default
      strikethrough: false,
      color: "#222222", // para-char beats #111111
      letterSpacingPt: 0, // set by nobody → default
      textTransform: "none", // set by nobody → default
    });
  });

  it("the run character style beats both paragraph layers and inherits what it omits", () => {
    const doc = cascadeDoc();
    const resolved = stripWarnings(doc, { text: "run style", styleId: "run-char" });
    expect(resolved.fontFamily).toBe("RunCharFace"); // beats ParaCharFace and ParaFace
    expect(resolved.fontSizePt).toBe(14);
    // run-char does not set fontWeight, so the next strongest layer that does wins: para-char 700.
    expect(resolved.fontWeight).toBe(700);
    expect(resolved.italic).toBe(false); // run-char explicitly opts out of para-char italic
    expect(resolved.underline).toBe(true);
    expect(resolved.color).toBe("#333333");
  });

  it("run overrides beat every style layer", () => {
    const doc = cascadeDoc();
    const resolved = stripWarnings(doc, {
      text: "override",
      styleId: "run-char",
      fontSizePt: 9,
      italic: true,
      color: "#444444",
    });
    expect(resolved.fontSizePt).toBe(9);
    expect(resolved.italic).toBe(true);
    expect(resolved.color).toBe("#444444");
    expect(resolved.fontFamily).toBe("RunCharFace");
    expect(resolved.underline).toBe(true);
    // run-char omits fontWeight, so para-char's 700 outranks the paragraph style's 400.
    expect(resolved.fontWeight).toBe(700);
  });

  it("resolves all five layers at once, one winner per field", () => {
    const doc = baseDoc({
      styles: {
        paragraph: {
          body: {
            id: "body",
            name: "Body",
            characterStyleId: "para-char",
            fontFamily: "ParaFace",
            fontSizePt: 18,
            fontWeight: 700, // set only here → must beat the 400 default
            italic: false,
            underline: false,
            strikethrough: false,
            color: "#111111",
          },
        },
        character: {
          "para-char": {
            id: "para-char",
            name: "Paragraph character",
            fontFamily: "ParaCharFace",
            fontSizePt: 10,
            italic: true, // beats the paragraph style's false
            color: "#222222",
            strikethrough: true,
          },
          "run-char": {
            id: "run-char",
            name: "Run character",
            fontFamily: "RunCharFace",
            fontSizePt: 14,
            underline: true, // beats the paragraph style's false
          },
        },
      },
      stories: {
        s1: { id: "s1", paragraphs: [{ id: "p1", styleId: "body", runs: [] }] },
      },
    });

    // Layers 1-4, no run override: run-char wins where it speaks, para-char fills the rest, and
    // the paragraph style only supplies what both character styles omit.
    expect(stripWarnings(doc, { text: "styled", styleId: "run-char" })).toEqual({
      fontFamily: "RunCharFace", // 4 > 3 > 2
      fontSizePt: 14, // 4 > 3 > 2
      fontWeight: 700, // 2 (only layer setting it) > 1
      italic: true, // 3 > 2
      underline: true, // 4 > 2
      strikethrough: true, // 3 (only layer setting it)
      color: "#222222", // 3 > 2 (run-char sets no colour, so para-char still contributes)
      letterSpacingPt: 0, // set by no layer → default
      textTransform: "none", // set by no layer → default
    });

    // Layer 5 on top of all four: the run's own fields win outright.
    expect(
      stripWarnings(doc, {
        text: "overridden",
        styleId: "run-char",
        fontFamily: "RunFace",
        fontSizePt: 9,
        italic: false,
        color: "#444444",
      }),
    ).toEqual({
      fontFamily: "RunFace", // 5 > 4
      fontSizePt: 9, // 5 > 4
      fontWeight: 700, // untouched by the run → 2 still wins
      italic: false, // 5 > 3
      underline: true, // untouched by the run → 4 still wins
      strikethrough: true, // untouched by the run → 3 still wins
      color: "#444444", // 5 > 3
      letterSpacingPt: 0, // set by no layer → default
      textTransform: "none", // set by no layer → default
    });
  });

  it("the two tracking/case fields ride the same cascade, one winner per field (#481)", () => {
    // Every layer sets a distinguishable value; each field's winner is named in the comment so a
    // resolver that drops one of the new fields fails here instead of in the layout.
    const doc = baseDoc({
      styles: {
        paragraph: {
          body: { id: "body", name: "Body", characterStyleId: "para-char", letterSpacingPt: 1 },
        },
        character: {
          "para-char": {
            id: "para-char",
            name: "Paragraph character",
            letterSpacingPt: 2,
            textTransform: "capitalize",
          },
          "run-char": { id: "run-char", name: "Run character", letterSpacingPt: 4 },
        },
      },
      stories: { s1: { id: "s1", paragraphs: [{ id: "p1", styleId: "body", runs: [] }] } },
    });

    const styled = stripWarnings(doc, { text: "styled", styleId: "run-char" });
    expect(styled.letterSpacingPt).toBe(4); // run-char > para-char > paragraph
    expect(styled.textTransform).toBe("capitalize"); // only para-char sets it

    const overridden = stripWarnings(doc, {
      text: "run override",
      styleId: "run-char",
      letterSpacingPt: 6,
      textTransform: "uppercase",
    });
    expect(overridden.letterSpacingPt).toBe(6); // the run's own field wins outright
    expect(overridden.textTransform).toBe("uppercase");
  });

  it("run overrides with no run character style sit above the paragraph cascade", () => {
    const doc = cascadeDoc();
    const resolved = stripWarnings(doc, { text: "direct", fontSizePt: 22, fontWeight: 700 });
    expect(resolved.fontSizePt).toBe(22);
    expect(resolved.fontWeight).toBe(700);
    expect(resolved.fontFamily).toBe("ParaCharFace");
    expect(resolved.italic).toBe(true);
    expect(resolved.color).toBe("#222222");
  });

  it("a paragraph style without characterStyleId uses its own fields, then the run style", () => {
    const doc = baseDoc({
      styles: {
        paragraph: { body: { id: "body", name: "Body", fontFamily: "OldFace" } },
        character: { accent: { id: "accent", name: "Accent", color: "#00ff00" } },
      },
      stories: {
        s1: { id: "s1", paragraphs: [{ id: "p1", styleId: "body", runs: [] }] },
      },
    });
    const resolved = stripWarnings(doc, { text: "legacy", styleId: "accent" });
    expect(resolved.fontFamily).toBe("OldFace");
    expect(resolved.color).toBe("#00ff00");
    expect(resolved.fontSizePt).toBe(CHARACTER_STYLE_DEFAULTS.fontSizePt);
  });

  it("falls back to the documented defaults when no layer supplies a value", () => {
    const doc = baseDoc({
      stories: { s1: { id: "s1", paragraphs: [{ id: "p1", runs: [] }] } },
    });
    expect(stripWarnings(doc, { text: "bare" })).toEqual({ ...CHARACTER_STYLE_DEFAULTS });
  });

  it("is pure: repeated calls are deep-equal and the document is not mutated", () => {
    const doc = cascadeDoc();
    const snapshot = JSON.parse(JSON.stringify(doc)) as Document;
    const paragraph = paragraphOf(doc);
    const first = resolveRunStyle(doc, paragraph, { text: "x" });
    const second = resolveRunStyle(doc, paragraph, { text: "x" });
    expect(first).toEqual(second);
    expect(doc).toEqual(snapshot);
  });

  it("reports dangling style ids instead of silently ignoring them", () => {
    const doc = baseDoc({
      styles: {
        paragraph: { body: { id: "body", name: "Body", characterStyleId: "gone" } },
      },
      stories: {
        s1: { id: "s1", paragraphs: [{ id: "p1", styleId: "body", runs: [] }] },
      },
    });
    const paragraph = paragraphOf(doc);

    const fromParagraphStyle = resolveRunStyle(doc, paragraph, { text: "a" });
    expect(fromParagraphStyle.warnings).toEqual([
      expect.objectContaining({ code: "missing-character-style", styleId: "gone" }),
    ]);

    const fromRun = resolveRunStyle(doc, paragraph, { text: "b", styleId: "nope" });
    expect(fromRun.warnings.map((warning) => warning.styleId)).toEqual(["gone", "nope"]);
  });

  it("reports a missing paragraph style and still applies the run override", () => {
    const doc = baseDoc();
    const resolved = resolveRunStyle(
      doc,
      { id: "p1", styleId: "ghost", runs: [] },
      { text: "x", color: "#abcdef" },
    );
    expect(resolved.color).toBe("#abcdef");
    expect(resolved.warnings).toEqual([
      expect.objectContaining({ code: "missing-paragraph-style", styleId: "ghost" }),
    ]);
  });
});
