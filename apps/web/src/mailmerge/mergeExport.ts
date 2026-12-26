/**
 * All-records export: the same `runExport` the single-document dialog uses, once per record, then
 * either one combined PDF or a ZIP of per-record PDFs.
 *
 * A multi-up sheet (two or more text frames sharing a merge-field story — the 30-up Address Labels
 * and 6-up Name Badges templates) takes the packed path instead: `packSheets` puts consecutive
 * records in consecutive slots, so one sheet carries many distinct records and the job is
 * `ceil(records / slots)` sheets rather than `records` pages. In that mode a ZIP holds one PDF per
 * sheet, and every per-file page count still equals the document's own page count.
 *
 * The page contract is checked twice:
 *
 *   - each record's (or sheet's) `runExport` already re-parses its bytes and proves its count
 *     equals the document's page count (`pagesPerRecord`);
 *   - the combined PDF is re-parsed here, and its count must equal the budget's total.
 *
 * A record is expanded with the engine's `expandDocument` (or packed with `packSheets`, which
 * expands through it), so the open document is never touched and every record gets the same
 * deterministic id suffix the preview uses.
 */
import {
  detectNupSheetPlan,
  expandDocument,
  packSheets,
  packedSheetCount,
  type CsvTable,
  type Document,
} from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { PdfFontLoader, PdfImageSource } from "@opub/pdf";
import type { FontRegistry } from "@opub/templates";
import { PDFDocument } from "pdf-lib";

import { buildExportRequest } from "../export/request.js";
import { runExport, type ExportProgress } from "../export/runExport.js";
import { zipStore, type ZipEntry } from "./zip.js";

/** The two shapes an all-records export can take. */
export type MergeExportKind = "pdf" | "zip";

/** What the export dialog's mail-merge section asks for. */
export interface MergeExportOptions {
  readonly document: Document;
  readonly table: CsvTable;
  /** The registry the editor measured the document with. */
  readonly registry: FontRegistry;
  readonly kind: MergeExportKind;
  readonly loadFont: PdfFontLoader;
  /** Asset bytes for image frames, keyed by asset id; same contract as `runExport`. */
  readonly images?: PdfImageSource;
  readonly onProgress?: (progress: ExportProgress) => void;
  /** Aborts between records; the partial PDFs are discarded, never combined or downloaded. */
  readonly signal?: AbortSignal;
}

/** A finished all-records export, already validated. */
export interface MergeExportResult {
  readonly bytes: Uint8Array;
  readonly fileName: string;
  readonly kind: MergeExportKind;
  readonly recordCount: number;
  readonly pagesPerRecord: number;
  /** Total pages across every record; equal to `recordCount × pagesPerRecord`. */
  readonly pageCount: number;
}

/** A filesystem-safe stem, matching the single-document export's naming. */
export function mergeFileStem(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "document"
  );
}

/** `title-merged.pdf` for the combined file. */
export function mergedPdfFileName(title: string): string {
  return `${mergeFileStem(title)}-merged.pdf`;
}

/** `title-records.zip` for the bundle. */
export function mergedZipFileName(title: string): string {
  return `${mergeFileStem(title)}-records.zip`;
}

/** `title-record-03.pdf`; `index` is 0-based, the name is 1-based. */
export function recordPdfFileName(title: string, index: number, total: number): string {
  const width = Math.max(2, String(total).length);
  return `${mergeFileStem(title)}-record-${String(index + 1).padStart(width, "0")}.pdf`;
}

/** `title-sheet-01.pdf` for one packed multi-up sheet; `index` is 0-based. */
export function sheetPdfFileName(title: string, index: number, total: number): string {
  const width = Math.max(2, String(total).length);
  return `${mergeFileStem(title)}-sheet-${String(index + 1).padStart(width, "0")}.pdf`;
}

/** One record's page count: merging never adds or removes pages. */
export function pagesPerRecord(document: Document): number {
  return document.pages.length;
}

/**
 * Most PDF pages one all-records export may produce.
 *
 * Every record is rendered into memory before the archive is written, so the total page count is
 * the memory budget the run is allowed: past this the WebView OOMs instead of finishing. A user
 * with a larger CSV narrows the From/To record range and exports the rest in another run.
 */
export const MAX_MERGE_PAGES = 2_000;

/**
 * `ceil(records / recordsPerSheet) × pages`, with the arguments and the total validated for the
 * export gate.
 *
 * `recordsPerSheet` is `1` for a normal document (one page per record) and the sheet's slot count
 * for a packed multi-up sheet, where many records share one page.
 */
export function mergedPageBudget(
  recordCount: number,
  pages: number,
  recordsPerSheet = 1,
): { recordCount: number; pagesPerRecord: number; totalPages: number } {
  if (!Number.isInteger(recordCount) || recordCount < 1) {
    throw new Error("The CSV has no records to export.");
  }
  if (!Number.isInteger(pages) || pages < 1) {
    throw new Error("The document has no pages to export.");
  }
  if (!Number.isInteger(recordsPerSheet) || recordsPerSheet < 1) {
    throw new Error("A sheet must hold at least one record.");
  }
  const totalPages = packedSheetCount(recordCount, recordsPerSheet) * pages;
  if (totalPages > MAX_MERGE_PAGES) {
    throw new Error(
      `This export would produce ${totalPages.toLocaleString("en-US")} PDF pages; one run is limited to ${MAX_MERGE_PAGES.toLocaleString("en-US")}. Narrow the record range (From / To) and export the rest in another run.`,
    );
  }
  return { recordCount, pagesPerRecord: pages, totalPages };
}

