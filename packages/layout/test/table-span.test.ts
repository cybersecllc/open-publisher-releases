/**
 * Merged-cell layout (#168): a span is laid out once, at the block it covers.
 *
 * The rule under test is the one the PDF exporter and the canvas both depend on: `TableLayout` is
 * the single measurement authority, so a merge is resolved *here* and never by a renderer. An
 * anchor measures its folded text once inside the box its span covers — `cols` column tracks wide,
 * `rows` row tracks tall — and the cells the span covers contribute no lines at all. A renderer that
 * paints one cell per `TableLayout.cells` entry therefore paints the merged text once, instead of
 * once per covered cell.
 *
 * The last test pins the other half of the contract: a table with no `span` anywhere must lay out
 * exactly as it did before merges existed, down to the serialized bytes of the fixture.
 */
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { layoutDocument, TABLE_CELL_PADDING_PT, type TableLayout } from "@opub/layout";

import { loadTestRegistry } from "./helpers.js";
import {
  mergedTableDoc,
  SPAN_COL_WIDTHS_PT,
  SPAN_ROW_HEIGHTS_PT,
  SPAN_TABLE_X,
  SPAN_TABLE_Y,
  tableOf,
  unmergedTableDoc,
} from "./table-fixtures.js";

type LayoutTables = ReturnType<typeof layoutDocument>;

/**
 * The exact `TableLayout` JSON the engine emitted for {@link unmergedTableDoc} *before*
 * `layoutTable` learned about spans. Compared as `JSON.stringify` output, so it pins key order and
 * every rounded number, not just deep equality.
 */
const GOLDEN_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "golden",
  "table-span-unmerged.json",
);
const UNMERGED_GOLDEN: string = JSON.stringify(JSON.parse(readFileSync(GOLDEN_PATH, "utf8")));

function tableLayoutOf(layout: LayoutTables, tableId: string): TableLayout {
  const found = layout.tables.find((entry) => entry.tableId === tableId);
  if (found === undefined) throw new Error(`layout produced no TableLayout for ${tableId}`);
  return found;
}

/** Row-major `row:column` keys of the cells the layout emitted. */
function keysOf(tableLayout: TableLayout): string[] {
  return tableLayout.cells.map((cell) => `${cell.row}:${cell.column}`);
}

