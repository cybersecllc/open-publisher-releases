/**
 * Rasterising for the pixel-level guards: `parity.test.ts` compares text ink against the
 * `LayoutResult`, and `objects.test.ts` checks that an object actually paints ink where it says it
 * does. Both need the same "render page 1 with pdf.js into an RGBA buffer" step, so it lives here.
 *
 * The step itself is production code (`src/raster.ts`'s {@link renderPageRgba}) — this module only
 * adapts it to the 1-based page number / float scale the guards were written against. Keeping one
 * implementation means the parity gate exercises the same painting path that `rasterisePdf` encodes
 * from, so a green parity run says something about the shipped feature.
 *
 * `@napi-rs/canvas` is a devDependency of this package (prebuilt binary, Linux and Windows). When
 * it cannot be imported the caller gets a {@link NoCanvasError} rather than a silently skipped
 * test: a pixel guard that did not run must not look like a pixel guard that passed.
 */
import { renderPageRgba } from "../src/raster.js";

export { NoCanvasError } from "../src/raster.js";

export interface Raster {
  readonly width: number;
  readonly height: number;
  /** RGBA, 4 bytes per pixel, top-left origin — the same origin the layout result uses. */
  readonly data: Uint8ClampedArray;
}

/** Rasterises one page at `scale` device pixels per point (1 = 72 dpi). */
export async function rasterisePage(bytes: Uint8Array, pageNumber = 1, scale = 1): Promise<Raster> {
  const raster = await renderPageRgba(bytes, pageNumber - 1, scale);
  return { width: raster.widthPx, height: raster.heightPx, data: raster.data };
}

/** Ink coverage of one pixel: 0 for white/transparent, 255 for black. */
export function coverageAt(raster: Raster, x: number, y: number): number {
  if (x < 0 || y < 0 || x >= raster.width || y >= raster.height) return 0;
  const index = (y * raster.width + x) * 4;
  const alpha = raster.data[index + 3] as number;
  if (alpha === 0) return 0;
  const darkest = Math.min(
    raster.data[index] as number,
    raster.data[index + 1] as number,
    raster.data[index + 2] as number,
  );
  return Math.round((255 - darkest) * (alpha / 255));
}
