/**
 * The table-cell text-edit session (issue #168, slice 1).
 *
 * A cell is edited by the *same* editing surface that edits a text frame: the session is a
 * discriminated union (`TextEditSession` in `state/documentStore.ts`) and the overlay branches on
 * `kind`. This module owns the cell half's pure pieces — which cell `Tab`/`Shift+Tab`/`Enter`
 * move to, the `SetTableCellText` a keystroke emits, and the draft layout the caret is drawn
 * against.
 *
 * Nothing here measures text. A cell's text is placed by `@opub/layout` (the same `layoutDocument`
 * the canvas paints), so the caret geometry is read back from `LayoutResult.tables` exactly as the
 * frame path reads `LayoutResult.frames`. The draft layout replaces only the edited cell's string:
 * every other page, object and story is the real document's.
 */
import type { Command, Document, PageObject, SetTableCellText, TableObject } from "@opub/core";
import { layoutDocument, type LayoutResult, type TableLayout } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import {
  cellText,
  columnLefts,
  rowTops,
  sanitizeCellText,
  type TableCellAddress,
  type TableCellBox,
} from "./tableEdit.js";

/** A grid move the cell overlay answers to. */
export type CellMove = "next" | "previous" | "below" | "above";

/** `row:column`, the key the layout and the covered-cell set use. */
function cellKey(address: TableCellAddress): string {
  return `${String(address.row)}:${String(address.column)}`;
}

/**
 * Every grid position a merge covers, except the anchor that owns it.
 *
 * A covered cell is not editable: its authored text is kept for `SplitTableCell` to restore, but the
 * canvas paints nothing there and the layout places nothing there, so a caret in one would be a
 * caret with no glyphs.
 */
export function coveredCells(table: TableObject): Set<string> {
  const covered = new Set<string>();
  for (let row = 0; row < table.rows; row += 1) {
    const rowCells = table.cells[row] ?? [];
    for (let column = 0; column < table.cols; column += 1) {
      const span = rowCells[column]?.span;
      if (span === undefined) continue;
      const rows = Math.min(span.rows, table.rows - row);
      const cols = Math.min(span.cols, table.cols - column);
      for (let coveredRow = row; coveredRow < row + rows; coveredRow += 1) {
        for (let coveredColumn = column; coveredColumn < column + cols; coveredColumn += 1) {
          if (coveredRow === row && coveredColumn === column) continue;
          covered.add(`${String(coveredRow)}:${String(coveredColumn)}`);
        }
      }
    }
  }
  return covered;
}

/** True when `address` is a real, editable grid position (inside the grid and not merged over). */
export function isEditableCell(table: TableObject, address: TableCellAddress): boolean {
  if (!Number.isInteger(address.row) || !Number.isInteger(address.column)) return false;
  if (address.row < 0 || address.row >= table.rows) return false;
  if (address.column < 0 || address.column >= table.cols) return false;
  return !coveredCells(table).has(cellKey(address));
}

/**
 * The top-left editable cell of a grid in reading order, or `null` when every cell is merged over.
 *
 * The keyboard entry below starts here, so the caret never lands on a covered cell — one has no
 * glyphs and no editable text of its own.
 */
export function firstEditableCell(table: TableObject): TableCellAddress | null {
  for (let row = 0; row < table.rows; row += 1) {
    for (let column = 0; column < table.cols; column += 1) {
      const address = { row, column };
      if (isEditableCell(table, address)) return address;
    }
  }
  return null;
}

/**
 * The session a canvas key press should start for the selected table (#40, A8 remainder).
 *
 * Until this existed, a table cell was reachable only by double-clicking it: the frame half of the
 * overlay answered `Enter`/`F2` since #254, but a keyboard-only user had no way into a table's
 * cells at all. The rule mirrors `textEditSeedFor`: the selection must be exactly one table on the
 * active page, the table must be unlocked, and the caret starts at its first editable cell.
 *
 * A multi-selection has no obvious cell, and a locked table is not editable from any input, so both
 * answer `null` rather than picking one.
 */
export interface TableCellEditSeed {
  readonly kind: "tableCell";
  readonly pageId: string;
  readonly objectId: string;
  readonly row: number;
  readonly column: number;
  readonly pageIndex: number;
  readonly caret: number;
}

export function tableCellEditSeedFor(
  document: Document,
  pageIndex: number,
  selectedObjectIds: readonly string[],
): TableCellEditSeed | null {
  if (selectedObjectIds.length !== 1) return null;
  const page = document.pages[pageIndex];
  if (page === undefined) return null;
  const table = findTableById(page.objects, selectedObjectIds[0]!);
  if (table === null || table.locked) return null;
  const address = firstEditableCell(table);
  if (address === null) return null;
  return {
    kind: "tableCell",
    pageId: page.id,
    objectId: table.id,
    row: address.row,
    column: address.column,
    pageIndex,
    caret: 0,
  };
}

/**
 * The next editable cell in `move`'s direction, or `null` at the edge of the table.
 *
 * `next`/`previous` walk the grid in reading order (row-major, wrapping to the next row), which is
 * what `Tab`/`Shift+Tab` mean inside a table everywhere else. `below`/`above` stay in the same
 * column and step over a merged block rather than into its covered interior, so `Enter` from a cell
 * above a merge lands on the first editable cell below it. No move wraps: the edge ends the run, and
 * the overlay turns that into "commit and leave the session" — a table is not a keyboard trap.
 */
