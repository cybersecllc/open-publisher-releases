/**
 * Tests for the PDF soft-shadow painter (#223).
 *
 * pdf-lib has no blur primitive, so a soft shadow is painted as layered silhouettes of the object
 * grown by a share of the blur radius and faded to a share of the colour's alpha. These assertions
 * read the produced PDF back the way `gradient-fill.test.ts` does — the decoded content stream — and
 * check the operator facts a reader can verify:
 *
 *   1. a shadow adds one translucent silhouette per blur pass and the body still paints on top, so
 *      the object's own rectangle is the LAST `re` in the stream (a shadow never moves the object);
 *   2. the shadow's colour is painted (black here, distinct from the body's blue), and a document
 *      with no shadow carries none of it;
 *   3. a zero blur is one silhouette, not five — the pass count follows the blur, not a constant;
 *   4. an invisible body casts no shadow: the three-clause "nothing to paint" guard runs first, so an
 *      unfilled shape with a zero-width stroke stays completely unpainted.
 */
import { decodePDFRawStream, PDFArray, PDFDocument, PDFRawStream, PDFRef } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { parseDocument, type PageObjectInput, type Shadow } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const PAGE_WIDTH_PT = 612;
const PAGE_HEIGHT_PT = 792;

const BODY_X = 40;
const BODY_Y = 40;
const BODY_WIDTH = 120;
const BODY_HEIGHT = 80;

/**
 * The body rectangle as pdf-lib writes it: the translate its closed path is painted under, with y
 * already flipped to PDF space.
 */
const BODY_RECT = `1 0 0 1 ${BODY_X} ${PAGE_HEIGHT_PT - (BODY_Y + BODY_HEIGHT)} cm`;

const MEDIUM: Shadow = { offsetXPt: 2, offsetYPt: 4, blurPt: 8, color: "#00000040" };

function makeDoc(objects: readonly PageObjectInput[]): ReturnType<typeof parseDocument> {
  return parseDocument({
    schemaVersion: 1,
    id: "shadow-doc",
    title: "Soft shadows",
    displayUnit: "pt",
    pageSetup: {
      widthPt: PAGE_WIDTH_PT,
      heightPt: PAGE_HEIGHT_PT,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {},
    masterPages: {},
    pages: [{ id: "pg0", objects: [...objects] }],
    assets: {},
  });
}

const FILLED_RECT = {
  id: "card",
  type: "shape",
  shapeKind: "rect",
  x: BODY_X,
  y: BODY_Y,
  width: BODY_WIDTH,
  height: BODY_HEIGHT,
  fillColor: "#3366ff",
  strokeColor: null,
  strokeWidthPt: 0,
} satisfies PageObjectInput;

/** The decoded content stream of one page: literal PDF operators, in paint order. */
function contentStream(pdf: PDFDocument, pageIndex = 0): string {
  const contents = pdf.getPage(pageIndex).node.Contents();
  if (contents === undefined) return "";
  const streams: PDFRawStream[] = [];
  const collect = (value: unknown): void => {
    const resolved = value instanceof PDFRef ? pdf.context.lookup(value) : value;
    if (resolved instanceof PDFRawStream) streams.push(resolved);
  };
  if (contents instanceof PDFArray) {
    contents.asArray().forEach(collect);
  } else {
    collect(contents);
  }
  const decoder = new TextDecoder("latin1");
  return streams.map((stream) => decoder.decode(decodePDFRawStream(stream).decode())).join("\n");
}

/**
 * Every translate in the stream, in paint order.
 *
 * pdf-lib paints a rectangle as a closed path under a `cm` translate (`1 0 0 1 x y cm`), not as the
 * `re` shorthand, so the object's position is the translate the fills stand on.
 */
function translates(content: string): string[] {
  return (
    content
      .split("\n")
      .map((line) => line.trim())
      // pdf-lib emits identity translates around a path too; they carry no position.
      .filter(
        (line) => line.endsWith(" cm") && line.startsWith("1 0 0 1 ") && line !== "1 0 0 1 0 0 cm",
      )
  );
}

/** How many of the stream's fills paint `colour` (a pdf-lib `r g b rg` operand string). */
function colourFills(content: string, colour: string): number {
  let pending = false;
  let count = 0;
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (line === colour) {
      pending = true;
    } else if (line === "f") {
      if (pending) count += 1;
      pending = false;
    }
  }
  return count;
}

