/**
 * Tests for page-object painting: shapes, images, tables, master pages and z-order.
 *
 * Assertions read the produced PDF back with independent readers: `pdf-lib` for the content stream
 * (decoded FlateDecode bytes, so operator order is checked literally) and the resource dictionary,
 * `pdfjs-dist` for extracted glyphs and their placement. Nothing here inspects the exporter's
 * internals, and the determinism checks compare SHA-256 over two complete exports.
 */
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFRawStream,
  decodePDFRawStream,
} from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type AssetEntry, type PageObjectInput, type Story } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";
import { rasterisePage } from "./raster.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

interface DocSpec {
  readonly pages: readonly (readonly PageObjectInput[])[];
  readonly masterPageIds?: readonly (string | undefined)[];
  readonly masterPages?: Record<
    string,
    { readonly id: string; readonly name: string; readonly objects: readonly PageObjectInput[] }
  >;
  readonly stories?: Record<string, Story>;
  readonly assets?: Record<string, AssetEntry>;
}

function makeDoc(spec: DocSpec): ReturnType<typeof parseDocument> {
  return parseDocument({
    schemaVersion: 1,
    id: "objects-doc",
    title: "Object painting",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: spec.stories ?? {},
    masterPages: spec.masterPages ?? {},
    pages: spec.pages.map((objects, index) => {
      const masterPageId = spec.masterPageIds?.[index];
      return {
        id: `pg${index}`,
        ...(masterPageId === undefined ? {} : { masterPageId }),
        objects,
      };
    }),
    assets: spec.assets ?? {},
  });
}

function storyOf(id: string, text: string, fontSizePt = 12): Story {
  return {
    id,
    paragraphs: [{ id: `${id}-p`, lineHeight: 1.5, runs: [{ text, fontSizePt }] }],
  };
}

function textFrame(
  id: string,
  storyId: string,
  x: number,
  y: number,
  width: number,
  height: number,
): PageObjectInput {
  return { id, type: "text", x, y, width, height, storyId };
}

function pngAsset(id: string): AssetEntry {
  return {
    id,
    filename: `${id}.png`,
    mimeType: "image/png",
    widthPx: 2,
    heightPx: 2,
    sha256: "a".repeat(64),
  };
}

// ---------------------------------------------------------------------------------------------
// A tiny deterministic PNG encoder (2×2, RGB) — no binary fixture needed.
// ---------------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, data.length);
  const typeBytes = new TextEncoder().encode(type);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(concatBytes(typeBytes, data)));
  return concatBytes(length, typeBytes, data, crc);
}

/** A 2×2 RGB PNG filled with one colour. Deterministic bytes for the same colour. */
function makePng(red: number, green: number, blue: number): Uint8Array {
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, 2);
  view.setUint32(4, 2);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: truecolour
  const pixel = [red, green, blue];
  const raw = new Uint8Array(2 * (1 + 2 * 3));
  for (let row = 0; row < 2; row += 1) {
    const base = row * 7;
    raw[base] = 0; // filter: none
    for (let column = 0; column < 2; column += 1) {
      raw.set(pixel, base + 1 + column * 3);
    }
  }
  return concatBytes(
    signature,
    pngChunk("IHDR", header),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array()),
  );
}

// ---------------------------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------------------------

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The decoded content stream of one page: literal PDF operators, in paint order. */
function contentStream(pdf: PDFDocument, pageIndex = 0): string {
  const page = pdf.getPage(pageIndex);
  const contents = page.node.Contents();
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

interface StrokeLine {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

/**
 * Every stroked *single-segment* path in a content stream, as literal PDF-space segments.
 *
 * pdf-lib emits a `drawLine` as `x y m` then `x y m` again then `x y l` then `S`, so the last `m`
 * before the `l` is the segment's start. Paths of several segments (the table's border box, a
 * closed rectangle) are excluded: they are outlines, not the interior rules this test reads.
 */
function strokedLines(content: string): StrokeLine[] {
  const lines: StrokeLine[] = [];
  let start: { x: number; y: number } | undefined;
  let segments: StrokeLine[] = [];
  let closed = false;
  for (const raw of content.split("\n")) {
    const tokens = raw.trim().split(/\s+/);
    const operator = tokens[tokens.length - 1];
    if (operator === "m" && tokens.length === 3) {
      start = { x: Number(tokens[0]), y: Number(tokens[1]) };
      continue;
    }
    if (operator === "l" && start !== undefined) {
      segments.push({
        x1: start.x,
        y1: start.y,
        x2: Number(tokens[0]),
        y2: Number(tokens[1]),
      });
      start = { x: Number(tokens[0]), y: Number(tokens[1]) };
      continue;
    }
    if (operator === "h") {
      closed = true;
      continue;
    }
    if (operator === "S") {
      const only = segments[0];
      if (!closed && segments.length === 1 && only !== undefined) lines.push(only);
      segments = [];
      closed = false;
      start = undefined;
    }
  }
  return lines;
}

interface TextItem {
  readonly str: string;
  readonly x: number;
  readonly y: number;
}

async function extractText(bytes: Uint8Array, pageNumber = 1): Promise<TextItem[]> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const items: TextItem[] = [];
    for (const item of content.items) {
      if ("str" in item && item.str.length > 0) {
        items.push({
          str: item.str,
          x: item.transform[4] as number,
          y: item.transform[5] as number,
        });
      }
    }
    return items;
  } finally {
    await task.destroy();
  }
}