describe("merged-cell table layout (#168)", () => {
  it("lays the 2x2 anchor out inside the spanned box and drops the three covered cells", async () => {
    const registry = await loadTestRegistry();
    const doc = mergedTableDoc();
    const table = tableOf(doc);
    const tableLayout = tableLayoutOf(layoutDocument(doc, registry), table.id);

    // The block is (0,0) + (0,1) + (1,0) + (1,1). Only the anchor survives it, so the grid emits
    // one entry for the anchor plus the three cells outside the block ((2,1) is empty and skipped).
    expect(keysOf(tableLayout)).toEqual(["0:0", "0:2", "1:2", "2:0", "2:2"]);
    expect(tableLayout.cells).toHaveLength(5);

    const anchor = tableLayout.cells[0];
    if (anchor === undefined) throw new Error("no anchor cell laid out");
    expect(anchor.span).toEqual({ rows: 2, cols: 2 });

    // One measurement of the folded string: the anchor's own text, exactly as the merge wrote it.
    expect(anchor.runs).toHaveLength(1);
    expect(anchor.runs.map((run) => run.text)).toEqual(["Merged block B1 C1 D1"]);

    // The box is the whole block: columns 0..1 wide, rows 0..1 tall.
    const spannedWidth = SPAN_COL_WIDTHS_PT[0] + SPAN_COL_WIDTHS_PT[1];
    const spannedHeight = SPAN_ROW_HEIGHTS_PT[0] + SPAN_ROW_HEIGHTS_PT[1];
    expect(spannedWidth).toBe(156);
    expect(spannedHeight).toBe(70);

    // Left-aligned, so the run starts at the block's left edge plus the documented padding — the
    // per-track rule and the block rule agree at the left edge, which is why x alone cannot prove
    // the span; the baseline below can.
    expect(anchor.runs[0]?.x).toBeCloseTo(SPAN_TABLE_X + TABLE_CELL_PADDING_PT, 6);

    // The baseline is centred in the block, so it falls below the first row's own bottom (130):
    // a per-row layout would have put it inside row 0.
    const firstRowBottom = SPAN_TABLE_Y + SPAN_ROW_HEIGHTS_PT[0];
    expect(firstRowBottom).toBe(130);
    expect(anchor.baselineY).toBeGreaterThan(firstRowBottom);
    expect(anchor.baselineY).toBeLessThan(SPAN_TABLE_Y + spannedHeight);

    // Zero lines from the three covered cells — not a folded copy, not a separately measured one.
    const laidOutText = tableLayout.cells.flatMap((cell) => cell.runs.map((run) => run.text));
    expect(laidOutText).toEqual(["Merged block B1 C1 D1", "side", "side2", "1", "333"]);
    expect(laidOutText).not.toContain("B1");
    expect(laidOutText).not.toContain("C1");
    expect(laidOutText).not.toContain("D1");

    // Cells outside the block keep their own track and their own text.
    const side = tableLayout.cells.find((cell) => cell.row === 0 && cell.column === 2);
    expect(side?.span).toBeUndefined();
    expect(side?.runs[0]?.x).toBeCloseTo(
      SPAN_TABLE_X + SPAN_COL_WIDTHS_PT[0] + SPAN_COL_WIDTHS_PT[1] + TABLE_CELL_PADDING_PT,
      6,
    );
  });

  it("merges a block that touches the grid's far edge", async () => {
    const registry = await loadTestRegistry();
    // (1,1) over 2x2 reaches the last row and the last column, so the block's box ends exactly on
    // the table's own edge and no track is read past the grid.
    const doc = mergedTableDoc({ row: 1, column: 1, rows: 2, cols: 2 });
    const table = tableOf(doc);
    const tableLayout = tableLayoutOf(layoutDocument(doc, registry), table.id);

    expect(keysOf(tableLayout)).toEqual(["0:0", "0:1", "0:2", "1:0", "1:1", "2:0"]);
    const anchor = tableLayout.cells.find((cell) => cell.row === 1 && cell.column === 1);
    expect(anchor?.span).toEqual({ rows: 2, cols: 2 });
    expect(anchor?.runs.map((run) => run.text)).toEqual(["D1 side2 333"]);

    // Centred in rows 1..2 (tops 130 and 170 → block bottom 220) and columns 1..2 (left 108,
    // width 144), so the run's right edge stays inside the block.
    const blockLeft = SPAN_TABLE_X + SPAN_COL_WIDTHS_PT[0];
    const blockWidth = SPAN_COL_WIDTHS_PT[1] + SPAN_COL_WIDTHS_PT[2];
    const run = anchor?.runs[0];
    if (run === undefined) throw new Error("edge anchor has no run");
    expect(run.x).toBeCloseTo(blockLeft + TABLE_CELL_PADDING_PT, 6);
    expect(run.x + run.widthPt).toBeLessThanOrEqual(blockLeft + blockWidth);
    expect(anchor?.baselineY).toBeGreaterThan(130);
    expect(anchor?.baselineY).toBeLessThan(220);
  });

  it("clamps a span that would run past the grid instead of reading outside it", async () => {
    const registry = await loadTestRegistry();
    // `bad-table-span` rejects this document, so layout only has to stay in bounds when it is
    // handed one anyway. A span clamped to a single remaining cell is not a merge at all, so the
    // cell lays out as an ordinary cell and nothing is covered.
    const doc = unmergedTableDoc();
    const table = tableOf(doc);
    const corner = table.cells[2]?.[2];
    if (corner === undefined) throw new Error("fixture lost its corner cell");
    corner.span = { rows: 9, cols: 9 };

    const tableLayout = tableLayoutOf(layoutDocument(doc, registry), table.id);
    expect(keysOf(tableLayout)).toEqual(["0:0", "0:1", "0:2", "1:0", "1:1", "1:2", "2:0", "2:2"]);
    expect(
      tableLayout.cells.find((cell) => cell.row === 2 && cell.column === 2)?.span,
    ).toBeUndefined();
  });

  it("lays an unmerged table out exactly as it did before spans existed", async () => {
    const registry = await loadTestRegistry();
    const doc = unmergedTableDoc();
    const table = tableOf(doc);
    const tableLayout = tableLayoutOf(layoutDocument(doc, registry), table.id);

    // Every non-empty cell is its own entry, in row-major order, and none carries a `span` key.
    expect(keysOf(tableLayout)).toEqual(["0:0", "0:1", "0:2", "1:0", "1:1", "1:2", "2:0", "2:2"]);
    for (const cell of tableLayout.cells) {
      expect(Object.keys(cell)).toEqual(["row", "column", "runs", "widthPt", "baselineY"]);
    }
    // Serialized output therefore carries no new key for a document that never merged anything.
    expect(JSON.stringify(tableLayout)).not.toContain("span");

    // Byte-for-byte the pre-merge layout: the golden is what the engine emitted for this fixture
    // before `layoutTable` learned about spans, so a reordered key or a shifted number fails here
    // rather than at a renderer.
    if (process.env.UPDATE_GOLDEN === "1") {
      const serialized = JSON.stringify(tableLayout);
      await writeFile(GOLDEN_PATH, `${JSON.stringify(JSON.parse(serialized), null, 2)}\n`, "utf8");
      return;
    }
    expect(JSON.stringify(tableLayout)).toBe(UNMERGED_GOLDEN);
  });
});
