/**
 * `rasterisePdfInBrowser` — the editor's PNG/JPEG rasteriser, same contract as `rasterisePdf`.
 *
 * `raster.ts` cannot run in the editor: its backend is `@napi-rs/canvas`, a prebuilt native binary
 * that a page cannot import. The editor still has to produce the same files, so this module keeps
 * the *request* identical — `@opub/pdf/raster`'s {@link RasteriseOptions}, validated and measured by
 * `rasterOptions.ts` — and swaps only the backend: pdf.js' browser build paints the page onto an
 * `OffscreenCanvas` (or a `<canvas>` element when that is unavailable) and the canvas encodes it.
 *
 * What is guaranteed to match the native path, because it is the same code:
 *
 *   - **Pixels come from the MediaBox**, `round(pt · dpi/72)` — US Letter is 2550 × 3300 at 300 dpi,
 *     exactly as the issue's acceptance test states, and a rotated page swaps its axes.
 *   - **Nothing re-flows.** The input is a PDF the editor produced with `runExport`; pdf.js paints
 *     the glyphs the PDF placed. No text is measured, broken or re-positioned here.
 *   - **The same option validation**, so an unsupported dpi/format/quality fails with the same
 *     `RasterOptionError` message before any backend is touched.
 *
 * The page background is filled opaque white first: JPEG has no alpha channel, so a transparent
 * raster would encode the page as black.
 */
import {
  rasterPixelSize,
  resolveRasterOptions,
  resolveRasterPages,
  type RasterPage,
  type RasteriseOptions,
} from "./rasterOptions.js";

export {
  DEFAULT_JPEG_QUALITY,
  pixelSizeAtScale,
  RASTER_DPIS,
  RasterOptionError,
  rasterPixelSize,
  resolveRasterOptions,
  resolveRasterPages,
  type RasterDpi,
  type RasterFormat,
  type RasterPage,
  type RasteriseOptions,
} from "./rasterOptions.js";

/** Thrown when the browser has neither `OffscreenCanvas` nor a DOM canvas to paint on. */
export class NoBrowserCanvasError extends Error {
  readonly code = "canvas-unavailable" as const;

  constructor(message: string) {
    super(message);
    this.name = "NoBrowserCanvasError";
  }
}

/** Thrown when pdf.js' browser build cannot be imported. */
export class NoPdfJsBrowserError extends Error {
  readonly code = "pdfjs-unavailable" as const;

  constructor(message: string) {
    super(message);
    this.name = "NoPdfJsBrowserError";
  }
}

/** The slice of pdf.js this module uses, structurally typed so no pdf.js typing leaks out. */
interface PdfJsPage {
  readonly view: number[];
  readonly rotate: number;
  getViewport(params: { scale: number }): { width: number; height: number };
  render(params: { canvasContext: unknown; viewport: unknown; canvas: unknown }): {
    promise: Promise<void>;
  };
  cleanup?(): void;
}

interface PdfJsDocument {
  readonly numPages: number;
  getPage(pageNumber: number): Promise<PdfJsPage>;
  destroy(): Promise<void>;
}

interface PdfJsModule {
  getDocument(params: { data: Uint8Array; useSystemFonts: boolean }): {
    promise: Promise<PdfJsDocument>;
    destroy(): Promise<void>;
  };
  GlobalWorkerOptions?: { workerSrc: string };
}

/** A canvas this module can paint on, whether off-DOM or a real element. */
interface PaintCanvas {
  readonly width: number;
  readonly height: number;
  getContext(type: "2d"): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
}

type PaintCanvasFactory = (width: number, height: number) => PaintCanvas;

