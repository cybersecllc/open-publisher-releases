/**
 * `@opub/pdf/image-optimize-node` — the Node backend for export-time image downsampling.
 *
 * `imageOptimize.ts` decides *what* to re-encode; this module owns the pixels, using
 * `@napi-rs/canvas` to decode, scale and JPEG-encode. It lives behind its own subpath export for
 * the same reason `raster.ts` does: the native binary must never be imported from the package
 * barrel, or every browser bundle that touches `@opub/pdf` fails to resolve it. The editor uses
 * `imageOptimizeBrowser.ts` instead; both satisfy the same `ImageDownsampler` contract.
 *
 * The raster is drawn once at the target size with `drawImage`, whose bilinear/area resampling is
 * the encoder's default, then encoded as JPEG at the requested quality. No metadata is written, so
 * two runs over the same bytes produce the same output.
 */
import { createCanvas, loadImage } from "@napi-rs/canvas";

import type { ImageDownsampleTask, ImageDownsampler } from "./imageOptimize.js";

/**
 * Builds the Node downsampler: copy the bytes into a canvas at the target size and encode JPEG.
 *
 * The task's size has already been computed and aspect-preserved by {@link planImageDownsample}, so
 * this function does no arithmetic — it paints exactly the rectangle it is given.
 */
export function createNodeImageDownsampler(): ImageDownsampler {
  return async (task: ImageDownsampleTask): Promise<Uint8Array> => {
    const image = await loadImage(Buffer.from(task.bytes));
    const canvas = createCanvas(task.targetWidthPx, task.targetHeightPx);
    const context = canvas.getContext("2d");
    // A JPEG has no alpha: fill white first, so a raster whose alpha channel readRasterInfo missed
    // is not composited against the canvas' transparent black.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, task.targetWidthPx, task.targetHeightPx);
    context.drawImage(image, 0, 0, task.targetWidthPx, task.targetHeightPx);
    const encoded = await canvas.encode("jpeg", { quality: task.quality });
    return new Uint8Array(encoded);
  };
}
