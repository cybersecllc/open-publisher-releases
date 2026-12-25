import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document, type DocumentInput } from "@opub/core";
import {
  BUNDLED_FONTS,
  loadFontRegistry,
  type FontRegistry,
  type FontBinaryLoader,
} from "@opub/templates";

import {
  BULLET_GLYPH,
  ENGINE_DEFAULTS,
  layoutDocument,
  measureRun,
  resolveListMarkers,
  resolveParagraphStyle,
  resolveRunStyles,
  type ListMarker,
  type ResolvedRunStyle,
} from "../src/index.js";

const PAGE_SETUP = {
  widthPt: 612,
  heightPt: 792,
  facingPages: false,
  margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
  bleedPt: 0,
  columns: { count: 1, gutterPt: 12 },
};

/** A valid one-page document around the given styles and stories. */
function makeDoc(parts: {
  styles?: DocumentInput["styles"];
  stories: DocumentInput["stories"];
  objects?: DocumentInput["pages"][number]["objects"];
}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-styles",
    title: "Styles",
    displayUnit: "pt",
    pageSetup: PAGE_SETUP,
    styles: parts.styles ?? { paragraph: {}, character: {} },
    stories: parts.stories,
    masterPages: {},
    pages: [{ id: "pg-1", objects: parts.objects ?? [] }],
    assets: {},
  });
}

type StoryInput = DocumentInput["stories"][string];
type ParagraphInput = StoryInput["paragraphs"][number];
type RunInput = ParagraphInput["runs"][number];

function para(
  id: string,
  runs: RunInput[],
  extra: Omit<Partial<ParagraphInput>, "id" | "runs"> = {},
): ParagraphInput {
  return { id, runs, ...extra };
}

function styleAt(styles: ResolvedRunStyle[], index: number): ResolvedRunStyle {
  const style = styles[index];
  if (!style) throw new Error(`no run style at index ${index}`);
  return style;
}