async function loadPdfJs(): Promise<PdfJsModule> {
  let module: PdfJsModule;
  try {
    // `pdfjs-dist`'s `main` is the browser build (`build/pdf.mjs`); the legacy build in
    // `raster.ts` is the Node one.
    module = (await import("pdfjs-dist")) as unknown as PdfJsModule;
  } catch (error) {
    throw new NoPdfJsBrowserError(
      `pdfjs-dist is not importable (${(error as Error).message}); browser raster export needs a ` +
        `pdf.js build.`,
    );
  }
  // The worker keeps a 300 dpi page from blocking the editor's main thread. If the URL cannot be
  // expressed the build runs its fake worker instead — slower, but the export still completes.
  if (module.GlobalWorkerOptions !== undefined && module.GlobalWorkerOptions.workerSrc === "") {
    try {
      module.GlobalWorkerOptions.workerSrc = new URL(
        "pdfjs-dist/build/pdf.worker.min.mjs",
        import.meta.url,
      ).href;
    } catch {
      // No import.meta.url (or no URL): pdf.js falls back to its in-thread worker.
    }
  }
  return module;
}

function canvasFactory(): PaintCanvasFactory {
  if (typeof OffscreenCanvas === "function") {
    return (width, height) => new OffscreenCanvas(width, height);
  }
  if (typeof document !== "undefined") {
    return (width, height) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      return canvas;
    };
  }
  throw new NoBrowserCanvasError(
    "No OffscreenCanvas and no document: raster export needs a canvas to paint the page on.",
  );
}

/** Encodes a painted canvas to a complete PNG or JPEG file. */
async function encodeCanvas(
  canvas: PaintCanvas,
  format: "png" | "jpeg",
  quality: number | undefined,
): Promise<Uint8Array> {
  const type = format === "png" ? "image/png" : "image/jpeg";
  const qualityFraction = quality === undefined ? undefined : quality / 100;

  if (typeof OffscreenCanvas === "function" && canvas instanceof OffscreenCanvas) {
    const blob = await canvas.convertToBlob({
      type,
      ...(qualityFraction === undefined ? {} : { quality: qualityFraction }),
    });
    return new Uint8Array(await blob.arrayBuffer());
  }

  const element = canvas as unknown as HTMLCanvasElement;
  const blob = await new Promise<Blob | null>((resolve) => {
    if (qualityFraction === undefined) element.toBlob(resolve, type);
    else element.toBlob(resolve, type, qualityFraction);
  });
  if (blob === null) {
    throw new NoBrowserCanvasError(
      `The canvas could not encode ${type}; the page raster is empty.`,
    );
  }
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Rasterises pages of a PDF to PNG or JPEG inside the browser.
 *
 * Accepts exactly the options `rasterisePdf` (`@opub/pdf/raster`, native backend) accepts, and
 * returns the same {@link RasterPage} shape, so the editor's export code is one path with a
 * backend chosen by environment rather than two features.
 *
 * @example
 * const [cover] = await rasterisePdfInBrowser(pdfBytes, { dpi: 300, format: "png" });
 * // cover.widthPx === 2550, cover.heightPx === 3300 for US Letter
 */
export async function rasterisePdfInBrowser(
  bytes: Uint8Array,
  options: RasteriseOptions,
): Promise<RasterPage[]> {
  const { dpi, format } = options;
  // Validate before loading anything: a bad request must not depend on pdf.js or a canvas.
  const { quality, scale } = resolveRasterOptions(options);
  const createCanvas = canvasFactory();

  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const pageIndices = resolveRasterPages(options.pages, pdf.numPages);
    const result: RasterPage[] = [];
    for (const pageIndex of pageIndices) {
      const page = await pdf.getPage(pageIndex + 1);
      const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = page.view;
      const { widthPx, heightPx } = rasterPixelSize(x1 - x0, y1 - y0, dpi, page.rotate);
      const canvas = createCanvas(widthPx, heightPx);
      const context = canvas.getContext("2d");
      if (context === null) {
        throw new NoBrowserCanvasError(
          "The canvas returned no 2d context; raster export cannot paint the page.",
        );
      }
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, widthPx, heightPx);
      const viewport = page.getViewport({ scale });
      await page.render({ canvasContext: context, viewport, canvas }).promise;
      result.push({
        pageIndex,
        bytes: await encodeCanvas(canvas, format, quality),
        widthPx,
        heightPx,
      });
      page.cleanup?.();
    }
    return result;
  } finally {
    await task.destroy();
  }
}
