/**
 * Flip Horizontal / Flip Vertical in the PDF exporter (#483).
 *
 * `packages/core/src/flip.test.ts` pins the geometry, and `tests/unit/flip-command.test.ts` pins the
 * command. This file pins what the exporter actually *emits*, reading the decoded content stream
 * back with `pdf-lib` and asserting on operators only:
 *
 *   - a flipped line's stroked segment has its endpoints mirrored about the frame centre (and then
 *     the page's single bottom-left y flip), which is the whole point of the shared helper;
 *   - a flipped polygon's emitted path is the mirror-then-rotate of the same local vertices, with
 *     no page-space `cm` involved — point geometry is baked, not transformed;
 *   - a flipped image emits the mirror as an innermost `cm` with a negative scale on the mirrored
 *     axis, under the same frame-centre translate, so the frame does not move;
 *   - a plain filled rect is byte-identical when flipped, because its outline is symmetric about
 *     its own centre — a flip never moves a box-symmetric shape.
 */
import { deflateSync } from "node:zlib";

import { PDFArray, PDFDocument, PDFRawStream, PDFRef, decodePDFRawStream } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";

import { placeObjectPoint, parseDocument, type PageObjectInput } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** Every bundled face, loaded once for the whole file (the exporters need a real registry). */
let registry: FontRegistry | undefined;
const PAGE_WIDTH_PT = 612;
const PAGE_HEIGHT_PT = 792;

// ---------------------------------------------------------------------------------------------
// Fixture + readers (no new decoder — the same read `objects.test.ts` uses)
// ---------------------------------------------------------------------------------------------

function makeDoc(pages: readonly (readonly PageObjectInput[])[]): ReturnType<typeof parseDocument> {
  return parseDocument({
    schemaVersion: 1,
    id: "flip-pdf-doc",
    title: "Flip in the exporter",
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
    pages: pages.map((objects, index) => ({ id: `pg${index}`, objects })),
    assets: {},
  });
}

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

function fonts(): FontRegistry {
  if (registry === undefined) throw new Error("font registry not loaded: beforeAll must run first");
  return registry;
}

async function exportContent(
  pageObjects: readonly PageObjectInput[],
  options: { readonly png?: Uint8Array } = {},
): Promise<string> {
  const doc = makeDoc([pageObjects]);
  const bytes = await exportToPdf(doc, layoutDocument(doc, fonts()), {
    ...FONT_OPTIONS,
    ...(options.png === undefined ? {} : { images: { img1: options.png } }),
  });
  return contentStream(await PDFDocument.load(bytes));
}

/**
 * The one stroked single-segment path in a stream, in PDF space (y up, origin bottom-left).
 * `pdf-lib` emits `x y m`, then `x y m`, then `x y l`, then `S`, so the last `m` opens the segment.
 */
function strokedSegment(content: string): {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
} | null {
  let lastMove: { x: number; y: number } | null = null;
  for (const raw of content.split("\n")) {
    const tokens = raw.trim().split(/\s+/);
    const operator = tokens[tokens.length - 1];
    if (operator === "m" && tokens.length === 3) {
      lastMove = { x: Number(tokens[0]), y: Number(tokens[1]) };
      continue;
    }
    if (operator === "l" && tokens.length === 3 && lastMove !== null) {
      return {
        x1: lastMove.x,
        y1: lastMove.y,
        x2: Number(tokens[0]),
        y2: Number(tokens[1]),
      };
    }
  }
  return null;
}

/**
 * The vertices of the first filled/closed path in a stream, in page space (top-left, +y down).
 * `drawSvgPath` flips its local y axis, so a page y is `PAGE_HEIGHT_PT + emittedY`.
 */
function svgPathPoints(content: string): { readonly x: number; readonly y: number }[] {
  const points: { readonly x: number; readonly y: number }[] = [];
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    const match = /^(-?[\d.]+) (-?[\d.]+) [ml]$/.exec(line);
    if (match !== null) {
      points.push({ x: Number(match[1]), y: PAGE_HEIGHT_PT + Number(match[2]) });
      continue;
    }
    if (line === "f" && points.length >= 3) return points;
  }
  return points;
}

