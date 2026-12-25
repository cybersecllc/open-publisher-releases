/**
 * A bold run must reach the PDF as the *bold face*, not as the line's body face (#178).
 *
 * `@opub/layout` resolves a run's face and hands it over on `LayoutRun.resolvedFace`; the exporter
 * embeds one PDF font per face file and must pick the font per run. That is a claim about the
 * produced bytes, so this file checks them directly instead of trusting the exporter's call sites:
 *
 *   1. layout names two different face files for the two runs of one line;
 *   2. the decoded content stream contains one text-showing operator per run, and the operator that
 *      draws the bold run selects a font resource whose `BaseFont` is the bold face's PostScript
 *      name — while the neighbour selects the body face's;
 *   3. an independent reader (pdf.js) reports the bold word as its own text item with a font name
 *      distinct from the body's, so the face survives extraction too.
 *
 * Point 3 also explains the trap this test guards against: pdf.js *merges* consecutive runs that
 * share a face into one item (the body text after the bold word arrives as a single string), so a
 * per-word lookup only ever finds the words whose face changes — exactly the bold one. A whole-line
 * string never carries the bold word's face, because that word is not part of it.
 *
 * Every expected font comes from `LayoutRun.resolvedFace.file`; nothing here re-measures or infers
 * a face.
 */
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
  decodePDFRawStream,
  type PDFPage,
} from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument, type LayoutResult, type LayoutRun } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";

import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

const PAGE_HEIGHT_PT = 792;

/** One US Letter page whose single paragraph bolds its first word. */
function boldWordDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-run-face",
    title: "Run face",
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
      s: {
        id: "s",
        paragraphs: [
          {
            id: "p1",
            lineHeight: 1.5,
            runs: [
              { text: "Loud", fontSizePt: 12, fontWeight: 700 },
              { text: "quiet", fontSizePt: 12 },
            ],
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

interface TextOp {
  /** The `/F…` resource name the operator selected, without the slash. */
  readonly fontKey: string;
  readonly sizePt: number;
  readonly xPt: number;
  readonly yPt: number;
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

/** The PDF's `BaseFont` for a font resource, e.g. `/Inter-Bold-7572` (pdf-lib appends a random tag). */
function baseFontName(page: PDFPage, fontKey: string): string {
  const fontDict = page.node.Resources()?.lookup(PDFName.of("Font"), PDFDict);
  if (fontDict === undefined) throw new Error("the page has no /Font resources");
  const entry = PDFName.of(fontKey);
  if (!fontDict.has(entry)) throw new Error(`the page has no font resource /${fontKey}`);
  const base = fontDict.lookup(entry, PDFDict).get(PDFName.of("BaseFont"));
  if (base === undefined) throw new Error(`font resource /${fontKey} declares no BaseFont`);
  return String(base);
}

/**
 * The page's text-showing operators, in the order the exporter wrote them.
 *
 * pdf-lib emits one `BT … ET` block per `drawText`, with the font (`/X <size> Tf`) and the position
 * (`1 0 0 1 <x> <y> Tm`) taken straight from the call — so the blocks line up with the layout runs,
 * and the operation's own font is the only thing that decides the painted face.
 */
function textOps(pdf: PDFDocument, pageIndex = 0): TextOp[] {
  const ops: TextOp[] = [];
  for (const block of contentStream(pdf, pageIndex).matchAll(/BT([\s\S]*?)ET/g)) {
    const body = block[1] ?? "";
    const font = /\/(\S+) (\S+) Tf/.exec(body);
    const position = /1 0 0 1 (\S+) (\S+) Tm/.exec(body);
    if (font === null || position === null) continue;
    ops.push({
      fontKey: font[1] as string,
      sizePt: Number(font[2]),
      xPt: Number(position[1]),
      yPt: Number(position[2]),
    });
  }
  return ops;
}

/** A face file's PostScript stem: `Inter-Bold.ttf` → `Inter-Bold` (the bundled names are exact). */
function faceStem(file: string): string {
  return file.replace(/\.ttf$/i, "");
}

/** pdf-lib appends a random tag to `BaseFont`, so the face is named by the stem of that name. */
function baseFontStem(baseFont: string): string {
  return baseFont.replace(/^\//, "").replace(/-\d+$/, "");
}

interface ExtractedItem {
  readonly text: string;
  readonly fontName: string;
}

/** Reads the page's text items with pdfjs-dist, an independent PDF reader. */
async function extractTextItems(bytes: Uint8Array): Promise<ExtractedItem[]> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();
    return content.items.flatMap((item) =>
      "str" in item ? [{ text: item.str, fontName: item.fontName }] : [],
    );
  } finally {
    await task.destroy();
  }
}

describe("a bold run exports in the bold face (#178)", () => {
  let layout: LayoutResult;
  let bytes: Uint8Array;
  let runs: LayoutRun[];
  let baselineY: number;

  beforeAll(async () => {
    const registry: FontRegistry = await loadTestRegistry();
    const doc = boldWordDoc();
    layout = layoutDocument(doc, registry);
    const line = layout.frames[0]?.lines[0];
    if (line === undefined) throw new Error("the fixture laid out no line");
    runs = [...line.runs];
    baselineY = line.baselineY;
    bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
  }, 60_000);

  it("resolves a different face file for the bold run than for the body run", () => {
    // Sanity: the fixture really needs two faces, so nothing below can pass on one font.
    expect(runs.map((run) => run.text)).toEqual(["Loud", "quiet"]);
    expect(runs.map((run) => run.resolvedFace.file)).toEqual([
      "Inter-Bold.ttf",
      "Inter-Regular.ttf",
    ]);
  });

  it("selects the bold face's font resource for the bold run's text operator", async () => {
    const pdf = await PDFDocument.load(bytes);
    const ops = textOps(pdf);

    // One operator per run, in run order: the exporter paints each run separately, at the size and
    // x layout put it.
    expect(ops).toHaveLength(runs.length);
    ops.forEach((op, index) => {
      expect(op.sizePt).toBeCloseTo(runs[index]!.fontSizePt, 3);
      expect(op.xPt).toBeCloseTo(runs[index]!.x, 3);
      expect(op.yPt).toBeCloseTo(PAGE_HEIGHT_PT - baselineY, 3);
    });

    const [bold, body] = [ops[0] as TextOp, ops[1] as TextOp];
    expect(bold.fontKey).not.toBe(body.fontKey);
    // Each operator's font is the face layout resolved for that run — never the line's first face.
    expect(baseFontStem(baseFontName(pdf.getPage(0), bold.fontKey))).toBe(
      faceStem(runs[0]!.resolvedFace.file),
    );
    expect(baseFontStem(baseFontName(pdf.getPage(0), body.fontKey))).toBe(
      faceStem(runs[1]!.resolvedFace.file),
    );
  });

  it("keeps the bold word its own extracted item, in a font distinct from the body's", async () => {
    const items = await extractTextItems(bytes);

    const bolded = items.find((item) => item.text.trim() === "Loud");
    expect(bolded, "the PDF has no 'Loud' item").toBeDefined();

    const bodyItem = items.find((item) => item.text.includes("quiet"));
    expect(bodyItem, "the PDF has no body item").toBeDefined();

    expect(bolded!.fontName).not.toBe(bodyItem!.fontName);
    // The body text after the bold word is one merged item: pdf.js coalesces runs that share a face,
    // which is why a per-word lookup never sees them whole (see the file header).
    expect(bodyItem!.text.trim().endsWith("quiet")).toBe(true);
  });
});
