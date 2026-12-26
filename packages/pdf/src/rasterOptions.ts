/**
 * `rasterOptions` — what a set of {@link RasteriseOptions} *means*, with no canvas and no pdf.js.
 *
 * Both rasterisers (`raster.ts` on the native `@napi-rs/canvas` backend, `rasterBrowser.ts` in the
 * editor's browser) accept the same options and must agree to the pixel: the same dpi validation,
 * the same JPEG quality rule, the same `round(pt · dpi/72)` geometry and the same ascending,
 * deduplicated page list. That shared meaning lives here, once, so "PNG at 300 dpi is 2550 px wide"
 * is one function rather than two that happen to match today.
 */

/**
 * Output resolution in dots per inch.
 *
 * 72 = screen proof, 96 = CSS pixel canvas (the density a platform's social/mail canvas is
 * published at, so `pt · 96/72` reproduces its advertised pixels exactly), 150 = draft print,
 * 300 = press. 96 is not a paper density: points stay canonical (`1 in = 72 pt`) and the
 * px ↔ pt mapping (`1 px = 0.75 pt`) is a UI-boundary conversion, never a document measurement.
 */
export type RasterDpi = 72 | 96 | 150 | 300;

/** Raster image formats the exporter can encode. */
export type RasterFormat = "png" | "jpeg";

/** The DPI values a rasteriser accepts, ascending. */
export const RASTER_DPIS: readonly RasterDpi[] = [72, 96, 150, 300] as const;

/**
 * JPEG quality used when the caller does not choose one: visually clean for photographic pages and
 * roughly a third of the lossless size.
 */
export const DEFAULT_JPEG_QUALITY = 85;

/** Options for a raster export. */
export interface RasteriseOptions {
  /** Output resolution in dots per inch. One of {@link RASTER_DPIS}. */
  readonly dpi: RasterDpi;
  /** `"png"` is lossless (the default for proofs); `"jpeg"` is lossy and much smaller for photos. */
  readonly format: RasterFormat;
  /** JPEG quality, 0-100. Ignored for PNG. Defaults to {@link DEFAULT_JPEG_QUALITY}. */
  readonly quality?: number;
  /**
   * Zero-based page indices to export; defaults to every page. The result is always in ascending
   * page order regardless of the order given here.
   */
  readonly pages?: readonly number[];
}

/** One rasterised page. `bytes` is a complete image file (PNG or JPEG). */
export interface RasterPage {
  /** Zero-based index into the PDF's pages. */
  readonly pageIndex: number;
  /** Encoded image bytes; starts with the PNG signature or the JPEG SOI marker. */
  readonly bytes: Uint8Array;
  /** Width in pixels, exactly `round(MediaBox width in pt · dpi/72)`. */
  readonly widthPx: number;
  /** Height in pixels, exactly `round(MediaBox height in pt · dpi/72)`. */
  readonly heightPx: number;
}

/**
 * Thrown for an unsupported `dpi`/`format`/`quality` or a page index outside the document.
 *
 * Thrown before any backend is loaded, so a caller hears "600 dpi is not offered" rather than a
 * canvas or pdf.js failure caused by a request that was never valid.
 */
export class RasterOptionError extends Error {
  readonly code = "invalid-raster-option" as const;

  constructor(message: string) {
    super(message);
    this.name = "RasterOptionError";
  }
}

/** The options as the encoder consumes them: validated format, quality and the pdf.js scale. */
export interface ResolvedRasterOptions {
  readonly format: RasterFormat;
  /** Rounded JPEG quality; `undefined` for PNG (the encoder must not receive a quality). */
  readonly quality: number | undefined;
  /** pdf.js viewport scale: device pixels per PDF point (`dpi / 72`). */
  readonly scale: number;
}

/**
 * Validates `options` and derives the encoder inputs.
 *
 * Throws {@link RasterOptionError} naming the offending value for an unsupported dpi or format and
 * for a JPEG quality outside `(0, 100]`. PNG never carries a quality, so a stray `quality` on a PNG
 * request is not silently forwarded to the encoder.
 */
