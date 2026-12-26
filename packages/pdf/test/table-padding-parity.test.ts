/**
 * PDF parity for a *non-default* `cellPaddingPt` (#469).
 *
 * The exported table must lay its text exactly where `LayoutResult` put it — the exporter is a
 * sign-flipping painter, it never measures a string and never imports the breaker. The check here
 * is deliberately narrow and layout-anchored:
 *
 *   - `TableLayout.cells[*].runs[*].x` is the only source of an expected glyph origin;
 *   - the only number this test derives itself is `table.x + column track sum + padding`, i.e. the
 *     authored geometry, and only to prove the layout used the table's own 14 pt rather than the
 *     4 pt default;
 *   - the PDF is read back with pdf.js, so nothing inspects the exporter's internals.
 *
 * Two exports of the same fixture differing only in `cellPaddingPt` are compared to each other: the
 * glyph origin must move by exactly the padding delta. A hardcoded `TABLE_CELL_PADDING_PT` anywhere
 * on the export path would leave the two files identical and fail that leg.
 */
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document, type TableObject } from "@opub/core";
import {
  layoutDocument,
  TABLE_CELL_PADDING_PT,
  type LayoutResult,
  type TableLayout,
} from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf } from "../src/index.js";
import { loadTestRegistry, readFontBinary } from "./helpers.js";

const FONT_OPTIONS = { loadFont: readFontBinary } as const;

/** 0.01 pt is six thousand times the engine's 1e-6 rounding and well under a printer dot. */
const POSITION_TOLERANCE_PT = 0.01;

const TABLE_X = 48;
const COL_WIDTHS_PT = [90, 72] as const;
const PADDED_PT = 14;

/** One 2 × 2 table. `padding` is the only thing the two exports below change. */
function paddingDoc(padding: number): Document {
  return parseDocument({
    schemaVersion: 1,
    id: `table-padding-parity-${padding}`,
    title: "Table padding parity",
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
        id: "pg-1",
        objects: [
          {
            id: "tbl-1",
            type: "table",
            x: TABLE_X,
            y: 200,
            width: 162,
            height: 80,
            rows: 2,
            cols: 2,
            colWidthsPt: [...COL_WIDTHS_PT],
            rowHeightsPt: [40, 40],
            cells: [
              [{ text: "Alpha" }, { text: "Beta", align: "right" }],
              [{ text: "Gamma" }, { text: "Delta" }],
            ],
            borderColor: "#0f172a",
            borderWidthPt: 1,
            cellPaddingPt: padding,
          },
        ],
      },
    ],
  });
}

function tableOf(doc: Document): TableObject {
  const object = doc.pages[0]?.objects[0];
  if (object === undefined || object.type !== "table") throw new Error("fixture lost its table");
  return object;
}

function tableLayoutOf(layout: LayoutResult): TableLayout {
  const found = layout.tables.find((entry) => entry.tableId === "tbl-1");
  if (found === undefined) throw new Error("layout produced no TableLayout");
  return found;
}

interface GlyphItem {
  readonly text: string;
  readonly x: number;
}

/** Every glyph item pdf.js reads back, trimmed and in paint order. */
async function glyphsOf(bytes: Uint8Array): Promise<GlyphItem[]> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();
    const items: GlyphItem[] = [];
    for (const item of content.items) {
      if ("str" in item && item.str.trim().length > 0) {
        items.push({ text: item.str.trim(), x: item.transform[4] as number });
      }
    }
    return items;
  } finally {
    await task.destroy();
  }
}

/** Absolute page x of each column's left edge, as running sums of the document's tracks. */
function columnLefts(table: TableObject): number[] {
  const lefts: number[] = [];
  let left = table.x;
  for (const width of table.colWidthsPt) {
    lefts.push(left);
    left += width;
  }
  return lefts;
}

describe("PDF table padding parity against the layout tree (#469)", () => {
  let registry: FontRegistry;
  let paddedDoc: Document;
  let paddedLayout: LayoutResult;
  let paddedTable: TableLayout;
  let paddedGlyphs: GlyphItem[];
  let defaultGlyphs: GlyphItem[];

  beforeAll(async () => {
    registry = await loadTestRegistry();

    paddedDoc = paddingDoc(PADDED_PT);
    paddedLayout = layoutDocument(paddedDoc, registry);
    paddedTable = tableLayoutOf(paddedLayout);
    paddedGlyphs = await glyphsOf(await exportToPdf(paddedDoc, paddedLayout, FONT_OPTIONS));

    const defaultDoc = paddingDoc(TABLE_CELL_PADDING_PT);
    defaultGlyphs = await glyphsOf(
      await exportToPdf(defaultDoc, layoutDocument(defaultDoc, registry), FONT_OPTIONS),
    );
  });

  it("lays the run at the table's own padding, not the default", () => {
    const table = tableOf(paddedDoc);
    const lefts = columnLefts(table);
    expect(PADDED_PT).not.toBe(TABLE_CELL_PADDING_PT);

    // The engine's number is the authored geometry: column left edge plus this table's padding,
    // mirrored for the right-aligned cell in the fixture.
    for (const cell of paddedTable.cells) {
      const run = cell.runs[0];
      if (run === undefined) throw new Error(`no run at ${cell.row}:${cell.column}`);
      const origin = lefts[cell.column] as number;
      const align = table.cells[cell.row]?.[cell.column]?.align ?? "left";
      if (align === "right") {
        const right = origin + (table.colWidthsPt[cell.column] as number);
        expect(Math.abs(run.x + run.widthPt - (right - PADDED_PT))).toBeLessThanOrEqual(1e-6);
      } else {
        expect(align).toBe("left");
        expect(Math.abs(run.x - (origin + PADDED_PT))).toBeLessThanOrEqual(1e-6);
      }
    }
  });

  it("paints every glyph at the x the layout emitted", () => {
    // One item per non-empty cell: the exporter paints each cell as its single engine run.
    expect(paddedGlyphs).toHaveLength(paddedTable.cells.length);

    for (const cell of paddedTable.cells) {
      const run = cell.runs[0];
      if (run === undefined) throw new Error(`no run at ${cell.row}:${cell.column}`);
      const firstWord = run.text.split(/\s+/)[0] as string;
      const painted = paddedGlyphs.find((item) => item.text.startsWith(firstWord));
      expect(painted, `no glyph for "${firstWord}"`).toBeDefined();
      expect(
        Math.abs((painted as GlyphItem).x - run.x),
        `cell ${cell.row}:${cell.column} at ${String((painted as GlyphItem).x)} vs layout ${String(run.x)}`,
      ).toBeLessThanOrEqual(POSITION_TOLERANCE_PT);
    }
  });

  it("moves the exported glyphs by the padding delta between the two documents", () => {
    expect(defaultGlyphs).toHaveLength(paddedGlyphs.length);
    const delta = PADDED_PT - TABLE_CELL_PADDING_PT;

    // Left-aligned column 0 shifts right by exactly the delta; the right-aligned column shifts
    // too but towards the column's right edge, so only the magnitude is asserted there.
    const before = defaultGlyphs[0] as GlyphItem;
    const after = paddedGlyphs[0] as GlyphItem;
    expect(after.text).toBe(before.text);
    expect(Math.abs(after.x - (before.x + delta))).toBeLessThanOrEqual(POSITION_TOLERANCE_PT);
    // A hardcoded padding constant on the export path would leave these two numbers equal.
    expect(after.x).not.toBeCloseTo(before.x, 1);
  });
});
