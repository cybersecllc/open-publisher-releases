/**
 * Table structure controls (issue #168, slice 2 and 3).
 *
 * A selected table exposes its grid, the four structural edits a v1 table needs (insert or remove a
 * row, insert or remove a column, resize the whole grid), row/column reordering, and merged-cell
 * editing. Every edit is a typed command dispatched through the store's engine, so each one lands in
 * undo history and the canvas re-renders from the document — this component owns no grid state of
 * its own beyond the small row/column/span selection described below.
 *
 * The insert/remove pair works on the last track: without a cell-range selection in v1 there is no
 * "the row the caret is in", so "add row" appends and "remove row" drops the bottom row, which is
 * the only behaviour that is always the one the user asked for. A resize is the general answer for
 * any other shape of change. Row and column reordering and merge/split work on the explicit
 * 1-based selectors in the panel: their target is local UI state (never document state), clamped
 * into the current grid so a resize underneath the panel cannot strand it.
 *
 * Cell padding (#469) is per-table now: the value here is `table.cellPaddingPt`, which the schema
 * defaults to `DEFAULT_TABLE_CELL_PADDING_PT` and `@opub/layout` clamps to half a cell. The same
 * panel also exposes the grid border and the header/alternating row fills; all four are style
 * fields, so each edit is one undoable `SetTableAppearance` command.
 */
import { useRef, useState } from "react";
import {
  DEFAULT_TABLE_CELL_PADDING_PT,
  MAX_TABLE_DIMENSION,
  type Command,
  type SetTableAppearance,
  type TableObject,
} from "@opub/core";

import { useDocumentStore } from "../state/documentStore.js";
import { planTablePaste } from "../editing/tablePaste.js";

/** A table always keeps one row and one column (`TableObjectSchema`'s floor). */
export const MIN_TABLE_DIMENSION = 1;

/**
 * Clamps a typed grid count into `1..MAX_TABLE_DIMENSION`, rounding to a whole number. Returns
 * `null` for anything that is not a finite number, so an empty field never dispatches a command
 * (the schema would reject it and the store would swallow the failure).
 */
export function clampGridCount(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  return Math.min(MAX_TABLE_DIMENSION, Math.max(MIN_TABLE_DIMENSION, Math.round(value)));
}

/**
 * Clamps a 0-based selection index into `0..count - 1`. The row/column selectors are local UI
 * state and the document can shrink under them (a `ResizeTableGrid` or `RemoveTableRow` from this
 * panel), so every read of the selection goes through this clamp instead of trusting the state.
 */
export function clampGridIndex(index: number, count: number): number {
  if (!Number.isFinite(index)) return 0;
  const last = Math.max(0, Math.round(count) - 1);
  return Math.min(last, Math.max(0, Math.round(index)));
}

/** Guards a number input against empty/NaN text without stealing the field from the user. */
function parseNumber(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const NUMBER_INPUT =
  "w-14 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right " +
  "text-neutral-200 tabular-nums disabled:opacity-50";
const COLOUR_INPUT =
  "h-6 w-14 rounded border border-neutral-600 bg-neutral-900 disabled:opacity-50";
const SELECT =
  "w-14 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right " +
  "text-neutral-200 tabular-nums disabled:opacity-50";
const BUTTON =
  "rounded border border-neutral-600 px-2 py-1 text-neutral-200 " +
  "hover:bg-neutral-700 disabled:opacity-40";

/** A cell address on a table, the same contract `MergeTableCells` and `SplitTableCell` use. */
export interface TableCellAddress {
  readonly row: number;
  readonly column: number;
}

/** A merged-block extent, the same shape `MergeTableCells` takes. */
export interface TableSpanExtent {
  readonly rows: number;
  readonly cols: number;
}

/**
 * Whether a merge at `anchor` covering `span` is legal, mirroring the two relational rules the
 * command applies (`MergeTableCells` and `validateDocument`): the block must fit inside the
 * declared grid and may not intersect an existing merged block. A 1×1 block is not a merge at all.
 * The document itself is the only source of truth here — no shadow copy of the merge state.
 */
export function canMergeCells(
  table: TableObject,
  anchor: TableCellAddress,
  span: TableSpanExtent,
): boolean {
  const rows = span.rows;
  const cols = span.cols;
  if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || cols < 1) return false;
  if (rows === 1 && cols === 1) return false;
  if (anchor.row < 0 || anchor.column < 0) return false;
  if (anchor.row >= table.rows || anchor.column >= table.cols) return false;
  if (anchor.row + rows > table.rows || anchor.column + cols > table.cols) return false;
  return !overlapsExistingSpan(table, anchor, span);
}

