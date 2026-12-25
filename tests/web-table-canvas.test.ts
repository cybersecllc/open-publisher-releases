/**
 * Slice 1 of #168: the canvas paints a table object (grid, fills, borders, cell text).
 *
 * The PDF exporter already draws tables (`packages/pdf/src/objects.ts` `drawTable`); the canvas
 * model skipped them (`case "table": return;`), so an inserted table painted nothing. These tests
 * pin the model `layoutToSvgModel` builds for a populated table against the layout engine's
 * `LayoutResult.tables` — the same numbers the PDF consumes — so both renderers stay on one engine.
 */
import { describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";

import {
  layoutToSvgModel,
  registryAdvanceAtUnitSize,
  type SvgTableModel,
} from "../apps/web/src/canvas/model.js";
import { loadTestRegistry } from "../packages/layout/test/helpers.js";

/** A one-page document holding exactly one populated 3 × 3 table, no other ink. */
function tableDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "table-canvas-doc",
    title: "Table canvas",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 36, bottom: 36, inside: 36, outside: 36 },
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
            x: 100,
            y: 120,
            width: 180,
            height: 68,
            rows: 3,
            cols: 3,
            colWidthsPt: [60, 60, 60],
            rowHeightsPt: [24, 22, 22],
            cells: [
              [
                { text: "A", style: {}, align: "left" },
                { text: "B", style: {}, align: "center" },
                { text: "C", style: {}, align: "right" },
              ],
              [
                { text: "one", style: {}, align: "left" },
                { text: "", style: {}, align: "left" },
                { text: "3", style: {}, align: "right" },
              ],
              [
                { text: "", style: {}, align: "left" },
                { text: "", style: {}, align: "left" },
                { text: "", style: {}, align: "left" },
              ],
            ],
            borderColor: "#111827",
            borderWidthPt: 1,
            headerRowFill: "#e2e8f0",
            alternatingRowFill: "#f1f5f9",
          },
        ],
      },
    ],
  });
}

async function fixture() {
  const registry = await loadTestRegistry();
  const doc = tableDocument();
  const layout = layoutDocument(doc, registry);
  const model = layoutToSvgModel(doc, layout, {
    advanceAtUnitSize: registryAdvanceAtUnitSize(registry),
  });
  const page = model.pages[0]!;
  const table = page.objects.find((entry): entry is SvgTableModel => entry.kind === "table");
  if (table === undefined) throw new Error("no table model on the page");
  return { doc, layout, page, table };
}

describe("canvas table model", () => {
  it("emits a table object instead of skipping it", () => {
    const doc = tableDocument();
    const model = layoutToSvgModel(doc, { frames: [], tables: [], warnings: [] });
    const table = model.pages[0]!.objects.find((entry) => entry.kind === "table");
    expect(table).toBeDefined();
    // With no layout entry the grid still paints, but there is no cell text.
    if (table?.kind !== "table") throw new Error("table did not map to a table model");
    expect(table.cells.every((cell) => cell.runs.length === 0)).toBe(true);
  });

  it("carries the table box, grid tracks and border", async () => {
    const { table } = await fixture();
    expect(table.box).toEqual({ x: 100, y: 120, width: 180, height: 68 });
    expect(table.rows).toBe(3);
    expect(table.cols).toBe(3);
    // Column lefts and row tops are the running sums of the declared tracks.
    expect(table.columnLefts).toEqual([100, 160, 220]);
    expect(table.rowTops).toEqual([120, 144, 166]);
    expect(table.border?.color).toBe("#111827");
    expect(table.border?.opacity).toBe(1);
    expect(table.borderWidthPt).toBe(1);
  });

  it("resolves cell fills the way the PDF exporter does (cell > header > alternating)", async () => {
    const { table } = await fixture();
    const fillAt = (row: number, column: number) =>
      table.cells.find((cell) => cell.row === row && cell.column === column)?.fill?.color ?? null;
    // Row 0 uses the header fill everywhere it has no per-cell override.
    expect(fillAt(0, 0)).toBe("#e2e8f0");
    expect(fillAt(0, 2)).toBe("#e2e8f0");
    // Row 1 is odd → alternating fill.
    expect(fillAt(1, 0)).toBe("#f1f5f9");
    // Row 2 is even → no fill.
    expect(fillAt(2, 0)).toBeNull();
  });

  it("places each non-empty cell's text at the layout engine's baseline", async () => {
    const { table, layout } = await fixture();
    const tableLayout = layout.tables.find((entry) => entry.tableId === "tbl-1");
    expect(tableLayout).toBeDefined();

    // Every laid-out cell (non-empty text) appears in the model, at the same baseline.
    for (const cellLayout of tableLayout!.cells) {
      const cell = table.cells.find(
        (entry) => entry.row === cellLayout.row && entry.column === cellLayout.column,
      );
      expect(cell).toBeDefined();
      expect(cell!.runs).toHaveLength(cellLayout.runs.length);
      cellLayout.runs.forEach((run, index) => {
        const runModel = cell!.runs[index]!;
        expect(runModel.text).toBe(run.text);
        expect(Math.abs(runModel.x - run.x)).toBeLessThanOrEqual(1e-6);
        expect(Math.abs(runModel.baselineY - cellLayout.baselineY)).toBeLessThanOrEqual(1e-6);
        expect(runModel.faceFile).toBe(run.resolvedFace.file);
      });
    }
    // Exactly the cells with non-empty text carry runs.
    const withText = table.cells.filter((cell) => cell.runs.length > 0);
    expect(withText.map((cell) => `${cell.row}:${cell.column}`).sort()).toEqual([
      "0:0",
      "0:1",
      "0:2",
      "1:0",
      "1:2",
    ]);
  });

  it("emits one cell per grid position so the renderer can paint fills and borders", async () => {
    const { table } = await fixture();
    expect(table.cells).toHaveLength(9);
    const first = table.cells.find((cell) => cell.row === 0 && cell.column === 0)!;
    expect(first.box).toEqual({ x: 100, y: 120, width: 60, height: 24 });
    const last = table.cells.find((cell) => cell.row === 2 && cell.column === 2)!;
    expect(last.box).toEqual({ x: 220, y: 166, width: 60, height: 22 });
  });
});
