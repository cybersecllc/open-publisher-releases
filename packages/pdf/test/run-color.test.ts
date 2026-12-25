/**
 * `TextRun.color` (and `TableCell.style.color`) must reach the PDF.
 *
 * The layout engine resolves a run's colour through the paragraph style, the character style and
 * the run's own override — that resolution is not something the exporter may repeat, and a run's
 * text is not recoverable from a `LayoutRun` once the breaker has split it. So the resolved colour
 * travels on the run, exactly like `fontSizePt` does, and the exporter paints what layout resolved.
 * Before that contract field existed every glyph was painted black: an authored red run exported
 * black with no warning.
 */
import { PDFArray, PDFDocument, PDFRawStream, PDFRef, decodePDFRawStream } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** A US Letter page with one text frame and one paragraph whose runs carry their own colours. */
function colorDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-run-color",
    title: "Run colour",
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
            runs: [{ text: "Red", color: "#cc0000" }, { text: "Plain" }],
          },
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg0",
        objects: [
          {
            id: "tf0",
            type: "text",
            x: 72,
            y: 72,
            width: 468,
            height: 300,
            storyId: "s",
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

describe("run colour reaches the PDF", () => {
  let registry: FontRegistry;
  let doc: Document;
  let layout: LayoutResult;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = colorDoc();
    layout = layoutDocument(doc, registry);
  });

  it("carries the resolved colour on each LayoutRun", () => {
    const runs = layout.frames.flatMap((frame) => frame.lines.flatMap((line) => line.runs));
    expect(runs.map((run) => run.text)).toEqual(["Red", "Plain"]);
    expect(runs.map((run) => run.color)).toEqual(["#cc0000", "#000000"]);
  });

  it("paints each run in its own colour", async () => {
    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    const content = contentStream(await PDFDocument.load(bytes));

    // pdf-lib writes `r g b rg` before the `Tj` for a coloured text fill: 0xcc/255 = 0.8.
    expect(content).toMatch(/0\.8 0 0 rg/);
    expect(content).toMatch(/0 0 0 rg/);
  });
});