describe("page objects", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("paints rectangles, ellipses and lines with fill, stroke and rotation", async () => {
    const doc = makeDoc({
      pages: [
        [
          {
            id: "rect",
            type: "shape",
            shapeKind: "rect",
            x: 50,
            y: 50,
            width: 100,
            height: 40,
            fillColor: "#ff0000",
            strokeColor: "#0000ff",
            strokeWidthPt: 3,
          },
          {
            id: "ellipse",
            type: "shape",
            shapeKind: "ellipse",
            x: 200,
            y: 50,
            width: 80,
            height: 40,
            fillColor: "#00ff00",
          },
          {
            id: "line",
            type: "shape",
            shapeKind: "line",
            x: 50,
            y: 150,
            width: 100,
            height: 0,
            strokeColor: "#000000",
            strokeWidthPt: 2,
          },
          {
            id: "rotated",
            type: "shape",
            shapeKind: "rect",
            x: 300,
            y: 150,
            width: 60,
            height: 30,
            fillColor: "#123456",
            rotationDeg: 90,
          },
          {
            id: "hidden",
            type: "shape",
            shapeKind: "rect",
            x: 400,
            y: 300,
            width: 50,
            height: 50,
            fillColor: "#abcdef",
            visible: false,
          },
        ],
      ],
    });

    const pdf = await PDFDocument.load(await exportToPdf(doc, layoutDocument(doc, registry)));
    const content = contentStream(pdf);

    // Fill and stroke colours and widths come through verbatim.
    expect(content).toContain("1 0 0 rg");
    expect(content).toContain("0 0 1 RG");
    expect(content).toContain("3 w");
    expect(content).toContain("0 1 0 rg");
    expect(content).toContain("2 w");

    // An ellipse is four Bézier curves; a rectangle is straight segments only.
    expect(content.match(/ c$/gm)?.length ?? 0).toBeGreaterThanOrEqual(4);

    // 90° clockwise on the page is a −90° PDF matrix: [~0 −1 1 ~0].
    expect(content).toMatch(/-1 1 0(?:\.\d+)? 0 0 cm/);

    // A hidden object is in the document but never painted.
    expect(content).not.toContain("0.6705882352941176 0.803921568627451 0.9333333333333333 rg");
  });

  it("carries a text frame's opacity onto its decoration strokes", async () => {
    const doc = makeDoc({
      pages: [
        [
          {
            id: "tf",
            type: "text",
            x: 72,
            y: 72,
            width: 468,
            height: 200,
            storyId: "s",
            opacity: 0.5,
          },
        ],
      ],
      stories: {
        s: {
          id: "s",
          paragraphs: [
            {
              id: "p",
              lineHeight: 1.5,
              runs: [{ text: "Underlined", fontSizePt: 12, underline: true }],
            },
          ],
        },
      },
    });
    const layout = layoutDocument(doc, registry);
    expect(layout.frames[0]?.lines.flatMap((line) => line.decorations).length).toBeGreaterThan(0);

    const content = contentStream(
      await PDFDocument.load(await exportToPdf(doc, layout, FONT_OPTIONS)),
    );

    // The glyph run and the underline rule each carry their own 0.5 opacity graphics state; the
    // decoration used to be stroked fully opaque.
    expect(content.match(/\/GS-?\d+ gs/g)?.length ?? 0).toBe(2);
  });

  it("paints no stroke on a polygon whose stroke width is zero", async () => {
    const doc = makeDoc({
      pages: [
        [
          {
            id: "poly",
            type: "shape",
            shapeKind: "polygon",
            polygonSides: 5,
            x: 100,
            y: 100,
            width: 100,
            height: 100,
            fillColor: "#00ff00",
            strokeColor: "#ff0000",
            strokeWidthPt: 0,
          },
        ],
      ],
    });

    const content = contentStream(
      await PDFDocument.load(await exportToPdf(doc, layoutDocument(doc, registry))),
    );

    // The fill still paints; a zero-width stroke must not fall back to a hairline border.
    expect(content).toContain("0 1 0 rg");
    expect(content).not.toContain("1 0 0 RG");
  });

  it("embeds an image asset and places it at the frame geometry", async () => {
    const png = makePng(255, 0, 0);
    const doc = makeDoc({
      pages: [
        [
          {
            id: "photo",
            type: "image",
            x: 100,
            y: 200,
            width: 100,
            height: 50,
            assetId: "img1",
            fit: "stretch",
          },
        ],
      ],
      assets: { img1: pngAsset("img1") },
    });

    const layout = layoutDocument(doc, registry);
    const bytes = await exportToPdf(doc, layout, { ...FONT_OPTIONS, images: { img1: png } });
    const pdf = await PDFDocument.load(bytes);
    const content = contentStream(pdf);

    // drawImage emits translate → rotate → scale: the frame's bottom-left corner and size.
    expect(content).toContain("1 0 0 1 100 542 cm");
    expect(content).toContain("100 0 0 50 0 0 cm");

    const xobjects = pdf.getPage(0).node.Resources()?.lookup(PDFName.of("XObject"), PDFDict);
    expect(xobjects).toBeInstanceOf(PDFDict);
    const names = (xobjects as PDFDict).keys();
    expect(names).toHaveLength(1);
    const imageRef = (xobjects as PDFDict).get(names[0] as PDFName);
    const resolved = imageRef instanceof PDFRef ? pdf.context.lookup(imageRef) : imageRef;
    // An image XObject is a stream; its dictionary carries the image's own fields.
    const imageDict = resolved instanceof PDFRawStream ? resolved.dict : resolved;
    expect(imageDict).toBeInstanceOf(PDFDict);
    expect(((imageDict as PDFDict).lookup(PDFName.of("Subtype")) as PDFName).decodeText()).toBe(
      "Image",
    );
    expect((imageDict as PDFDict).lookup(PDFName.of("Width"), PDFNumber).asNumber()).toBe(2);

    // A Map source produces the same bytes as the record form.
    const viaMap = await exportToPdf(doc, layout, {
      ...FONT_OPTIONS,
      images: new Map([["img1", png]]),
    });
    expect(sha256(viaMap)).toBe(sha256(bytes));

    // Same bytes in → same bytes out; different pixels → different bytes.
    const again = await exportToPdf(doc, layout, { ...FONT_OPTIONS, images: { img1: png } });
    expect(sha256(again)).toBe(sha256(bytes));
    const blue = makePng(0, 0, 255);
    const changed = await exportToPdf(doc, layout, { ...FONT_OPTIONS, images: { img1: blue } });
    expect(sha256(changed)).not.toBe(sha256(bytes));
  });

  it("wraps an image with alt text in a /Figure marked-content sequence (#494)", async () => {
    const png = makePng(255, 0, 0);
    const image = (altText?: string) =>
      makeDoc({
        pages: [
          [
            {
              id: "photo",
              type: "image",
              x: 100,
              y: 200,
              width: 100,
              height: 50,
              assetId: "img1",
              fit: "stretch",
              ...(altText === undefined ? {} : { altText }),
            },
          ],
        ],
        assets: { img1: pngAsset("img1") },
      });

    const withAlt = await (async () => {
      const doc = image("A red square");
      const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
        ...FONT_OPTIONS,
        images: { img1: png },
      });
      return contentStream(await PDFDocument.load(bytes));
    })();
    const withoutAlt = await (async () => {
      const doc = image();
      const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
        ...FONT_OPTIONS,
        images: { img1: png },
      });
      return contentStream(await PDFDocument.load(bytes));
    })();

    // Tagging is on by default (#494 M10.1c), so the figure sequence also carries its MCID; the
    // alt text is what #494 originally pinned and must still be present and escaped.
    expect(withAlt).toMatch(/\/Figure\s*<<\s*\/MCID\s+\d+\s*\/Alt\s*\(A red square\)\s*>>\s*BDC/);
    expect(withAlt).toContain("EMC");
    // The image paint sits inside the marked-content sequence, not outside it.
    expect(withAlt.indexOf("BDC")).toBeLessThan(withAlt.indexOf(" cm"));
    expect(withoutAlt).not.toContain("/Alt");
    expect(withoutAlt).not.toContain("BDC");
  });

  it("erases the image overflow on a cover fit and honours rotation", async () => {
    const png = makePng(255, 255, 255);
    const coverDoc = makeDoc({
      pages: [
        [
          {
            id: "photo",
            type: "image",
            x: 100,
            y: 200,
            width: 100,
            height: 50,
            assetId: "img1",
            fit: "cover",
          },
        ],
      ],
      assets: { img1: pngAsset("img1") },
    });
    const coverBytes = await exportToPdf(coverDoc, layoutDocument(coverDoc, registry), {
      ...FONT_OPTIONS,
      images: { img1: png },
    });
    // A 1:1 image in a 2:1 frame scales to 100×100; the overflow is clipped with W n.
    expect(contentStream(await PDFDocument.load(coverBytes))).toMatch(/\bW\nn\b/);

    // Clipping operators present is not evidence that ink landed: drawRaster once pushed a
    // translate/rotate for the clip and then drew in page space inside it, so cover-fit images
    // rendered completely blank. Rasterise and count coloured pixels inside the frame box.
    const red = makePng(200, 0, 0);
    const redBytes = await exportToPdf(coverDoc, layoutDocument(coverDoc, registry), {
      ...FONT_OPTIONS,
      images: { img1: red },
    });
    const raster = await rasterisePage(redBytes);
    let coloured = 0;
    for (let y = 200; y < 250; y += 1) {
      for (let x = 100; x < 200; x += 1) {
        const index = (y * raster.width + x) * 4;
        const [r, g, b] = [raster.data[index], raster.data[index + 1], raster.data[index + 2]];
        if ((r as number) > 120 && (g as number) < 80 && (b as number) < 80) coloured += 1;
      }
    }
    expect(coloured).toBeGreaterThan(4000); // most of the 100×50 frame is red

    const rotatedDoc = makeDoc({
      pages: [
        [
          {
            id: "photo",
            type: "image",
            x: 100,
            y: 200,
            width: 100,
            height: 50,
            assetId: "img1",
            fit: "stretch",
            rotationDeg: 45,
          },
        ],
      ],
      assets: { img1: pngAsset("img1") },
    });
    const rotatedBytes = await exportToPdf(rotatedDoc, layoutDocument(rotatedDoc, registry), {
      ...FONT_OPTIONS,
      images: { img1: png },
    });
    // 45° clockwise on the page → a −45° PDF matrix. Compared numerically: the last digit of
    // sin/cos(45°) depends on which helper computed it (−0.7071067811865475 vs …476), and an exact
    // string compare fails for a 1e-16 difference that renders identically.
    const matrixLine = contentStream(await PDFDocument.load(rotatedBytes))
      .split("\n")
      .find((line) => /^-?[\d.]+ -?[\d.]+ -?[\d.]+ -?[\d.]+ 0 0 cm$/.test(line.trim()));
    expect(matrixLine).toBeDefined();
    const [a, b, c, d] = (matrixLine as string).trim().split(" ").map(Number);
    expect(a).toBeCloseTo(Math.SQRT1_2, 12);
    expect(b).toBeCloseTo(-Math.SQRT1_2, 12);
    expect(c).toBeCloseTo(Math.SQRT1_2, 12);
    expect(d).toBeCloseTo(Math.SQRT1_2, 12);
  });

  it("fails clearly when image bytes are missing", async () => {
    const doc = makeDoc({
      pages: [
        [
          {
            id: "photo",
            type: "image",
            x: 0,
            y: 0,
            width: 10,
            height: 10,
            assetId: "img1",
          },
        ],
      ],
      assets: { img1: pngAsset("img1") },
    });
    await expect(exportToPdf(doc, layoutDocument(doc, registry))).rejects.toThrow(
      /needs image bytes for asset "img1"/,
    );
  });

  it("skips hidden objects entirely, including an image whose bytes were never supplied", async () => {
    // `visible: false` is an authoring decision the reader never sees, so it must be a decision the
    // exporter honours: no ink, no glyphs, and no demand for the bytes of a hidden image (which
    // would otherwise make hiding an image fail an export for a picture that is not printed).
    const doc = makeDoc({
      pages: [
        [
          {
            id: "visible-box",
            type: "shape",
            shapeKind: "rect",
            x: 10,
            y: 10,
            width: 50,
            height: 50,
            fillColor: "#0000ff",
            strokeColor: null,
            strokeWidthPt: 0,
          },
          {
            id: "hidden-box",
            type: "shape",
            shapeKind: "rect",
            x: 80,
            y: 10,
            width: 50,
            height: 50,
            fillColor: "#00ff00",
            strokeColor: null,
            strokeWidthPt: 0,
            visible: false,
          },
          {
            id: "hidden-text",
            type: "text",
            x: 10,
            y: 200,
            width: 300,
            height: 100,
            storyId: "body",
            visible: false,
          },
          {
            id: "hidden-photo",
            type: "image",
            x: 10,
            y: 400,
            width: 100,
            height: 50,
            assetId: "img1",
            visible: false,
          },
        ],
      ],
      stories: { body: storyOf("body", "Never printed") },
      assets: { img1: pngAsset("img1") },
    });

    const layout = layoutDocument(doc, registry);
    // No `images` / `loadImage`: the hidden image's bytes are not required for this export.
    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes);
    const content = contentStream(pdf);

    expect(content).toContain("0 0 1 rg"); // the visible rectangle
    expect(content).not.toContain("0 1 0 rg"); // the hidden rectangle
    expect(content).not.toMatch(/\bDo\b/); // no image XObject is ever painted
    expect(await extractText(bytes)).toEqual([]);

    // Flip the same objects visible and the export paints them, so the assertions above are about
    // `visible`, not about a fixture that cannot paint at all.
    const shown = makeDoc({
      pages: [
        [
          {
            id: "hidden-photo",
            type: "image",
            x: 10,
            y: 400,
            width: 100,
            height: 50,
            assetId: "img1",
          },
        ],
      ],
      assets: { img1: pngAsset("img1") },
    });
    const shownBytes = await exportToPdf(shown, layoutDocument(shown, registry), {
      ...FONT_OPTIONS,
      images: { img1: makePng(255, 0, 0) },
    });
    expect(contentStream(await PDFDocument.load(shownBytes))).toMatch(/\bDo\b/);
  });

  it("renders table cells as rows and columns without re-wrapping", async () => {
    const doc = makeDoc({
      pages: [
        [
          {
            id: "table",
            type: "table",
            x: 40,
            y: 100,
            width: 200,
            height: 48,
            rows: 2,
            cols: 2,
            colWidthsPt: [100, 100],
            rowHeightsPt: [24, 24],
            cells: [
              [{ text: "Head A" }, { text: "Head B" }],
              [{ text: "C1" }, { text: "C2" }],
            ],
            borderColor: "#333333",
            borderWidthPt: 1,
            headerRowFill: "#eeeeee",
          },
        ],
      ],
    });

    // No tableFont option any more: each cell run paints with the face the layout resolved for it.
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);

    // pdfjs inserts inferred-space items for the gaps between cells; the glyph items are the cells.
    const items = (await extractText(bytes)).filter((item) => item.str.trim().length > 0);
    expect(items.map((item) => item.str)).toEqual(["Head A", "Head B", "C1", "C2"]);

    // Cell text starts at the cell's left edge plus padding; the second column starts at 40 + 100.
    expect(items[0]?.x).toBeCloseTo(44, 3);
    expect(items[1]?.x).toBeCloseTo(144, 3);
    // Row 2 sits below row 1 (PDF y grows upward).
    expect(items[2]?.y).toBeLessThan(items[0]?.y as number);

    const content = contentStream(await PDFDocument.load(bytes));
    // Header fill (#eeeeee) and the border stroke (#333333) are painted.
    expect(content).toContain("0.9333333333333333 0.9333333333333333 0.9333333333333333 rg");
    expect(content).toContain("0.2 0.2 0.2 RG");
    // Two rows → one interior horizontal rule; two columns → one interior vertical rule.
    expect(content.match(/^S$/gm)?.length ?? 0).toBeGreaterThanOrEqual(2);

    // Cell runs carry their own resolved face, so no document-wide table font is needed (and none
    // is invented): an empty table exports, and the populated one above exported with no
    // `tableFont` option at all.
    const noTextDoc = makeDoc({ pages: [[]] });
    await expect(
      exportToPdf(noTextDoc, layoutDocument(noTextDoc, registry)),
    ).resolves.toBeInstanceOf(Uint8Array);
  });

  it("does not rule the interior boundaries of a merged block (#168)", async () => {
    const doc = makeDoc({
      pages: [
        [
          {
            id: "span-table",
            type: "table",
            x: 40,
            y: 100,
            width: 180,
            height: 72,
            rows: 3,
            cols: 3,
            colWidthsPt: [60, 60, 60],
            rowHeightsPt: [24, 24, 24],
            cells: [
              [
                { text: "Merged block", span: { rows: 2, cols: 2 } },
                { text: "B1" },
                { text: "C1" },
              ],
              [{ text: "A2" }, { text: "B2" }, { text: "C2" }],
              [{ text: "A3" }, { text: "B3" }, { text: "C3" }],
            ],
            borderColor: "#333333",
            borderWidthPt: 1,
          },
        ],
      ],
    });

    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const lines = strokedLines(contentStream(await PDFDocument.load(bytes)));

    // Tracks: columns start at x 40/100/160, rows at y 100/124/148, table bottom 172. PDF y is
    // flipped about the 792 pt page height, so row tops are 692/668/644 and the bottom is 620.
    // The 2x2 block covers columns 0-1 and rows 0-1, so:
    //  - the column-1 boundary (x 100) is interior to it and rules only rows 2 (644 -> 620);
    //  - the row-1 boundary (y 668) is interior to it and rules only column 2 (160 -> 220);
    //  - the column-2 and row-2 boundaries touch no block interior and rule full length.
    expect(lines).toHaveLength(4);
    expect(lines).toEqual(
      expect.arrayContaining([
        { x1: 100, y1: 644, x2: 100, y2: 620 },
        { x1: 160, y1: 692, x2: 160, y2: 620 },
        { x1: 160, y1: 668, x2: 220, y2: 668 },
        { x1: 40, y1: 644, x2: 220, y2: 644 },
      ]),
    );
    // The pre-merge grid drew full-length rules here; assert its two shapes are gone, so this test
    // fails if the segmentation is dropped and passes for the span rather than for an empty stream.
    expect(lines).not.toContainEqual({ x1: 100, y1: 692, x2: 100, y2: 620 });
    expect(lines).not.toContainEqual({ x1: 40, y1: 668, x2: 220, y2: 668 });
  });

  it("paints nothing for an unfilled rect, ellipse, polygon or star with a zero-width stroke", async () => {
    // pdf-lib defaults to a black stroke when neither fill nor stroke is set, so an unfilled
    // shape with strokeWidthPt: 0 must be skipped for every shape kind. `fillColor: null` is the
    // value the Inspector's None toggle writes, so it must mean "no fill", never black.
    for (const shapeKind of ["rect", "ellipse", "polygon", "star"] as const) {
      const doc = makeDoc({
        pages: [
          [
            {
              id: `bare-${shapeKind}`,
              type: "shape",
              shapeKind,
              x: 40,
              y: 40,
              width: 80,
              height: 80,
              fillColor: null,
              strokeColor: null,
              strokeWidthPt: 0,
            },
          ],
        ],
      });
      const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
      const content = contentStream(await PDFDocument.load(bytes, { updateMetadata: false }));
      expect(content, `${shapeKind} should paint nothing`).not.toMatch(/\bS\b/);
      expect(content).not.toMatch(/\bf\b/);
    }
  });

  it("paints a master page's shape and footer text on every page that names it", async () => {
    const doc = makeDoc({
      masterPages: {
        m1: {
          id: "m1",
          name: "Footer",
          objects: [
            {
              id: "bar",
              type: "shape",
              shapeKind: "rect",
              x: 0,
              y: 760,
              width: 612,
              height: 32,
              fillColor: "#dddddd",
            },
            textFrame("foot", "footer", 72, 762, 468, 28),
          ],
        },
      },
      masterPageIds: ["m1", "m1"],
      stories: {
        body: storyOf("body", "Body text"),
        footer: storyOf("footer", "Page {{pageNumber}}", 10),
      },
      pages: [
        [textFrame("body0", "body", 72, 72, 468, 600)],
        [textFrame("body1", "body", 72, 72, 468, 600)],
      ],
    });

    const layout = layoutDocument(doc, registry);
    // The layout engine emits master frames first on each page — the exporter must paint them.
    expect(layout.frames.map((frame) => `${frame.pageIndex}:${frame.frameId}`)).toEqual([
      "0:foot",
      "0:body0",
      "1:foot",
      "1:body1",
    ]);

    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(2);

    // Runs exclude inter-word spaces, so pdfjs reports the gaps as their own items; joining the
    // item strings reconstructs the reading order.
    const page1 = (await extractText(bytes, 1)).map((item) => item.str).join("");
    const page2 = (await extractText(bytes, 2)).map((item) => item.str).join("");
    expect(page1).toContain("Page 1");
    expect(page1).toContain("Body text");
    expect(page2).toContain("Page 2");
    expect(page2).toContain("Body text");

    // The master's bar is painted before the page's own text frame.
    const content = contentStream(pdf, 0);
    expect(
      content.indexOf("0.8666666666666667 0.8666666666666667 0.8666666666666667 rg"),
    ).toBeGreaterThan(-1);
    expect(
      content.indexOf("0.8666666666666667 0.8666666666666667 0.8666666666666667 rg"),
    ).toBeLessThan(content.indexOf("BT"));
  });

  it("interleaves text at its array position instead of painting shapes first", async () => {
    const doc = makeDoc({
      pages: [
        [
          {
            id: "back",
            type: "shape",
            shapeKind: "rect",
            x: 0,
            y: 0,
            width: 612,
            height: 792,
            fillColor: "#ff0000",
          },
          textFrame("body", "body", 72, 72, 468, 600),
          {
            id: "front",
            type: "shape",
            shapeKind: "ellipse",
            x: 100,
            y: 100,
            width: 200,
            height: 100,
            fillColor: "#00ff00",
          },
        ],
      ],
      stories: { body: storyOf("body", "Sandwiched") },
    });

    const pdf = await PDFDocument.load(
      await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS),
    );
    const content = contentStream(pdf);

    const red = content.indexOf("1 0 0 rg");
    const text = content.indexOf("BT");
    const green = content.indexOf("0 1 0 rg");
    expect(red).toBeGreaterThan(-1);
    expect(text).toBeGreaterThan(red);
    expect(green).toBeGreaterThan(text);
  });

  it("is byte-identical across exports that use every object kind", async () => {
    const png = makePng(10, 20, 30);
    const doc = makeDoc({
      assets: { img1: pngAsset("img1") },
      masterPages: {
        m1: {
          id: "m1",
          name: "Frame",
          objects: [
            {
              id: "bar",
              type: "shape",
              shapeKind: "rect",
              x: 0,
              y: 0,
              width: 612,
              height: 8,
              fillColor: "#334455",
            },
          ],
        },
      },
      masterPageIds: ["m1"],
      stories: { body: storyOf("body", "Everything") },
      pages: [
        [
          textFrame("body", "body", 72, 72, 468, 600),
          {
            id: "photo",
            type: "image",
            x: 72,
            y: 700,
            width: 64,
            height: 32,
            assetId: "img1",
            fit: "cover",
          },
          {
            id: "table",
            type: "table",
            x: 72,
            y: 500,
            width: 100,
            height: 24,
            rows: 1,
            cols: 1,
            colWidthsPt: [100],
            rowHeightsPt: [24],
            cells: [[{ text: "T" }]],
            borderColor: "#000000",
          },
          {
            id: "dot",
            type: "shape",
            shapeKind: "ellipse",
            x: 300,
            y: 400,
            width: 20,
            height: 20,
            fillColor: "#ff00ff",
            rotationDeg: 30,
          },
        ],
      ],
    });

    const options = { ...FONT_OPTIONS, images: { img1: png } };
    const first = await exportToPdf(doc, layoutDocument(doc, registry), options);
    const second = await exportToPdf(doc, layoutDocument(doc, registry), options);
    expect(sha256(second)).toBe(sha256(first));
    expect(second).toEqual(first);
  });

  // -------------------------------------------------------------------------------------------
  // #58 follow-ups: document fields the canvas honours but the exporter dropped.
  // -------------------------------------------------------------------------------------------

  /** Every `cm` operator in the stream as its six operands, in paint order. */
  function cmMatrices(content: string): number[][] {
    return content
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.endsWith(" cm"))
      .map((line) => line.split(" ").slice(0, 6).map(Number));
  }

  /**
   * Count of square-cornered rectangle outlines in the stream. `pdf-lib`'s `drawRectangle`
   * translates to its placement origin and opens the path with `0 0 m`; a rounded outline is
   * painted in absolute coordinates and never emits that first move.
   */
  function rectOperators(content: string): number {
    return content.split("\n").filter((line) => line.trim() === "0 0 m").length;
  }

  it("rounds a rectangle's corners by cornerRadiusPt instead of painting square corners", async () => {
    const roundDoc = makeDoc({
      pages: [
        [
          {
            id: "round",
            type: "shape",
            shapeKind: "rect",
            x: 100,
            y: 100,
            width: 100,
            height: 40,
            cornerRadiusPt: 10,
            fillColor: "#ff0000",
          },
        ],
      ],
    });
    const roundContent = contentStream(
      await PDFDocument.load(await exportToPdf(roundDoc, layoutDocument(roundDoc, registry))),
    );

    // Four quarter-circle corners are four Bézier curves; a square rect is one `re`.
    expect(roundContent.match(/ c$/gm)?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(rectOperators(roundContent)).toBe(0);

    // A zero radius keeps the plain rectangle operator, so the shape is byte-identical to before.
    const squareDoc = makeDoc({
      pages: [
        [
          {
            id: "square",
            type: "shape",
            shapeKind: "rect",
            x: 100,
            y: 100,
            width: 100,
            height: 40,
            cornerRadiusPt: 0,
            fillColor: "#ff0000",
          },
        ],
      ],
    });
    const squareContent = contentStream(
      await PDFDocument.load(await exportToPdf(squareDoc, layoutDocument(squareDoc, registry))),
    );
    expect(rectOperators(squareContent)).toBe(1);
    expect(squareContent.match(/ c$/gm)?.length ?? 0).toBe(0);
  });

  it("clamps a corner radius larger than half the shorter side", async () => {
    const doc = makeDoc({
      pages: [
        [
          {
            id: "round",
            type: "shape",
            shapeKind: "rect",
            x: 0,
            y: 0,
            width: 100,
            height: 40,
            // Half the height is 20; a radius of 500 must clamp to 20, not invert the path.
            cornerRadiusPt: 500,
            fillColor: "#00ff00",
          },
        ],
      ],
    });
    const content = contentStream(
      await PDFDocument.load(await exportToPdf(doc, layoutDocument(doc, registry))),
    );

    expect(content).not.toMatch(/NaN|Infinity/);
    // The outline starts on the bottom edge, half a clamped radius in from the left corner.
    expect(content).toMatch(/(?:^|\n)20 -[\d.]+ m(?:\n|$)/);
  });

  it("keeps strokeDash on lines, arrows and polygons", async () => {
    const doc = makeDoc({
      pages: [
        [
          {
            id: "line",
            type: "shape",
            shapeKind: "line",
            x: 50,
            y: 50,
            width: 100,
            height: 0,
            strokeColor: "#000000",
            strokeWidthPt: 2,
            strokeDash: [4, 3],
          },
          {
            id: "arrow",
            type: "shape",
            shapeKind: "arrow",
            x: 50,
            y: 100,
            width: 100,
            height: 0,
            strokeColor: "#000000",
            strokeWidthPt: 2,
            strokeDash: [4, 3],
          },
          {
            id: "poly",
            type: "shape",
            shapeKind: "polygon",
            polygonSides: 4,
            x: 200,
            y: 200,
            width: 80,
            height: 80,
            fillColor: "#00ff00",
            strokeColor: "#ff0000",
            strokeWidthPt: 2,
            strokeDash: [4, 3],
          },
        ],
      ],
    });
    const content = contentStream(
      await PDFDocument.load(await exportToPdf(doc, layoutDocument(doc, registry))),
    );

    // PDF's dash operator: `[4 3] 0 d`. Two straight strokes (line + arrow shaft, the arrow's head
    // inherits it) and one polygon border all carry it; without the fix only the polygon's
    // drawRect/drawEllipse siblings ever received a dash array.
    expect(content.match(/\[4 3\] 0 d/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it("rotates a text frame about its centre", async () => {
    const doc = makeDoc({
      pages: [
        [
          {
            id: "tf",
            type: "text",
            x: 200,
            y: 300,
            width: 200,
            height: 100,
            rotationDeg: 30,
            storyId: "s",
          },
        ],
      ],
      stories: { s: storyOf("s", "Rotated") },
    });
    const layout = layoutDocument(doc, registry);
    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    const content = contentStream(await PDFDocument.load(bytes));

    // A −30° PDF rotation (clockwise on the page) as a `cos sin -sin cos` matrix about the frame's
    // centre, sandwiched between the two translates. The canvas rotates the whole frame group.
    const cos = Math.cos((-30 * Math.PI) / 180);
    const sin = Math.sin((-30 * Math.PI) / 180);
    const rotated = cmMatrices(content).some(
      ([a, b, c, d]) =>
        a !== undefined &&
        b !== undefined &&
        c !== undefined &&
        d !== undefined &&
        Math.abs(a - cos) < 1e-9 &&
        Math.abs(b - sin) < 1e-9 &&
        Math.abs(c + sin) < 1e-9 &&
        Math.abs(d - cos) < 1e-9,
    );
    expect(rotated).toBe(true);

    // The glyph run is still painted — a rotation that dropped the text would pass the matrix check.
    const text = await extractText(bytes);
    expect(text.map((item) => item.str).join("")).toContain("Rotated");
  });

  it("rounds an image frame's clip and border by cornerRadiusPt", async () => {
    const png = makePng(255, 255, 255);
    const doc = makeDoc({
      pages: [
        [
          {
            id: "photo",
            type: "image",
            x: 100,
            y: 200,
            width: 100,
            height: 50,
            assetId: "img1",
            fit: "cover",
            cornerRadiusPt: 8,
            strokeColor: "#000000",
            strokeWidthPt: 2,
          },
        ],
      ],
      assets: { img1: pngAsset("img1") },
    });
    const content = contentStream(
      await PDFDocument.load(
        await exportToPdf(doc, layoutDocument(doc, registry), {
          ...FONT_OPTIONS,
          images: { img1: png },
        }),
      ),
    );

    // The clip is a rounded path (curved corners) rather than a square `re … W n`, so the image
    // cannot show square corners outside the rounded border. The clip operator serialises on its
    // own line as `W`.
    const clipLine = content.split("\n").findIndex((line) => line.trim() === "W");
    expect(clipLine).toBeGreaterThan(0);
    const beforeClip = content
      .split("\n")
      .slice(Math.max(0, clipLine - 8), clipLine)
      .join("\n");
    expect(beforeClip.match(/ c$/gm)?.length ?? 0).toBeGreaterThanOrEqual(4);

    // And the frame's own border is stroked round, matching the canvas's `rx`/`ry`.
    expect(content.match(/ c$/gm)?.length ?? 0).toBeGreaterThanOrEqual(8);
  });

  it("clips a circle-masked image to the inscribed ellipse and leaves an unmasked one unclipped", async () => {
    const png = makePng(255, 255, 255);
    const exportContent = async (maskShape: "none" | "circle") => {
      const doc = makeDoc({
        pages: [
          [
            {
              id: "photo",
              type: "image",
              x: 100,
              y: 200,
              width: 100,
              height: 50,
              assetId: "img1",
              // `contain` never needs a fit clip, so any `W` below comes from the mask itself.
              fit: "contain",
              maskShape,
            },
          ],
        ],
        assets: { img1: pngAsset("img1") },
      });
      return contentStream(
        await PDFDocument.load(
          await exportToPdf(doc, layoutDocument(doc, registry), {
            ...FONT_OPTIONS,
            images: { img1: png },
          }),
        ),
      );
    };

    // A circle mask is the ellipse inscribed in the frame: four Bezier segments, no square
    // `re … W n`, so the image cannot show corners outside its round border.
    const circle = await exportContent("circle");
    const clipLine = circle.split("\n").findIndex((line) => line.trim() === "W");
    expect(clipLine).toBeGreaterThan(0);
    const beforeClip = circle
      .split("\n")
      .slice(Math.max(0, clipLine - 8), clipLine)
      .join("\n");
    expect(beforeClip.match(/ c$/gm)?.length ?? 0).toBeGreaterThanOrEqual(4);

    // And an unmasked contain image emits no clip operator at all - the guard that the clip is
    // derived from the mask, not painted unconditionally.
    const plain = await exportContent("none");
    expect(plain.split("\n").some((line) => line.trim() === "W")).toBe(false);
  });
});
