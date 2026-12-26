/**
 * Table paste and CSV import (issue #490, M9.4).
 *
 * A spreadsheet paste is a block of text: tab-separated from a spreadsheet cell selection, or
 * comma-separated from a `.csv` export. Both become the same plan — a `ResizeTableGrid` that grows
 * the grid to hold the block, then one `SetTableCellText` per changed cell — so the caller can
 * dispatch the whole array through `DocumentStore.executeBatch` and get ONE undo step. Ctrl+Z takes
 * the entire paste back, exactly like a Replace All.
 *
 * Deliberately not `parseCsv`: that parser is a mail-merge contract (unique non-blank headers,
 * every row exactly as wide as the header) and rejects the very inputs a paste must accept — a
 * headerless block, a ragged block, a block with duplicate column names. Only the RFC 4180 field
 * scanner is shared, re-exported from `@opub/core` as `parseCsvRows(source, delimiter)`.
 *
 * Everything here is pure: no store, no DOM, no clipboard API. `TableInspector` supplies the text
 * and dispatches the plan.
 */
import {
  MAX_TABLE_DIMENSION,
  parseCsvRows,
  type Command,
  type ResizeTableGrid,
  type SetTableCellText,
  type TableObject,
} from "@opub/core";

import { sanitizeCellText, type TableCellAddress } from "./tableEdit.js";

/** A paste delimiter: `\t` for a spreadsheet selection, `,` for a CSV export. */
export type TablePasteDelimiter = "\t" | ",";

/**
 * The delimiter a pasted block uses: a tab anywhere wins (a tab-separated selection from a
 * spreadsheet always has one, and a CSV export almost never does), otherwise comma.
 */
export function detectPasteDelimiter(text: string): TablePasteDelimiter {
  return text.includes("\t") ? "\t" : ",";
}

/**
 * Splits `text` into a rectangular-agnostic block of field rows.
 *
 * Trailing rows whose every field is empty are dropped: a spreadsheet selection copied to the
 * clipboard usually ends with a line terminator, and the scanner turns the final break plus a
 * stray newline into a blank row that would otherwise grow the table for nothing. Interior blank
 * rows are kept — they are meaningful (an empty record is still a row).
 *
 * Throws only for the scanner's own refusal (an unterminated quoted field); the caller reports it.
 */
export function parseTableText(
  text: string,
  delimiter: TablePasteDelimiter = detectPasteDelimiter(text),
): string[][] {
  const rows = parseCsvRows(text, delimiter);
  let end = rows.length;
  while (end > 0) {
    const row = rows[end - 1];
    if (row === undefined || row.some((field) => field !== "")) break;
    end -= 1;
  }
  return rows.slice(0, end);
}

/** What one paste would do to the table. */
export interface TablePastePlan {
  /**
   * The commands to dispatch in order through one `executeBatch`: the resize (only when the block
   * needs a bigger grid), then one cell write per changed cell. Empty when nothing would change.
   */
  readonly commands: readonly Command[];
  /** Grid rows after the paste. */
  readonly rows: number;
  /** Grid columns after the paste. */
  readonly cols: number;
  /** True when the block did not fit `MAX_TABLE_DIMENSION` and rows/columns were dropped. */
  readonly clamped: boolean;
  /** Rows of the block that were past the `MAX_TABLE_DIMENSION` edge. */
  readonly droppedRows: number;
  /** Columns of the block that were past the `MAX_TABLE_DIMENSION` edge. */
  readonly droppedColumns: number;
  /** Cell writes the plan carries (cells already holding the same text are skipped). */
  readonly cellsWritten: number;
  /** Width of the pasted block, in fields (the widest row). */
  readonly sourceColumns: number;
  /** Rows of the pasted block, after trailing blank rows were dropped. */
  readonly sourceRows: number;
}

