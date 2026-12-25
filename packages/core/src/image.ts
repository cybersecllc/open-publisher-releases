/**
 * Image frame geometry — fit, crop and scale, shared by every renderer (issue #50).
 *
 * A `.opub` image object stores the frame (`x/y/width/height`), how the intrinsic image is fitted
 * into it (`contain` | `cover` | `stretch`), a normalised crop offset in `-1..1` on each axis, and
 * a zoom factor (`scale >= 1`) that only applies to `cover`. This module owns the arithmetic so the
 * on-canvas SVG renderer, the PDF exporter and the crop interaction all agree to the last point.
 *
 * Coordinates are page points, top-left origin, +y down.
 */

/** How an image is fitted into its frame. Mirrors `ImageFrameObject.fit`. */
export type ImageFit = "contain" | "cover" | "stretch";

/** A rectangle in page points. */
export interface ImageBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Intrinsic pixel size of an image asset. */
export interface ImageIntrinsicSize {
  readonly width: number;
  readonly height: number;
}

/** The image properties that affect its placement inside the frame. */
export interface ImagePlacementOptions {
  readonly fit: ImageFit;
  /** Normalised horizontal crop, `-1..1`; `0` centres the image. */
  readonly cropOffsetX?: number | undefined;
  /** Normalised vertical crop, `-1..1`; `0` centres the image. */
  readonly cropOffsetY?: number | undefined;
  /** Zoom on top of a `cover` fit, `>= 1`. Ignored by `contain` and `stretch`. */
  readonly scale?: number | undefined;
}

/** Smallest allowed `scale`: a cover image can never shrink below its own cover fit. */
export const IMAGE_SCALE_MIN = 1;

/** Clamps a crop offset to the document's `-1..1` range. */
export function clampCropOffset(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-1, Math.min(1, value));
}

/**
 * The effective pixel scale an image is drawn at.
 *
 * `stretch` uses the frame itself; `contain` uses the smaller axis ratio; `cover` uses the larger
 * axis ratio times `scale` (never below 1). A degenerate intrinsic size yields `0`, which callers
 * treat as "draw the frame box".
 */
export function imageFitScale(
  intrinsic: ImageIntrinsicSize,
  frame: Pick<ImageBox, "width" | "height">,
  options: Pick<ImagePlacementOptions, "fit" | "scale">,
): number {
  if (options.fit === "stretch" || !(intrinsic.width > 0) || !(intrinsic.height > 0)) return 0;
  const ratioX = frame.width / intrinsic.width;
  const ratioY = frame.height / intrinsic.height;
  const base = options.fit === "cover" ? Math.max(ratioX, ratioY) : Math.min(ratioX, ratioY);
  if (options.fit !== "cover") return base;
  const zoom = options.scale === undefined ? 1 : Math.max(IMAGE_SCALE_MIN, options.scale);
  return base * zoom;
}

/**
 * Where the intrinsic image is painted for a frame: `contain` letterboxes, `cover` fills and
 * overflows, `stretch` distorts, `cropOffset` slides a `cover` image inside the frame, and `scale`
 * zooms a `cover` fit further. Identical arithmetic to the PDF exporter's `fitImage`.
 */
export function imageFitPlacement(
  intrinsic: ImageIntrinsicSize,
  frame: ImageBox,
  options: ImagePlacementOptions,
): ImageBox {
  if (options.fit === "stretch" || !(intrinsic.width > 0) || !(intrinsic.height > 0)) {
    return { ...frame };
  }
  const scale = imageFitScale(intrinsic, frame, options);
  const width = intrinsic.width * scale;
  const height = intrinsic.height * scale;
  const overflowX = width - frame.width;
  const overflowY = height - frame.height;
  const offsetX =
    overflowX > 0
      ? cropOffsetToPoint(options.cropOffsetX ?? 0, overflowX)
      : // Contain never overflows: the leftover space is centred by construction.
        -overflowX / 2;
  const offsetY =
    overflowY > 0 ? cropOffsetToPoint(options.cropOffsetY ?? 0, overflowY) : -overflowY / 2;
  return { x: frame.x + offsetX, y: frame.y + offsetY, width, height };
}

/** How far a `cover`/zoomed image overflows its frame on each axis, in points (`>= 0`). */
export function imageOverflow(
  intrinsic: ImageIntrinsicSize,
  frame: ImageBox,
  options: ImagePlacementOptions,
): { readonly x: number; readonly y: number } {
  if (options.fit === "stretch" || !(intrinsic.width > 0) || !(intrinsic.height > 0)) {
    return { x: 0, y: 0 };
  }
  const scale = imageFitScale(intrinsic, frame, options);
  return {
    x: Math.max(0, intrinsic.width * scale - frame.width),
    y: Math.max(0, intrinsic.height * scale - frame.height),
  };
}

/**
 * Maps a `-1..1` crop offset to the `-overflow..0` translation used for painting, so the image
 * always covers the frame. `0` is centred; `-1` pins the image's right/bottom edge; `+1` pins its
 * left/top edge.
 */
export function cropOffsetToPoint(cropOffset: number, overflow: number): number {
  if (!(overflow > 0)) return 0;
  const centred = -overflow / 2;
  const allowed = overflow / 2;
  return Math.max(-overflow, Math.min(0, centred + clampCropOffset(cropOffset) * allowed));
}

/**
 * The crop offset after dragging the image `deltaPt` points: the painted placement moves by
 * `deltaPt`, and the normalised offset moves by `2 * deltaPt / overflow` (the offset spans one full
 * overflow from edge to edge). Clamped to `-1..1`.
 */
export function panCropOffset(current: number, deltaPt: number, overflow: number): number {
  if (!(overflow > 0) || !Number.isFinite(deltaPt)) return clampCropOffset(current);
  return clampCropOffset(current + (2 * deltaPt) / overflow);
}

/**
 * The minimal crop offset for a click-drag interaction, from pixel deltas: same arithmetic as
 * {@link panCropOffset}, expressed for the UI without touching a DOM measurement.
 */
export function cropOffsetFromDrag(startOffset: number, deltaPt: number, overflow: number): number {
  return panCropOffset(startOffset, deltaPt, overflow);
}
