/**
 * Table-cell text editing overlay (issue #168, slice 1).
 *
 * The cell half of the one editing surface. `TextEditingOverlay` mounts this for a
 * `kind: "tableCell"` session and keeps its frame editor untouched; here the field, the caret and
 * the selection are all derived from the *same* `LayoutResult` the canvas paints — the draft table
 * is laid out by `@opub/layout` (`layoutDraftCellText`) and the caret rectangle comes from
 * `tableCellCaretBox` over that layout's `TableCellLayout`. Nothing is measured with CSS,
 * `measureText` or `getBoundingClientRect` on text.
 *
 * A keystroke emits `SetTableCellText` through the store's engine inside the engine's coalescing
 * window, so undo collapses a typing burst in a cell to one step exactly as it does in a frame.
 * `Tab`/`Shift+Tab` commit and move in reading order, `Enter` commits and moves down, `Escape`
 * commits and leaves. Leaving unmounts the field; `PageView` restores focus to the canvas pane
 * (#40, A15).
 */
import type { Document, TableObject } from "@opub/core";
import type { FontRegistry } from "@opub/templates";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { registryAdvanceAtUnitSize } from "../canvas/model.js";
import type { TableCellTextEditSession } from "../state/documentStore.js";
import { useDocumentStore } from "../state/documentStore.js";
import {
  cellEditBox,
  cellAfterMove,
  cellTextCommand,
  findTableById,
  layoutDraftCellText,
  tableLayoutFor,
  type CellMove,
} from "./tableCellEdit.js";
import {
  cellText,
  clampCellOffset,
  sanitizeCellText,
  tableCellCaretBox,
  type TableCellAddress,
} from "./tableEdit.js";
import { runPaint, TYPING_COALESCE_WINDOW_MS } from "./textEdit.js";

export interface TableCellOverlayProps {
  readonly document: Document;
  readonly pageIndex: number;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly registry: FontRegistry;
  readonly session: TableCellTextEditSession;
}

export function TableCellOverlay({
  document,
  pageIndex,
  widthPt,
  heightPt,
  registry,
  session,
}: TableCellOverlayProps) {
  const page = document.pages[pageIndex];
  const table = page === undefined ? null : findTableById(page.objects, session.objectId);
  if (table === null) return null;
  return (
    <TableCellEditor
      // A new session for another cell is a new editor: its draft, caret and pending flush belong
      // to the cell they were typed in.
      key={`${session.objectId}:${String(session.row)}:${String(session.column)}`}
      table={table}
      pageId={session.pageId}
      pageIndex={pageIndex}
      address={{ row: session.row, column: session.column }}
      doc={document}
      registry={registry}
      widthPt={widthPt}
      heightPt={heightPt}
      initialCaret={session.caret}
      initialText={cellText(table, session)}
    />
  );
}

interface TableCellEditorProps {
  readonly table: TableObject;
  readonly pageId: string;
  readonly pageIndex: number;
  readonly address: TableCellAddress;
  readonly doc: Document;
  readonly registry: FontRegistry;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly initialCaret: number;
  readonly initialText: string;
}