/** How many `f` (fill) operators the stream carries. */
function fillCount(content: string): number {
  return content.split("\n").filter((line) => line.trim() === "f").length;
}

async function exportDoc(doc: ReturnType<typeof parseDocument>): Promise<string> {
  const registry: FontRegistry = await loadTestRegistry();
  const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
    loadFont: readFontBinary,
  });
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  return contentStream(pdf);
}

async function exportStream(objects: readonly PageObjectInput[]): Promise<string> {
  return exportDoc(makeDoc(objects));
}

describe("PDF soft shadow (#223)", () => {
  it("paints one silhouette per blur pass and leaves the body rectangle last", async () => {
    const plain = await exportStream([FILLED_RECT]);
    const shadowed = await exportStream([{ ...FILLED_RECT, shadow: MEDIUM }]);
    // Five blur passes plus the body, against the body alone.
    expect(fillCount(shadowed)).toBe(fillCount(plain) + 5);
    // The object's own rectangle is the LAST thing painted, so the shadow never displaces it.
    expect(translates(shadowed).at(-1)).toBe(BODY_RECT);
    expect(translates(plain)).toEqual([BODY_RECT]);
    // Five silhouettes, each grown and offset, before that final body translate.
    expect(translates(shadowed)).toHaveLength(6);
    expect(translates(shadowed).slice(0, 5)).not.toContain(BODY_RECT);
  });

  it("paints the shadow's colour, and no shadow document carries it", async () => {
    const plain = await exportStream([FILLED_RECT]);
    const shadowed = await exportStream([{ ...FILLED_RECT, shadow: MEDIUM }]);
    // The body is blue; black is the shadow's, so its presence is the shadow's signature.
    expect(colourFills(shadowed, "0 0 0 rg")).toBe(5);
    expect(colourFills(plain, "0 0 0 rg")).toBe(0);
    expect(colourFills(plain, "0.2 0.4 1 rg")).toBe(1);
  });

  it("paints a single silhouette when the blur is zero", async () => {
    const plain = await exportStream([FILLED_RECT]);
    const hard = await exportStream([
      { ...FILLED_RECT, shadow: { offsetXPt: 4, offsetYPt: 4, blurPt: 0, color: "#00000040" } },
    ]);
    expect(fillCount(hard)).toBe(fillCount(plain) + 1);
  });

  it("does not paint a shadow for a body that paints nothing", async () => {
    const content = await exportStream([
      {
        ...FILLED_RECT,
        fillColor: null,
        strokeColor: null,
        strokeWidthPt: 0,
        shadow: MEDIUM,
      },
    ]);
    expect(fillCount(content)).toBe(0);
    expect(colourFills(content, "0 0 0 rg")).toBe(0);
  });

  it("shadows a text frame's box under its own fill", async () => {
    const frameDoc = (shadow: Shadow | null): ReturnType<typeof parseDocument> =>
      parseDocument({
        schemaVersion: 1,
        id: "shadow-frame-doc",
        title: "Shadowed frame",
        displayUnit: "pt",
        pageSetup: {
          widthPt: PAGE_WIDTH_PT,
          heightPt: PAGE_HEIGHT_PT,
          facingPages: false,
          margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
          bleedPt: 0,
          columns: { count: 1, gutterPt: 12 },
        },
        styles: { paragraph: {}, character: {} },
        stories: {
          "story-shadow": {
            id: "story-shadow",
            paragraphs: [{ id: "p1", runs: [{ text: "Hi" }] }],
          },
        },
        masterPages: {},
        pages: [
          {
            id: "pg0",
            objects: [
              {
                id: "frame-shadow",
                type: "text",
                x: BODY_X,
                y: BODY_Y,
                width: BODY_WIDTH,
                height: BODY_HEIGHT,
                storyId: "story-shadow",
                fillColor: "#ffffff",
                strokeColor: null,
                strokeWidthPt: 0,
                shadow,
              },
            ],
          },
        ],
        assets: {},
      });
    const plain = await exportDoc(frameDoc(null));
    const shadowed = await exportDoc(frameDoc(MEDIUM));
    expect(fillCount(shadowed)).toBe(fillCount(plain) + 5);
  });
});