/**
 * True when the block would touch a cell that already belongs to a merged block. Covered cells
 * carry no marker of their own, so the comparison runs against every span rectangle, exactly like
 * the command's own `assertBlockUnmerged`. A merge over its own existing span counts as an overlap
 * (the cell is already an anchor, and merging it again would nest two blocks).
 */
function overlapsExistingSpan(
  table: TableObject,
  anchor: TableCellAddress,
  span: TableSpanExtent,
): boolean {
  for (let rowIndex = 0; rowIndex < table.cells.length; rowIndex += 1) {
    const cells = table.cells[rowIndex];
    if (cells === undefined) continue;
    for (let columnIndex = 0; columnIndex < cells.length; columnIndex += 1) {
      const existing = cells[columnIndex]?.span;
      if (existing === undefined || (existing.rows === 1 && existing.cols === 1)) continue;
      const overlaps =
        rowIndex < anchor.row + span.rows &&
        anchor.row < rowIndex + existing.rows &&
        columnIndex < anchor.column + span.cols &&
        anchor.column < columnIndex + existing.cols;
      if (overlaps) return true;
    }
  }
  return false;
}

/**
 * Turns a requested span into one that can be rendered in the current grid without running past
 * its bottom-right corner. The anchor's own position is left alone on purpose: a span that cannot
 * fit from the selected anchor stays disabled (see {@link canMergeCells}) rather than silently
 * sliding to another cell the user did not pick.
 */
export function effectiveSpan(table: TableObject, requested: TableSpanExtent): TableSpanExtent {
  return {
    rows: Math.min(clampGridCount(requested.rows) ?? MIN_TABLE_DIMENSION, table.rows),
    cols: Math.min(clampGridCount(requested.cols) ?? MIN_TABLE_DIMENSION, table.cols),
  };
}

/** The command surface the panel's controls use; one method per control family. */
export interface TableInspectorActions {
  moveRow(fromIndex: number, toIndex: number): void;
  moveColumn(fromIndex: number, toIndex: number): void;
  mergeCells(anchor: TableCellAddress, span: TableSpanExtent): void;
  splitCell(row: number, column: number): void;
  setAppearance(patch: TableAppearancePatch): void;
  setHeaderRows(headerRows: number): void;
}

/**
 * The appearance fields one control may set (#469): everything `SetTableAppearance` takes except
 * the identity fields, which the actions close over.
 */
export type TableAppearancePatch = Omit<SetTableAppearance, "type" | "pageId" | "objectId">;

/**
 * Binds the table id and page id once so every control dispatches the exact `MoveTableRow` /
 * `MoveTableColumn` / `MergeTableCells` / `SplitTableCell` payload the engine expects. Exported so
 * the payloads can be asserted without a DOM; the component below is the only caller in the app.
 */
export function createTableInspectorActions(options: {
  readonly table: TableObject;
  readonly pageId: string;
  readonly executeCommand: (command: Command) => void;
}): TableInspectorActions {
  const { table, pageId, executeCommand } = options;
  const target = () => ({ pageId, objectId: table.id });
  return {
    moveRow: (fromIndex, toIndex) =>
      executeCommand({ type: "MoveTableRow", ...target(), fromIndex, toIndex }),
    moveColumn: (fromIndex, toIndex) =>
      executeCommand({ type: "MoveTableColumn", ...target(), fromIndex, toIndex }),
    mergeCells: (anchor, span) =>
      executeCommand({
        type: "MergeTableCells",
        ...target(),
        anchor: { row: anchor.row, column: anchor.column },
        span: { rows: span.rows, cols: span.cols },
      }),
    splitCell: (row, column) =>
      executeCommand({ type: "SplitTableCell", ...target(), row, column }),
    setAppearance: (patch) => executeCommand({ type: "SetTableAppearance", ...target(), ...patch }),
    setHeaderRows: (headerRows) =>
      executeCommand({ type: "SetTableHeaderRows", ...target(), headerRows }),
  };
}

