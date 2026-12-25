/**
 * Table fixtures shared by the merged-cell layout tests (#168). Not a `*.test.ts` file, so vitest
 * does not collect it as a suite.
 *
 * Both fixtures describe the *same* 3 × 3 grid with the same authored strings and tracks; the only
 * difference is that {@link mergedTableDoc} marks one cell as the anchor of a block, exactly as
 * `MergeTableCells` writes it — the covered cells keep their text, the anchor carries the folded
 * text, and `anchorText` remembers what the anchor held before the merge.
 */
import { parseDocument, type Document, type TableCellSpan, type TableObject } from "@opub/core";

/** Absolute page geometry the assertions are written against. */
export const SPAN_TABLE_X = 36;
export const SPAN_TABLE_Y = 100;
export const SPAN_COL_WIDTHS_PT = [72, 84, 60] as const;
export const SPAN_ROW_HEIGHTS_PT = [30, 40, 50] as const;

/** One grid position a fixture merges, in grid coordinates. */
export interface SpanAnchor {
  readonly row: number;
  readonly column: number;
  readonly rows: number;
  readonly cols: number;
}

/** A cell as it is authored into the fixture JSON, before the parser fills the schema defaults. */
interface AuthoredCell {
  text: string;
  span?: TableCellSpan;
}

/** Cells of the grid, before any merge: row-major, one entry per grid position. */
function gridCells(): AuthoredCell[][] {
  return [
    [{ text: "Merged block" }, { text: "B1" }, { text: "side" }],
    [{ text: "C1" }, { text: "D1" }, { text: "side2" }],
    [{ text: "1" }, { text: "" }, { text: "333" }],
  ];
}

function baseDoc(id: string, cells: unknown): Document {
  return parseDocument({
    schemaVersion: 1,
    id,
    title: "Merged-cell fixture",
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
            x: SPAN_TABLE_X,
            y: SPAN_TABLE_Y,
            width: 216,
            height: 120,
            rows: 3,
            cols: 3,
            colWidthsPt: [...SPAN_COL_WIDTHS_PT],
            rowHeightsPt: [...SPAN_ROW_HEIGHTS_PT],
            cells,
            borderColor: "#334155",
            borderWidthPt: 1,
          },
        ],
      },
    ],
  });
}

/** The grid as authored before any merge: every cell with its own text. */
export function unmergedTableDoc(): Document {
  return baseDoc("table-span-unmerged", gridCells());
}

/**
 * The same grid with one cell merged, as `MergeTableCells` writes it: the anchor's text becomes the
 * block's strings joined by single spaces in reading order, and the covered cells keep their own.
 */
export function mergedTableDoc(
  anchor: SpanAnchor = { row: 0, column: 0, rows: 2, cols: 2 },
): Document {
  const cells = gridCells();
  const anchorCell = cells[anchor.row]?.[anchor.column];
  if (anchorCell === undefined) throw new Error("fixture anchor is outside the grid");

  const folded: string[] = [];
  for (let row = anchor.row; row < anchor.row + anchor.rows; row += 1) {
    for (let column = anchor.column; column < anchor.column + anchor.cols; column += 1) {
      const text = cells[row]?.[column]?.text;
      if (text !== undefined && text !== "") folded.push(text);
    }
  }
  const anchorText = anchorCell.text;
  anchorCell.text = folded.join(" ");
  const merged = { ...anchorCell, span: { rows: anchor.rows, cols: anchor.cols, anchorText } };
  cells[anchor.row]![anchor.column] = merged;

  return baseDoc("table-span-merged", cells);
}

/** The fixture's only table object. */
export function tableOf(doc: Document): TableObject {
  const object = doc.pages[0]?.objects[0];
  if (object === undefined || object.type !== "table") throw new Error("fixture lost its table");
  return object;
}
