/**
 * All-records export: the same `runExport` the single-document dialog uses, once per record, then
 * either one combined PDF or a ZIP of per-record PDFs.
 *
 * The page contract is checked twice:
 *
 *   - each record's `runExport` already re-parses its bytes and proves its count equals the
 *     document's page count (`pagesPerRecord`);
 *   - the combined PDF is re-parsed here, and its count must equal
 *     `records × pagesPerRecord`; the ZIP's entries are each `runExport` results, and their sum
 *     must match the same budget.
 *
 * A record is expanded with the engine's `expandDocument`, so the open document is never touched
 * and every record gets the same deterministic id suffix the preview uses.
 */
import { expandDocument, type CsvTable, type Document } from "@opub/core";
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

/** `records × pagesPerRecord`, with the arguments and the total validated for the export gate. */
export function mergedPageBudget(
  recordCount: number,
  pages: number,
): { recordCount: number; pagesPerRecord: number; totalPages: number } {
  if (!Number.isInteger(recordCount) || recordCount < 1) {
    throw new Error("The CSV has no records to export.");
  }
  if (!Number.isInteger(pages) || pages < 1) {
    throw new Error("The document has no pages to export.");
  }
  const totalPages = recordCount * pages;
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
  const budget = mergedPageBudget(table.rows.length, pagesPerRecord(document));
  const report = (stage: ExportProgress["stage"], message: string): void =>
    onProgress?.({ stage, message });

  report("preparing", `Expanding ${budget.recordCount} records…`);
  const { documents } = expandDocument(document, table);

  const parts: Uint8Array[] = [];
  const names: string[] = [];
  for (const [index, recordDocument] of documents.entries()) {
    signal?.throwIfAborted();
    report("rendering", `Rendering record ${index + 1} of ${budget.recordCount}…`);
    const layout = layoutDocument(recordDocument, registry);
    const request = buildExportRequest({
      mode: "standard",
      pageRange: "all",
      bleed: false,
      crop: false,
      pageCount: recordDocument.pages.length,
      title: `${document.title} record ${index + 1}`,
    });
    const result = await runExport(recordDocument, layout, {
      request,
      loadFont,
      ...(images === undefined ? {} : { images }),
    });
    if (result.pageCount !== budget.pagesPerRecord) {
      throw new Error(
        `Record ${index + 1} produced ${result.pageCount} page(s); the document has ${budget.pagesPerRecord}.`,
      );
    }
    signal?.throwIfAborted();
    parts.push(result.bytes);
    names.push(recordPdfFileName(document.title, index, budget.recordCount));
  }

  signal?.throwIfAborted();
  const totalBytes = parts.reduce((sum, part) => sum + part.length, 0);
  if (parts.length !== budget.recordCount) {
    throw new Error(`Exported ${parts.length} record(s); the CSV has ${budget.recordCount}.`);
  }

  if (kind === "zip") {
    report("validating", `Packing ${budget.recordCount} PDFs…`);
    const entries: ZipEntry[] = parts.map((bytes, index) => ({
      name: names[index] ?? `record-${index + 1}.pdf`,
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
      `Merged export has ${pageCount} page(s); ${budget.recordCount} records × ${budget.pagesPerRecord} pages is ${budget.totalPages}.`,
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
