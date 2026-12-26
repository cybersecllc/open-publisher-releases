/**
 * Export-time image downsampling (M9.2): the decision half, with no canvas and no PDF library.
 *
 * A newsletter full of phone photos is a 30-50 MB PDF even though every photo is placed at a few
 * hundred points wide. The fix is not to touch the document — the `.opub` side-car keeps the
 * original bytes — but to embed a smaller copy at export time: decode, scale to the pixels the
 * placement can actually show, and re-encode as JPEG.
 *
 * What this module owns:
 *
 *   - **The option contract.** {@link ImageOptimization} is `{ maxDpi, jpegQuality }`; anything else
 *     is a {@link ImageOptimizationError}, raised before an image is read.
 *   - **Intrinsic size without a decoder.** {@link readRasterInfo} reads the PNG `IHDR` and the JPEG
 *     `SOFn` headers directly, so the plan costs two small reads and never decodes a 12 MP photo.
 *   - **Whether an asset is eligible.** Only opaque rasters whose placed size asks for fewer pixels
 *     than the file has are re-encoded. SVG is vector (nothing to downsample); a PNG with an alpha
 *     channel or a `tRNS` chunk stays lossless, because JPEG cannot carry its transparency.
 *   - **The target pixel size.** `placedPt / 72 * maxDpi`, capped at the intrinsic size and rounded
 *     once, so the aspect ratio — and therefore every placement — is unchanged.
 *
 * What it deliberately does *not* own: the raster step. Encoding needs a canvas, and this module is
 * reachable from the package barrel, which the editor bundles for the browser. The caller passes an
 * {@link ImageDownsampler}: `imageOptimizeNode.ts` (`@napi-rs/canvas`) in Node,
 * `imageOptimizeBrowser.ts` (`createImageBitmap` + `OffscreenCanvas`) in the editor, or a fake in a
 * test.
 *
 * Determinism: the plan is a pure function of the bytes and the placement, the asset walk is in
 * document order, and nothing here reads a clock or a random source. Surprisingly, that makes the
 * optimised export *more* reproducible than a lossy one would suggest: the same input produces the
 * same target size and the same encoder call, so identical inputs give identical bytes.
 */
import { imageFitPlacement, type ImageFrameObject, type PageObject } from "@opub/core";

/** The resolutions the option offers: press quality, and the compact email size. */
export const IMAGE_MAX_DPIS = [150, 300] as const;

/** One offered cap, in device pixels per inch of *placed* size. */
export type ImageMaxDpi = (typeof IMAGE_MAX_DPIS)[number];

/** JPEG quality bounds. The dialog offers a slider; the exporter enforces the range. */
export const IMAGE_JPEG_QUALITY_MIN = 1;
export const IMAGE_JPEG_QUALITY_MAX = 100;
/** Used by the dialog's compact preset; also the clamp for a missing quality. */
export const DEFAULT_IMAGE_JPEG_QUALITY = 80;

/**
 * How far an export may downsample and how hard it compresses.
 *
 * `maxDpi` is the ceiling for *placed* resolution, not the file's: a 4000 px photo placed 200 pt
 * wide is 1440 dpi at the page and gets reduced to whatever `maxDpi` asks for.
 */
export interface ImageOptimization {
  readonly maxDpi: ImageMaxDpi;
  /** JPEG quality, {@link IMAGE_JPEG_QUALITY_MIN}..{@link IMAGE_JPEG_QUALITY_MAX}. */
  readonly jpegQuality: number;
}

/** Raised for an option the exporter cannot honour; the message names the accepted values. */
export class ImageOptimizationError extends Error {
  override readonly name = "ImageOptimizationError";
}

/** Intrinsic pixel size and whether the raster can carry transparency. */
export interface RasterInfo {
  readonly widthPx: number;
  readonly heightPx: number;
  /** True for a PNG with an alpha channel or a `tRNS` chunk; JPEG is always opaque. */
  readonly hasAlpha: boolean;
}

/** The placed size of one image frame, in points, before any dpi cap. */
export interface PlacedSize {
  readonly widthPt: number;
  readonly heightPt: number;
}

/** One re-encode the caller's raster backend must perform. Sizes are already resolved. */
export interface ImageDownsampleTask {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly targetWidthPx: number;
  readonly targetHeightPx: number;
  readonly quality: number;
}

/** Encodes a downsampled JPEG. The Node and browser backends differ; the contract does not. */
export type ImageDownsampler = (task: ImageDownsampleTask) => Uint8Array | Promise<Uint8Array>;

