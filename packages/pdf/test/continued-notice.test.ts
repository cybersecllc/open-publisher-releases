/**
 * The automatic "Continued on/from page N" notices (#261) must reach the exported PDF exactly
 * where the layout engine put them.
 *
 * The notice is not a document object: `@opub/layout` derives it from the link graph and emits it
 * as an ordinary `LayoutLine`, so the exporter draws it through the same run painting path as body
 * text with no special case. That is a claim about the *output*, so this test reads the produced
 * PDF with an independent reader (pdfjs-dist) and checks the notice's text and baseline against
 * `LayoutResult` — the same numbers the SVG canvas paints from.
 *
 * The fixture's frame geometry is derived from the text metrics, not read back from the layout:
 * a 10 pt face at line height 1.5 gives a 15 pt pitch, and a 90 pt frame therefore holds six line
 * boxes — five body lines plus one notice band.
 */
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument, type FrameLayout, type LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

const FONT_SIZE = 10;
const LINE_HEIGHT = 1.5;
const PAGE_HEIGHT_PT = 792;
const FRAME_HEIGHT_PT = 6 * LINE_HEIGHT * FONT_SIZE;

/** A paragraph of one short word; every paragraph is exactly one line in the frame. */
function line(index: number): Record<string, unknown> {
  return {
    id: `p${index}`,
    lineHeight: LINE_HEIGHT,
    runs: [{ text: `word${index}`, fontSizePt: FONT_SIZE }],
  };
}

/**
 * Two US Letter pages, one frame each, linked across the page break, with both notices enabled.
 * Ten one-line paragraphs fill five body lines per frame around the reserved notice bands.
 */
function noticeDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "continued-notice-doc",
    title: "Continued notice PDF test",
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
    stories: {
      s: { id: "s", paragraphs: Array.from({ length: 10 }, (_unused, index) => line(index)) },
    },
    masterPages: {},
    pages: [
      {
        id: "pg0",
        objects: [
          {
            id: "f1",
            type: "text",
            x: 72,
            y: 72,
            width: 300,
            height: FRAME_HEIGHT_PT,
            storyId: "s",
            nextFrameId: "f2",
            showContinuedOn: true,
          },
        ],
      },
      {
        id: "pg1",
        objects: [
          {
            id: "f2",
            type: "text",
            x: 72,
            y: 72,
            width: 300,
            height: FRAME_HEIGHT_PT,
            storyId: "s",
            prevFrameId: "f1",
            showContinuedFrom: true,
          },
        ],
      },
    ],
    assets: {},
  });
}

interface ExtractedItem {
  readonly str: string;
  readonly x: number;
  /** Baseline in PDF space, points from the bottom of the page. */
  readonly y: number;
}

/** Reads the positioned text items of one page with pdfjs-dist, an independent PDF reader. */
async function extractTextItems(bytes: Uint8Array, pageNumber: number): Promise<ExtractedItem[]> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const items: ExtractedItem[] = [];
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

describe("exported PDF paints the continued notices where layout placed them", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  const layoutsByPage = (result: LayoutResult): Map<string, FrameLayout> =>
    new Map(result.frames.map((frame) => [frame.frameId, frame]));

  it("writes 'Continued on page 2' on page 1 at the layout baseline", async () => {
    const doc = noticeDoc();
    const layout = layoutDocument(doc, registry);
    const frames = layoutsByPage(layout);
    const f1 = frames.get("f1") as FrameLayout;

    const notice = f1.lines[f1.lines.length - 1]!;
    expect(notice.runs.map((run) => run.text).join(" ")).toBe("Continued on page 2");

    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    const items = await extractTextItems(bytes, 1);
    const painted = items.find((item) => item.str.includes("Continued on page 2"));

    expect(painted, "the PDF has no 'Continued on page 2' line").toBeDefined();
    expect(painted!.x).toBeCloseTo(notice.x, 1);
    // pdf.js reports the baseline in bottom-up PDF coordinates; layout's y grows downward.
    expect(painted!.y).toBeCloseTo(PAGE_HEIGHT_PT - notice.baselineY, 1);
  });

  it("writes 'Continued from page 1' on page 2 at the layout baseline", async () => {
    const doc = noticeDoc();
    const layout = layoutDocument(doc, registry);
    const frames = layoutsByPage(layout);
    const f2 = frames.get("f2") as FrameLayout;

    const notice = f2.lines[0]!;
    expect(notice.runs.map((run) => run.text).join(" ")).toBe("Continued from page 1");

    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    const items = await extractTextItems(bytes, 2);
    const painted = items.find((item) => item.str.includes("Continued from page 1"));

    expect(painted, "the PDF has no 'Continued from page 1' line").toBeDefined();
    expect(painted!.x).toBeCloseTo(notice.x, 1);
    expect(painted!.y).toBeCloseTo(PAGE_HEIGHT_PT - notice.baselineY, 1);
  });

  it("prints no notice in the PDF when the flags are off", async () => {
    const doc = noticeDoc();
    // Drop the flags, keeping the same chain: the same story then fills the frames with body text
    // only, and neither notice string exists anywhere in the export.
    const plain: Document = {
      ...doc,
      pages: doc.pages.map((page) => ({
        ...page,
        objects: page.objects.map((object) =>
          object.type === "text"
            ? { ...object, showContinuedOn: false, showContinuedFrom: false }
            : object,
        ),
      })),
    };

    const layout = layoutDocument(plain, registry);
    const bytes = await exportToPdf(plain, layout, FONT_OPTIONS);
    const items = [...(await extractTextItems(bytes, 1)), ...(await extractTextItems(bytes, 2))];

    expect(items.some((item) => item.str.startsWith("Continued "))).toBe(false);
  });
});
