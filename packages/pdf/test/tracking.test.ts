/**
 * Letter spacing must be PAINTED where the layout reserved it (#481).
 *
 * The layout engine measures a tracked run with `(n - 1)` inter-glyph gaps and stores that width on
 * `LayoutRun.widthPt`; the exporter's only job is to set the PDF `Tc` text-state parameter to the
 * run's `letterSpacingPt` around that run's `Tj` and clear it afterwards. Clearing matters: `Tc`
 * persists in the graphics state, so a tracked run that never resets would silently space every
 * later run on the page.
 *
 * Both text paths are covered — a text frame's line runs and a table cell's runs — because they are
 * painted by different functions and the cell path was the one still untracked after the first
 * slice.
 */
import { PDFArray, PDFDocument, PDFRawStream, PDFRef, decodePDFRawStream } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";
import { resetTracking, runTracking } from "../src/tracking.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** A US Letter page holding one text frame whose single run is tracked by `spacingPt`. */
function trackedFrameDoc(spacingPt: number): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-tracking-frame",
    title: "Tracking in a text frame",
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
    stories: {
      s: {
        id: "s",
        paragraphs: [
          {
            id: "p1",
            lineHeight: 1.2,
            runs: [{ text: "Tracked", letterSpacingPt: spacingPt }],
          },
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg0",
        objects: [{ id: "tf0", type: "text", x: 72, y: 72, width: 468, height: 300, storyId: "s" }],
      },
    ],
  });
}

/** The same page, but the text lives in one table cell instead of a frame. */
function trackedCellDoc(spacingPt: number): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-tracking-cell",
    title: "Tracking in a table cell",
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
    stories: {},
    masterPages: {},
    pages: [
      {
        id: "pg0",
        objects: [
          {
            id: "table",
            type: "table",
            x: 40,
            y: 100,
            width: 200,
            height: 48,
            rows: 1,
            cols: 1,
            colWidthsPt: [200],
            rowHeightsPt: [48],
            cells: [[{ text: "Cell", style: { letterSpacingPt: spacingPt } }]],
            borderColor: "#333333",
            borderWidthPt: 1,
          },
        ],
      },
    ],
  });
}

/** Decoded content stream of one page, as the PDF operators the exporter wrote. */
function contentStream(pdf: PDFDocument, pageIndex = 0): string {
  const contents = pdf.getPage(pageIndex).node.Contents();
  if (contents === undefined) return "";
  const streams: PDFRawStream[] = [];
  const collect = (value: unknown): void => {
    const resolved = value instanceof PDFRef ? pdf.context.lookup(value) : value;
    if (resolved instanceof PDFRawStream) streams.push(resolved);
  };
  if (contents instanceof PDFArray) contents.asArray().forEach(collect);
  else collect(contents);
  const decoder = new TextDecoder("latin1");
  return streams.map((stream) => decoder.decode(decodePDFRawStream(stream).decode())).join("\n");
}

/** Every `Tc` value in the stream, in the order the exporter set them. */
function characterSpacingOperators(content: string): string[] {
  return [...content.matchAll(/(-?[\d.]+)\s+Tc\b/g)].map((match) => match[1] as string);
}

describe("run tracking reaches the PDF", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("reads the spacing off the run instead of measuring anything", async () => {
    const doc = trackedFrameDoc(1.5);
    const layout = layoutDocument(doc, registry);
    const runs = layout.frames.flatMap((frame) => frame.lines.flatMap((line) => line.runs));
    expect(runs.map((run) => run.letterSpacingPt)).toEqual([1.5]);
  });

  it("emits Tc for a tracked frame run and resets it afterwards", async () => {
    const doc = trackedFrameDoc(1.5);
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const content = contentStream(await PDFDocument.load(bytes));

    // `1.5 Tc` before the run's text-showing operator, `0 Tc` after it.
    expect(content).toMatch(/1\.5 Tc[\s\S]*?Tj[\s\S]*?0 Tc/);
    expect(characterSpacingOperators(content)).toEqual(["1.5", "0"]);
  });

  it("emits no Tc at all for an untracked run", async () => {
    const doc = trackedFrameDoc(0);
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const content = contentStream(await PDFDocument.load(bytes));

    expect(characterSpacingOperators(content)).toEqual([]);
    expect(content).toMatch(/Tj/);
  });

  it("emits Tc for a tracked TABLE CELL run too, and resets it", async () => {
    const doc = trackedCellDoc(2);
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const content = contentStream(await PDFDocument.load(bytes));

    expect(characterSpacingOperators(content)).toEqual(["2", "0"]);
  });
});

describe("the Tc operators themselves", () => {
  it("asks for no operator on an untracked run", () => {
    expect(runTracking(0)).toBeUndefined();
  });

  it("sets the run's spacing and resets to zero", () => {
    expect(runTracking(1.25)?.toString().trim()).toBe("1.25 Tc");
    expect(resetTracking().toString().trim()).toBe("0 Tc");
  });
});