/**
 * Validates the option, so a typo fails before any asset is read.
 *
 * `maxDpi` is a closed set rather than any positive number: 150 and 300 are the two sizes the
 * dialog offers, and a third value would be an option nothing in the UI can produce or explain.
 */
export function assertImageOptimization(optimization: ImageOptimization): void {
  if (!(IMAGE_MAX_DPIS as readonly number[]).includes(optimization.maxDpi)) {
    throw new ImageOptimizationError(
      `Image optimisation resolution must be one of ${IMAGE_MAX_DPIS.join(", ")} dpi; received ${String(optimization.maxDpi)}.`,
    );
  }
  const quality = optimization.jpegQuality;
  if (
    !Number.isInteger(quality) ||
    quality < IMAGE_JPEG_QUALITY_MIN ||
    quality > IMAGE_JPEG_QUALITY_MAX
  ) {
    throw new ImageOptimizationError(
      `JPEG quality must be a whole number from ${IMAGE_JPEG_QUALITY_MIN} to ${IMAGE_JPEG_QUALITY_MAX}; received ${String(quality)}.`,
    );
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/**
 * Reads `{ widthPx, heightPx, hasAlpha }` from a PNG or JPEG header, or `null` for anything else.
 *
 * Only headers are parsed — no pixel data is decoded — so the cost is independent of the photo's
 * size. A malformed header returns `null` rather than throwing: an unreadable raster simply keeps
 * its original bytes, because a broken optimisation must not fail an export that would otherwise
 * succeed.
 */
export function readRasterInfo(bytes: Uint8Array, mimeType: string): RasterInfo | null {
  if (mimeType === "image/png") return readPngInfo(bytes);
  if (mimeType === "image/jpeg") return readJpegInfo(bytes);
  return null;
}

function readPngInfo(bytes: Uint8Array): RasterInfo | null {
  if (bytes.length < 33) return null;
  if (!PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The first chunk is always IHDR: length(4) "IHDR"(4) width(4) height(4) depth(1) colourType(1).
  const widthPx = view.getUint32(16);
  const heightPx = view.getUint32(20);
  const colourType = view.getUint8(25);
  if (widthPx === 0 || heightPx === 0) return null;
  // 4/6 carry an alpha channel by construction. 0/2/3 only if a tRNS chunk follows.
  const channelAlpha = colourType === 4 || colourType === 6;
  return { widthPx, heightPx, hasAlpha: channelAlpha || hasPngTransparencyChunk(view) };
}

/** Walks the PNG chunk list for `tRNS` without touching pixel data. Bounded by the chunk lengths. */
function hasPngTransparencyChunk(view: DataView): boolean {
  let offset = 8;
  while (offset + 8 <= view.byteLength) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(
      view.getUint8(offset + 4),
      view.getUint8(offset + 5),
      view.getUint8(offset + 6),
      view.getUint8(offset + 7),
    );
    if (type === "tRNS") return true;
    if (type === "IDAT" || type === "IEND") return false;
    offset += 12 + length;
  }
  return false;
}

/** JPEG start-of-frame markers; C4 (Huffman tables) and C8/C12 are not frames. */
function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function readJpegInfo(bytes: Uint8Array): RasterInfo | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1] as number;
    // Padding bytes (0xFF) precede the marker; skip them without consuming the marker itself.
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // Standalone markers carry no length segment.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = view.getUint16(offset + 2);
    if (length < 2) return null;
    if (isStartOfFrame(marker)) {
      if (offset + 9 > bytes.byteLength) return null;
      // SOF: length(2) precision(1) height(2) width(2) components(1).
      const heightPx = view.getUint16(offset + 5);
      const widthPx = view.getUint16(offset + 7);
      if (widthPx === 0 || heightPx === 0) return null;
      return { widthPx, heightPx, hasAlpha: false };
    }
    offset += 2 + length;
  }
  return null;
}

/**
 * Every image frame on the exported pages, keyed by asset id, in document order.
 *
 * One photo can be placed twice at different sizes; the cap has to satisfy the *largest* use, or
 * the bigger placement would be upscaled. Frames inside groups are visited recursively. The frames
 * are kept rather than their boxes because the placed box depends on the asset's intrinsic pixel
 * size, which {@link optimizeImageAsset} reads from the header.
 */
export function collectImageFrames(
  objects: readonly PageObject[],
): Map<string, readonly ImageFrameObject[]> {
  const frames = new Map<string, ImageFrameObject[]>();
  for (const object of objects) walk(object, frames);
  return frames;
}

