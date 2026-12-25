/**
 * Canvas-vs-PDF table parity against the layout tree (#168).
 *
 * The parity gate's rule is that a renderer is compared to `LayoutResult`, never to the other
 * renderer's output: if the test's expected numbers came from the exporter, a wrong exporter and a
 * wrong canvas could agree and still be wrong. Here every expected number is derived from the
 * layout the document produces:
 *
 *   - cell boxes come from the table's `colWidthsPt` / `rowHeightsPt` tracks (the §LAYOUT_CONTRACT
 *     geometry `TableLayout` is keyed by), never from a rectangle the exporter happens to emit;
 *   - glyph positions come from `TableLayout.cells[*].runs[*].x` and
 *     `TableCellLayout.baselineY`, converted to PDF space by the exporter's own `toPdfY`, so the
 *     test cannot invent a second y-flip;
 *   - the exported PDF is read back with two independent readers (pdf.js for glyph items, pdf-lib
 *     for the decoded content stream), so nothing here inspects the exporter's internals.
 *
 * No wrapping is re-implemented: a cell's text is one engine-placed run and the test only asserts
 * where that run lands. Three legs are checked — layout → PDF boxes, layout → PDF glyph
 * positions, and canvas model ↔ PDF on *which cell holds which run*.
 *
 * Tolerance: `POSITION_TOLERANCE_PT` below. The layout engine rounds every coordinate to 1e-6 pt
 * (`stableRound`) before it reaches either renderer, so 0.01 pt is six thousand times the rounding
 * and far below one printer dot (1/300 in ≈ 0.24 pt), a cell padding (4 pt) or the narrowest column
 * in the fixture (64 pt). A shift at any of those scales fails.
 */
import { PDFArray, PDFDocument, PDFRawStream, PDFRef, decodePDFRawStream } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document, type TableObject, type TableCell } from "@opub/core";
import {
  layoutDocument,
  TABLE_CELL_FONT_SIZE_PT,
  TABLE_CELL_PADDING_PT,
  type LayoutResult,
  type TableLayout,
} from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import {
  layoutToSvgModel,
  registryAdvanceAtUnitSize,
  type SvgTableModel,
} from "../../../apps/web/src/canvas/model.js";
import { exportToPdf, toPdfY } from "../src/index.js";
import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

const PAGE_HEIGHT_PT = 792;

/**
 * Allowed difference between a number the layout placed and a number pdf.js reads back out of the
 * PDF, in points. Documented in the file header; see also the exact-equality assertions on the
 * track-derived boxes, which carry no tolerance because they are sums of integer track widths.
 */
const POSITION_TOLERANCE_PT = 0.01;

// ---------------------------------------------------------------------------------------------
// Fixture: one 3 × 3 table, unequal tracks, a header fill, an alternating fill, one empty cell,
// and one cell per alignment so the padding rule is exercised on all three.
// ---------------------------------------------------------------------------------------------