export function resolveRasterOptions(options: RasteriseOptions): ResolvedRasterOptions {
  const { dpi, format } = options;
  if (!RASTER_DPIS.includes(dpi)) {
    throw new RasterOptionError(
      `dpi must be one of ${RASTER_DPIS.join(", ")}; received ${String(dpi)}.`,
    );
  }
  if (format !== "png" && format !== "jpeg") {
    throw new RasterOptionError(`format must be "png" or "jpeg"; received ${String(format)}.`);
  }
  return {
    format,
    quality: format === "jpeg" ? normaliseRasterQuality(options.quality) : undefined,
    scale: dpi / 72,
  };
}

/** Rounds and validates a JPEG quality, defaulting to {@link DEFAULT_JPEG_QUALITY}. */
export function normaliseRasterQuality(quality: number | undefined): number {
  if (quality === undefined) return DEFAULT_JPEG_QUALITY;
  if (!Number.isFinite(quality) || quality <= 0 || quality > 100) {
    throw new RasterOptionError(
      `quality must be a number in (0, 100] for JPEG output; received ${String(quality)}.`,
    );
  }
  return Math.round(quality);
}

/**
 * Resolves the requested page list against a document's page count.
 *
 * `undefined` means every page. Named pages are checked against `0..pageCount-1`, deduplicated and
 * sorted ascending, so the caller's result order is the document's order and a repeated index does
 * not encode the page twice.
 */
export function resolveRasterPages(
  pages: readonly number[] | undefined,
  pageCount: number,
): number[] {
  if (pages === undefined) return Array.from({ length: pageCount }, (_unused, index) => index);
  const resolved = new Set<number>();
  for (const page of pages) {
    if (!Number.isInteger(page) || page < 0 || page >= pageCount) {
      throw new RasterOptionError(
        `page index ${String(page)} is outside the document (0..${pageCount - 1}).`,
      );
    }
    resolved.add(page);
  }
  return [...resolved].sort((a, b) => a - b);
}

/** A page's pixel size at `dpi`, and the point size it was derived from. */
export interface RasterPixelSize {
  readonly widthPx: number;
  readonly heightPx: number;
}

/**
 * Pixel size of a `widthPt × heightPt` page at `dpi`: `round(pt · dpi/72)` per axis.
 *
 * US Letter (612 × 792 pt) is therefore 612 × 792 at 72 dpi, 816 × 1056 at 96, 1275 × 1650 at 150
 * and 2550 × 3300 at 300 — the numbers the export issue names. An 810 × 810 pt social-square page
 * is 1080 × 1080 px at 96, its advertised platform size. A `/Rotate 90` or `/Rotate 270` page swaps
 * the axes,
 * because that is the page as it is displayed and printed; `rotateDegrees` is rounded to the nearest
 * quarter turn, so the same page and the same dpi always produce the same pixels.
 */
export function rasterPixelSize(
  widthPt: number,
  heightPt: number,
  dpi: RasterDpi,
  rotateDegrees = 0,
): RasterPixelSize {
  assertPageHasArea(widthPt, heightPt);
  if (!RASTER_DPIS.includes(dpi)) {
    throw new RasterOptionError(
      `dpi must be one of ${RASTER_DPIS.join(", ")}; received ${String(dpi)}.`,
    );
  }
  return pixelSizeAtScale(widthPt, heightPt, dpi / 72, rotateDegrees);
}

/**
 * Pixel size of a `widthPt × heightPt` page at `scale` device pixels per point.
 *
 * The unrounded-dpi form of {@link rasterPixelSize}: `rasterisePdf` goes through the dpi entry
 * point, and `renderPageRgba` (whose callers may pick any scale) goes through this one, so the
 * `round(pt · scale)` rule has a single implementation.
 */
export function pixelSizeAtScale(
  widthPt: number,
  heightPt: number,
  scale: number,
  rotateDegrees = 0,
): RasterPixelSize {
  assertPageHasArea(widthPt, heightPt);
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new RasterOptionError(`scale must be a positive number; received ${String(scale)}.`);
  }
  const quarters = ((Math.round(rotateDegrees / 90) % 4) + 4) % 4;
  const swapped = quarters % 2 === 1;
  return {
    widthPx: Math.round((swapped ? heightPt : widthPt) * scale),
    heightPx: Math.round((swapped ? widthPt : heightPt) * scale),
  };
}

function assertPageHasArea(widthPt: number, heightPt: number): void {
  if (!(widthPt > 0) || !(heightPt > 0)) {
    throw new RasterOptionError(
      `page is ${String(widthPt)} × ${String(heightPt)} pt; there is nothing to rasterise.`,
    );
  }
}