function walk(object: PageObject, frames: Map<string, ImageFrameObject[]>): void {
  if (object.type === "image") {
    const list = frames.get(object.assetId);
    if (list === undefined) frames.set(object.assetId, [object]);
    else list.push(object);
    return;
  }
  if (object.type === "group") {
    for (const child of object.children) walk(child, frames);
  }
}

/**
 * The largest placed size among `frames`, in points, for an image of `intrinsic` pixels.
 *
 * The fit/crop options are resolved by `@opub/core`'s {@link imageFitPlacement} — the same call the
 * painter makes — so a cover-cropped photo is measured by the pixels it actually shows, and a
 * `contain`ed one by the box it was scaled down into.
 */
export function maxPlacedSize(
  frames: readonly ImageFrameObject[],
  intrinsic: { readonly width: number; readonly height: number },
): PlacedSize | undefined {
  let widest: PlacedSize | undefined;
  for (const frame of frames) {
    const box = imageFitPlacement(intrinsic, frame, {
      fit: frame.fit,
      cropOffsetX: frame.cropOffsetX,
      cropOffsetY: frame.cropOffsetY,
      scale: frame.scale,
    });
    if (widest === undefined || box.width * box.height > widest.widthPt * widest.heightPt) {
      widest = { widthPt: box.width, heightPt: box.height };
    }
  }
  return widest;
}

/**
 * The pixel size an image should be embedded at, or `null` when its current size already fits.
 *
 * The scale is `min(1, cap/current)` on both axes, so the aspect ratio is preserved exactly and a
 * placement that relied on it does not move. Rounding happens once, at the end, and a cap that
 * would not remove at least one pixel returns `null` — re-encoding for a 0.4 px saving only loses
 * quality.
 */
export function planImageDownsample(
  info: RasterInfo,
  placed: PlacedSize | undefined,
  maxDpi: ImageMaxDpi,
): { readonly widthPx: number; readonly heightPx: number } | null {
  if (placed === undefined) return null;
  const placedWidthIn = placed.widthPt / 72;
  const placedHeightIn = placed.heightPt / 72;
  if (!(placedWidthIn > 0) || !(placedHeightIn > 0)) return null;

  const capX = (placedWidthIn * maxDpi) / info.widthPx;
  const capY = (placedHeightIn * maxDpi) / info.heightPx;
  const scale = Math.min(1, capX, capY);
  if (scale >= 1) return null;

  const widthPx = Math.max(1, Math.round(info.widthPx * scale));
  const heightPx = Math.max(1, Math.round(info.heightPx * scale));
  if (widthPx >= info.widthPx && heightPx >= info.heightPx) return null;
  return { widthPx, heightPx };
}

/** What {@link optimizeImageAsset} decided: the bytes to embed and the type they are now. */
export interface OptimizedImage {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

export interface OptimizeImageAssetInput {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  /** Every placement of this asset on the exported pages; empty or absent means "never placed". */
  readonly frames?: readonly ImageFrameObject[];
  readonly optimization: ImageOptimization;
  readonly downsampler: ImageDownsampler;
}

/**
 * Decides and, when eligible, re-encodes one asset.
 *
 * Returns `null` — meaning "embed the original bytes exactly as they are" — for SVG, for a raster
 * already within the cap, for a transparent PNG (JPEG would flatten it), and for a header this
 * module cannot read. The input array is never written to: the downsampler receives a copy, so the
 * `.opub` side-car's bytes stay bit-for-bit identical even if a backend drew into its input.
 */
export async function optimizeImageAsset(
  input: OptimizeImageAssetInput,
): Promise<OptimizedImage | null> {
  assertImageOptimization(input.optimization);
  if (input.mimeType === "image/svg+xml") return null;

  const info = readRasterInfo(input.bytes, input.mimeType);
  if (info === null || info.hasAlpha) return null;

  const placed = maxPlacedSize(input.frames ?? [], { width: info.widthPx, height: info.heightPx });
  const target = planImageDownsample(info, placed, input.optimization.maxDpi);
  if (target === null) return null;

  const encoded = await input.downsampler({
    bytes: input.bytes.slice(),
    mimeType: input.mimeType,
    widthPx: info.widthPx,
    heightPx: info.heightPx,
    targetWidthPx: target.widthPx,
    targetHeightPx: target.heightPx,
    quality: input.optimization.jpegQuality,
  });

  if (encoded.length === 0) {
    throw new ImageOptimizationError("The image downsampler returned no bytes.");
  }
  return { bytes: encoded, mimeType: "image/jpeg" };
}