function TableCellEditor({
  table,
  pageId,
  pageIndex,
  address,
  doc,
  registry,
  widthPt,
  heightPt,
  initialCaret,
  initialText,
}: TableCellEditorProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [value, setValue] = useState(initialText);
  const [focused, setFocused] = useState(false);
  const [selection, setSelection] = useState(() => {
    const at = clampCellOffset(initialText, initialCaret);
    return { anchor: at, focus: at };
  });
  const selStart = Math.min(selection.anchor, selection.focus);
  const selEnd = Math.max(selection.anchor, selection.focus);

  // The draft table, laid out by the one engine. Only this cell's string differs from the document,
  // so the caret geometry is the engine's, not the browser's.
  const draftLayout = useMemo(
    () => layoutDraftCellText(doc, pageId, table.id, address, value, registry),
    [address, doc, pageId, registry, table.id, value],
  );
  const tableLayout = useMemo(
    () => (draftLayout === null ? undefined : tableLayoutFor(draftLayout, table.id)),
    [draftLayout, table.id],
  );
  const advanceAtUnitSize = useMemo(() => registryAdvanceAtUnitSize(registry), [registry]);
  const box = useMemo(
    () => cellEditBox(table, address, tableLayout),
    [address, table, tableLayout],
  );
  const caret = useMemo(
    () =>
      box === null
        ? null
        : tableCellCaretBox(table, address, tableLayout, advanceAtUnitSize, selStart, selEnd),
    [address, advanceAtUnitSize, box, selEnd, selStart, table, tableLayout],
  );

  const dirtyRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const latestRef = useRef(value);
  useEffect(() => {
    latestRef.current = value;
  }, [value]);

  /** Emits the coalesced `SetTableCellText` if the draft differs from the stored cell. */
  const flush = useCallback(() => {
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    const store = useDocumentStore.getState();
    const page = store.document.pages.find((candidate) => candidate.id === pageId);
    const current = page === undefined ? null : findTableById(page.objects, table.id);
    if (current === null) return;
    const command = cellTextCommand(pageId, current, address, latestRef.current);
    if (command !== null) store.executeCommand(command);
  }, [address, pageId, table.id]);

  const scheduleFlush = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      flush();
    }, TYPING_COALESCE_WINDOW_MS);
  }, [flush]);

  /** Flush anything still pending when the session ends for any reason (unmount, page change). */
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      flush();
    },
    [flush],
  );

  /** Leaves the session: the unmount effect above owns the last flush. */
  const leaveSession = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    flush();
    useDocumentStore.getState().endTextEdit();
  }, [flush]);

  /**
   * Commits this cell, then opens the next one (`Tab`/`Shift+Tab`/`Enter`) or leaves the session at
   * the table's edge. The next session's caret starts at the beginning of its text, which is what
   * tabbing into a cell means; the overlay's own focus effect puts the field there.
   */
  const commitAndMove = useCallback(
    (move: CellMove) => {
      flush();
      const next = cellAfterMove(table, address, move);
      const store = useDocumentStore.getState();
      if (next === null) {
        store.endTextEdit();
        return;
      }
      store.beginTextEdit({
        kind: "tableCell",
        pageId,
        objectId: table.id,
        row: next.row,
        column: next.column,
        pageIndex,
        caret: clampCellOffset(cellText(table, next), 0),
      });
    },
    [address, flush, pageId, pageIndex, table],
  );

  // Focus the field and place the caret where the double-click (or the previous cell's Tab) left
  // it. The press that opened the session still has a pointerup/click to deliver, so focus is
  // re-asserted once after that gesture; the timer is cleared on unmount, which is what keeps a
  // click-away commit from stealing focus back.
  useEffect(() => {
    const place = () => {
      const input = inputRef.current;
      if (input === null) return;
      const offset = clampCellOffset(initialText, initialCaret);
      input.focus();
      input.setSelectionRange(offset, offset);
      setSelection({ anchor: offset, focus: offset });
    };
    place();
    const timer = window.setTimeout(place, 0);
    return () => window.clearTimeout(timer);
  }, [initialCaret, initialText]);

  // A press outside the editing surface commits, exactly like Escape.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      // A press that starts another cell's session is not a click-away.
      const session = useDocumentStore.getState().textEdit;
      if (session === null || session.kind !== "tableCell" || session.objectId !== table.id) return;
      if (session.row !== address.row || session.column !== address.column) return;
      const root = rootRef.current;
      const target = event.target;
      if (root !== null && target instanceof Node && root.contains(target)) return;
      if (target instanceof Element && target.closest('[data-opub-keep-text-edit="true"]') !== null)
        return;
      leaveSession();
    };
    window.document.addEventListener("pointerdown", onPointerDown, true);
    return () => window.document.removeEventListener("pointerdown", onPointerDown, true);
  }, [address.column, address.row, leaveSession, table.id]);

  const readSelection = (input: HTMLInputElement) => {
    const from = input.selectionStart ?? 0;
    const to = input.selectionEnd ?? 0;
    setSelection({ anchor: from, focus: to });
  };

  if (box === null) return null;

  // A rotated table's caret rides the same transform the canvas paints the table with: the box and
  // the caret are page-space numbers, rotated about the table's centre like every other object.
  const centreX = table.x + table.width / 2;
  const centreY = table.y + table.height / 2;
  const rotation = table.rotationDeg;
  const caretGroupTransform =
    rotation === 0
      ? undefined
      : `rotate(${String(rotation)} ${String(centreX)} ${String(centreY)})`;
  const cellLayout = tableLayout?.cells.find(
    (candidate) => candidate.row === address.row && candidate.column === address.column,
  );
  const cellRuns = cellLayout?.runs ?? [];

  return (
    <div
      ref={rootRef}
      data-testid="table-cell-edit-overlay"
      data-table-id={table.id}
      data-row={address.row}
      data-column={address.column}
      style={{ position: "absolute", inset: 0, pointerEvents: "none", zIndex: 20 }}
    >
      <style>{`
        @keyframes opub-caret-blink { 0%, 49% { opacity: 1 } 50%, 100% { opacity: 0 } }
        [data-testid="table-cell-edit-input"]::selection { background: transparent; }
      `}</style>

      <svg
        aria-hidden="true"
        data-testid="table-cell-edit-paint"
        width={widthPt}
        height={heightPt}
        viewBox={`0 0 ${String(widthPt)} ${String(heightPt)}`}
        style={{ position: "absolute", inset: 0, overflow: "visible", pointerEvents: "none" }}
      >
        <g transform={caretGroupTransform}>
          {/* The cell being edited: its box, then the engine's draft glyphs at the engine's x. */}
          <rect
            data-testid="table-cell-edit-outline"
            x={box.x}
            y={box.y}
            width={box.width}
            height={box.height}
            fill="none"
            stroke="#6366f1"
            strokeOpacity={0.7}
            strokeWidth={1}
            pointerEvents="none"
          />
          {cellRuns.map((run, index) => (
            <text
              key={`run-${String(index)}`}
              x={run.x}
              y={cellLayout?.baselineY ?? box.y}
              fontFamily={run.resolvedFace.family}
              fontWeight={run.resolvedFace.weight}
              fontStyle={run.resolvedFace.style}
              fontSize={run.fontSizePt}
              fill={runPaint(run).fill}
              xmlSpace="preserve"
            >
              {run.text}
            </text>
          ))}
          {caret !== null && (
            <>
              {selEnd > selStart && (
                <rect
                  data-testid="table-cell-selection-rect"
                  x={caret.x}
                  y={caret.y}
                  width={Math.max(caret.widthPt, 0)}
                  height={caret.heightPt}
                  fill="#6366f1"
                  fillOpacity={0.28}
                  pointerEvents="none"
                />
              )}
              <rect
                data-testid="table-cell-caret"
                data-blinking={focused ? "true" : "false"}
                x={caret.x}
                y={caret.y}
                width={Math.max(caret.heightPt / 16, 1)}
                height={caret.heightPt}
                fill="#111827"
                pointerEvents="none"
                style={{
                  animation: focused ? "opub-caret-blink 1s steps(1, end) infinite" : "none",
                }}
              />
            </>
          )}
        </g>
      </svg>

      <input
        ref={inputRef}
        data-testid="table-cell-edit-input"
        type="text"
        aria-label="Edit table cell text"
        value={value}
        spellCheck={false}
        onChange={(event) => {
          setValue(sanitizeCellText(event.target.value));
          dirtyRef.current = true;
          readSelection(event.target);
          scheduleFlush();
        }}
        onSelect={(event) => readSelection(event.currentTarget)}
        onKeyUp={(event) => readSelection(event.currentTarget)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            leaveSession();
            return;
          }
          // A cell is one line: Enter is "commit and move down", never a newline.
          if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            commitAndMove(event.shiftKey ? "above" : "below");
            return;
          }
          if (event.key === "Tab") {
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            event.preventDefault();
            event.stopPropagation();
            commitAndMove(event.shiftKey ? "previous" : "next");
          }
        }}
        style={{
          position: "absolute",
          left: box.x,
          top: box.y,
          width: box.width,
          height: box.height,
          margin: 0,
          padding: 0,
          border: "none",
          outline: "none",
          background: "transparent",
          color: "transparent",
          caretColor: "transparent",
          whiteSpace: "pre",
          pointerEvents: "auto",
          zIndex: 1,
          ...(rotation === 0
            ? {}
            : {
                transform: `rotate(${String(rotation)}deg)`,
                transformOrigin: `${String(centreX - box.x)}px ${String(centreY - box.y)}px`,
              }),
        }}
      />
    </div>
  );
}