export interface TablePasteRequest {
  /** Page the table lives on. */
  readonly pageId: string;
  /** The table being pasted into. */
  readonly table: TableObject;
  /** The pasted text (tab- or comma-separated). */
  readonly text: string;
  /** Top-left cell of the block; clamped into the current grid. */
  readonly anchor: TableCellAddress;
  /** Force a delimiter instead of detecting one. */
  readonly delimiter?: TablePasteDelimiter;
}

/** The anchor clamped into `table`'s grid, so a stale selection can never miss the table. */
function clampAnchor(table: TableObject, anchor: TableCellAddress): TableCellAddress {
  const clamp = (value: number, count: number): number => {
    if (!Number.isFinite(value)) return 0;
    return Math.min(Math.max(0, Math.trunc(value)), Math.max(0, count - 1));
  };
  return { row: clamp(anchor.row, table.rows), column: clamp(anchor.column, table.cols) };
}

/** Text of `table`'s cell, or `""` outside the grid. */
function cellTextAt(table: TableObject, row: number, column: number): string {
  return table.cells[row]?.[column]?.text ?? "";
}

/**
 * Builds the one undoable plan that pastes `text` into `table` at `anchor`.
 *
 * Growth is automatic: the grid becomes large enough for the block from the anchor, never larger
 * than `MAX_TABLE_DIMENSION` in either direction. A block that does not fit is clamped — the cells
 * that do fit are still pasted, and `clamped`/`droppedRows`/`droppedColumns` say what was lost, so
 * the UI can warn instead of silently truncating. Cell text is sanitised to one line by the same
 * helper the cell editor uses, because `SetTableCellText` rejects line breaks outright; a cell that
 * already holds the same text emits no command.
 *
 * An empty block (or one that only holds blank rows) plans no commands, so a stray paste of
 * whitespace records no history entry.
 */
export function planTablePaste(request: TablePasteRequest): TablePastePlan {
  const { pageId, table, text } = request;
  const delimiter = request.delimiter ?? detectPasteDelimiter(text);
  const block = parseTableText(text, delimiter);
  const anchor = clampAnchor(table, request.anchor);

  const sourceColumns = block.reduce((widest, row) => Math.max(widest, row.length), 0);
  const roomRows = Math.max(0, MAX_TABLE_DIMENSION - anchor.row);
  const roomColumns = Math.max(0, MAX_TABLE_DIMENSION - anchor.column);
  const placedRows = Math.min(block.length, roomRows);
  const placedColumns = Math.min(sourceColumns, roomColumns);
  const droppedRows = block.length - placedRows;
  const droppedColumns = sourceColumns - placedColumns;

  const rows = Math.max(table.rows, anchor.row + placedRows);
  const cols = Math.max(table.cols, anchor.column + placedColumns);
  const commands: Command[] = [];

  if (rows !== table.rows || cols !== table.cols) {
    const resize: ResizeTableGrid = {
      type: "ResizeTableGrid",
      pageId,
      objectId: table.id,
      rows,
      cols,
    };
    commands.push(resize);
  }

  let cellsWritten = 0;
  for (let rowIndex = 0; rowIndex < placedRows; rowIndex += 1) {
    const fields = block[rowIndex] ?? [];
    const targetRow = anchor.row + rowIndex;
    for (let columnIndex = 0; columnIndex < placedColumns; columnIndex += 1) {
      const targetColumn = anchor.column + columnIndex;
      const value = sanitizeCellText(fields[columnIndex] ?? "");
      if (value === cellTextAt(table, targetRow, targetColumn)) continue;
      const command: SetTableCellText = {
        type: "SetTableCellText",
        pageId,
        objectId: table.id,
        row: targetRow,
        column: targetColumn,
        text: value,
      };
      commands.push(command);
      cellsWritten += 1;
    }
  }

  return {
    commands,
    rows,
    cols,
    clamped: droppedRows > 0 || droppedColumns > 0,
    droppedRows,
    droppedColumns,
    cellsWritten,
    sourceColumns,
    sourceRows: block.length,
  };
}
