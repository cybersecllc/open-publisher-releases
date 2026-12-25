/**
 * Canvas-vs-PDF parity for tables (#168, slice A).
 *
 * The SVG canvas and this exporter must paint a table from the same numbers: the grid tracks in
 * the `TableObject`, the fills and border the exporter's `drawTable` resolves, and the cell glyph
 * positions in `LayoutResult.tables`. The canvas is the newer renderer (its paint landed after the
 * exporter's), so the assertion below is deliberately one-directional in spirit: every cell
 * rectangle and every glyph position the canvas *model* computes must be the geometry the PDF
 * actually contains.
 *
 * No rasteriser is involved. The produced PDF is read back with two independent readers — pdf.js
 * for the glyph items and their text matrices, and pdf-lib for the decoded content stream — so the
 * test states exact coordinates (points, 1 in = 72 pt) rather than pixel tolerances. That also
 * keeps it runnable on hosts without a canvas implementation, where the pixel gates
 * (`parity.test.ts`) would fail. The canvas model is the DOM-free half of the renderer
 * (`layoutToSvgModel`), so the comparison covers the geometry `PageCanvas` paints.
 *
 * Fixture: one 3 × 3 table with a header fill, an alternating-row fill, a 1 pt border and three
 * unequal column widths, so a renderer that assumes a uniform grid fails.
 */
import { PDFArray, PDFDocument, PDFRawStream, PDFRef, decodePDFRawStream } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import {
  layoutToSvgModel,
  registryAdvanceAtUnitSize,
  type SvgTableModel,
} from "../../../apps/web/src/canvas/model.js";
import { exportToPdf } from "../src/index.js";
import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** Page height in points, so a page-space baseline can be flipped into PDF space by hand. */
const PAGE_HEIGHT_PT = 792;

/** The table: x 72, y 96, columns 90/80/70, rows 26/22/22 — pathologically unequal on purpose. */
function tableDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "table-parity-doc",
    title: "Table parity",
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
    pages: [
      {
        id: "pg-1",
        objects: [
          {
            id: "tbl-1",
            type: "table",
            x: 72,
            y: 96,
            width: 240,
            height: 70,
            rows: 3,
            cols: 3,
            colWidthsPt: [90, 80, 70],
            rowHeightsPt: [26, 22, 22],
            cells: [
              [{ text: "Head A" }, { text: "Head B" }, { text: "Head C" }],
              [{ text: "one" }, { text: "two" }, { text: "three" }],
              [{ text: "4" }, { text: "5" }, { text: "6" }],
            ],
            borderColor: "#334155",
            borderWidthPt: 1,
            headerRowFill: "#dbeafe",
            alternatingRowFill: "#f8fafc",
          },
        ],
      },
    ],
  });
}

