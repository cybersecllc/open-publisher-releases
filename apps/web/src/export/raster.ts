/**
 * The export dialog's PNG/JPEG form → a validated raster request, and the run that produces the
 * files a user gets.
 *
 * Two halves, split the same way the PDF export is (`request.ts` / `runExport.ts`):
 *
 *   - {@link buildRasterRequest} is pure form handling — which format, which dpi, which pages, what
 *     the files are called and how big they will be. The pixel arithmetic and the option rules are
 *     `@opub/pdf/raster-browser`'s (`rasterPixelSize`, `resolveRasterOptions`), so the dialog cannot
 *     drift from the exporter that tests pin at 612/1275/2550 px for US Letter.
 *   - {@link runRasterExport} renders the PDF (the same `runExport` the PDF button uses), hands the
 *     bytes to a {@link RasterEngine}, and saves one image per page. The engine and the save are
 *     ports: the browser uses pdf.js + `<canvas>`, and the unit tests use fakes, so the wiring is
 *     exercised in Node without a canvas or a download.
 */
import {
  DEFAULT_JPEG_QUALITY,
  RASTER_DPIS,
  rasterPixelSize,
  RasterOptionError,
  type RasterDpi,
  type RasterFormat,
  type RasterPage,
  type RasteriseOptions,
} from "@opub/pdf/raster-browser";

import { saveImage } from "./download.js";

/** The formats the dialog offers, in order. */
export const RASTER_FORMATS: readonly RasterFormat[] = ["png", "jpeg"] as const;

/** Raised for a form the user can fix; the message is shown verbatim in the dialog. */
export class RasterRequestError extends Error {
  override readonly name = "RasterRequestError";
}

/** The dialog's raster form. `widthPt`/`heightPt` are the document's page size. */
export interface RasterDialogState {
  readonly format: RasterFormat;
  readonly dpi: RasterDpi;
  /** JPEG quality, 0-100. Defaults to {@link DEFAULT_JPEG_QUALITY}; ignored for PNG. */
  readonly quality?: number;
  /** Pages to rasterise, 0-based — normally `parsePageRange`'s output for the dialog's range. */
  readonly pageIndices: readonly number[];
  readonly title: string;
  readonly widthPt: number;
  readonly heightPt: number;
}

/** One image file the run will save. */
export interface RasterFile {
  readonly fileName: string;
  readonly mimeType: string;
}

/** The validated raster job: options for the engine plus what the dialog shows before running. */
export interface RasterRequest {
  readonly format: RasterFormat;
  readonly dpi: RasterDpi;
  /** Engine options, exactly as `@opub/pdf/raster*` takes them. */
  readonly options: RasteriseOptions;
  /** Pixel size of one page at this dpi, from the page size in points. */
  readonly widthPx: number;
  readonly heightPx: number;
  /** One entry per selected page, in page order. */
  readonly files: readonly RasterFile[];
}

/**
 * Validates the dialog's raster form.
 *
 * `pageIndices` must name at least one page; they are sorted and deduplicated so the files come out
 * in document order even if a caller passes a selection out of order. Quality is only meaningful for
 * JPEG — a PNG request drops it rather than forwarding a number the encoder would ignore.
 */
export function buildRasterRequest(state: RasterDialogState): RasterRequest {
  if (!RASTER_FORMATS.includes(state.format)) {
    throw new RasterRequestError(`Unknown image format: ${String(state.format)}`);
  }
  if (!RASTER_DPIS.includes(state.dpi)) {
    throw new RasterRequestError(
      `Unsupported resolution: ${String(state.dpi)} dpi. Choose ${RASTER_DPIS.join(", ")}.`,
    );
  }

  const pages = normalisePages(state.pageIndices);

  let quality: number | undefined;
  if (state.format === "jpeg") {
    quality = state.quality ?? DEFAULT_JPEG_QUALITY;
    if (!Number.isFinite(quality) || quality <= 0 || quality > 100) {
      throw new RasterRequestError(`JPEG quality must be between 1 and 100 (got ${quality}).`);
    }
    quality = Math.round(quality);
  }

  let size: { widthPx: number; heightPx: number };
  try {
    size = rasterPixelSize(state.widthPt, state.heightPt, state.dpi);
  } catch (error) {
    if (error instanceof RasterOptionError) throw new RasterRequestError(error.message);
    throw error;
  }

  const stem = rasterFileStem(state.title);
  const multiPage = pages.length > 1;
  const extension = rasterExtension(state.format);
  const mimeType = rasterMimeType(state.format);

  return {
    format: state.format,
    dpi: state.dpi,
    options: {
      dpi: state.dpi,
      format: state.format,
      ...(quality === undefined ? {} : { quality }),
      pages,
    },
    widthPx: size.widthPx,
    heightPx: size.heightPx,
    files: pages.map((pageIndex) => ({
      fileName: multiPage
        ? `${stem}-p${pageIndex + 1}-${state.dpi}dpi.${extension}`
        : `${stem}-${state.dpi}dpi.${extension}`,
      mimeType,
    })),
  };
}

