/**
 * The canvas-side table cell model (issue #168, slice 2).
 *
 * This module is deliberately pure: which grid cell a page point lands in, where that cell's box
 * is, and what text a cell holds. It never measures a glyph — `@opub/layout` is the single
 * measurement authority (`LayoutResult.tables`), and the canvas paints the runs it placed. A cell's
 * box here is the running sum of the table's own `colWidthsPt`/`rowHeightsPt`, the same tracks the
 * engine measures against, so the editing hit target always lines up with the painted grid.
 *
 * A cell is one line of text: {@link sanitizeCellText} strips line breaks before a paste or an
 * input event reaches the `SetTableCellText` command, whose contract rejects them outright.
 */
import type { PageObject, TableObject } from "@opub/core";
import { TABLE_CELL_FONT_SIZE_PT, TABLE_CELL_PADDING_PT, type TableLayout } from "@opub/layout";
import type { FontFaceInfo } from "@opub/templates";

/** A grid position inside one table. */
export interface TableCellAddress {
  readonly row: number;
  readonly column: number;
}

/** A cell's box in page points. */
export interface TableCellBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A page point resolved to a table and cell. */
export interface TableCellHit extends TableCellAddress {
  readonly tableId: string;
}

/** A point in page coordinates. */
export interface TablePoint {
  readonly x: number;
  readonly y: number;
}

/** Left edge of every column (plus a trailing total), in page points. */
export function columnLefts(table: TableObject, offsetX = 0): number[] {
  const lefts: number[] = [];
  let left = table.x + offsetX;
  for (const width of table.colWidthsPt) {
    lefts.push(left);
    left += width;
  }
  lefts.push(left);
  return lefts;
}

/** Top edge of every row (plus a trailing total), in page points. */
export function rowTops(table: TableObject, offsetY = 0): number[] {
  const tops: number[] = [];
  let top = table.y + offsetY;
  for (const height of table.rowHeightsPt) {
    tops.push(top);
    top += height;
  }
  tops.push(top);
  return tops;
}

/** One cell's box, or `null` when the address is outside the grid. */
export function cellBoxAt(
  table: TableObject,
  row: number,
  column: number,
  offsetX = 0,
  offsetY = 0,
): TableCellBox | null {
  if (!Number.isInteger(row) || !Number.isInteger(column)) return null;
  if (row < 0 || row >= table.rows || column < 0 || column >= table.cols) return null;
  const lefts = columnLefts(table, offsetX);
  const tops = rowTops(table, offsetY);
  const x = lefts[column];
  const y = tops[row];
  const width = table.colWidthsPt[column];
  const height = table.rowHeightsPt[row];
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    return null;
  }
  return { x, y, width, height };
}

/** Rotates a page point into the table's unrotated frame (inverse of the canvas transform). */
function unrotatePoint(table: TableObject, point: TablePoint): TablePoint {
  if (table.rotationDeg === 0) return point;
  const radians = (-table.rotationDeg * Math.PI) / 180;
  const cx = table.x + table.width / 2;
  const cy = table.y + table.height / 2;
  const dx = point.x - cx;
  const dy = point.y - cy;
  return {
    x: cx + dx * Math.cos(radians) - dy * Math.sin(radians),
    y: cy + dx * Math.sin(radians) + dy * Math.cos(radians),
  };
}

/**
 * The cell under `point`, or `null`. Bounds are half-open: a cell owns its left/top edge and the
 * next cell owns the shared edge, so no point maps to two cells.
 */
export function cellAtPoint(
  table: TableObject,
  point: TablePoint,
  offsetX = 0,
  offsetY = 0,
): TableCellAddress | null {
  const local = unrotatePoint(table, point);
  const lefts = columnLefts(table, offsetX);
  const tops = rowTops(table, offsetY);
  if (local.x < lefts[0]! || local.y < tops[0]!) return null;
  let column = -1;
  for (let index = 0; index < table.cols; index += 1) {
    if (local.x >= lefts[index]! && local.x < lefts[index + 1]!) {
      column = index;
      break;
    }
  }
  let row = -1;
  for (let index = 0; index < table.rows; index += 1) {
    if (local.y >= tops[index]! && local.y < tops[index + 1]!) {
      row = index;
      break;
    }
  }
  return row === -1 || column === -1 ? null : { row, column };
}

