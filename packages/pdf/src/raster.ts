/**
 * `rasterisePdf` — PNG/JPEG page export at 72, 96, 150 and 300 dpi.
 *
 * This is the production form of the rasteriser the parity gate already relies on
 * (`packages/pdf/test/raster.ts`): the same pdf.js page render, the same MediaBox-derived
 * viewport, the same RGBA buffer. The parity gate and the object-ink guard call
 * {@link renderPageRgba} directly (one rasterisation path, not two), and the export API adds only
 * the encoder on top of it.
 *
 * What this module owns:
 *
 *   - **Pixel dimensions from the MediaBox, not from the viewport's float width.** A page whose
 *     MediaBox is `w × h` points renders to exactly `round(w · dpi/72) × round(h · dpi/72)` pixels.
 *     US Letter (612 × 792 pt) is therefore 612 × 792 at 72 dpi and 2550 × 3300 at 300 dpi — the
 *     exact numbers print shops and the issue's acceptance test name. A `/Rotate 90` page swaps the
 *     axes, because that is the page as it is displayed and printed.
 *   - **Deterministic bytes.** No timestamps, no IDs, no random filenames: the encoder is handed the
 *     same pixel buffer twice and Skia's PNG/JPEG encoders are pure functions of that buffer, so
 *     the same PDF + options produce byte-identical output. The test suite hashes two runs to keep
 *     that true.
 *   - **Rasterising never re-flows.** The input is a PDF produced by {@link exportToPdf}; pdf.js
 *     paints the glyphs the PDF placed. Nothing here measures, breaks or lays out text, which is
 *     why one `LayoutResult` rasterised at three resolutions yields the same text geometry scaled.
 *   - **A missing native canvas fails loudly, by name.** `@napi-rs/canvas` is an optional peer
 *     dependency (it is a prebuilt native binary, so it cannot be a hard dependency of a package
 *     that must also load in a browser). It is imported lazily inside the call — the barrel and the
 *     rest of `@opub/pdf` stay browser-safe, and no native module is loaded until someone actually
 *     rasterises. When the import fails the caller gets {@link NoCanvasError}, never an empty array
 *     and never a silent skip.
 *
 * The options themselves — which dpi values exist, the JPEG quality rule, `round(pt · dpi/72)` and
 * the page list — are in `rasterOptions.ts`, because the browser rasteriser
 * (`rasterBrowser.ts`, `@opub/pdf/raster-browser`) accepts the same request and must agree to the
 * pixel. This module owns only the native backend and the encoder.
 */