/** Every `cm` operator in the stream as its six operands, in paint order. */
function cmMatrices(content: string): number[][] {
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(" cm"))
    .map((line) => line.split(" ").slice(0, 6).map(Number));
}

// A tiny deterministic PNG encoder (2×2, RGB) so no binary fixture is needed — the same encoder
// `objects.test.ts` uses, kept local because it is fixture scaffolding, not production code.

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

/** A line from the frame's top-left to its bottom-right corner, as the schema paints it. */
const LINE = {
  type: "shape",
  shapeKind: "line",
  x: 100,
  y: 300,
  width: 150,
  height: 0,
  strokeColor: "#000000",
  strokeWidthPt: 2,
} as const;

describe("flip in the PDF exporter", () => {
  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("mirrors a flipped line's stroked segment about the frame centre", async () => {
    // The segment runs corner to corner: (100, 300) → (250, 300) in page points, i.e.
    // y = 792 − 300 = 492 in PDF space.
    const flat = (await exportContent([{ id: "rule", ...LINE }])) as string;
    const flatSegment = strokedSegment(flat);
    expect(flatSegment).not.toBeNull();
    expect(flatSegment?.x1).toBeCloseTo(100, 6);
    expect(flatSegment?.y1).toBeCloseTo(492, 6);
    expect(flatSegment?.x2).toBeCloseTo(250, 6);
    expect(flatSegment?.y2).toBeCloseTo(492, 6);

    const flipped = await exportContent([{ id: "rule", ...LINE, flipX: true }]);
    const flippedSegment = strokedSegment(flipped);
    expect(flippedSegment).not.toBeNull();
    // Both endpoints cross the frame centre at x = 175; y is untouched by a horizontal flip.
    expect(flippedSegment?.x1).toBeCloseTo(250, 6);
    expect(flippedSegment?.y1).toBeCloseTo(492, 6);
    expect(flippedSegment?.x2).toBeCloseTo(100, 6);
    expect(flippedSegment?.y2).toBeCloseTo(492, 6);

    // A vertical flip moves y (page y 300 is the frame's only row, so the segment stays put in
    // page space) — asserted via the PDF-space mirror for a frame with a real height below.
    const tallLine = { ...LINE, height: 100 };
    const tallFlat = strokedSegment(await exportContent([{ id: "rule", ...tallLine }]));
    const tallFlipped = strokedSegment(
      await exportContent([{ id: "rule", ...tallLine, flipY: true }]),
    );
    // Page y 300 → PDF 492; the mirror is about the frame centre, page y 350 → PDF 442.
    expect(tallFlat?.y1).toBeCloseTo(492, 6);
    expect(tallFlat?.y2).toBeCloseTo(392, 6);
    expect(tallFlipped?.y1).toBeCloseTo(392, 6);
    expect(tallFlipped?.y2).toBeCloseTo(492, 6);
  });

  it("bakes a flipped polygon's vertices through the shared helper, with no page-space cm", async () => {
    const box = { x: 100, y: 100, width: 120, height: 120 };
    const rotationDeg = 25;
    const polygon = {
      id: "tri",
      type: "shape",
      shapeKind: "polygon",
      polygonSides: 3,
      ...box,
      rotationDeg,
      fillColor: "#ff0000",
    } as const;

    // The shape's own local vertices — the same definition `drawPolygon` walks (first at −90°).
    const localVertices = [0, 1, 2].map((index) => {
      const angle = -Math.PI / 2 + (index * 2 * Math.PI) / 3;
      return {
        x: box.x + box.width / 2 + (box.width / 2) * Math.cos(angle),
        y: box.y + box.height / 2 + (box.height / 2) * Math.sin(angle),
      };
    });

    const flatPoints = svgPathPoints(await exportContent([polygon]));
    expect(flatPoints).toHaveLength(3);
    const flippedPoints = svgPathPoints(await exportContent([{ ...polygon, flipX: true }]));
    expect(flippedPoints).toHaveLength(3);

    const frame = { x: box.x, y: box.y, width: box.width, height: box.height };
    const expected = localVertices.map((point) =>
      placeObjectPoint(frame, point, rotationDeg, { flipX: true }),
    );

    for (let index = 0; index < expected.length; index += 1) {
      expect(flippedPoints[index]?.x).toBeCloseTo(expected[index]?.x as number, 6);
      expect(flippedPoints[index]?.y).toBeCloseTo(expected[index]?.y as number, 6);
      const flat = flatPoints[index];
      const moved =
        Math.abs((flippedPoints[index]?.x as number) - (flat?.x as number)) > 1e-6 ||
        Math.abs((flippedPoints[index]?.y as number) - (flat?.y as number)) > 1e-6;
      // Vertex 0 sits on the frame's vertical centre line, so mirroring leaves it where it is —
      // a dropped flip flag would only be invisible there. The other two must move.
      expect(moved, `vertex ${index} under a horizontal flip`).toBe(index !== 0);
    }

    // Point geometry is baked into the path, so a flipped polygon adds no mirroring matrix of its
    // own. pdf-lib's `drawSvgPath` always emits its own `1 0 0 -1 0 0` y-flip for SVG coordinate
    // space (and the page wrapper emits identity saves), so the assertion is: exactly one
    // y-flip from the path writer, and NO x-mirror anywhere.
    const polygonMatrices = cmMatrices(await exportContent([{ ...polygon, flipX: true }]));
    expect(polygonMatrices.filter((m) => m[0] === -1)).toEqual([]);
    expect(polygonMatrices.filter((m) => m[3] === -1)).toEqual([[1, 0, 0, -1, 0, 0]]);
  });

  it("emits a flipped image's mirror as an innermost negative-scale cm", async () => {
    const png = makePng(200, 30, 30);
    const image = {
      id: "photo",
      type: "image",
      x: 100,
      y: 200,
      width: 100,
      height: 50,
      assetId: "img1",
      fit: "stretch",
    } as const;

    // `pdf-lib`'s own placement is absolute when nothing transforms the frame: translate to the
    // image's bottom-left corner, then scale to the placed size — no mirror anywhere.
    const flat = cmMatrices(await exportContent([image], { png }));
    expect(flat).toContainEqual([1, 0, 0, 1, 100, 542]);
    expect(flat.every((matrix) => (matrix[0] as number) > 0 && (matrix[3] as number) > 0)).toBe(
      true,
    );

    const flipped = await exportContent([{ ...image, flipX: true }], { png });
    const matrices = cmMatrices(flipped);
    // Frame centre in PDF space (y = 792 − 225), then the mirror as the innermost transform, so
    // rotation composes on top of it exactly as `placeObjectPoint` bakes it for point geometry.
    expect(matrices).toContainEqual([1, 0, 0, 1, 150, 567]);
    expect(matrices).toContainEqual([-1, 0, 0, 1, 0, 0]);
    // Exactly one mirror: a flip is a single scale, never a second translate or rotation.
    expect(matrices.filter((matrix) => matrix[0] === -1)).toHaveLength(1);
    expect(matrices.filter((matrix) => matrix[3] === -1)).toHaveLength(0);
    expect(flipped).toMatch(/\bDo\b/);
    // The frame did not move: the translate is the unflipped frame's centre, not the flipped box's.
    expect(matrices).toHaveLength(flat.length + 2);

    const verticalMatrices = cmMatrices(await exportContent([{ ...image, flipY: true }], { png }));
    expect(verticalMatrices).toContainEqual([1, 0, 0, 1, 150, 567]);
    expect(verticalMatrices).toContainEqual([1, 0, 0, -1, 0, 0]);
    expect(verticalMatrices.filter((matrix) => matrix[3] === -1)).toHaveLength(1);
    expect(verticalMatrices.filter((matrix) => matrix[0] === -1)).toHaveLength(0);
  });

  it("leaves a box-symmetric filled rect byte-identical when it is flipped", async () => {
    const rect = {
      id: "box",
      type: "shape",
      shapeKind: "rect",
      x: 60,
      y: 80,
      width: 200,
      height: 100,
      fillColor: "#123456",
    } as const;

    const flat = await exportContent([rect]);
    const flipped = await exportContent([{ ...rect, flipX: true, flipY: true }]);
    // A rect's outline is symmetric about both of its own centre lines, so mirroring it changes no
    // instruction — and, in particular, no coordinate: a flip never moves the frame.
    expect(flipped).toBe(flat);
  });
});