/** The page's decoded content stream, jointed over every stream in `/Contents`. */
function contentStream(pdf: PDFDocument): string {
  const page = pdf.getPage(0);
  const contents = page.node.Contents();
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

/** A rectangle as the content stream writes it, in PDF user space (y up). */
interface PdfRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Every `x y w h re` rectangle in the content stream.
 *
 * Inside a table the exporter emits `re` exactly once per non-empty cell: the text clip
 * (`re W n`). The outer border and the interior rules are paths (`m`/`l`/`h`), not `re`, so this
 * list is the cell geometry itself.
 */
function rectOperators(content: string): PdfRect[] {
  const rects: PdfRect[] = [];
  const pattern = /^(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) re$/gm;
  for (const match of content.matchAll(pattern)) {
    rects.push({
      x: Number(match[1]),
      y: Number(match[2]),
      width: Number(match[3]),
      height: Number(match[4]),
    });
  }
  return rects;
}

interface TextItem {
  readonly str: string;
  readonly x: number;
  readonly y: number;
}

/** The glyph items pdf.js reads back, in the order the exporter painted them. */
async function extractText(bytes: Uint8Array): Promise<TextItem[]> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();
    const items: TextItem[] = [];
    for (const item of content.items) {
      // pdf.js infers a space item for the gap between two cells; only glyph runs are compared.
      if ("str" in item && item.str.trim().length > 0) {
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

describe("canvas table ↔ PDF table parity", () => {
  let registry: FontRegistry;
  let doc: Document;
  let table: SvgTableModel;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = tableDoc();
    const layout = layoutDocument(doc, registry);
    const model = layoutToSvgModel(doc, layout, {
      advanceAtUnitSize: registryAdvanceAtUnitSize(registry),
    });
    const painted = model.pages[0]!.objects.find(
      (entry): entry is SvgTableModel => entry.kind === "table",
    );
    if (painted === undefined) throw new Error("the canvas model did not paint the table");
    table = painted;
  });

  it("canvas cell rectangles are the exporter's clip rectangles, cell for cell", async () => {
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const rects = rectOperators(contentStream(await PDFDocument.load(bytes)));

    // Tracks are the exporter's running sums, and the fixture's are deliberately unequal.
    expect(table.columnLefts).toEqual([72, 162, 242]);
    expect(table.rowTops).toEqual([96, 122, 144]);

    // One `re` per non-empty cell, in the exporter's row-major order.
    expect(rects).toHaveLength(9);

    const expected = table.cells.map((cell) => ({
      x: cell.box.x,
      y: PAGE_HEIGHT_PT - (cell.box.y + cell.box.height),
      width: cell.box.width,
      height: cell.box.height,
    }));
    expect(rects).toEqual(expected);

    // Spelled out, so a uniform-grid mistake is visible without reading `expected`.
    expect(rects[0]).toEqual({ x: 72, y: 670, width: 90, height: 26 });
    expect(rects[1]).toEqual({ x: 162, y: 670, width: 80, height: 26 });
    expect(rects[8]).toEqual({ x: 242, y: 626, width: 70, height: 22 });
  });

  it("canvas glyphs sit on the exporter's text matrices, run for run", async () => {
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const items = await extractText(bytes);

    const expected = table.cells.flatMap((cell) =>
      cell.runs.map((run) => ({
        str: run.text,
        x: run.x,
        y: PAGE_HEIGHT_PT - run.baselineY,
      })),
    );
    expect(items.map((item) => item.str)).toEqual(expected.map((entry) => entry.str));
    items.forEach((item, index) => {
      // The engine placed both numbers; the exporter only flips y.
      expect(item.x).toBeCloseTo(expected[index]!.x, 9);
      expect(item.y).toBeCloseTo(expected[index]!.y, 9);
    });

    // Exact numbers for the first and last cell, so "close to the layout" cannot hide a shift.
    expect(items[0]).toMatchObject({ str: "Head A", x: 76 });
    expect(items[0]!.y).toBeCloseTo(679.362304, 5);
    expect(items[8]).toMatchObject({ str: "6", x: 246 });
    // The cell text is vertically centred, so the 22 pt third row's baseline sits 2 pt below the
    // 26 pt header row's: both the canvas model and the exporter derive it from the row box.
    expect(items[8]!.y).toBeCloseTo(633.362304, 5);

    // Cell text is 10 pt because the layout *says* so (TABLE_CELL_FONT_SIZE_PT), never because a
    // width was divided by an advance.
    for (const cell of table.cells) {
      for (const run of cell.runs) expect(run.fontSizePt).toBe(10);
    }
  });

  it("canvas fills and grid match the exporter's paint, colour for colour", async () => {
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), FONT_OPTIONS);
    const content = contentStream(await PDFDocument.load(bytes));

    // Header fill (#dbeafe), alternating fill (#f8fafc) and border stroke (#334155), as rgb ops.
    expect(content).toContain("0.8588235294117647 0.9176470588235294 0.996078431372549 rg");
    expect(content).toContain("0.9725490196078431 0.9803921568627451 0.9882352941176471 rg");
    expect(content).toContain("0.2 0.2549019607843137 0.3333333333333333 RG");

    // Fills: row 0 all header, row 1 all alternating (odd row), row 2 none — the precedence the
    // canvas model resolves through `cell > header > alternating`.
    const fillOf = (row: number, column: number) =>
      table.cells.find((cell) => cell.row === row && cell.column === column)?.fill?.color ?? null;
    expect([0, 1, 2].map((column) => fillOf(0, column))).toEqual(["#dbeafe", "#dbeafe", "#dbeafe"]);
    expect([0, 1, 2].map((column) => fillOf(1, column))).toEqual(["#f8fafc", "#f8fafc", "#f8fafc"]);
    expect([0, 1, 2].map((column) => fillOf(2, column))).toEqual([null, null, null]);

    // Grid: one outline (72..312 × 626..696 in PDF space) plus one rule per interior boundary.
    for (const rule of [
      "162 696 m\n162 696 m\n162 626 l",
      "242 696 m\n242 696 m\n242 626 l",
      "72 670 m\n72 670 m\n312 670 l",
      "72 648 m\n72 648 m\n312 648 l",
    ]) {
      expect(content).toContain(rule);
    }
    // The canvas paints exactly those two vertical and two horizontal interior rules.
    expect(table.columnLefts.slice(1)).toEqual([162, 242]);
    expect(table.rowTops.slice(1)).toEqual([122, 144]);
  });
});