export interface TableInspectorProps {
  readonly table: TableObject;
  readonly pageId: string;
  /** Inherited lock (the table's own, or a selected ancestor's). Disables every control. */
  readonly locked: boolean;
}

/**
 * Grid size, row/column add & remove, an atomic `ResizeTableGrid`, row/column reordering and
 * merge/split for one selected table. The row, column and span selectors are local UI state; the
 * document is only ever changed by the commands dispatched below.
 */
export function TableInspector({ table, pageId, locked }: TableInspectorProps) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const actions = createTableInspectorActions({ table, pageId, executeCommand });

  // Local selection. Stored unclamped so a shrink-then-grow round trip keeps the user's intent,
  // and read through `clampGridIndex` so it can never address a cell outside the current grid.
  const [selectedRowState, setSelectedRowState] = useState(0);
  const [selectedColumnState, setSelectedColumnState] = useState(0);
  const [requestedSpanRows, setRequestedSpanRows] = useState(2);
  const [requestedSpanCols, setRequestedSpanCols] = useState(2);

  const selectedRow = clampGridIndex(selectedRowState, table.rows);
  const selectedColumn = clampGridIndex(selectedColumnState, table.cols);
  const span = effectiveSpan(table, { rows: requestedSpanRows, cols: requestedSpanCols });
  const selectedCell = table.cells[selectedRow]?.[selectedColumn];
  const selectionIsMerged = selectedCell?.span !== undefined;
  const mergeAllowed = canMergeCells(table, { row: selectedRow, column: selectedColumn }, span);

  // #490: paste / CSV import. One batch, so a whole block is one Ctrl+Z.
  const executeBatch = useDocumentStore((state) => state.executeBatch);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [pasteStatus, setPasteStatus] = useState<string | null>(null);

  const applyTablePaste = (text: string): void => {
    try {
      const plan = planTablePaste({
        pageId,
        table,
        text,
        anchor: { row: selectedRow, column: selectedColumn },
      });
      if (plan.commands.length === 0) {
        setPasteStatus("Nothing to paste: the block is empty or already there.");
        return;
      }
      executeBatch(plan.commands);
      const size = `${String(plan.sourceRows)} row(s) x ${String(plan.sourceColumns)} column(s)`;
      setPasteStatus(
        plan.clamped
          ? `Pasted ${size} at the selected cell; ${String(plan.droppedRows)} row(s) and ` +
              `${String(plan.droppedColumns)} column(s) were dropped at the ` +
              `${String(MAX_TABLE_DIMENSION)}-row/column limit.`
          : `Pasted ${size} at the selected cell.`,
      );
    } catch (error) {
      setPasteStatus(error instanceof Error ? error.message : String(error));
    }
  };

  const pasteFromClipboard = (): void => {
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (clipboard === undefined) {
      setPasteStatus("The clipboard is not available in this browser.");
      return;
    }
    clipboard
      .readText()
      .then(applyTablePaste)
      .catch(() => setPasteStatus("The clipboard could not be read."));
  };

  const importFile = (file: File | undefined): void => {
    if (file === undefined) return;
    file
      .text()
      .then(applyTablePaste)
      .catch(() => setPasteStatus("The file could not be read."));
  };

  const resize = (rows: number, cols: number) => {
    const nextRows = clampGridCount(rows);
    const nextCols = clampGridCount(cols);
    if (nextRows === null || nextCols === null) return;
    // Landing on the current size is a no-op for the command too; skipping it here keeps a
    // spinner that ends where it started from recording an empty undo step.
    if (nextRows === table.rows && nextCols === table.cols) return;
    executeCommand({
      type: "ResizeTableGrid",
      pageId,
      objectId: table.id,
      rows: nextRows,
      cols: nextCols,
    });
  };

  const addRow = () => executeCommand({ type: "AddTableRow", pageId, objectId: table.id });
  const removeRow = () =>
    executeCommand({
      type: "RemoveTableRow",
      pageId,
      objectId: table.id,
      index: table.rows - 1,
    });
  const addColumn = () => executeCommand({ type: "AddTableColumn", pageId, objectId: table.id });
  const removeColumn = () =>
    executeCommand({
      type: "RemoveTableColumn",
      pageId,
      objectId: table.id,
      index: table.cols - 1,
    });

  const atRowMax = table.rows >= MAX_TABLE_DIMENSION;
  const atColumnMax = table.cols >= MAX_TABLE_DIMENSION;
  const canRemoveRow = table.rows > MIN_TABLE_DIMENSION;
  const canRemoveColumn = table.cols > MIN_TABLE_DIMENSION;
  const canMoveRowUp = selectedRow > 0;
  const canMoveRowDown = selectedRow < table.rows - 1;
  const canMoveColumnLeft = selectedColumn > 0;
  const canMoveColumnRight = selectedColumn < table.cols - 1;

  return (
    <fieldset data-testid="inspector-table" className="flex flex-col gap-1">
      <legend className="text-neutral-400">Table</legend>

      <p data-testid="table-grid-size" className="text-neutral-300">
        <span data-testid="table-grid-rows">{table.rows}</span> rows ×{" "}
        <span data-testid="table-grid-cols">{table.cols}</span> columns
      </p>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Rows</span>
        <input
          data-testid="table-rows"
          aria-label="Table row count"
          type="number"
          min={MIN_TABLE_DIMENSION}
          max={MAX_TABLE_DIMENSION}
          step={1}
          disabled={locked}
          value={table.rows}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed === null) return;
            resize(parsed, table.cols);
          }}
          className={NUMBER_INPUT}
        />
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Columns</span>
        <input
          data-testid="table-cols"
          aria-label="Table column count"
          type="number"
          min={MIN_TABLE_DIMENSION}
          max={MAX_TABLE_DIMENSION}
          step={1}
          disabled={locked}
          value={table.cols}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed === null) return;
            resize(table.rows, parsed);
          }}
          className={NUMBER_INPUT}
        />
      </label>

      {/* #637: leading rows tagged `/TH` inside `/THead` in the accessible PDF structure tree. */}
      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Header rows</span>
        <input
          data-testid="table-header-rows"
          aria-label="Table header row count"
          type="number"
          min={0}
          max={table.rows}
          step={1}
          disabled={locked}
          value={table.headerRows ?? 0}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed === null) return;
            actions.setHeaderRows(Math.min(table.rows, Math.max(0, Math.round(parsed))));
          }}
          className={NUMBER_INPUT}
        />
      </label>

      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-testid="table-add-row"
          disabled={locked || atRowMax}
          onClick={addRow}
          className={BUTTON}
        >
          Add row
        </button>
        <button
          type="button"
          data-testid="table-remove-row"
          disabled={locked || !canRemoveRow}
          onClick={removeRow}
          className={BUTTON}
        >
          Remove row
        </button>
        <button
          type="button"
          data-testid="table-add-column"
          disabled={locked || atColumnMax}
          onClick={addColumn}
          className={BUTTON}
        >
          Add column
        </button>
        <button
          type="button"
          data-testid="table-remove-column"
          disabled={locked || !canRemoveColumn}
          onClick={removeColumn}
          className={BUTTON}
        >
          Remove column
        </button>
      </div>

      {/* #490: a pasted block or a `.csv`/`.tsv` import lands at the selected cell as ONE
          `executeBatch`, so the whole block is a single undo step. The file is read here and
          handed to the same pure planner the clipboard path uses. */}
      <fieldset data-testid="table-paste" className="flex flex-col gap-1">
        <legend className="text-neutral-400">Paste data</legend>
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            data-testid="table-paste-clipboard"
            aria-label="Paste clipboard data into the table"
            disabled={locked}
            onClick={pasteFromClipboard}
            className={BUTTON}
          >
            Paste
          </button>
          <button
            type="button"
            data-testid="table-import-csv"
            aria-label="Import a CSV or TSV file into the table"
            disabled={locked}
            onClick={() => fileInputRef.current?.click()}
            className={BUTTON}
          >
            Import CSV...
          </button>
        </div>
        <input
          ref={fileInputRef}
          data-testid="table-import-file"
          type="file"
          accept=".csv,.tsv,text/csv,text/tab-separated-values"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Clear first, so importing the same file twice still fires `change`.
            event.target.value = "";
            importFile(file);
          }}
        />
        <p className="text-[11px] text-neutral-400">
          Tab-separated or comma-separated, starting at the selected cell. One undo takes it back.
        </p>
        {pasteStatus !== null && (
          <p data-testid="table-paste-status" role="status" className="text-xs text-neutral-300">
            {pasteStatus}
          </p>
        )}
      </fieldset>

      {/* #168 slice 3: the row/column a reorder or merge acts on. Local UI state, 1-based labels. */}
      <div className="grid grid-cols-2 gap-1.5">
        <label className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Cell row</span>
          <select
            data-testid="table-selected-row"
            aria-label="Selected table row"
            disabled={locked || table.rows < 1}
            value={selectedRow + 1}
            onChange={(event) => setSelectedRowState(Number(event.target.value) - 1)}
            className={SELECT}
          >
            {Array.from({ length: table.rows }, (_, index) => (
              <option key={index} value={index + 1}>
                {index + 1}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Cell column</span>
          <select
            data-testid="table-selected-column"
            aria-label="Selected table column"
            disabled={locked || table.cols < 1}
            value={selectedColumn + 1}
            onChange={(event) => setSelectedColumnState(Number(event.target.value) - 1)}
            className={SELECT}
          >
            {Array.from({ length: table.cols }, (_, index) => (
              <option key={index} value={index + 1}>
                {index + 1}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-testid="table-move-row-up"
          aria-label="Move selected row up"
          disabled={locked || !canMoveRowUp}
          onClick={() => actions.moveRow(selectedRow, selectedRow - 1)}
          className={BUTTON}
        >
          Row up
        </button>
        <button
          type="button"
          data-testid="table-move-row-down"
          aria-label="Move selected row down"
          disabled={locked || !canMoveRowDown}
          onClick={() => actions.moveRow(selectedRow, selectedRow + 1)}
          className={BUTTON}
        >
          Row down
        </button>
        <button
          type="button"
          data-testid="table-move-column-left"
          aria-label="Move selected column left"
          disabled={locked || !canMoveColumnLeft}
          onClick={() => actions.moveColumn(selectedColumn, selectedColumn - 1)}
          className={BUTTON}
        >
          Column left
        </button>
        <button
          type="button"
          data-testid="table-move-column-right"
          aria-label="Move selected column right"
          disabled={locked || !canMoveColumnRight}
          onClick={() => actions.moveColumn(selectedColumn, selectedColumn + 1)}
          className={BUTTON}
        >
          Column right
        </button>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <label className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Merge rows</span>
          <select
            data-testid="table-merge-span-rows"
            aria-label="Merge span rows"
            disabled={locked}
            value={span.rows}
            onChange={(event) => setRequestedSpanRows(Number(event.target.value))}
            className={SELECT}
          >
            {Array.from({ length: table.rows }, (_, index) => (
              <option key={index} value={index + 1}>
                {index + 1}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Merge cols</span>
          <select
            data-testid="table-merge-span-cols"
            aria-label="Merge span columns"
            disabled={locked}
            value={span.cols}
            onChange={(event) => setRequestedSpanCols(Number(event.target.value))}
            className={SELECT}
          >
            {Array.from({ length: table.cols }, (_, index) => (
              <option key={index} value={index + 1}>
                {index + 1}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-testid="table-merge-cells"
          aria-label="Merge selected cells"
          disabled={locked || !mergeAllowed}
          onClick={() => actions.mergeCells({ row: selectedRow, column: selectedColumn }, span)}
          className={BUTTON}
        >
          Merge cells
        </button>
        <button
          type="button"
          data-testid="table-split-cell"
          aria-label="Split selected merged cell"
          disabled={locked || !selectionIsMerged}
          onClick={() => actions.splitCell(selectedRow, selectedColumn)}
          className={BUTTON}
        >
          Split cell
        </button>
      </div>

      {/* #469: appearance. Every control dispatches one `SetTableAppearance`, so each edit is its
          own undo step and the canvas re-renders from the document. */}
      <fieldset data-testid="table-appearance" className="flex flex-col gap-1">
        <legend className="text-neutral-400">Appearance</legend>

        <label className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Cell padding (pt)</span>
          <input
            data-testid="table-cell-padding"
            aria-label="Table cell padding in points"
            type="number"
            min={0}
            step={0.5}
            disabled={locked}
            value={table.cellPaddingPt ?? DEFAULT_TABLE_CELL_PADDING_PT}
            onChange={(event) => {
              const parsed = parseNumber(event.target.value);
              if (parsed === null) return;
              actions.setAppearance({ cellPaddingPt: Math.max(0, parsed) });
            }}
            className={NUMBER_INPUT}
          />
        </label>

        <label className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Border width (pt)</span>
          <input
            data-testid="table-border-width"
            aria-label="Table border width in points"
            type="number"
            min={0}
            step={0.5}
            disabled={locked}
            value={table.borderWidthPt}
            onChange={(event) => {
              const parsed = parseNumber(event.target.value);
              if (parsed === null) return;
              actions.setAppearance({ borderWidthPt: Math.max(0, parsed) });
            }}
            className={NUMBER_INPUT}
          />
        </label>

        <div className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Border color</span>
          <input
            data-testid="table-border-colour"
            aria-label="Table border color"
            type="color"
            disabled={locked}
            value={table.borderColor.slice(0, 7)}
            onChange={(event) => actions.setAppearance({ borderColor: event.target.value })}
            className={COLOUR_INPUT}
          />
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Header fill</span>
          <div className="flex items-center gap-1">
            <input
              data-testid="table-header-fill"
              aria-label="Header row fill color"
              type="color"
              disabled={locked}
              value={table.headerRowFill?.slice(0, 7) ?? "#ffffff"}
              onChange={(event) => actions.setAppearance({ headerRowFill: event.target.value })}
              className={COLOUR_INPUT}
            />
            <button
              type="button"
              data-testid="table-header-fill-none"
              aria-label="No header row fill"
              aria-pressed={table.headerRowFill === null || table.headerRowFill === undefined}
              disabled={locked || table.headerRowFill === null || table.headerRowFill === undefined}
              onClick={() => actions.setAppearance({ headerRowFill: null })}
              className={BUTTON}
            >
              None
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Alternating fill</span>
          <div className="flex items-center gap-1">
            <input
              data-testid="table-alternating-fill"
              aria-label="Alternating row fill color"
              type="color"
              disabled={locked}
              value={table.alternatingRowFill?.slice(0, 7) ?? "#ffffff"}
              onChange={(event) =>
                actions.setAppearance({ alternatingRowFill: event.target.value })
              }
              className={COLOUR_INPUT}
            />
            <button
              type="button"
              data-testid="table-alternating-fill-none"
              aria-label="No alternating row fill"
              aria-pressed={
                table.alternatingRowFill === null || table.alternatingRowFill === undefined
              }
              disabled={
                locked ||
                table.alternatingRowFill === null ||
                table.alternatingRowFill === undefined
              }
              onClick={() => actions.setAppearance({ alternatingRowFill: null })}
              className={BUTTON}
            >
              None
            </button>
          </div>
        </div>
      </fieldset>
    </fieldset>
  );
}
