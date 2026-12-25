import type { CsvTable } from "@opub/core";
import { create } from "zustand";

import { importCsvText, type CsvImportFailure } from "../mailmerge/csv.js";
import { clampRecordRange, rangeRecordCount } from "../mailmerge/preview.js";

/**
 * Session state for the mail-merge panel: the imported table, the previewed record, and the
 * inclusive record range the user previews and exports.
 *
 * Deliberately separate from `documentStore`: an imported CSV is not part of the `.opub` document
 * in this slice, and previewing a record must not write anything into the open document. The
 * export dialog reads this store to offer the all-records modes; the panel is the only writer.
 */
export interface MailMergeState {
  /** Name of the last chosen file, for the panel's summary line. */
  sourceName: string | null;
  /** The parsed table, or `null` before an import. */
  table: CsvTable | null;
  /** 0-based record shown in the preview. */
  recordIndex: number;
  /** Inclusive 0-based first record of the range to preview and export. */
  rangeStart: number;
  /** Inclusive 0-based last record of the range; `-1` when there are no records. */
  rangeEnd: number;
  /** The last refused import, or `null`. Cleared by a successful import. */
  error: CsvImportFailure | null;

  /** Parses `text` and adopts the table, resetting the preview to the first record and the range to all. */
  loadCsv: (text: string, sourceName: string) => void;
  /** Sets the previewed record, clamped into the selected range. */
  setRecordIndex: (index: number) => void;
  /** Replaces the record range (0-based, inclusive), clamping it and any previewed record into it. */
  setRange: (start: number, end: number) => void;
  /** Forgets the imported table (the open document is untouched). */
  clear: () => void;
}

/** Records in the store's current range; `0` when nothing is loaded. */
export function selectedRecordCount(state: MailMergeState): number {
  return state.table === null
    ? 0
    : rangeRecordCount({ start: state.rangeStart, end: state.rangeEnd });
}

export const useMailMergeStore = create<MailMergeState>((set, get) => ({
  sourceName: null,
  table: null,
  recordIndex: 0,
  rangeStart: 0,
  rangeEnd: -1,
  error: null,

  loadCsv: (text, sourceName) => {
    const result = importCsvText(text);
    if (!result.ok) {
      set({
        sourceName,
        table: null,
        recordIndex: 0,
        rangeStart: 0,
        rangeEnd: -1,
        error: result,
      });
      return;
    }
    set({
      sourceName,
      table: result.table,
      recordIndex: 0,
      rangeStart: 0,
      rangeEnd: result.table.rows.length - 1,
      error: null,
    });
  },

  setRecordIndex: (index) => {
    const { rangeStart, rangeEnd } = get();
    if (rangeEnd < rangeStart) {
      set({ recordIndex: rangeStart });
      return;
    }
    set({ recordIndex: Math.min(rangeEnd, Math.max(rangeStart, Math.trunc(index))) });
  },

  setRange: (start, end) => {
    const table = get().table;
    const count = table?.rows.length ?? 0;
    const range = clampRecordRange(start, end, count);
    const current = get().recordIndex;
    set({
      rangeStart: range.start,
      rangeEnd: range.end,
      recordIndex: Math.min(range.end, Math.max(range.start, current)),
    });
  },

  clear: () =>
    set({
      sourceName: null,
      table: null,
      recordIndex: 0,
      rangeStart: 0,
      rangeEnd: -1,
      error: null,
    }),
}));