export function cellAfterMove(
  table: TableObject,
  address: TableCellAddress,
  move: CellMove,
): TableCellAddress | null {
  const cols = table.cols;
  const total = table.rows * cols;
  const start = address.row * cols + address.column;
  if (!Number.isInteger(start) || start < 0 || start >= total) return null;
  const step = move === "next" || move === "below" ? 1 : -1;
  const stride = move === "below" || move === "above" ? cols : 1;
  const covered = coveredCells(table);

  for (let index = start + step * stride; index >= 0 && index < total; index += step * stride) {
    const row = Math.floor(index / cols);
    const column = index % cols;
    if (move === "below" || move === "above") {
      // A column walk must not slide into another column.
      if (column !== address.column) return null;
    }
    if (covered.has(`${String(row)}:${String(column)}`)) continue;
    return { row, column };
  }
  return null;
}

/**
 * The typed `SetTableCellText` for a keystroke's draft value.
 *
 * The text is sanitised here, at the only place a cell's string is built, so a paste's line breaks
 * can never reach the command (whose contract rejects them outright). A cell holds one line.
 */
export function buildSetTableCellTextCommand(
  pageId: string,
  objectId: string,
  address: TableCellAddress,
  text: string,
): SetTableCellText {
  return {
    type: "SetTableCellText",
    pageId,
    objectId,
    row: address.row,
    column: address.column,
    text: sanitizeCellText(text),
  };
}

/** The `SetTableCellText` for `address`, or `null` when the cell already holds `text`. */
export function cellTextCommand(
  pageId: string,
  table: TableObject,
  address: TableCellAddress,
  text: string,
): Command | null {
  const sanitized = sanitizeCellText(text);
  if (cellText(table, address) === sanitized) return null;
  return buildSetTableCellTextCommand(pageId, table.id, address, sanitized);
}

/** A table by id anywhere in a page's objects, descending groups. */
export function findTableById(objects: readonly PageObject[], tableId: string): TableObject | null {
  for (const object of objects) {
    if (object.type === "table" && object.id === tableId) return object;
    if (object.type === "group") {
      const inner = findTableById(object.children, tableId);
      if (inner !== null) return inner;
    }
  }
  return null;
}

/** The table's layout inside a full-document result, or `undefined` when it placed no text. */
export function tableLayoutFor(result: LayoutResult, tableId: string): TableLayout | undefined {
  return result.tables.find((candidate) => candidate.tableId === tableId);
}

/** `objects` with `tableId`'s `address` cell text replaced; `null` when the table is not there. */
function objectsWithCellText(
  objects: readonly PageObject[],
  tableId: string,
  address: TableCellAddress,
  text: string,
): PageObject[] | null {
  let found = false;
  const next = objects.map((object): PageObject => {
    if (object.type === "table" && object.id === tableId) {
      found = true;
      const rows = object.cells.map((row) => row.map((cell) => cell));
      const row = rows[address.row];
      const cell = row?.[address.column];
      if (row === undefined || cell === undefined) return object;
      row[address.column] = { ...cell, text };
      return { ...object, cells: rows };
    }
    if (object.type === "group") {
      const children = objectsWithCellText(object.children, tableId, address, text);
      if (children === null) return object;
      found = true;
      return { ...object, children };
    }
    return object;
  });
  return found ? next : null;
}

/**
 * Lays out the *real* document with one cell's draft text substituted.
 *
 * Same contract as `layoutDraftStory` for frames: only the edited cell's string changes, so the
 * engine's own table path decides where the glyphs land, and a merged anchor still measures inside
 * its whole block. The caret is drawn from this result, never from the DOM.
 */
export function layoutDraftCellText(
  document: Document,
  pageId: string,
  tableId: string,
  address: TableCellAddress,
  text: string,
  registry: FontRegistry,
): LayoutResult | null {
  const pageIndex = document.pages.findIndex((page) => page.id === pageId);
  if (pageIndex === -1) return null;
  const page = document.pages[pageIndex];
  if (page === undefined) return null;
  const objects = objectsWithCellText(page.objects, tableId, address, text);
  if (objects === null) return null;
  const pages = document.pages.map((candidate, index) =>
    index === pageIndex ? { ...candidate, objects } : candidate,
  );
  return layoutDocument({ ...document, pages }, registry);
}

/**
 * The editable box of one cell in page points: one track for an ordinary cell, the whole merged
 * block for an anchor. It is the running sum of the table's own tracks, like `cellBoxAt`, so the
 * field and the caret always sit inside the painted grid.
 */
export function cellEditBox(
  table: TableObject,
  address: TableCellAddress,
  layout?: TableLayout | undefined,
): TableCellBox | null {
  const lefts = columnLefts(table);
  const tops = rowTops(table);
  const x = lefts[address.column];
  const y = tops[address.row];
  if (x === undefined || y === undefined) return null;
  if (address.row < 0 || address.row >= table.rows) return null;
  if (address.column < 0 || address.column >= table.cols) return null;

  const span = layout?.cells.find(
    (cell) => cell.row === address.row && cell.column === address.column,
  )?.span;
  // The document's own span is the same fact, and it is present even when the cell is empty (an
  // empty merged anchor has no layout entry, because `TableCellLayout` only carries text).
  const documentSpan = table.cells[address.row]?.[address.column]?.span;
  const rows = Math.min(span?.rows ?? documentSpan?.rows ?? 1, table.rows - address.row);
  const cols = Math.min(span?.cols ?? documentSpan?.cols ?? 1, table.cols - address.column);

  let width = 0;
  for (let index = address.column; index < address.column + cols; index += 1) {
    width += table.colWidthsPt[index] ?? 0;
  }
  let height = 0;
  for (let index = address.row; index < address.row + rows; index += 1) {
    height += table.rowHeightsPt[index] ?? 0;
  }
  return { x, y, width, height };
}