import {
  pixelSizeAtScale,
  RasterOptionError,
  resolveRasterOptions,
  resolveRasterPages,
  type RasterFormat,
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

/** An unencoded page raster: RGBA, 4 bytes per pixel, top-left origin. */
export interface PageRgba {
  readonly widthPx: number;
  readonly heightPx: number;
  readonly data: Uint8ClampedArray;
}

/** Base class for "the backend this feature needs is not installed" failures. */
export class RasterBackendError extends Error {
  readonly code: "canvas-unavailable" | "pdfjs-unavailable";

  constructor(code: "canvas-unavailable" | "pdfjs-unavailable", message: string) {
    super(message);
    this.code = code;
    this.name = "RasterBackendError";
  }
}

/**
 * Thrown when `@napi-rs/canvas` cannot be imported (or exports no `createCanvas`).
 *
 * It is a distinct class — and its message names the package — so a test that cannot rasterise
 * fails with the reason instead of looking like a skipped or passing pixel guard.
 */
export class NoCanvasError extends RasterBackendError {
  constructor(message: string) {
    super("canvas-unavailable", message);
    this.name = "NoCanvasError";
  }
}

/** Thrown when the pdf.js build cannot be imported. */
export class NoPdfJsError extends RasterBackendError {
  constructor(message: string) {
    super("pdfjs-unavailable", message);
    this.name = "NoPdfJsError";
  }
}

// ---------------------------------------------------------------------------------------------
// Backend loading (lazy, so `@opub/pdf` still loads in a browser)
// ---------------------------------------------------------------------------------------------

interface CanvasContext2D {
  fillStyle: string;
  fillRect(x: number, y: number, width: number, height: number): void;
  getImageData(x: number, y: number, width: number, height: number): { data: Uint8ClampedArray };
}

interface CanvasLike {
  readonly width: number;
  readonly height: number;
  getContext(type: "2d"): CanvasContext2D;
  encode(format: RasterFormat, quality?: number): Promise<Uint8Array>;
}

type CanvasFactory = (width: number, height: number) => CanvasLike;

interface PdfJsPage {
  /** MediaBox as `[x0, y0, x1, y1]`, in points. */
  readonly view: number[];
  /** Clockwise page rotation from `/Rotate`, in degrees. */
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
}

async function loadCanvasFactory(): Promise<CanvasFactory> {
  let module: unknown;
  try {
    module = await import("@napi-rs/canvas");
  } catch (error) {
    throw new NoCanvasError(
      `@napi-rs/canvas is not importable (${(error as Error).message}); raster export needs a ` +
        `native canvas. Install it (a dev dependency is enough for tests) with ` +
        `\`pnpm add -D @napi-rs/canvas\` in the package that calls rasterisePdf.`,
    );
  }
  const createCanvas = (module as { createCanvas?: unknown }).createCanvas;
  if (typeof createCanvas !== "function") {
    throw new NoCanvasError(
      "@napi-rs/canvas imported but exports no createCanvas(); raster export cannot run.",
    );
  }
  return createCanvas as CanvasFactory;
}

async function loadPdfJs(): Promise<PdfJsModule> {
  try {
    // The legacy build is the one that works under Node without a DOM.
    return (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as PdfJsModule;
  } catch (error) {
    throw new NoPdfJsError(
      `pdfjs-dist is not importable (${(error as Error).message}); raster export needs a pdf.js build.`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Geometry + painting
// ---------------------------------------------------------------------------------------------

/**
 * Pixel size of a page, derived from the MediaBox only.
 *
 * Rotation is applied here rather than trusted from `getViewport`, so the caller can assert the
 * exact arithmetic the issue specifies: `round(MediaBox pt · dpi/72)`. The arithmetic itself is
 * `rasterPixelSize` in `rasterOptions.ts`, which the browser rasteriser calls too.
 */
function pagePixelSize(page: PdfJsPage, scale: number): { widthPx: number; heightPx: number } {
  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = page.view;
  return pixelSizeAtScale(x1 - x0, y1 - y0, scale, page.rotate);
}

/** Paints one pdf.js page onto a fresh, opaque-white canvas at `scale` pixels per point. */
async function paintPage(
  page: PdfJsPage,
  createCanvas: CanvasFactory,
  scale: number,
): Promise<{ canvas: CanvasLike; widthPx: number; heightPx: number }> {
  const { widthPx, heightPx } = pagePixelSize(page, scale);
  const canvas = createCanvas(widthPx, heightPx);
  const context = canvas.getContext("2d");
  // Explicit white: JPEG has no alpha channel, so a transparent proof would otherwise encode as
  // black. pdf.js defaults to a white background too — this just makes that guarantee ours.
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, widthPx, heightPx);
  const viewport = page.getViewport({ scale });
  await page.render({ canvasContext: context, viewport, canvas }).promise;
  return { canvas, widthPx, heightPx };
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

/**
 * Renders one page to an RGBA buffer at `scale` device pixels per point (1 = 72 dpi).
 *
 * This is the shared low-level step: `rasterisePdf` encodes its result, and the pixel guards in
 * `packages/pdf/test/raster.ts` call it directly so there is exactly one rasterisation path in the
 * repo.
 */
export async function renderPageRgba(
  bytes: Uint8Array,
  pageIndex = 0,
  scale = 1,
): Promise<PageRgba> {
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new RasterOptionError(`scale must be a positive number; received ${String(scale)}.`);
  }
  const createCanvas = await loadCanvasFactory();
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pdf.numPages) {
      throw new RasterOptionError(
        `page index ${String(pageIndex)} is outside the document (0..${pdf.numPages - 1}).`,
      );
    }
    const page = await pdf.getPage(pageIndex + 1);
    const { canvas, widthPx, heightPx } = await paintPage(page, createCanvas, scale);
    const { data } = canvas.getContext("2d").getImageData(0, 0, widthPx, heightPx);
    page.cleanup?.();
    return { widthPx, heightPx, data };
  } finally {
    await task.destroy();
  }
}

/**
 * Rasterises pages of a PDF to PNG or JPEG.
 *
 * Pixel dimensions come from each page's MediaBox (`round(pt · dpi/72)`), output is deterministic
 * for identical input and options, and a page is painted by pdf.js exactly as the PDF placed it —
 * nothing is re-laid-out. Pages not named in `options.pages` are not rendered at all.
 *
 * @example
 * const [cover] = await rasterisePdf(pdfBytes, { dpi: 300, format: "png" });
 * // cover.widthPx === 2550, cover.heightPx === 3300 for US Letter
 */
export async function rasterisePdf(
  bytes: Uint8Array,
  options: RasteriseOptions,
): Promise<RasterPage[]> {
  const { format } = options;
  const { quality, scale } = resolveRasterOptions(options);

  // Load the native backend before parsing: a missing canvas must fail with NoCanvasError naming
  // the package, not with a pdf.js parse error on whatever bytes were passed.
  const createCanvas = await loadCanvasFactory();
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const pageIndices = resolveRasterPages(options.pages, pdf.numPages);
    const result: RasterPage[] = [];
    for (const pageIndex of pageIndices) {
      const page = await pdf.getPage(pageIndex + 1);
      const { canvas, widthPx, heightPx } = await paintPage(page, createCanvas, scale);
      const encoded = await canvas.encode(format, quality);
      result.push({ pageIndex, bytes: new Uint8Array(encoded), widthPx, heightPx });
      page.cleanup?.();
    }
    return result;
  } finally {
    await task.destroy();
  }
}
