import { describe, expect, it } from "vitest";
import {
  assertValidDocument,
  parseDocument,
  resolveRunStyle,
  validateDocument,
  type Document,
} from "@opub/core";

/**
 * A document authored against v1 of `docs/DOCUMENT_SCHEMA.md`, before issue #51: no
 * `characterStyleId`, no paragraph-style character fields, no star shapes. It must keep parsing,
 * validating and resolving exactly as it did, and parsing must not materialise the new optional
 * fields (so a round-trip of an old file is still an old file).
 */
const LEGACY_DOCUMENT = {
  schemaVersion: 1,
  id: "legacy-doc",
  title: "Legacy brochure",
  displayUnit: "pt",
  pageSetup: {
    widthPt: 612,
    heightPt: 792,
    facingPages: false,
    margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    bleedPt: 0,
    columns: { count: 1, gutterPt: 12 },
  },
  styles: {
    paragraph: {
      body: {
        id: "body",
        name: "Body",
        align: "left",
        lineHeight: 1.25,
        spaceBeforePt: 0,
        spaceAfterPt: 6,
        firstLineIndentPt: 0,
        listType: "none",
      },
      heading: { id: "heading", name: "Heading", align: "center", lineHeight: 1.1 },
    },
    character: {
      emphasis: { id: "emphasis", name: "Emphasis", fontWeight: 700, italic: true },
      accent: { id: "accent", name: "Accent", color: "#cc0000" },
    },
  },
  stories: {
    s1: {
      id: "s1",
      paragraphs: [
        { id: "p1", styleId: "heading", runs: [{ text: "Legacy" }] },
        {
          id: "p2",
          styleId: "body",
          runs: [{ text: "plain " }, { text: "bold italic", styleId: "emphasis" }],
        },
      ],
    },
  },
  masterPages: {},
  pages: [
    {
      id: "page-1",
      objects: [
        {
          id: "tf-1",
          type: "text",
          x: 54,
          y: 54,
          width: 400,
          height: 200,
          storyId: "s1",
        },
        {
          id: "poly-1",
          type: "shape",
          x: 60,
          y: 400,
          width: 100,
          height: 100,
          shapeKind: "polygon",
          polygonSides: 6,
          fillColor: "#3366cc",
        },
      ],
    },
  ],
  assets: {},
};

describe("legacy v1 documents (no characterStyleId, no star)", () => {
  it("still parses and satisfies every invariant", () => {
    const doc = parseDocument(LEGACY_DOCUMENT);
    expect(validateDocument(doc)).toEqual([]);
    expect(() => assertValidDocument(doc)).not.toThrow();
  });

  it("does not materialise the new optional fields", () => {
    const doc = parseDocument(LEGACY_DOCUMENT);
    const style = doc.styles.paragraph["body"]!;
    expect(style.characterStyleId).toBeUndefined();
    expect("characterStyleId" in style).toBe(false);
    expect("fontFamily" in style).toBe(false);
    expect(JSON.stringify(doc)).not.toContain("characterStyleId");
    expect(JSON.stringify(doc)).not.toContain("starPoints");
    expect(JSON.stringify(doc)).not.toContain("starInnerRadiusRatio");
  });

  it("resolves runs through the pre-#51 cascade, unchanged", () => {
    const doc = parseDocument(LEGACY_DOCUMENT);
    const paragraph = doc.stories["s1"]!.paragraphs[1]!;
    const plain = resolveRunStyle(doc, paragraph, paragraph.runs[0]!);
    expect(plain.fontFamily).toBe("Inter");
    expect(plain.fontSizePt).toBe(12);
    expect(plain.fontWeight).toBe(400);
    expect(plain.color).toBe("#000000");

    const emphasis = resolveRunStyle(doc, paragraph, paragraph.runs[1]!);
    expect(emphasis.fontWeight).toBe(700);
    expect(emphasis.italic).toBe(true);
    expect(emphasis.warnings).toEqual([]);
  });

  it("survives a JSON round-trip byte-for-byte", () => {
    const doc: Document = parseDocument(LEGACY_DOCUMENT);
    expect(parseDocument(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
  });
});
