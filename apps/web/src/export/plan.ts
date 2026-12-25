/**
 * The one place the dialog's **output choice** (#166 slice 1, `imageOptions.ts`) becomes an actual
 * job for the **raster engine** (#154, `raster.ts` / `@opub/pdf/raster-browser`).
 *
 * Two modules landed that each knew half of the answer: `imageOptions.ts` decides what the dialog
 * offers (PDF | PNG | JPEG, 72 / 150 / 300 dpi, which controls follow) and `raster.ts` knows how to
 * build one image job and run it, but nothing picked between the PDF request builder and the raster
 * request builder. A dialog with three outputs and no dispatch is a dialog with one output.
 *
 * That decision is a pure function here rather than an `if` inside a React component, for the same
 * reason `request.ts` is: the branches that matter are testable in Node.
 *
 *   - **The page range has one parser.** An image export selects pages with the same
 *     `parsePageRange` the PDF export uses, so `"1-4,7"` means the same thing on both branches, and
 *     an out-of-range page is the same {@link ExportRequestError} with the same message instead of
 *     a second, slightly different complaint from the raster builder.
 *   - **The PDF that gets rasterised is the whole document, unarranged and unmarked.** Marks are
 *     painted onto a sheet and there is no sheet in an image-per-page export; N-up and booklet
 *     re-order pages, which would make the engine's page indices point at the wrong page. So the
 *     source request is `standard`, `all`, no marks — page 3 of the request is page 3 of the PDF.
 *   - **The resolution is validated where the option model says it is.** `ImageOptions.dpi` is a
 *     `RasterDpi` at compile time, but it can arrive from `parseStoredImageOptions` or a cast; a
 *     value the dialog could not offer is refused by name (`ImageOptionError`) rather than
 *     forwarded to the rasteriser to fail differently.
 */
import type { RasterFormat } from "@opub/pdf/raster-browser";

import {
  type ExportOutput,
  type ImageOptions,
  isImageOutput,
  parseImageDpi,
} from "./imageOptions.js";
import { buildRasterRequest, describeRasterOutput, type RasterRequest } from "./raster.js";
import {
  buildExportRequest,
  expectedPageCount,
  parsePageRange,
  type ExportDialogState,
  type ExportRequest,
} from "./request.js";

/**
 * The raster format a dialog output produces, or `null` for PDF.
 *
 * Written as an exhaustive `switch` so a future output is a compile error here rather than a
 * silent fall-through into the image branch.
 */
export function rasterFormatFor(output: ExportOutput): RasterFormat | null {
  switch (output) {
    case "pdf":
      return null;
    case "png":
      return "png";
    case "jpeg":
      return "jpeg";
  }
}

/** A plan that produces one paginated PDF. */
export interface PdfExportPlan {
  readonly kind: "pdf";
  readonly output: "pdf";
  readonly request: ExportRequest;
}

/** A plan that produces one image per selected page. */
export interface ImageExportPlan {
  readonly kind: "image";
  readonly output: "png" | "jpeg";
  /** What to rasterise, and what the files are called. */
  readonly request: RasterRequest;
  /**
   * The PDF handed to the raster engine: the whole document, standard arrangement, no marks.
   * Render it with `runExport(source)` and pass `result.bytes` to `runRasterExport`.
   */
  readonly source: ExportRequest;
}

/** The job the dialog's current form describes. Narrow on `kind` before using either branch. */
export type ExportPlan = PdfExportPlan | ImageExportPlan;

export interface ExportPlanInput {
  /** The output/resolution model — `imageOptions.ts`, restored from storage or set by a select. */
  readonly options: ImageOptions;
  /** The rest of the dialog form. `pageRange` is shared by both branches. */
  readonly form: ExportDialogState;
  /** Page size in points, from the document's page setup. Pixels are derived from it. */
  readonly pageWidthPt: number;
  readonly pageHeightPt: number;
  /** JPEG quality, 0-100; ignored for PNG and PDF. */
  readonly quality?: number;
}

/**
 * Turns the dialog's form into either a PDF request or a raster request.
 *
 * Throws {@link ExportRequestError} for a page range the user can fix (out of range, no pages) on
 * *both* branches, and `ImageOptionError` for an output/resolution the dialog cannot offer.
 */
export function buildExportPlan(input: ExportPlanInput): ExportPlan {
  const { options, form, pageWidthPt, pageHeightPt, quality } = input;

  if (!isImageOutput(options.output)) {
    return { kind: "pdf", output: "pdf", request: buildExportRequest(form) };
  }

  const format = rasterFormatFor(options.output);
  if (format === null) {
    // Unreachable: `isImageOutput` and `rasterFormatFor` disagree only if one of them drifts.
    throw new Error(`Output "${options.output}" is an image but has no raster format.`);
  }

  // Parsed here, not inside the raster builder, so the message matches the PDF branch exactly.
  const pageIndices = parsePageRange(form.pageRange, form.pageCount);

  return {
    kind: "image",
    output: options.output,
    request: buildRasterRequest({
      format,
      dpi: parseImageDpi(options.dpi),
      ...(quality === undefined ? {} : { quality }),
      pageIndices,
      title: form.title,
      widthPt: pageWidthPt,
      heightPt: pageHeightPt,
    }),
    // The pages the engine numbers must be the pages the request names: whole document, no marks,
    // no arrangement. `registration` is switched off explicitly now that the form can carry it —
    // spreading the form would otherwise turn a ticked box into a marked source PDF.
    source: buildExportRequest({
      ...form,
      mode: "standard",
      pageRange: "all",
      bleed: false,
      crop: false,
      registration: false,
    }),
  };
}

/**
 * One line for the dialog's summary, for whichever branch is active.
 *
 * The PDF line is the one the PDF-only dialog already showed; the image line is
 * `describeRasterOutput`, so the dialog never re-derives a pixel count.
 */
export function describeExportPlan(plan: ExportPlan): string {
  if (plan.kind === "pdf") {
    const pages = plan.request.pageIndices.length;
    const sheets = expectedPageCount(plan.request);
    return `${pages} page${pages === 1 ? "" : "s"} → ${sheets} PDF sheet${sheets === 1 ? "" : "s"} · ${plan.request.fileName}`;
  }
  return describeRasterOutput(plan.request);
}
