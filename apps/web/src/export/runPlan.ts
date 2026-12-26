/**
 * Runs the job {@link buildExportPlan} described — the last link between the dialog's output
 * choice and the two engines.
 *
 * `plan.ts` is pure and says *what* to do; this module says *who does it*, and it exists so the
 * React component contains no branch: a PDF plan renders and saves one file, an image plan renders
 * the plan's unmarked source PDF and hands it to `runRasterExport`, which rasterises and saves one
 * image per page. The two save ports are injected rather than imported as the download helpers, so
 * the whole flow is exercised with fakes in Node (`tests/web-run-plan.test.ts`).
 *
 * Deliberately not here: building the PDF bytes. `runExport` needs the document, its layout, the
 * font registry and image bytes, none of which belong in a module about choosing an output — the
 * dialog passes a `producePdf(request)` closure. That also keeps `@opub/pdf`'s native raster path
 * out of this module's import graph.
 */
import type { ExportPlan } from "./plan.js";
import type { ExportRequest } from "./request.js";
import {
  runRasterExport,
  type RasterEngine,
  type RasterSavePort,
  type RasterSavedFile,
  type RasterStage,
} from "./raster.js";
import type { RasterDpi } from "@opub/pdf/raster-browser";

/** One image the run saved; the same record `runRasterExport` hands its save port. */
export type SaveImageFile = RasterSavedFile;

/** Where a planned export is. `done` is the last callback before the promise resolves. */
export interface PlannedProgress {
  readonly stage: RasterStage;
  /** One line for the dialog's status text. */
  readonly message: string;
}

export type PlannedExportResult =
  | {
      readonly kind: "pdf";
      readonly fileName: string;
      readonly pageCount: number;
      /**
       * False when the save port declined to write — the native Save PDF dialog was cancelled
       * (#183). The dialog must then stay silent instead of announcing a file that does not exist.
       */
      readonly saved: boolean;
    }
  | {
      readonly kind: "image";
      readonly format: "png" | "jpeg";
      readonly dpi: RasterDpi;
      readonly files: readonly RasterSavedFile[];
      /** How many images were written; fewer than `files.length` when the user cancelled. */
      readonly saved: number;
      /**
       * True when the user cancelled a native Save image dialog (#463): the remaining pages were
       * not written and the dialog must not claim they were.
       */
      readonly cancelled: boolean;
    };

export interface RunPlannedExportOptions {
  /** From {@link buildExportPlan} for the dialog's current form. */
  readonly plan: ExportPlan;
  /**
   * Renders one PDF request to bytes — normally
   * `(request) => runExport(document, layout, {request, loadFont, images}).then((r) => r.bytes)`.
   * Called with the plan's own request for a PDF, and with `plan.source` for images.
   */
  readonly producePdf: (request: ExportRequest) => Promise<Uint8Array>;
  /**
   * Saves the finished PDF (one file). Not called for an image plan. May be async, and may resolve
   * `false` to say nothing was written (a cancelled native dialog); the run then reports
   * `saved: false` and does not raise a progress `done`.
   */
  readonly savePdf: (
    bytes: Uint8Array,
    fileName: string,
  ) => void | boolean | Promise<void | boolean>;
  /** Defaults to the browser rasteriser; tests pass a fake. Image plans only. */
  readonly rasterise?: RasterEngine;
  /**
   * Saves one rasterised page (image plans only). May be async, and may resolve `false` when the
   * user cancelled the native Save image dialog: the run then stops without writing the rest.
   * Defaults to a per-file native-or-download save; tests pass a fake.
   */
  readonly save?: RasterSavePort;
  /** Called for each stage, in order. Never called after the promise settles. */
  readonly onProgress?: (progress: PlannedProgress) => void;
}

/**
 * Executes the plan and returns what the dialog needs for its "saved …" line.
 *
 * An image plan never writes a PDF and a PDF plan never rasterises: the branch is on `plan.kind`,
 * so neither can reach the other's save port.
 */
export async function runPlannedExport(
  input: RunPlannedExportOptions,
): Promise<PlannedExportResult> {
  const { plan, producePdf, savePdf, onProgress } = input;

  if (plan.kind === "pdf") {
    onProgress?.({ stage: "rendering", message: `Rendering ${plan.request.pageRangeText}…` });
    const bytes = await producePdf(plan.request);
    onProgress?.({ stage: "saving", message: `Saving ${plan.request.fileName}…` });
    // A cancelled native dialog resolves `false`: nothing was written, so no `done` is reported and
    // the caller knows not to claim the file was saved (#183).
    const written = await savePdf(bytes, plan.request.fileName);
    const saved = written !== false;
    const pageCount = Math.max(1, plan.request.pageIndices.length);
    if (saved) {
      onProgress?.({
        stage: "done",
        message: `Saved ${plan.request.fileName} (${pageCount} page${pageCount === 1 ? "" : "s"}).`,
      });
    }
    return { kind: "pdf", fileName: plan.request.fileName, pageCount, saved };
  }

  const result = await runRasterExport({
    request: plan.request,
    // The whole, unmarked document: the engine's page indices are the pages the request names.
    producePdf: () => producePdf(plan.source),
    ...(input.rasterise === undefined ? {} : { rasterise: input.rasterise }),
    ...(input.save === undefined ? {} : { save: input.save }),
    ...(onProgress === undefined ? {} : { onProgress }),
  });

  return {
    kind: "image",
    format: result.format,
    dpi: result.dpi,
    files: result.files,
    saved: result.saved,
    cancelled: result.cancelled,
  };
}