/** Concatenates PDFs in order, returning bytes whose page count the caller must verify. */
export async function combinePdfs(parts: readonly Uint8Array[]): Promise<Uint8Array> {
  if (parts.length === 0) throw new Error("There are no PDFs to combine.");
  const merged = await PDFDocument.create();
  for (const part of parts) {
    const source = await PDFDocument.load(part, { updateMetadata: false });
    const pages = await merged.copyPages(source, source.getPageIndices());
    for (const page of pages) merged.addPage(page);
  }
  return merged.save();
}

async function countPdfPages(bytes: Uint8Array): Promise<number> {
  const parsed = await PDFDocument.load(bytes, { updateMetadata: false });
  return parsed.getPageCount();
}

/**
 * Renders every record and returns the requested archive.
 *
 * Throws a plain `Error` with a sentence the dialog can show when the CSV is empty or when any
 * per-record count, the combined count, or the ZIP's total disagrees with `records × pagesPerRecord`.
 */
export async function runMergeExport(options: MergeExportOptions): Promise<MergeExportResult> {
  const { document, table, registry, kind, loadFont, images, onProgress, signal } = options;
  signal?.throwIfAborted();
  // A multi-up sheet packs many records per page; `=== 1` is the ordinary one-page-per-record path.
  const plan = detectNupSheetPlan(document);
  const recordsPerSheet = plan === null ? 1 : plan.slotCount;
  const budget = mergedPageBudget(table.rows.length, pagesPerRecord(document), recordsPerSheet);
  const report = (stage: ExportProgress["stage"], message: string): void =>
    onProgress?.({ stage, message });

  /** Lays one (record or sheet) document out, exports it, and proves its page count. */
  const renderOne = async (doc: Document, label: string): Promise<Uint8Array> => {
    const layout = layoutDocument(doc, registry);
    const request = buildExportRequest({
      mode: "standard",
      pageRange: "all",
      bleed: false,
      crop: false,
      pageCount: doc.pages.length,
      title: label,
    });
    const result = await runExport(doc, layout, {
      request,
      loadFont,
      ...(images === undefined ? {} : { images }),
    });
    if (result.pageCount !== budget.pagesPerRecord) {
      throw new Error(
        `${label} produced ${result.pageCount} page(s); the document has ${budget.pagesPerRecord}.`,
      );
    }
    return result.bytes;
  };

  const parts: Uint8Array[] = [];
  const names: string[] = [];
  const expectedParts = packedSheetCount(budget.recordCount, recordsPerSheet);

  if (recordsPerSheet > 1) {
    // Packed multi-up: one document per sheet, consecutive records in consecutive slots.
    report("preparing", `Packing ${budget.recordCount} records onto ${expectedParts} sheet(s)…`);
    const { sheets } = packSheets(document, table.rows, recordsPerSheet);
    if (sheets.length !== expectedParts) {
      throw new Error(
        `Packed ${sheets.length} sheet(s) from ${budget.recordCount} records; expected ${expectedParts}.`,
      );
    }
    for (const [index, sheet] of sheets.entries()) {
      signal?.throwIfAborted();
      report("rendering", `Rendering sheet ${index + 1} of ${expectedParts}…`);
      parts.push(await renderOne(sheet, `${document.title} sheet ${index + 1}`));
      names.push(sheetPdfFileName(document.title, index, expectedParts));
      signal?.throwIfAborted();
    }
  } else {
    report("preparing", `Expanding ${budget.recordCount} records…`);
    const { documents } = expandDocument(document, table);
    for (const [index, recordDocument] of documents.entries()) {
      signal?.throwIfAborted();
      report("rendering", `Rendering record ${index + 1} of ${budget.recordCount}…`);
      parts.push(await renderOne(recordDocument, `${document.title} record ${index + 1}`));
      names.push(recordPdfFileName(document.title, index, budget.recordCount));
      signal?.throwIfAborted();
    }
  }

  signal?.throwIfAborted();
  const totalBytes = parts.reduce((sum, part) => sum + part.length, 0);
  if (parts.length !== expectedParts) {
    throw new Error(
      recordsPerSheet > 1
        ? `Exported ${parts.length} sheet(s); ${budget.recordCount} records fill ${expectedParts} sheet(s).`
        : `Exported ${parts.length} record(s); the CSV has ${budget.recordCount}.`,
    );
  }

  if (kind === "zip") {
    report("validating", `Packing ${expectedParts} PDFs…`);
    const entries: ZipEntry[] = parts.map((bytes, index) => ({
      name: names[index] ?? `part-${index + 1}.pdf`,
      bytes,
    }));
    const bytes = zipStore(entries);
    return {
      bytes,
      fileName: mergedZipFileName(document.title),
      kind,
      recordCount: budget.recordCount,
      pagesPerRecord: budget.pagesPerRecord,
      pageCount: budget.totalPages,
    };
  }

  report("validating", "Checking the merged PDF…");
  const bytes = await combinePdfs(parts);
  const pageCount = await countPdfPages(bytes);
  if (pageCount !== budget.totalPages) {
    throw new Error(
      `Merged export has ${pageCount} page(s); ${budget.recordCount} records on ` +
        `${expectedParts} sheet(s) of ${budget.pagesPerRecord} page(s) is ${budget.totalPages}.`,
    );
  }
  report(
    "done",
    `Exported ${pageCount} pages from ${budget.recordCount} records (${totalBytes} bytes of PDF).`,
  );
  return {
    bytes,
    fileName: mergedPdfFileName(document.title),
    kind,
    recordCount: budget.recordCount,
    pagesPerRecord: budget.pagesPerRecord,
    pageCount,
  };
}