function markerAt(markers: ListMarker[], index: number): ListMarker {
  const marker = markers[index];
  if (!marker) throw new Error(`no marker at index ${index}`);
  return marker;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const defaults = { ...ENGINE_DEFAULTS, warnings: [] };

describe("style resolution", () => {
  it("fills every field from the documented engine defaults", () => {
    const doc = makeDoc({
      stories: { s1: { id: "s1", paragraphs: [para("p1", [{ text: "Hi" }])] } },
    });

    expect(resolveRunStyles(doc, doc.stories.s1!.paragraphs[0]!)).toEqual([defaults]);
    expect(resolveParagraphStyle(doc, doc.stories.s1!.paragraphs[0]!)).toEqual({
      lineHeight: ENGINE_DEFAULTS.lineHeight,
      align: ENGINE_DEFAULTS.align,
      spaceBeforePt: ENGINE_DEFAULTS.spaceBeforePt,
      spaceAfterPt: ENGINE_DEFAULTS.spaceAfterPt,
      firstLineIndentPt: ENGINE_DEFAULTS.firstLineIndentPt,
      listType: ENGINE_DEFAULTS.listType,
      dropCapLines: ENGINE_DEFAULTS.dropCapLines,
      warnings: [],
    });
  });

  it("cascades paragraph style then paragraph override", () => {
    const doc = makeDoc({
      styles: {
        paragraph: {
          body: {
            id: "body",
            name: "Body",
            align: "justify",
            lineHeight: 1.3,
            spaceAfterPt: 6,
            firstLineIndentPt: 12,
          },
        },
        character: {},
      },
      stories: {
        s1: {
          id: "s1",
          paragraphs: [
            para("p1", [{ text: "Body" }], { styleId: "body" }),
            para("p2", [{ text: "Centered" }], {
              styleId: "body",
              align: "center",
              spaceBeforePt: 8,
            }),
          ],
        },
      },
    });
    const [first, second] = doc.stories.s1!.paragraphs;

    expect(resolveParagraphStyle(doc, first!)).toMatchObject({
      align: "justify",
      lineHeight: 1.3,
      spaceAfterPt: 6,
      spaceBeforePt: 0,
      firstLineIndentPt: 12,
    });
    // Paragraph override wins over the named style, and unset fields still inherit from it.
    expect(resolveParagraphStyle(doc, second!)).toMatchObject({
      align: "center",
      lineHeight: 1.3,
      spaceAfterPt: 6,
      spaceBeforePt: 8,
      firstLineIndentPt: 12,
    });
  });

  it("cascades named character style then run override", () => {
    const doc = makeDoc({
      styles: {
        paragraph: {},
        character: {
          accent: {
            id: "accent",
            name: "Accent",
            fontFamily: "Lora",
            fontSizePt: 18,
            fontWeight: 700,
            italic: true,
            underline: true,
            color: "#112233",
          },
        },
      },
      stories: {
        s1: {
          id: "s1",
          paragraphs: [
            para("p1", [
              { text: "styled", styleId: "accent" },
              { text: "overridden", styleId: "accent", fontSizePt: 9, italic: false },
            ]),
          ],
        },
      },
    });

    const [styled, overridden] = resolveRunStyles(doc, doc.stories.s1!.paragraphs[0]!);

    expect(styled).toMatchObject({
      fontFamily: "Lora",
      fontSizePt: 18,
      fontWeight: 700,
      italic: true,
      underline: true,
      strikethrough: false,
      color: "#112233",
    });
    // Run overrides win, including an explicit `false` against an inherited `true`.
    expect(overridden).toMatchObject({
      fontFamily: "Lora",
      fontSizePt: 9,
      fontWeight: 700,
      italic: false,
      underline: true,
      color: "#112233",
    });
  });

  it("cascades the paragraph style's character fields and its named character style", () => {
    const doc = makeDoc({
      styles: {
        paragraph: {
          heading: {
            id: "heading",
            name: "Heading",
            fontFamily: "Lora",
            fontSizePt: 20,
            characterStyleId: "display",
          },
        },
        character: {
          display: {
            id: "display",
            name: "Display",
            fontSizePt: 24,
            fontWeight: 700,
            color: "#112233",
          },
        },
      },
      stories: {
        s1: {
          id: "s1",
          paragraphs: [para("p1", [{ text: "Title" }], { styleId: "heading" })],
        },
      },
    });

    const [style] = resolveRunStyles(doc, doc.stories.s1!.paragraphs[0]!);

    // Falls through every layer: family from the paragraph style, then the named character style
    // overrides size, weight and colour, field by field.
    expect(style).toMatchObject({
      fontFamily: "Lora",
      fontSizePt: 24,
      fontWeight: 700,
      italic: false,
      underline: false,
      strikethrough: false,
      color: "#112233",
    });
  });

  it("treats undefined as inherit: removing a run override restores the inherited value", () => {
    const overridden = makeDoc({
      styles: {
        paragraph: {},
        character: {
          accent: { id: "accent", name: "Accent", fontSizePt: 24, italic: true, color: "#445566" },
        },
      },
      stories: {
        s1: {
          id: "s1",
          paragraphs: [
            para("p1", [
              {
                text: "x",
                styleId: "accent",
                fontSizePt: 30,
                fontFamily: "Lora",
                italic: false,
                underline: true,
                color: "#abcdef",
              },
            ]),
          ],
        },
      },
    });
    const clean = makeDoc({
      styles: overridden.styles,
      stories: { s1: { id: "s1", paragraphs: [para("p1", [{ text: "x", styleId: "accent" }])] } },
    });

    const beforeOverride = styleAt(
      resolveRunStyles(overridden, overridden.stories.s1!.paragraphs[0]!),
      0,
    );
    const inherited = styleAt(resolveRunStyles(clean, clean.stories.s1!.paragraphs[0]!), 0);
    expect(beforeOverride).not.toEqual(inherited);

    const withOverride = structuredClone(overridden.stories.s1!.paragraphs[0]!);
    const run = withOverride.runs[0]!;
    delete run.fontSizePt;
    delete run.fontFamily;
    delete run.italic;
    delete run.underline;
    delete run.color;

    const afterRemoval = styleAt(resolveRunStyles(overridden, withOverride), 0);
    expect(afterRemoval).toEqual(inherited);
    expect(afterRemoval).toMatchObject({
      fontSizePt: 24,
      fontFamily: "Inter",
      italic: true,
      underline: false,
      color: "#445566",
    });
  });

  it("keeps paragraph properties out of reach of run formatting", () => {
    const doc = makeDoc({
      styles: {
        paragraph: { body: { id: "body", name: "Body", align: "right", lineHeight: 1.75 } },
        character: {
          loud: { id: "loud", name: "Loud", fontSizePt: 40, fontWeight: 700 },
        },
      },
      stories: {
        s1: {
          id: "s1",
          paragraphs: [
            para(
              "p1",
              [
                { text: "a", styleId: "loud" },
                { text: "b", fontFamily: "Lora" },
              ],
              {
                styleId: "body",
              },
            ),
          ],
        },
      },
    });

    const [loud, plain] = resolveRunStyles(doc, doc.stories.s1!.paragraphs[0]!);

    expect(loud!.align).toBe("right");
    expect(loud!.lineHeight).toBe(1.75);
    expect(plain!.align).toBe("right");
    expect(plain!.lineHeight).toBe(1.75);
    // The character style changed only character values.
    expect(loud!.fontSizePt).toBe(40);
    expect(plain!.fontSizePt).toBe(ENGINE_DEFAULTS.fontSizePt);
  });

  it("changes every paragraph when a named style changes", () => {
    // `ParagraphStyle` carries no character fields in the schema (see styles.ts), so a font-size
    // edit is expressed as a named *character* style shared by both paragraphs; the paragraph
    // style's own lineHeight is asserted in the same story.
    const makeStoryDoc = (fontSizePt: number, lineHeight: number) =>
      makeDoc({
        styles: {
          paragraph: { body: { id: "body", name: "Body", lineHeight } },
          character: { small: { id: "small", name: "Small", fontSizePt } },
        },
        stories: {
          s1: {
            id: "s1",
            paragraphs: [
              para("p1", [{ text: "one", styleId: "small" }], { styleId: "body" }),
              para("p2", [{ text: "two", styleId: "small" }], { styleId: "body" }),
            ],
          },
        },
      });

    const before = makeStoryDoc(9, 1.2);
    const after = makeStoryDoc(14, 1.8);

    const sizesBefore = before.stories.s1!.paragraphs.map(
      (paragraph) => styleAt(resolveRunStyles(before, paragraph), 0).fontSizePt,
    );
    const sizesAfter = after.stories.s1!.paragraphs.map(
      (paragraph) => styleAt(resolveRunStyles(after, paragraph), 0).fontSizePt,
    );
    expect(sizesBefore).toEqual([9, 9]);
    expect(sizesAfter).toEqual([14, 14]);

    const linesBefore = before.stories.s1!.paragraphs.map(
      (paragraph) => resolveParagraphStyle(before, paragraph).lineHeight,
    );
    const linesAfter = after.stories.s1!.paragraphs.map(
      (paragraph) => resolveParagraphStyle(after, paragraph).lineHeight,
    );
    expect(linesBefore).toEqual([1.2, 1.2]);
    expect(linesAfter).toEqual([1.8, 1.8]);
  });

  it("reports an unknown paragraph style id instead of ignoring it", () => {
    const doc = makeDoc({
      stories: {
        s1: {
          id: "s1",
          paragraphs: [para("p1", [{ text: "x" }], { styleId: "missing-body" })],
        },
      },
    });
    const paragraph = doc.stories.s1!.paragraphs[0]!;

    const resolved = resolveParagraphStyle(doc, paragraph);
    expect(resolved.align).toBe(ENGINE_DEFAULTS.align);
    expect(resolved.warnings).toEqual([
      expect.objectContaining({
        code: "missing-paragraph-style",
        styleId: "missing-body",
        message: expect.stringContaining("missing-body"),
      }),
    ]);

    // The run-level view carries the same warning, so a caller only has to inspect one place.
    expect(styleAt(resolveRunStyles(doc, paragraph), 0).warnings).toEqual(resolved.warnings);
  });

  it("reports an unknown character style id and still applies run overrides", () => {
    const doc = makeDoc({
      stories: {
        s1: {
          id: "s1",
          paragraphs: [para("p1", [{ text: "x", styleId: "missing-accent", color: "#00ff00" }])],
        },
      },
    });

    const resolved = styleAt(resolveRunStyles(doc, doc.stories.s1!.paragraphs[0]!), 0);
    expect(resolved.color).toBe("#00ff00");
    expect(resolved.fontFamily).toBe(ENGINE_DEFAULTS.fontFamily);
    expect(resolved.warnings).toEqual([
      expect.objectContaining({
        code: "missing-character-style",
        styleId: "missing-accent",
        message: expect.stringContaining("missing-accent"),
      }),
    ]);
  });

  it("restarts numbering at 1 in every story", () => {
    const doc = makeDoc({
      styles: {
        paragraph: { steps: { id: "steps", name: "Steps", listType: "numbered" } },
        character: {},
      },
      stories: {
        "s-one": {
          id: "s-one",
          paragraphs: [
            para("a1", [{ text: "first" }], { styleId: "steps" }),
            para("a2", [{ text: "second" }], { styleId: "steps" }),
          ],
        },
        "s-two": {
          id: "s-two",
          paragraphs: [para("b1", [{ text: "third" }], { styleId: "steps" })],
        },
      },
    });

    const one = resolveListMarkers(doc, doc.stories["s-one"]!);
    const two = resolveListMarkers(doc, doc.stories["s-two"]!);

    expect(one.map((marker) => marker.ordinal)).toEqual([1, 2]);
    expect(one.map((marker) => marker.glyph)).toEqual(["1.", "2."]);
    expect(two.map((marker) => marker.ordinal)).toEqual([1]);
    expect(two.map((marker) => marker.glyph)).toEqual(["1."]);
  });

  it("marks bullets without an ordinal and resets numbering after a non-numbered paragraph", () => {
    const doc = makeDoc({
      stories: {
        s1: {
          id: "s1",
          paragraphs: [
            para("n1", [{ text: "one" }], { listType: "numbered" }),
            para("b1", [{ text: "bullet" }], { listType: "bullet" }),
            para("n2", [{ text: "again" }], { listType: "numbered" }),
            para("plain", [{ text: "prose" }]),
          ],
        },
      },
    });

    const markers = resolveListMarkers(doc, doc.stories.s1!);

    expect(markerAt(markers, 0)).toMatchObject({ paragraphId: "n1", ordinal: 1, glyph: "1." });
    expect(markerAt(markers, 1)).toEqual({
      paragraphId: "b1",
      listType: "bullet",
      ordinal: null,
      glyph: BULLET_GLYPH,
    });
    expect(markerAt(markers, 2)).toMatchObject({ paragraphId: "n2", ordinal: 1, glyph: "1." });
    expect(markerAt(markers, 3)).toEqual({
      paragraphId: "plain",
      listType: "none",
      ordinal: null,
      glyph: null,
    });
  });

  it("does not mutate its inputs and is deterministic", () => {
    const doc = makeDoc({
      styles: {
        paragraph: { body: { id: "body", name: "Body", align: "justify", listType: "numbered" } },
        character: { accent: { id: "accent", name: "Accent", fontSizePt: 16 } },
      },
      stories: {
        s1: {
          id: "s1",
          paragraphs: [
            para("p1", [{ text: "a", styleId: "accent" }, { text: "b" }], { styleId: "body" }),
          ],
        },
      },
    });
    const snapshot = structuredClone(doc);

    deepFreeze(doc);
    const paragraph = doc.stories.s1!.paragraphs[0]!;
    const first = resolveRunStyles(doc, paragraph);
    const second = resolveRunStyles(doc, paragraph);
    const markers = resolveListMarkers(doc, doc.stories.s1!);

    expect(doc).toEqual(snapshot);
    expect(second).toEqual(first);
    expect(markers).toHaveLength(1);
  });
});

describe("resolved values drive measurement", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const fontsDir = path.resolve(here, "..", "..", "templates", "fonts");
    const readFont: FontBinaryLoader = async (file) =>
      new Uint8Array(await readFile(path.join(fontsDir, file)));
    registry = await loadFontRegistry(BUNDLED_FONTS, readFont);
  });

  it("measures with the size the cascade resolved", () => {
    const doc = makeDoc({
      styles: {
        paragraph: {},
        character: {
          half: { id: "half", name: "Half", fontSizePt: 10 },
          double: { id: "double", name: "Double", fontSizePt: 20 },
        },
      },
      stories: {
        s1: {
          id: "s1",
          paragraphs: [
            para("p1", [
              { text: "Measure me", styleId: "half" },
              { text: "Measure me", styleId: "double" },
            ]),
          ],
        },
      },
    });

    const [half, double] = resolveRunStyles(doc, doc.stories.s1!.paragraphs[0]!);
    const font = registry.getFont({
      family: half!.fontFamily,
      weight: half!.fontWeight,
      style: "normal",
    });

    const small = measureRun(font, "Measure me", half!.fontSizePt);
    const large = measureRun(font, "Measure me", double!.fontSizePt);

    expect(small.glyphCount).toBe(large.glyphCount);
    expect(large.advancePt).toBeCloseTo(small.advancePt * 2, 6);
  });

  it("cascades a document-level character style into a run's metrics", () => {
    const doc = makeDoc({
      styles: {
        paragraph: {
          heading: {
            id: "heading",
            name: "Heading",
            characterStyleId: "display",
            lineHeight: 1.5,
          },
        },
        character: {
          display: {
            id: "display",
            name: "Display",
            fontFamily: "Lora",
            fontSizePt: 24,
            fontWeight: 700,
            italic: true,
            underline: true,
            color: "#112233",
          },
        },
      },
      stories: {
        s1: {
          id: "s1",
          paragraphs: [
            para(
              "p1",
              [{ text: "The quick brown fox jumps over the lazy dog and keeps running" }],
              { styleId: "heading" },
            ),
          ],
        },
      },
      objects: [{ id: "tf", type: "text", x: 54, y: 54, width: 400, height: 400, storyId: "s1" }],
    });

    const result = layoutDocument(doc, registry);
    const lines = result.frames[0]!.lines;
    expect(lines.length).toBeGreaterThanOrEqual(2);
    const run = lines[0]!.runs[0]!;

    // The document-level cascade reached the run: the character style on the paragraph style set
    // every character field, and the run carries it alongside the face it measured.
    expect(run.style).toMatchObject({
      fontFamily: "Lora",
      fontSizePt: 24,
      fontWeight: 700,
      italic: true,
      underline: true,
      color: "#112233",
    });
    expect(run.fontSizePt).toBe(24);
    expect(run.resolvedFace).toMatchObject({ family: "Lora", weight: 700, style: "italic" });

    // 24 pt text advances at twice the size the old engine-default-only cascade produced (the
    // small residual is the inter-word gap the contract keeps out of `runs[*].text`).
    const font = registry.getFont(run.resolvedFace);
    const atTwelve = measureRun(font, run.text, 12).advancePt;
    expect(run.widthPt / atTwelve).toBeCloseTo(2, 1);

    // Line pitch is the paragraph style's 1.5 × the cascaded 24 pt, not 1.5 × 12 pt.
    const secondBaseline = lines[1]!.baselineY;
    expect(secondBaseline - lines[0]!.baselineY).toBeCloseTo(36, 4);
  });
});
