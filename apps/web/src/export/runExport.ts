/**
 * The one function the export dialog calls to turn a document + its memoised layout into a
 * validated PDF.
 *
 * Three guarantees, in order:
 *
 *   1. **The layout it renders is the layout on screen.** `useDocumentLayout` hands over the same
 *      memoised {@link LayoutResult} the canvas drew from, so exported text is where the user saw
 *      it — no second layout pass, no re-wrap. A page-range subset is re-indexed, never re-measured
 *      (see `selectPages`).
 *   2. **The font bytes are the bytes the layout measured with.** The registry that produced the
 *      layout is the caller's; the loader it receives fetches those exact faces from the same
 *      static path the editor loaded them from.
 *   3. **Nothing is handed back unparsed.** The produced bytes are re-opened with pdf-lib and the
 *      page count is compared with what the mode implies, so a truncated or mis-imposed file is an
 *      error here rather than a corrupt download.
 */
import { PDFDocument } from "pdf-lib";

import type { Document } from "@opub/core";
import type { LayoutResult } from "@opub/layout";
import {
  exportBookletPdf,
  exportNupPdf,
  exportToPdf,
  type ImageDownsampler,
  type PdfExportOptions,
  type PdfFontLoader,
  type PdfImageSource,
} from "@opub/pdf";

import {
  expectedPageCount,
  imageOptimizationFor,
  selectPages,
  type ExportMode,
  type ExportRequest,
} from "./request.js";

/** Where an export currently is. `done` is the last callback before the promise resolves. */
export type ExportStage = "preparing" | "rendering" | "validating" | "done";

export interface ExportProgress {
  readonly stage: ExportStage;
  /** One line for the dialog's status text. */
  readonly message: string;
}

export interface RunExportOptions {
  /** Validated form state; build it with `buildExportRequest`. */
  readonly request: ExportRequest;
  /** Loads one face file named by the layout, e.g. `Inter-Regular.ttf`. */
  readonly loadFont: PdfFontLoader;
  /**
   * Image bytes for the document's `ImageFrameObject`s, keyed by asset id — normally
   * `useAssetStore`'s side-car. Without them the exporter has nothing to embed and throws
   * (`exportToPdf needs image bytes for asset ...`) the moment a page paints a visible image.
   */
  readonly images?: PdfImageSource;
  /**
   * Optional browser raster backend (M9.2). When supplied, the request's image-quality preset is
   * applied: oversized opaque photos are re-encoded at export time. Without it the export embeds
   * every original, which is what a caller with no canvas (a test, a headless render) wants.
   */
  readonly downsampleImage?: ImageDownsampler;
  /** Called for each stage, in order. Never called after the promise settles. */
  readonly onProgress?: (progress: ExportProgress) => void;
}

export interface ExportResult {
  readonly bytes: Uint8Array;
  readonly fileName: string;
  readonly mode: ExportMode;
  /** Page count read back from the produced bytes, not assumed. */
  readonly pageCount: number;
  /** How many pages the request expected; always equal to {@link ExportResult.pageCount}. */
  readonly expectedPageCount: number;
}

/**
 * Renders `doc` with `layout` into a PDF, parses the result, and returns it.
 *
 * The heavy lifting is `@opub/pdf`'s: `exportToPdf` for one page per sheet, `exportBookletPdf` for
 * saddle-stitch imposition, `exportNupPdf` for the grid. All three take the same
 * {@link PdfExportOptions}, so marks, bleed and metadata are configured once here.
 *
 * Throws when the document has no pages, when the range names pages the document lacks, or when
 * the produced page count disagrees with the mode — an imposition bug must not reach the disk.
 */
export async function runExport(
  doc: Document,
  layout: LayoutResult,
  options: RunExportOptions,
): Promise<ExportResult> {
  const { request, loadFont, images, downsampleImage, onProgress } = options;
  const report = (progress: ExportProgress): void => onProgress?.(progress);

  report({
    stage: "preparing",
    message: `Preparing ${request.pageIndices.length} page${request.pageIndices.length === 1 ? "" : "s"}…`,
  });

  const selected = selectPages(doc, layout, request.pageIndices);
  const expected = expectedPageCount(request);

  const pdfOptions: PdfExportOptions = {
    loadFont,
    marks: {
      bleed: request.marks.bleed,
      crop: request.marks.crop,
      registration: request.marks.registration,
    },
    bleedPt: request.bleedPt,
    title: doc.title,
    // The side-car's bytes, so an image frame paints instead of failing the export.
    ...(images === undefined ? {} : { images }),
    // Optimisation needs both halves: the preset and the raster backend that can honour it.
    ...(downsampleImage === undefined
      ? {}
      : {
          imageOptimization: imageOptimizationFor(request.imageQuality),
          downsampleImage,
        }),
  };

  report({
    stage: "rendering",
    message: `Rendering ${expected} sheet${expected === 1 ? "" : "s"}…`,
  });

  const bytes = await renderByMode(request, selected.document, selected.layout, pdfOptions);

  report({ stage: "validating", message: "Checking the produced PDF…" });

  const pageCount = await countPages(bytes, expected, request.mode);

  report({ stage: "done", message: `Exported ${pageCount} page${pageCount === 1 ? "" : "s"}.` });

  return {
    bytes,
    fileName: request.fileName,
    mode: request.mode,
    pageCount,
    expectedPageCount: expected,
  };
}

/** Dispatches on the mode. Each branch returns bytes only; validation happens in the caller. */
function renderByMode(
  request: ExportRequest,
  doc: Document,
  layout: LayoutResult,
  options: PdfExportOptions,
): Promise<Uint8Array> {
  switch (request.mode) {
    case "standard":
      return exportToPdf(doc, layout, options);
    case "booklet":
      return exportBookletPdf(doc, layout, options);
    case "nup":
      return exportNupPdf(doc, layout, {
        ...options,
        // The crop toggle doubles as the cut-mark toggle on a tile sheet: both mean "give the
        // printer lines to cut to".
        cutMarks: request.marks.crop,
        ...(request.rows === undefined ? {} : { rows: request.rows }),
        ...(request.cols === undefined ? {} : { cols: request.cols }),
      });
  }
}

/**
 * Re-opens the produced bytes and returns their page count, throwing if it is not
 * `expected`.
 *
 * pdf-lib's parse is the integrity check as well as the count: a stream that does not open is a
 * corrupt file, and a file whose page count is wrong means the imposition wrote something the
 * dialog never offered.
 */
async function countPages(bytes: Uint8Array, expected: number, mode: ExportMode): Promise<number> {
  let pageCount: number;
  try {
    const parsed = await PDFDocument.load(bytes, { updateMetadata: false });
    pageCount = parsed.getPageCount();
  } catch (error) {
    throw new Error(
      `The exporter produced a file that could not be read back: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  if (pageCount !== expected) {
    throw new Error(
      `Exported ${pageCount} page(s) for ${mode} mode, but the request calls for ${expected}.`,
    );
  }
  return pageCount;
}
