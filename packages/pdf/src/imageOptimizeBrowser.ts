/**
 * `@opub/pdf/image-optimize-browser` — the editor's backend for export-time image downsampling.
 *
 * `imageOptimizeNode.ts` needs `@napi-rs/canvas`, a native binary a web page cannot import, so the
 * editor gets the same behaviour from the platform: `createImageBitmap` decodes the asset,
 * `OffscreenCanvas` (or a detached `<canvas>`) scales it, and its blob encoder writes the JPEG. The
 * decision, the target pixel size and the quality all come from `imageOptimize.ts` — this module
 * only paints the rectangle it is handed, exactly as the Node backend does.
 *
 * The canvas is filled opaque white first: JPEG has no alpha channel, so an image whose
 * transparency the header check did not catch would otherwise composite against transparent black
 * and ship as a dark rectangle.
 */
import type { ImageDownsampleTask, ImageDownsampler } from "./imageOptimize.js";

/** Thrown when the browser has neither `OffscreenCanvas` nor a DOM canvas to paint on. */
export class NoBrowserCanvasError extends Error {
  readonly code = "canvas-unavailable" as const;

  constructor(message: string) {
    super(message);
    this.name = "NoBrowserCanvasError";
  }
}

/** The slice of a 2D context this module needs; both canvas flavours satisfy it. */
interface DownsampleContext {
  fillStyle: string;
  fillRect(x: number, y: number, width: number, height: number): void;
  drawImage(
    image: CanvasImageSource,
    dx: number,
    dy: number,
    dWidth: number,
    dHeight: number,
  ): void;
}

/** The slice of a canvas this module needs; both `OffscreenCanvas` and `<canvas>` satisfy it. */
interface DownsampleCanvas {
  readonly width: number;
  readonly height: number;
  getContext(contextId: "2d"): DownsampleContext | null;
}

function createCanvas(width: number, height: number): DownsampleCanvas {
  if (typeof OffscreenCanvas === "function") {
    return new OffscreenCanvas(width, height) as unknown as DownsampleCanvas;
  }
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas as unknown as DownsampleCanvas;
  }
  throw new NoBrowserCanvasError(
    "No OffscreenCanvas and no document: image optimisation needs a canvas to scale the image on.",
  );
}

async function encodeJpeg(canvas: DownsampleCanvas, quality: number): Promise<Uint8Array> {
  // The canvas quality is a 0-1 fraction; the option is 1-100 and is normalised here only.
  const fraction = quality / 100;
  if (typeof OffscreenCanvas === "function" && canvas instanceof OffscreenCanvas) {
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: fraction });
    return new Uint8Array(await blob.arrayBuffer());
  }
  const element = canvas as unknown as HTMLCanvasElement;
  const blob = await new Promise<Blob | null>((resolve) => {
    element.toBlob(resolve, "image/jpeg", fraction);
  });
  if (blob === null) {
    throw new NoBrowserCanvasError("The canvas could not encode the optimised image as JPEG.");
  }
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Builds the browser downsampler: decode, scale to the task's target size, encode JPEG.
 *
 * Deterministic for the same inputs within one browser build, which is what the editor promises:
 * the same document exported twice produces the same file.
 */
export function createBrowserImageDownsampler(): ImageDownsampler {
  return async (task: ImageDownsampleTask): Promise<Uint8Array> => {
    if (typeof createImageBitmap !== "function") {
      throw new NoBrowserCanvasError(
        "createImageBitmap is not available: image optimisation needs a browser decoder.",
      );
    }
    const source = new Blob([task.bytes as unknown as BlobPart], { type: task.mimeType });
    const bitmap = await createImageBitmap(source);
    try {
      const canvas = createCanvas(task.targetWidthPx, task.targetHeightPx);
      const context = canvas.getContext("2d");
      if (context === null) {
        throw new NoBrowserCanvasError(
          "The canvas returned no 2d context for the optimised image.",
        );
      }
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, task.targetWidthPx, task.targetHeightPx);
      context.drawImage(bitmap, 0, 0, task.targetWidthPx, task.targetHeightPx);
      return await encodeJpeg(canvas, task.quality);
    } finally {
      bitmap.close();
    }
  };
}
