/**
 * Tests for the PDF linear-gradient painter (#266).
 *
 * pdf-lib exposes no axial-shading primitive, so a gradient is painted as many adjacent bands.
 * These assertions read the produced PDF back the same way `objects.test.ts` does — the decoded
 * content stream from `pdf-lib` — and check the operator facts a reader can verify: several fills,
 * both stop colours, no default black stroke for an empty shape, and band centres that follow the
 * rotation helper rather than an axis-aligned page gradient.
 */
import { decodePDFRawStream, PDFArray, PDFDocument, PDFRawStream, PDFRef } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";

import {
  linearGradientAxis,
  parseDocument,
  rotateGradientAxis,
  type PageObjectInput,
} from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";

import { loadTestRegistry } from "./helpers.js";

const PAGE_HEIGHT_PT = 792;

// ---------------------------------------------------------------------------------------------
// Fixture + readers (mirrors objects.test.ts; no new decoder)
// ---------------------------------------------------------------------------------------------

function makeDoc(pages: readonly (readonly PageObjectInput[])[]): ReturnType<typeof parseDocument> {
  return parseDocument({
    schemaVersion: 1,
    id: "gradient-doc",
    title: "Gradient fills",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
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

/** How many `f` (fill) operators the stream carries. */
function fillCount(content: string): number {
  return content.split("\n").filter((line) => line.trim() === "f").length;
}

/**
 * Band centres in page space (top-left, +y down), in paint order.
 *
 * A painted band is a closed quadrilateral emitted by `drawSvgPath`, which flips y — so a point's
 * page y is `PAGE_HEIGHT_PT + emittedY`. The clip path's own points are dropped by resetting on the
 * `W`/`n` pair the clip ends with.
 */
function bandCentres(content: string): { readonly x: number; readonly y: number }[] {
  const centres: { readonly x: number; readonly y: number }[] = [];
  let points: { readonly x: number; readonly y: number }[] = [];
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (line === "W" || line === "n") {
      points = [];
      continue;
    }
    const point = /^(-?[\d.]+) (-?[\d.]+) [ml]$/.exec(line);
    if (point !== null) {
      points.push({ x: Number(point[1]), y: PAGE_HEIGHT_PT + Number(point[2]) });
      continue;
    }
    if (line === "f" && points.length >= 3) {
      const sum = points.reduce(
        (accumulator, item) => ({ x: accumulator.x + item.x, y: accumulator.y + item.y }),
        { x: 0, y: 0 },
      );
      centres.push({ x: sum.x / points.length, y: sum.y / points.length });
      points = [];
    }
  }
  return centres;
}

describe("gradient fills", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("paints a rect gradient as many bands carrying both stop colours", async () => {
    const doc = makeDoc([
      [
        {
          id: "grad",
          type: "shape",
          shapeKind: "rect",
          x: 100,
          y: 100,
          width: 200,
          height: 100,
          gradientFill: { startColor: "#ff0000", endColor: "#0000ff", angleDeg: 0 },
        },
      ],
    ]);

    const pdf = await PDFDocument.load(await exportToPdf(doc, layoutDocument(doc, registry)));
    const content = contentStream(pdf);

    // pdf-lib has no gradient primitive, so the fill is a banded paint: many `f` operators.
    expect(fillCount(content)).toBeGreaterThan(1);
    expect(bandCentres(content)).toHaveLength(64);

    // Both stops are painted verbatim, as distinct fill colours — a gradient narrowed to one band
    // or collapsed to a single colour would pass neither assertion.
    expect(content).toContain("1 0 0 rg");
    expect(content).toContain("0 0 1 rg");
    const rgColours = new Set(
      content
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^[\d.]+ [\d.]+ [\d.]+ rg$/.test(line)),
    );
    expect(rgColours.size).toBeGreaterThan(2);
  });

  it("still paints nothing for an unfilled shape with a zero-width stroke", async () => {
    // The three-clause guard gained a gradient clause; an object with neither still returns before
    // pdf-lib defaults a stroke to opaque black.
    for (const shapeKind of ["rect", "ellipse", "polygon", "star"] as const) {
      const doc = makeDoc([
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
      ]);
      const content = contentStream(
        await PDFDocument.load(await exportToPdf(doc, layoutDocument(doc, registry))),
      );
      expect(content, `${shapeKind} should paint nothing`).not.toMatch(/\bf\b/);
      expect(content, `${shapeKind} should paint nothing`).not.toMatch(/\bS\b/);
    }
  });

  it("rotates the painted axis with rotationDeg", async () => {
    const box = { x: 200, y: 200, width: 200, height: 100 };
    const rotationDeg = 30;
    const doc = makeDoc([
      [
        {
          id: "rotated",
          type: "shape",
          shapeKind: "rect",
          ...box,
          rotationDeg,
          gradientFill: { startColor: "#ff0000", endColor: "#0000ff", angleDeg: 0 },
        },
      ],
    ]);

    const content = contentStream(
      await PDFDocument.load(await exportToPdf(doc, layoutDocument(doc, registry))),
    );
    const centres = bandCentres(content);
    expect(centres).toHaveLength(64);

    // Expected centres: the unrotated axis from the shared helper, rotated by the shared helper.
    // The exporter must not derive its own geometry — this compares its paint against that helper.
    const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const unrotated = linearGradientAxis(box, 0);
    const rotated = rotateGradientAxis(unrotated, centre, rotationDeg);
    for (let index = 0; index < centres.length; index += 1) {
      const t = (index + 0.5) / centres.length;
      const expected = {
        x: rotated.x1 + (rotated.x2 - rotated.x1) * t,
        y: rotated.y1 + (rotated.y2 - rotated.y1) * t,
      };
      const observed = centres[index] as { readonly x: number; readonly y: number };
      expect(observed.x).toBeCloseTo(expected.x, 6);
      expect(observed.y).toBeCloseTo(expected.y, 6);
    }

    // A rotation that was dropped paints along the unrotated axis instead; that must not pass.
    const mid = Math.floor(centres.length / 2);
    const flatX = unrotated.x1 + (unrotated.x2 - unrotated.x1) * ((mid + 0.5) / centres.length);
    expect(centres[mid]?.x).not.toBeCloseTo(flatX, 3);
  });
});