/**
 * The top-most table and cell under `point`, walking the page's objects in paint order (last
 * painted wins) and descending into groups with their relative offsets. `null` over empty space.
 */
export function cellHitAtPoint(
  objects: readonly PageObject[],
  point: TablePoint,
  offsetX = 0,
  offsetY = 0,
): TableCellHit | null {
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    const object = objects[index]!;
    if (object.type === "table") {
      const cell = cellAtPoint(object, point, offsetX, offsetY);
      if (cell !== null) return { tableId: object.id, ...cell };
      continue;
    }
    if (object.type === "group") {
      const hit = cellHitAtPoint(object.children, point, offsetX + object.x, offsetY + object.y);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/** The stored text of a cell; `""` for an empty cell or an address outside the grid. */
export function cellText(table: TableObject, address: TableCellAddress): string {
  return table.cells[address.row]?.[address.column]?.text ?? "";
}

/** A cell holds one line: drop line breaks a paste or input event may carry. */
export function sanitizeCellText(raw: string): string {
  return raw.replace(/[\r\n]+/g, "");
}

/** Clamps a caret offset into a cell's text: a whole number in `0..text.length`. */
export function clampCellOffset(text: string, offset: number): number {
  if (!Number.isFinite(offset)) return 0;
  return Math.max(0, Math.min(text.length, Math.trunc(offset)));
}

// ---------------------------------------------------------------------------------------------
// Double-click entry into a cell (#168, slice 3)
// ---------------------------------------------------------------------------------------------

/** A press in page points, with the event timestamp that placed it. */
export interface TablePress {
  readonly timeMs: number;
  readonly x: number;
  readonly y: number;
}

/** Two presses are a double-click when the second lands within this window… */
export const DOUBLE_PRESS_WINDOW_MS = 400;
/** …and within this distance of the first, in page points. */
export const DOUBLE_PRESS_MAX_DISTANCE_PT = 6;

/**
 * Whether `nowMs` / `point` completes a double-click started by `previous`.
 *
 * The rule is the canvas's own (400 ms, 6 pt) so a table cell opens on the same gesture that opens
 * a text frame. It is a pure predicate because `PageView` has no unit-testable DOM: the press
 * bookkeeping is all there is to get wrong.
 */
export function isDoublePress(
  previous: TablePress | null,
  nowMs: number,
  point: TablePoint,
): boolean {
  if (previous === null) return false;
  if (nowMs - previous.timeMs > DOUBLE_PRESS_WINDOW_MS) return false;
  return Math.hypot(point.x - previous.x, point.y - previous.y) <= DOUBLE_PRESS_MAX_DISTANCE_PT;
}

/**
 * The table cell a double-click at `point` should edit, or `null`.
 *
 * Only a table — or a group holding one — may be the top-most object under the point: a text frame
 * painted over a table keeps its own double-click (the canvas opens its caret), and a shape or an
 * image on top is not a cell either. Groups descend with their relative offsets, exactly as the
 * canvas paints them, and an object that is under the point but is not a table *blocks* the search
 * rather than passing it on to a table painted underneath.
 */
export function tableCellUnderPoint(
  objects: readonly PageObject[],
  point: TablePoint,
): TableCellHit | null {
  return probeCell(objects, point).hit;
}

/** The search result: the cell (when there is one) and whether this layer owned the point. */
interface CellProbe {
  readonly hit: TableCellHit | null;
  readonly consumed: boolean;
}

const NO_PROBE: CellProbe = { hit: null, consumed: false };

function probeCell(objects: readonly PageObject[], point: TablePoint): CellProbe {
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    const object = objects[index]!;
    if (object.locked || !object.visible) continue;
    if (object.type === "group") {
      if (!objectHit(object, point)) continue;
      // Group children are positioned relative to the group's origin.
      const inner = probeCell(object.children, {
        x: point.x - object.x,
        y: point.y - object.y,
      });
      if (inner.consumed) return inner;
      continue;
    }
    if (!objectHit(object, point)) continue;
    if (object.type === "table") {
      // Inside the box but outside the grid (a rotated table's corner) still belongs to the
      // table: it must not fall through to a table painted underneath.
      const cell = cellAtPoint(object, point);
      return { hit: cell === null ? null : { tableId: object.id, ...cell }, consumed: true };
    }
    // A text frame, image or shape owns the point; a cell edit must not reach past it.
    return { hit: null, consumed: true };
  }
  return NO_PROBE;
}

/** Advance of `text` at 1 pt for a face; the app passes `registryAdvanceAtUnitSize(registry)`. */
export type CellAdvanceAtUnitSize = (face: FontFaceInfo, text: string) => number;

/** The caret (or selection) rectangle inside a cell, in page points. */
export interface TableCellCaretBox {
  readonly x: number;
  readonly y: number;
  readonly widthPt: number;
  readonly heightPt: number;
}

/**
 * The caret/selection rectangle for `offset..endOffset` of a cell's text, in page points.
 *
 * The position is the layout's, never the DOM's: `@opub/layout` placed the cell, so the run's own
 * `x` and `fontSizePt` are the origin and the characters before the caret are advanced with the
 * registry's unit-size metric — the exact table the engine measured with. A selection is the span
 * between the two offsets; a collapsed caret is given the visible width of one thin glyph
 * (`fontSizePt / 16`), so it can be painted without a second rule.
 *
 * An empty cell has no `TableCellLayout` entry: its caret sits at the track box's inset, vertically
 * centred in the row (`top + (height - size) / 2`), like the engine centres the line box it lays out.
 */
export function tableCellCaretBox(
  table: TableObject,
  address: TableCellAddress,
  tableLayout: TableLayout | undefined,
  advanceAtUnitSize: CellAdvanceAtUnitSize,
  offset: number,
  endOffset: number = offset,
): TableCellCaretBox | null {
  const box = cellBoxAt(table, address.row, address.column);
  if (box === null) return null;
  const cell = tableLayout?.cells.find(
    (candidate) => candidate.row === address.row && candidate.column === address.column,
  );
  const run = cell?.runs[0];
  const text = run?.text ?? cellText(table, address);
  const start = clampCellOffset(text, offset);
  const end = clampCellOffset(text, Math.max(start, endOffset));
  const fontSizePt = run?.fontSizePt ?? TABLE_CELL_FONT_SIZE_PT;
  // The caret sits at the same inset the layout engine used for this table (#469), clamped the
  // same way, so an empty cell's caret lands exactly where its first typed glyph will.
  const padding = Math.min(
    table.cellPaddingPt ?? TABLE_CELL_PADDING_PT,
    box.width / 2,
    box.height / 2,
  );

  const xAt = (index: number): number => {
    if (run === undefined) return box.x + padding;
    if (index <= 0) return run.x;
    return run.x + advanceAtUnitSize(run.resolvedFace, run.text.slice(0, index)) * run.fontSizePt;
  };

  const xStart = xAt(start);
  const xEnd = xAt(end);
  return {
    x: xStart,
    y:
      cell?.baselineY === undefined
        ? box.y + (box.height - fontSizePt) / 2
        : cell.baselineY - fontSizePt,
    widthPt: Math.max(xEnd - xStart, fontSizePt / 16),
    heightPt: fontSizePt,
  };
}

/** Point-in-object test for the non-group kinds, in page points, honouring rotation. */
function objectHit(object: PageObject, point: TablePoint): boolean {
  const { x, y, width, height, rotationDeg } = object;
  if (rotationDeg === 0) {
    return point.x >= x && point.x < x + width && point.y >= y && point.y < y + height;
  }
  const radians = (-rotationDeg * Math.PI) / 180;
  const cx = x + width / 2;
  const cy = y + height / 2;
  const dx = point.x - cx;
  const dy = point.y - cy;
  const local = {
    x: cx + dx * Math.cos(radians) - dy * Math.sin(radians),
    y: cy + dx * Math.sin(radians) + dy * Math.cos(radians),
  };
  return local.x >= x && local.x < x + width && local.y >= y && local.y < y + height;
}