/** x 36, y 120, columns 96/64/88, rows 24/30/20 — no two tracks are equal on purpose. */
function tableDoc(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "table-layout-parity-doc",
    title: "Table parity against the layout tree",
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
            x: 36,
            y: 120,
            width: 248,
            height: 74,
            rows: 3,
            cols: 3,
            colWidthsPt: [96, 64, 88],
            rowHeightsPt: [24, 30, 20],
            cells: [
              [{ text: "Head A" }, { text: "Head B", align: "center" }, { text: "" }],
              [{ text: "alpha" }, { text: "beta gamma" }, { text: "delta", align: "right" }],
              [{ text: "1" }, { text: "22" }, { text: "333" }],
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

// ---------------------------------------------------------------------------------------------
// Layout-derived geometry
// ---------------------------------------------------------------------------------------------

interface Tracks {
  /** Absolute page x of each column's left edge. */
  readonly lefts: readonly number[];
  /** Absolute page y of each row's top edge. */
  readonly tops: readonly number[];
}

/**
 * The grid tracks as running sums of `colWidthsPt` / `rowHeightsPt`, starting at the table's
 * page position. `TableLayout` does not repeat them, so they are recomputed here from the document
 * tracks — not from any renderer — and cross-checked below against the canvas model and the PDF.
 */
function tracksOf(table: TableObject): Tracks {
  const lefts: number[] = [];
  let left = table.x;
  for (const width of table.colWidthsPt) {
    lefts.push(left);
    left += width;
  }
  const tops: number[] = [];
  let top = table.y;
  for (const height of table.rowHeightsPt) {
    tops.push(top);
    top += height;
  }
  return { lefts, tops };
}

/** A cell box in page space (top-left origin, +y down), derived from the tracks alone. */
interface CellBox {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

function cellBoxes(table: TableObject): ReadonlyMap<string, CellBox> {
  const { lefts, tops } = tracksOf(table);
  const boxes = new Map<string, CellBox>();
  for (let row = 0; row < table.rows; row += 1) {
    for (let column = 0; column < table.cols; column += 1) {
      const left = lefts[column] as number;
      const top = tops[row] as number;
      boxes.set(`${row}:${column}`, {
        left,
        right: left + (table.colWidthsPt[column] as number),
        top,
        bottom: top + (table.rowHeightsPt[row] as number),
      });
    }
  }
  return boxes;
}

function cellOf(table: TableObject, row: number, column: number): TableCell {
  const cell = (table.cells[row] ?? [])[column];
  if (cell === undefined) throw new Error(`fixture has no cell at ${row}:${column}`);
  return cell;
}

/** Row-major keys of the cells the layout placed text in. */
function laidOutKeys(tableLayout: TableLayout): string[] {
  return tableLayout.cells.map((cell) => `${cell.row}:${cell.column}`);
}

// ---------------------------------------------------------------------------------------------
// Readers: the exported PDF content stream (pdf-lib) and its glyph items (pdf.js)
// ---------------------------------------------------------------------------------------------

/** The page's decoded content stream, joined over every stream in `/Contents`. */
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

/** A rectangle exactly as the content stream writes it, in PDF user space (y up). */
interface PdfRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Every `x y w h re` rectangle in the content stream.
 *
 * In a table the exporter emits one `re` per non-empty cell — the text clip (`re W n`) — while the
 * outer border and the interior rules are `m`/`l` paths. So this list is the cell geometry the PDF
 * actually paints, independent of anything the test believes.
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
  /** Baseline, PDF space (y up). */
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
      // pdf.js may report the inter-word gap of a run as its own space item; glyphs are the cells.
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

/** Collapses whitespace: pdf.js may split a run at a space and the reader must not care. */
function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * The one box a glyph item belongs to, or `undefined` when it sits outside the grid.
 *
 * Membership is decided on the item's own page-space point (x, baseline flipped back by the
 * exporter's `toPdfY` inverse) against the track-derived boxes — the same boxes the canvas model is
 * checked against — so "which cell holds this run" is never answered by the exporter's paint order.
 */
function boxOwning(
  boxes: ReadonlyMap<string, CellBox>,
  item: TextItem,
): { readonly key: string; readonly box: CellBox } | undefined {
  const pageY = PAGE_HEIGHT_PT - item.y;
  for (const [key, box] of boxes) {
    if (
      item.x >= box.left - POSITION_TOLERANCE_PT &&
      item.x <= box.right + POSITION_TOLERANCE_PT &&
      pageY >= box.top - POSITION_TOLERANCE_PT &&
      pageY <= box.bottom + POSITION_TOLERANCE_PT
    ) {
      return { key, box };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------

describe("canvas table ↔ PDF table parity against the layout tree (#168)", () => {
  let registry: FontRegistry;
  let doc: Document;
  let table: TableObject;
  let layout: LayoutResult;
  let tableLayout: TableLayout;
  let boxes: ReadonlyMap<string, CellBox>;
  let canvas: SvgTableModel;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = tableDoc();
    const object = doc.pages[0]?.objects[0];
    if (object === undefined || object.type !== "table") throw new Error("fixture lost its table");
    table = object;

    layout = layoutDocument(doc, registry);
    const found = layout.tables.find((entry) => entry.tableId === table.id);
    if (found === undefined) throw new Error("layout produced no TableLayout for the fixture");
    tableLayout = found;
    boxes = cellBoxes(table);

    const model = layoutToSvgModel(doc, layout, {
      advanceAtUnitSize: registryAdvanceAtUnitSize(registry),
    });
    const painted = model.pages[0]?.objects.find(
      (entry): entry is SvgTableModel => entry.kind === "table",
    );
    if (painted === undefined) throw new Error("the canvas model did not paint the table");
    canvas = painted;
  });

  /** Exports the fixture and reads it back once per test, so no reader state is shared. */
  async function exportAndRead(): Promise<{ content: string; items: TextItem[] }> {
    const bytes = await exportToPdf(doc, layout, FONT_OPTIONS);
    return {
      content: contentStream(await PDFDocument.load(bytes)),
      items: await extractText(bytes),
    };
  }

  it("finds the layout's cell box behind every clip rectangle, cell for cell", async () => {
    // The layout skipped the empty cell; every other grid position carries a run.
    expect(tableLayout.cells).toHaveLength(8);
    expect(laidOutKeys(tableLayout)).toEqual([
      "0:0",
      "0:1",
      "1:0",
      "1:1",
      "1:2",
      "2:0",
      "2:1",
      "2:2",
    ]);

    const { content } = await exportAndRead();
    const rects = rectOperators(content);

    // One clip per laid-out cell, in the layout's own row-major order, and nothing else.
    expect(rects).toHaveLength(tableLayout.cells.length);

    const expected = tableLayout.cells.map((cell) => {
      const box = boxes.get(`${cell.row}:${cell.column}`) as CellBox;
      return {
        x: box.left,
        y: toPdfY(PAGE_HEIGHT_PT, box.bottom),
        width: box.right - box.left,
        height: box.bottom - box.top,
      };
    });
    // Track sums are exact integers, so the PDF's numbers must be exact too — not "close".
    expect(rects).toEqual(expected);

    // Spelled out, so a uniform-grid or offset mistake is visible without reading `expected`.
    expect(rects[0]).toEqual({ x: 36, y: 648, width: 96, height: 24 });
    expect(rects[1]).toEqual({ x: 132, y: 648, width: 64, height: 24 });
    expect(rects[7]).toEqual({ x: 196, y: 598, width: 88, height: 20 });
  });

  it("places every cell's run at the layout's x and baseline, within 0.01 pt", async () => {
    const { items } = await exportAndRead();

    // One glyph item per laid-out cell: the exporter paints each cell as its single engine run, so
    // a re-wrap, a second line or an extra measurement would show up as a count mismatch first.
    expect(items).toHaveLength(tableLayout.cells.length);

    const byCell = new Map<string, TextItem[]>();
    for (const item of items) {
      const owner = boxOwning(boxes, item);
      expect(owner, `glyph ${JSON.stringify(item.str)} at (${item.x}, ${item.y})`).toBeDefined();
      const key = (owner as { key: string }).key;
      byCell.set(key, [...(byCell.get(key) ?? []), item]);
    }

    for (const cell of tableLayout.cells) {
      const key = `${cell.row}:${cell.column}`;
      const cellItems = byCell.get(key) ?? [];
      expect(cellItems.length, `cell ${key} should hold one run`).toBeGreaterThanOrEqual(1);

      // Text: the run the layout placed, nothing rewritten by the reader.
      expect(normalise(cellItems.map((item) => item.str).join(""))).toBe(
        normalise(cell.runs.map((run) => run.text).join("")),
      );

      // Position: the layout's own number for x, and the baseline flipped by the exporter's helper.
      const run = cell.runs[0];
      if (run === undefined) throw new Error(`cell ${key} has no run`);
      expect(cellItems[0]?.x).toBeCloseTo(run.x, 2);
      expect(Math.abs((cellItems[0]?.x as number) - run.x)).toBeLessThanOrEqual(
        POSITION_TOLERANCE_PT,
      );
      const expectedBaseline = toPdfY(PAGE_HEIGHT_PT, cell.baselineY);
      for (const item of cellItems) {
        expect(Math.abs(item.y - expectedBaseline)).toBeLessThanOrEqual(POSITION_TOLERANCE_PT);
      }
    }

    // Every laid-out cell received ink, and no item landed outside the grid.
    expect([...byCell.keys()].sort()).toEqual(laidOutKeys(tableLayout).sort());
  });

  it("agrees with the canvas on which cell holds which run, cell for cell", async () => {
    const { items } = await exportAndRead();

    // Grid tracks: the canvas model's running sums are the same numbers the layout derives.
    const { lefts, tops } = tracksOf(table);
    expect(canvas.columnLefts).toEqual(lefts);
    expect(canvas.rowTops).toEqual(tops);

    // Boxes: every canvas cell box is the track-derived box, exactly.
    expect(canvas.cells).toHaveLength(table.rows * table.cols);
    for (const cell of canvas.cells) {
      const expected = boxes.get(`${cell.row}:${cell.column}`) as CellBox;
      expect(cell.box).toEqual({
        x: expected.left,
        y: expected.top,
        width: expected.right - expected.left,
        height: expected.bottom - expected.top,
      });
      // The canvas paints each cell's text straight from `TableLayout`, so it must not have
      // re-measured or re-wrapped either: zero runs for the empty cell, one for the rest.
      const laidOut = tableLayout.cells.some(
        (entry) => entry.row === cell.row && entry.column === cell.column,
      );
      expect(cell.runs).toHaveLength(laidOut ? 1 : 0);
    }

    // The canvas's per-cell text and the PDF's per-cell text, keyed identically.
    const canvasText = new Map<string, string>();
    for (const cell of canvas.cells) {
      canvasText.set(
        `${cell.row}:${cell.column}`,
        normalise(cell.runs.map((run) => run.text).join("")),
      );
    }
    const pdfText = new Map<string, string>([...boxes.keys()].map((key) => [key, ""]));
    for (const item of items) {
      const owner = boxOwning(boxes, item);
      if (owner === undefined) throw new Error(`unowned glyph ${JSON.stringify(item.str)}`);
      pdfText.set(owner.key, normalise(`${pdfText.get(owner.key) ?? ""}${item.str}`));
    }
    expect([...pdfText.keys()].sort()).toEqual([...canvasText.keys()].sort());
    for (const [key, text] of canvasText) {
      expect(pdfText.get(key), `cell ${key}`).toBe(text);
    }

    // And the canvas's glyph origin is the same engine-placed x the PDF painted (checked against
    // `TableLayout` above, so this leg only pins canvas ↔ PDF agreement).
    for (const cell of canvas.cells) {
      const run = cell.runs[0];
      if (run === undefined) continue;
      const item = items.find((entry) => {
        const owner = boxOwning(boxes, entry);
        return owner?.key === `${cell.row}:${cell.column}`;
      });
      expect(item, `cell ${cell.row}:${cell.column}`).toBeDefined();
      expect(Math.abs((item as TextItem).x - run.x)).toBeLessThanOrEqual(POSITION_TOLERANCE_PT);
    }
  });

  it("applies the documented cell padding and alignment, not a re-measured margin", async () => {
    // Anchor the rule the exporter and the canvas both rely on: a left-aligned cell's text starts
    // at its box's left edge plus TABLE_CELL_PADDING_PT, computed once by the layout engine.
    for (const cell of tableLayout.cells) {
      const box = boxes.get(`${cell.row}:${cell.column}`) as CellBox;
      const authored = cellOf(table, cell.row, cell.column);
      const run = cell.runs[0];
      if (run === undefined) throw new Error("laid-out cell without a run");
      const padding = Math.min(TABLE_CELL_PADDING_PT, box.right - box.left, box.bottom - box.top);
      const expectedX =
        authored.align === "center"
          ? box.left + (box.right - box.left - cell.widthPt) / 2
          : authored.align === "right"
            ? box.right - padding - cell.widthPt
            : box.left + padding;
      // The layout rounds to 6 decimals before either renderer sees the number, so 1e-6 is the
      // rounding, not slack in the rule.
      expect(Math.abs(run.x - expectedX)).toBeLessThanOrEqual(1e-6);
      // The face is the layout's choice, never a size derived from a width.
      if (authored.style.fontSizePt === undefined) {
        expect(run.fontSizePt).toBe(TABLE_CELL_FONT_SIZE_PT);
      }
    }
  });
});