function normalisePages(pageIndices: readonly number[]): number[] {
  if (pageIndices.length === 0) {
    throw new RasterRequestError("Select at least one page to export.");
  }
  const unique = new Set<number>();
  for (const pageIndex of pageIndices) {
    if (!Number.isInteger(pageIndex) || pageIndex < 0) {
      throw new RasterRequestError(
        `Page index ${String(pageIndex)} is not a page in this document.`,
      );
    }
    unique.add(pageIndex);
  }
  return [...unique].sort((a, b) => a - b);
}

/** `title` → a filesystem-safe stem, matching the PDF export's naming rules. */
export function rasterFileStem(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "document"
  );
}

/** The file extension for a raster format. */
export function rasterExtension(format: RasterFormat): "png" | "jpg" {
  return format === "png" ? "png" : "jpg";
}

/** The MIME type a raster page is encoded as. */
export function rasterMimeType(format: RasterFormat): string {
  return format === "png" ? "image/png" : "image/jpeg";
}

/** One line for the dialog's summary: count, format, resolution and pixel size. */
export function describeRasterOutput(request: RasterRequest): string {
  const count = request.files.length;
  const kind = request.format === "png" ? "PNG" : "JPEG";
  return `${count} ${kind} image${count === 1 ? "" : "s"} · ${request.dpi} dpi · ${request.widthPx} × ${request.heightPx} px`;
}

/** Where a raster export is. `done` is the last callback before the promise resolves. */
export type RasterStage = "rendering" | "rasterising" | "saving" | "done";

export interface RasterProgress {
  readonly stage: RasterStage;
  /** One line for the dialog's status text. */
  readonly message: string;
}

/** A page rasteriser: the native one, the browser one, or a test fake. */
export type RasterEngine = (
  pdfBytes: Uint8Array,
  options: RasteriseOptions,
) => Promise<readonly RasterPage[]>;

/** An image that was handed to the save port. */
export interface RasterSavedFile extends RasterFile {
  readonly bytes: Uint8Array;
  readonly pageIndex: number;
  readonly widthPx: number;
  readonly heightPx: number;
}

/**
 * Where a raster file goes: one call per page, in page order.
 *
 * May be async — the desktop build opens a native Save dialog per image, and the next page must
 * not be prompted for until the previous one is answered. Resolving `false` means the user
 * cancelled: the run stops there, without throwing and without writing the remaining pages
 * (#463). Anything else (including `undefined`, or a `save` that returns nothing) means written.
 */
export type RasterSavePort = (file: RasterSavedFile) => void | boolean | Promise<void | boolean>;

export interface RasterExportResult {
  readonly files: readonly RasterSavedFile[];
  readonly dpi: RasterDpi;
  readonly format: RasterFormat;
  /** How many files the save port actually wrote (all of them unless the user cancelled). */
  readonly saved: number;
  /**
   * True when the save port declined a file — on desktop the user cancelled the native Save image
   * dialog (#463). The remaining pages were not written and nothing was thrown.
   */
  readonly cancelled: boolean;
}

export interface RunRasterExportOptions {
  /** Validated form state; build it with {@link buildRasterRequest}. */
  readonly request: RasterRequest;
  /**
   * Produces the PDF to rasterise — normally `runExport(...).then((r) => r.bytes)`, so the images
   * carry the same layout, fonts and marks as the PDF button.
   */
  readonly producePdf: () => Promise<Uint8Array>;
  /** Defaults to the browser rasteriser (`@opub/pdf/raster-browser`). */
  readonly rasterise?: RasterEngine;
  /** Defaults to a native-or-download save per file. */
  readonly save?: RasterSavePort;
  /** Called for each stage, in order. Never called after the promise settles. */
  readonly onProgress?: (progress: RasterProgress) => void;
}

