/**
 * Regression (#356 / #651): a text frame nested inside a group must be exported.
 *
 * The frame-index check in `indexFrameLayouts` used to look only at top-level page objects, so a
 * group whose child was a text frame threw
 * `LayoutResult frame "…" has no text object on page 0` even though layout had placed it. The
 * frame's own `x`/`y` are group-relative, so the glyphs must also land at the accumulated group
 * origin. Both halves are asserted here: the export resolves (never throws) and the caption's
 * text operators and extracted position are page-space (group origin + frame offset).
 */
import { PDFArray, PDFDocument, PDFRawStream, PDFRef, decodePDFRawStream } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** Group origin and frame offset, chosen so a missing origin is visible in the position check. */
const GROUP_X = 100;
const GROUP_Y = 150;
const FRAME_X = 24;
const FRAME_Y = 32;

function groupedCaptionDoc() {
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-grouped-caption-doc",
    title: "Grouped caption test",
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
      caption: {
        id: "caption",
        paragraphs: [
          {
            id: "caption-p",
            lineHeight: 1.5,
            runs: [{ text: "Grouped caption", fontSizePt: 14 }],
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
            id: "caption-group",
            type: "group",
            x: GROUP_X,
            y: GROUP_Y,
            width: 200,
            height: 100,
            children: [
              {
                id: "grouped-text",
                type: "text",
                x: FRAME_X,
                y: FRAME_Y,
                width: 160,
                height: 40,
                storyId: "caption",
              },
            ],
          },
        ],
      },
    ],
    assets: {},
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

async function extractTextItems(bytes: Uint8Array) {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();
    return content.items
      .filter(
        (item): item is typeof item & { str: string; transform: number[] } =>
          "str" in item && item.str.length > 0,
      )
      .map((item) => ({ str: item.str, transform: [...item.transform] }));
  } finally {
    await task.destroy();
  }
}

describe("PDF export of a group containing a text frame (#356)", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("exports the grouped frame instead of throwing on an orphaned layout entry", async () => {
    const doc = groupedCaptionDoc();
    const layout = layoutDocument(doc, registry);

    // Layout places the nested frame at the accumulated group origin.
    const frame = layout.frames.find((candidate) => candidate.frameId === "grouped-text");
    expect(frame, "layout must emit a layout entry for the grouped frame").toBeDefined();
    expect(frame?.lines.length).toBeGreaterThan(0);
    const line = frame?.lines[0];
    expect(line?.x).toBeCloseTo(GROUP_X + FRAME_X, 3);
    expect(line?.baselineY ?? 0).toBeGreaterThan(GROUP_Y + FRAME_Y);

    // Old failure mode: indexFrameLayouts rejected the nested frame and this threw.
    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(pdf.getPageCount()).toBe(1);

    // The caption's glyphs are really written, not merely tolerated.
    const content = contentStream(pdf);
    expect(content).toMatch(/\b(Tj|TJ)\b/);
    expect(content).toMatch(/BT\b/);

    const items = await extractTextItems(bytes);
    expect(items.map((item) => item.str).join(" ")).toContain("Grouped caption");

    // Extracted glyph origin matches the page-space layout line, proving the group origin was
    // added to the frame box (and not drawn at the group-relative x/y).
    expect(items).toHaveLength(frame?.lines.length ?? 0);
    items.forEach((item, index) => {
      const expected = frame?.lines[index];
      // pdf-lib emits glyphs at the run's absolute x; the line starts at its first run.
      const firstRunX = expected?.runs[0]?.x ?? expected?.x ?? 0;
      expect(item.transform[4]).toBeCloseTo(firstRunX, 2);
      expect(item.transform[5]).toBeCloseTo(792 - (expected?.baselineY ?? 0), 2);
    });

    // Without the origin the glyph would sit 100 pt left of the placed line.
    expect(items[0]?.transform[4]).toBeGreaterThan(GROUP_X);
  });

  it("is deterministic across two exports of the grouped frame", async () => {
    const doc = groupedCaptionDoc();
    const layout = layoutDocument(doc, registry);
    const first = await exportToPdf(doc, layout, FONT_OPTIONS);
    const second = await exportToPdf(doc, layout, FONT_OPTIONS);
    expect(second).toEqual(first);
  });
});
