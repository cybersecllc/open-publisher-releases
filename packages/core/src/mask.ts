/**
 * Image frame shape masks (issue #211) — one pure description of the clip geometry.
 *
 * A `.opub` image frame may be square, rounded or circular. The canvas SVG painter and the PDF
 * exporter must clip the image to exactly the same outline, so neither derives the radius or the
 * ellipse radii itself: both call {@link imageFrameClip} / {@link imageClipGeometry} and paint the
 * returned geometry. Coordinates are frame-local points, top-left origin, +y down, exactly like
 * `image.ts`.
 */

import type { ImageBox } from "./image.js";
import type { ImageMaskShape } from "./schema.js";

/**
 * A closed clip outline in frame-local points. `widthPt`/`heightPt` are the frame's own size, so a
 * renderer only has to position the outline at the frame origin; `radiusPt` is meaningful for a
 * `roundedRect` and is already clamped to half the shorter side.
 */
export interface ImageClipGeometry {
  readonly kind: "rect" | "roundedRect" | "ellipse";
  readonly widthPt: number;
  readonly heightPt: number;
  readonly radiusPt: number;
}

/**
 * A corner radius may never exceed half the shorter side, or opposite corners would cross.
 * Non-finite and non-positive values collapse to `0`. This is the single implementation: the PDF
 * exporter imports it rather than carrying a second copy.
 */
export function clampCornerRadiusPt(radiusPt: number, widthPt: number, heightPt: number): number {
  if (!Number.isFinite(radiusPt)) return 0;
  const limit = Math.min(widthPt, heightPt) / 2;
  if (!(limit > 0)) return 0;
  return Math.max(0, Math.min(radiusPt, limit));
}

/**
 * The frame's mask outline. `circle` is the ellipse inscribed in the frame, so a non-square frame
 * becomes an ellipse rather than a circle eating part of the box. `none` and `rounded` share the
 * rounded-rectangle case: the difference is only that an explicit `rounded` mask clips even when
 * the radius is `0` (see {@link imageFrameClip}).
 */
export function imageClipGeometry(
  widthPt: number,
  heightPt: number,
  maskShape: ImageMaskShape,
  cornerRadiusPt = 0,
): ImageClipGeometry {
  if (maskShape === "circle") {
    return { kind: "ellipse", widthPt, heightPt, radiusPt: 0 };
  }
  const radiusPt = clampCornerRadiusPt(cornerRadiusPt, widthPt, heightPt);
  if (radiusPt > 0) {
    return { kind: "roundedRect", widthPt, heightPt, radiusPt };
  }
  return { kind: "rect", widthPt, heightPt, radiusPt: 0 };
}

/**
 * The clip a renderer must apply to an image painted at `placed`, or `null` for "no clip".
 *
 * A fitted image that overflows its frame (`cover`, or `contain` after a crop pan) always needs a
 * clip, whatever the mask. A shape mask or a non-zero corner radius needs one even without
 * overflow: otherwise the square image corners would show through the rounded/circular outline.
 * The comparison uses the same `1e-9` tolerance the fit arithmetic already relies on.
 */
export function imageFrameClip(
  frame: Pick<ImageBox, "width" | "height">,
  placed: Pick<ImageBox, "width" | "height">,
  maskShape: ImageMaskShape,
  cornerRadiusPt = 0,
): ImageClipGeometry | null {
  const overflows = placed.width > frame.width + 1e-9 || placed.height > frame.height + 1e-9;
  if (!overflows && maskShape === "none" && !(cornerRadiusPt > 0)) return null;
  return imageClipGeometry(frame.width, frame.height, maskShape, cornerRadiusPt);
}
