/**
 * Preview support: one record expanded from a copy of the open document.
 *
 * The preview must never write to the document the user is editing, so it calls the engine's
 * `expandDocument` on a single-row table and keeps the record's 1-based id suffix. The result is a
 * fresh `Document` plus the binding warnings for that record; the caller lays it out with the same
 * `layoutDocument` pipeline the editor uses.
 *
 * On a multi-up sheet (30-up Address Labels, 6-up Name Badges) a single expanded record would show
 * the same address in every slot, which is not what the export prints. There the preview packs the
 * whole sheet the record sits on with `packSheets`, so the user sees its neighbours and the sheet
 * matches the PDF: consecutive records in consecutive slots.
 */
import {
  detectNupSheetPlan,
  expandDocument,
  packSheets,
  type CsvTable,
  type Document,
  type MergeWarning,
} from "@opub/core";

/** One record's document plus the warnings raised while binding it. */
export interface RecordPreview {
  /** 0-based record index actually used (clamped into range). */
  readonly index: number;
  readonly total: number;
  readonly document: Document;
  readonly warnings: readonly MergeWarning[];
}

/** An inclusive, 0-based span of records; `end < start` means "no records". */
export interface RecordRange {
  readonly start: number;
  readonly end: number;
}

/** Clamps both ends into `0..count-1` and orders them, so `start <= end` whenever `count > 0`. */
export function clampRecordRange(start: number, end: number, count: number): RecordRange {
  if (!Number.isInteger(count) || count <= 0) return { start: 0, end: -1 };
  const safeStart = Number.isFinite(start) ? Math.trunc(start) : 0;
  const safeEnd = Number.isFinite(end) ? Math.trunc(end) : count - 1;
  const a = Math.min(count - 1, Math.max(0, safeStart));
  const b = Math.min(count - 1, Math.max(0, safeEnd));
  return a <= b ? { start: a, end: b } : { start: b, end: a };
}

/** Number of records in an inclusive range; `0` for an empty one. */
export function rangeRecordCount(range: RecordRange): number {
  return range.end < range.start ? 0 : range.end - range.start + 1;
}

/** `Records 2–4 of 5 (3 records)`, or `All 5 records` for the full span. */
export function describeRecordRange(range: RecordRange, total: number): string {
  const count = rangeRecordCount(range);
  if (total <= 0 || count === 0) return "No records selected";
  if (count === total) return `All ${total} record${total === 1 ? "" : "s"}`;
  return `Records ${range.start + 1}–${range.end + 1} of ${total} (${count} record${count === 1 ? "" : "s"})`;
}

/** The table restricted to the inclusive range, headers preserved; the caller clamps first. */
export function selectRecordRange(table: CsvTable, range: RecordRange): CsvTable {
  if (rangeRecordCount(range) === 0) return { headers: table.headers, rows: [] };
  return { headers: table.headers, rows: table.rows.slice(range.start, range.end + 1) };
}

/** Clamps a record index into `0..count-1`; `0` when there are no records. */
export function clampRecordIndex(index: number, count: number): number {
  if (!Number.isInteger(index) || count <= 0) return 0;
  return Math.min(count - 1, Math.max(0, index));
}

/** `Record 3 of 12` — the stepper's label. */
export function recordLabel(index: number, total: number): string {
  return `Record ${index + 1} of ${total}`;
}

/**
 * Expands the document for record `index` only.
 *
 * `expandDocument` normally returns one document per row; passing a one-row table keeps that
 * contract and the id suffix (`-r<index + 1>`) the full export would use, without expanding every
 * other record just to show one page. On a multi-up sheet the returned document is instead the
 * packed sheet that contains the record, built from that sheet's records only.
 */
export function previewRecord(document: Document, table: CsvTable, index: number): RecordPreview {
  const total = table.rows.length;
  if (total === 0) {
    throw new Error("The CSV has no records to preview.");
  }
  const clamped = clampRecordIndex(index, total);
  const record = table.rows[clamped];
  if (record === undefined) throw new Error("The CSV has no records to preview.");

  const plan = detectNupSheetPlan(document);
  if (plan !== null) {
    const sheetNumber = Math.floor(clamped / plan.slotCount);
    const { sheets, warnings } = packSheets(document, table.rows, plan.slotCount, {
      sheetNumbers: [sheetNumber],
    });
    const sheet = sheets[0];
    if (sheet === undefined) throw new Error("The engine returned no preview sheet.");
    return { index: clamped, total, document: sheet, warnings };
  }

  const { documents, warnings } = expandDocument(
    document,
    { headers: table.headers, rows: [record] },
    { idSuffix: () => `-r${clamped + 1}` },
  );
  const expanded = documents[0];
  if (expanded === undefined) throw new Error("The engine returned no preview document.");
  return { index: clamped, total, document: expanded, warnings };
}