/**
 * Renders the PDF, rasterises the requested pages, and saves one image per page.
 *
 * The page count coming back from the engine is checked against the request: an engine that skips a
 * page (or returns them out of order) is an error here rather than a user who gets three of four
 * images and no explanation.
 *
 * Nothing is saved until every page has been rasterised, so a failure part-way through leaves no
 * half-written set of files behind. Saving itself is sequential and awaited: a desktop run opens
 * one native dialog per page, and a cancelled dialog stops the loop instead of throwing (#463).
 */
export async function runRasterExport(input: RunRasterExportOptions): Promise<RasterExportResult> {
  const { request, producePdf, onProgress } = input;
  const rasterise = input.rasterise ?? rasterisePdf;
  const save: RasterSavePort = input.save ?? saveImageFile;
  const report = (progress: RasterProgress): void => onProgress?.(progress);
  const count = request.files.length;

  report({
    stage: "rendering",
    message: `Rendering ${count} page${count === 1 ? "" : "s"} to PDF…`,
  });
  const pdfBytes = await producePdf();

  report({
    stage: "rasterising",
    message: `Rasterising ${count} page${count === 1 ? "" : "s"} at ${request.dpi} dpi…`,
  });
  const pages = await rasterise(pdfBytes, request.options);
  const files = matchPages(pages, request);

  report({ stage: "saving", message: `Saving ${count} image${count === 1 ? "" : "s"}…` });
  // One file at a time, awaited: each native Save dialog is answered before the next is raised,
  // and `false` from the port means the user cancelled — stop quietly, keep what was written.
  let saved = 0;
  let cancelled = false;
  for (const file of files) {
    const outcome = await save(file);
    if (outcome === false) {
      cancelled = true;
      break;
    }
    saved += 1;
  }

  const noun = request.format === "png" ? "PNG" : "JPEG";
  if (cancelled) {
    report({
      stage: "saving",
      message: `Stopped after ${saved} of ${count} ${noun} image${count === 1 ? "" : "s"}; the rest were not saved.`,
    });
    return { files, dpi: request.dpi, format: request.format, saved, cancelled };
  }

  report({
    stage: "done",
    message: `Saved ${count} ${noun} image${count === 1 ? "" : "s"}.`,
  });

  return { files, dpi: request.dpi, format: request.format, saved, cancelled };
}

/** Pairs each rasterised page with the file the request named for it, in page order. */
function matchPages(pages: readonly RasterPage[], request: RasterRequest): RasterSavedFile[] {
  const expected = request.options.pages ?? [];
  if (pages.length !== expected.length) {
    throw new Error(
      `The rasteriser returned ${pages.length} image(s) for ${expected.length} requested page(s).`,
    );
  }
  return pages.map((page, position) => {
    const pageIndex = expected[position];
    const file = request.files[position];
    if (pageIndex === undefined || file === undefined) {
      throw new Error(`The rasteriser returned more images than were requested.`);
    }
    if (page.pageIndex !== pageIndex) {
      throw new Error(
        `The rasteriser returned page ${page.pageIndex + 1} where page ${pageIndex + 1} was requested.`,
      );
    }
    return {
      fileName: file.fileName,
      mimeType: file.mimeType,
      bytes: page.bytes,
      pageIndex,
      widthPx: page.widthPx,
      heightPx: page.heightPx,
    };
  });
}

/** The default engine: pdf.js + canvas, in the browser. */
async function rasterisePdf(
  pdfBytes: Uint8Array,
  options: RasteriseOptions,
): Promise<readonly RasterPage[]> {
  const { rasterisePdfInBrowser } = await import("@opub/pdf/raster-browser");
  return rasterisePdfInBrowser(pdfBytes, options);
}

/**
 * The default save port: the native dialog on desktop, an object URL and a hidden link in the
 * browser (both inside `saveImage`). A cancelled native dialog resolves `false`, which stops the
 * per-page loop.
 */
async function saveImageFile(file: RasterSavedFile): Promise<boolean> {
  return (await saveImage(file.bytes, file.mimeType, file.fileName)) !== "cancelled";
}
