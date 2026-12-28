/**
 * Page-object painters: shapes, images, tables and the group recursion that composes them.
 *
 * The exporter walks each page's object array once, in array order, and paints whatever it finds
 * there. That walk is the **z-order rule**: `doc.pages[].objects` is bottom-to-top, so the first
 * object is painted first and a later object covers an earlier one. Text is not special-cased into
 * a second pass — a text frame is painted at its own array position, interleaved with the shapes,
 * images and tables around it.
 *
 * Master pages are the same rule one level out: a page that names a `masterPageId` is painted as
 * `[master.objects..., page.objects...]`, so the master's background shape sits under the page's
 * content and its text frames interleave with the page's frames exactly as their array positions
 * say. `render.ts` builds that concatenation; this module only paints what it is handed.
 *
 * Coordinates: the document model is top-left, +y down. This module converts every y through
 * {@link toPdfY} and never subtracts from a page height itself. Rotation about an object's centre
 * is converted here too — a positive `rotationDeg` is clockwise on the page (the SVG/CSS
 * convention), while PDF rotates counter-clockwise, so the sign is negated in one helper.
 *
 * Determinism: iteration is array order, image assets are embedded in sorted asset-id order, and
 * no call reads a clock or a random source. Same document + same bytes in → same PDF bytes out.
 */
import {
  appendBezierCurve,
  clip,
  closePath,
  degrees,
  endPath,
  lineTo,
  moveTo,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  rgb,
  rotateRadians,
  scale,
  setDashPattern,
  translate,
  type PDFDocument,
  type PDFEmbeddedPage,
  type PDFFont,
  type PDFImage,
  type PDFPage,
} from "pdf-lib";

import {
  clampCornerRadiusPt,
  flipGradientAxis,
  flipScale,
  flipShadowOffset,
  hasGradientFill,
  imageClipGeometry,
  imageFitPlacement,
  imageFrameClip,
  linearGradientAxis,
  pdfPageIndexOf,
  placeObjectPoint,
  rotateGradientAxis,
  type FlipFlags,
  type Document,
  type GradientBox,
  type GradientFill,
  type GroupObject,
  type ImageClipGeometry,
  type ImageFrameObject,
  type PageObject,
  type Shadow,
  type ShapeObject,
  type TableObject,
  type TextFrameObject,
} from "@opub/core";
import type { TableCellLayout, TableLayout } from "@opub/layout";

import { toPdfY } from "./coords.js";
import {
  assertImageOptimization,
  collectImageFrames,
  optimizeImageAsset,
  type ImageDownsampler,
  type ImageOptimization,
} from "./imageOptimize.js";
import { resetTracking, runTracking } from "./tracking.js";
import {
  artifactMarkedContent,
  cellMarkedContent,
  endMarkedContent,
  figureMarkedContent,
  type PdfTableStructure,
  type TaggedTableCell,
} from "./tags.js";
import { paintSvg, sanitizeSvg, SvgError, svgIntrinsicSize, type SvgScene } from "./svg.js";

/** A raster image as carried by a `.opub` asset or read from disk by the caller. */
export type PdfImageBytes = Uint8Array | ArrayBuffer;

/** Loads the bytes of one `ImageFrameObject.assetId`. */
export type PdfImageLoader = (assetId: string) => PdfImageBytes | Promise<PdfImageBytes>;

/** Preloaded raster bytes keyed by asset id. */
export type PdfImageSource =
  Readonly<Record<string, PdfImageBytes>> | ReadonlyMap<string, PdfImageBytes>;

/**
 * An export warning. `svg-unsupported` means a safe construct was skipped; `svg-rejected` means the
 * whole asset was refused as unsafe (or unparseable). Neither stops the export.
 */
export interface PdfWarning {
  readonly code: "svg-unsupported" | "svg-rejected";
  readonly assetId: string;
  readonly message: string;
}

/** Receives one call per warning, in deterministic (sorted asset id, document order) sequence. */
export type PdfWarningHandler = (warning: PdfWarning) => void;

/** What {@link embedImages} needs from the export options. */
export interface PdfImageOptions {
  readonly images?: PdfImageSource;
  readonly loadImage?: PdfImageLoader;
  readonly onWarning?: PdfWarningHandler;
  /**
   * Optional export-time downsampling (M9.2). When set, an opaque raster whose placed size asks for
   * fewer pixels than the file has is re-encoded as JPEG at `jpegQuality`; SVG and transparent PNG
   * assets, and rasters already within `maxDpi`, embed exactly as they otherwise would.
   */
  readonly imageOptimization?: ImageOptimization;
  /** The raster backend that performs the re-encode. Required for `imageOptimization` to act. */
  readonly downsampleImage?: ImageDownsampler;
}

/**
 * One embedded image asset: a raster, a vectorised SVG, a placed PDF page as a vector, or an SVG
 * that was refused.
 *
 * A placed PDF keeps a per-page map keyed `${assetId}#${pageIndex}`: one `application/pdf` asset can
 * be placed many times, each frame showing a different page, and each distinct (asset, page) pair is
 * embedded once per export (`pdfDoc.embedPdf(bytes, [index])`). The bytes are parsed once and the
 * pages are embedded in one call, so a document that places ten pages of one PDF does not parse and
 * inflate that file ten times.
 */
export type EmbeddedImage =
  | { readonly kind: "raster"; readonly image: PDFImage }
  | { readonly kind: "svg"; readonly scene: SvgScene }
  | {
      readonly kind: "pdf";
      /**
       * Embedded pages keyed by {@link embeddedPdfPageKey} — the (asset, page) cache key, so two
       * frames showing the same page of one asset share a single embedded Form XObject.
       */
      readonly pages: ReadonlyMap<string, PDFEmbeddedPage>;
    }
  | { readonly kind: "refused" };

/** The cache key for one placed PDF page: the asset plus the page it shows. */
export function embeddedPdfPageKey(assetId: string, pageIndex: number): string {
  return `${assetId}#${pageIndex}`;
}

/** Everything the object walk needs to paint one page. */
export interface ObjectPaintDeps {
  readonly page: PDFPage;
  readonly pageHeightPt: number;
  /** Embedded images, keyed by asset id; complete before painting starts. */
  readonly images: ReadonlyMap<string, EmbeddedImage>;
  /** Face used for table cell text; `undefined` fails only when a table actually has text. */
  /** Embedded faces keyed by face file: a cell run paints with the face it resolved to. */
  readonly tableFaces: ReadonlyMap<string, PDFFont>;
  /** Placed cell text for this page, keyed by table id (`LayoutResult.tables`). */
  readonly tableLayouts: ReadonlyMap<string, TableLayout>;
  /**
   * Paints one text frame at its position in the object array. `offsetX`/`offsetY` are the
   * accumulated group origin (0 for a page-level frame); a grouped frame's lines are already in
   * page space from layout, so the callback uses them for the frame box and rotation centre only.
   */
  readonly drawTextFrame: (
    object: TextFrameObject,
    alpha: number,
    offsetX: number,
    offsetY: number,
  ) => void;
  /**
   * Registers a `/Figure` structure element for an image with alt text and returns its page-local
   * MCID. Absent when tagging is off, which keeps the historical `/Alt`-only marked content.
   */
  readonly tagFigure?: (altText: string) => number;
  /**
   * Registers a `/Table` structure element for one table and returns its per-cell handle. Absent
   * when tagging is off, which keeps the historical cell content stream byte-for-byte.
   */
  readonly tagTable?: (
    rows: readonly (readonly TaggedTableCell[])[],
    headerRows: number,
  ) => PdfTableStructure;
}

/** A `line`/`arrow` shape with `strokeWidthPt: 0` is drawn as a hairline rather than vanishing. */
const HAIRLINE_PT = 1;
/** Arrow-head leg length in points. */
const ARROW_HEAD_PT = 8;
/** Arrow-head half-angle. */
const ARROW_HEAD_ANGLE = Math.PI / 6;
/** Bezier control-point ratio that approximates a quarter circle. */
const CORNER_KAPPA = 0.5522847498307936;

/**
 * A rounded-rectangle outline as an SVG path string for `drawSvgPath`.
 *
 * `left`/`bottom` are PDF-space coordinates (y up) of the unrotated box. `drawSvgPath` flips the
 * y axis, so every point is emitted as `(x, -y)`, exactly as {@link drawPolygon} does. A non-zero
 * rotation is baked into the points about `(centreX, centreY)` rather than passed as the operator's
 * `rotate`, because `drawSvgPath` rotates about its translation origin and our path is absolute.
 *
 * The path starts on the bottom edge, half a radius in from the left corner, and walks
 * counter-clockwise: the same start point the clamp test pins.
 */
function roundedRectPath(
  left: number,
  bottom: number,
  width: number,
  height: number,
  radius: number,
  rotationDeg: number,
  centreX: number,
  centreY: number,
): string {
  const r = clampCornerRadiusPt(radius, width, height);
  const k = r * CORNER_KAPPA;
  const x0 = left;
  const x1 = left + width;
  const y0 = bottom;
  const y1 = bottom + height;
  const point = (x: number, y: number): string => {
    let px = x;
    let py = y;
    if (rotationDeg !== 0) {
      const rad = (-rotationDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const dx = x - centreX;
      const dy = y - centreY;
      px = centreX + dx * cos - dy * sin;
      py = centreY + dx * sin + dy * cos;
    }
    return `${px} ${-py}`;
  };
  return [
    `M ${point(x0 + r, y0)}`,
    `L ${point(x1 - r, y0)}`,
    `C ${point(x1 - r + k, y0)} ${point(x1, y0 + k)} ${point(x1, y0 + r)}`,
    `L ${point(x1, y1 - r)}`,
    `C ${point(x1, y1 - r + k)} ${point(x1 - r + k, y1)} ${point(x1 - r, y1)}`,
    `L ${point(x0 + r, y1)}`,
    `C ${point(x0 + r - k, y1)} ${point(x0, y1 - r + k)} ${point(x0, y1 - r)}`,
    `L ${point(x0, y0 + r)}`,
    `C ${point(x0, y0 + r - k)} ${point(x0 + r - k, y0)} ${point(x0 + r, y0)}`,
    "Z",
  ].join(" ");
}

/** Rotates a point about `centre` in PDF space (y up); `rotationDeg` stays the page convention. */
function rotatePdfPoint(
  x: number,
  y: number,
  centreX: number,
  centreY: number,
  rotationDeg: number,
): { readonly x: number; readonly y: number } {
  if (rotationDeg === 0) return { x, y };
  const rad = (-rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = x - centreX;
  const dy = y - centreY;
  return { x: centreX + dx * cos - dy * sin, y: centreY + dx * sin + dy * cos };
}

/** Pushes a rounded-rectangle path in the current (y-up) local frame, clipped and ended. */
function pushRoundedRectClip(
  page: PDFPage,
  left: number,
  bottom: number,
  width: number,
  height: number,
  radius: number,
  rotationDeg = 0,
  centreX = left + width / 2,
  centreY = bottom + height / 2,
): void {
  const r = clampCornerRadiusPt(radius, width, height);
  const k = r * CORNER_KAPPA;
  const x0 = left;
  const x1 = left + width;
  const y0 = bottom;
  const y1 = bottom + height;
  const point = (x: number, y: number): { readonly x: number; readonly y: number } =>
    rotatePdfPoint(x, y, centreX, centreY, rotationDeg);
  const p0 = point(x0 + r, y0);
  const p1 = point(x1 - r, y0);
  const p2 = point(x1 - r + k, y0);
  const p3 = point(x1, y0 + k);
  const p4 = point(x1, y0 + r);
  const p5 = point(x1, y1 - r);
  const p6 = point(x1, y1 - r + k);
  const p7 = point(x1 - r + k, y1);
  const p8 = point(x1 - r, y1);
  const p9 = point(x0 + r, y1);
  const p10 = point(x0 + r - k, y1);
  const p11 = point(x0, y1 - r + k);
  const p12 = point(x0, y1 - r);
  const p13 = point(x0, y0 + r);
  const p14 = point(x0, y0 + r - k);
  const p15 = point(x0 + r - k, y0);
  const p16 = point(x0 + r, y0);
  page.pushOperators(
    moveTo(p0.x, p0.y),
    lineTo(p1.x, p1.y),
    appendBezierCurve(p2.x, p2.y, p3.x, p3.y, p4.x, p4.y),
    lineTo(p5.x, p5.y),
    appendBezierCurve(p6.x, p6.y, p7.x, p7.y, p8.x, p8.y),
    lineTo(p9.x, p9.y),
    appendBezierCurve(p10.x, p10.y, p11.x, p11.y, p12.x, p12.y),
    lineTo(p13.x, p13.y),
    appendBezierCurve(p14.x, p14.y, p15.x, p15.y, p16.x, p16.y),
    closePath(),
    clip(),
    endPath(),
  );
}

/** Pushes an ellipse outline (four Bézier quadrants) in the current frame, clipped and ended. */
function pushEllipseClip(
  page: PDFPage,
  centreX: number,
  centreY: number,
  radiusX: number,
  radiusY: number,
  rotationDeg = 0,
): void {
  const kx = radiusX * CORNER_KAPPA;
  const ky = radiusY * CORNER_KAPPA;
  const point = (x: number, y: number): { readonly x: number; readonly y: number } =>
    rotatePdfPoint(x, y, centreX, centreY, rotationDeg);
  const start = point(centreX + radiusX, centreY);
  const q1a = point(centreX + radiusX, centreY + ky);
  const q1b = point(centreX + kx, centreY + radiusY);
  const q1c = point(centreX, centreY + radiusY);
  const q2a = point(centreX - kx, centreY + radiusY);
  const q2b = point(centreX - radiusX, centreY + ky);
  const q2c = point(centreX - radiusX, centreY);
  const q3a = point(centreX - radiusX, centreY - ky);
  const q3b = point(centreX - kx, centreY - radiusY);
  const q3c = point(centreX, centreY - radiusY);
  const q4a = point(centreX + kx, centreY - radiusY);
  const q4b = point(centreX + radiusX, centreY - ky);
  page.pushOperators(
    moveTo(start.x, start.y),
    appendBezierCurve(q1a.x, q1a.y, q1b.x, q1b.y, q1c.x, q1c.y),
    appendBezierCurve(q2a.x, q2a.y, q2b.x, q2b.y, q2c.x, q2c.y),
    appendBezierCurve(q3a.x, q3a.y, q3b.x, q3b.y, q3c.x, q3c.y),
    appendBezierCurve(q4a.x, q4a.y, q4b.x, q4b.y, start.x, start.y),
    closePath(),
    clip(),
    endPath(),
  );
}

/**
 * Applies one core clip outline (#211) in the current frame, whose origin sits at the outline's
 * centre. The geometry comes straight from `imageFrameClip`: a rectangle, an already-clamped
 * rounded rectangle, or the frame's inscribed ellipse. No radius is derived here.
 */
function pushClipGeometry(page: PDFPage, geometry: ImageClipGeometry): void {
  switch (geometry.kind) {
    case "ellipse":
      pushEllipseClip(page, 0, 0, geometry.widthPt / 2, geometry.heightPt / 2);
      return;
    case "roundedRect":
      pushRoundedRectClip(
        page,
        -geometry.widthPt / 2,
        -geometry.heightPt / 2,
        geometry.widthPt,
        geometry.heightPt,
        geometry.radiusPt,
      );
      return;
    case "rect":
      page.pushOperators(
        rectangle(
          -geometry.widthPt / 2,
          -geometry.heightPt / 2,
          geometry.widthPt,
          geometry.heightPt,
        ),
        clip(),
        endPath(),
      );
      return;
  }
}

/** Pushes a closed polygon outline (already in PDF coordinates) and clips to it. */
function pushPolygonClip(
  page: PDFPage,
  points: readonly { readonly x: number; readonly y: number }[],
): void {
  const first = points[0];
  if (first === undefined || points.length < 3) return;
  page.pushOperators(
    moveTo(first.x, first.y),
    ...points.slice(1).map((point) => lineTo(point.x, point.y)),
    closePath(),
    clip(),
    endPath(),
  );
}

/** Number of adjacent bands a gradient fill is painted as (pdf-lib has no gradient primitive). */
const GRADIENT_BANDS = 64;

/** What {@link paintGradientFill} needs to paint one linear gradient. */
export interface GradientFillPaint {
  readonly page: PDFPage;
  readonly pageHeightPt: number;
  /** The object's box in page points, top-left origin, +y down — the `ShapeObject` space. */
  readonly box: GradientBox;
  readonly gradient: GradientFill;
  /** Inherited opacity, multiplied into the stops' own alpha exactly like a solid fill. */
  readonly alpha: number;
  /** Page-convention rotation about the box centre; the axis rotates with the shape. */
  readonly rotationDeg?: number;
  /**
   * The object's flip (#483). A gradient must mirror with the shape it fills, so the axis is
   * mirrored about the box centre before it is rotated — the same order `placeObjectPoint` uses.
   */
  readonly flip?: FlipFlags;
  /**
   * Pushes the object's own clip path in the current frame. Omitted → the box rectangle is the
   * clip, which is what a rectangular text frame needs.
   */
  readonly clip?: (page: PDFPage) => void;
}

/**
 * Paints a linear gradient fill for one box by tiling its axis with {@link GRADIENT_BANDS}
 * adjacent quadrilaterals, each in the colour interpolated between the stops.
 *
 * pdf-lib has no gradient primitive (no axial-shading operator exposed through its drawing API),
 * so the gradient is *painted*: the axis comes from `linearGradientAxis` in `@opub/core` — the same
 * helper the SVG canvas uses, never a second derivation — and is rotated about the box centre with
 * `rotateGradientAxis` when the object is rotated. Every band is clipped to the object's own path
 * (passed in as `clip`, so there is one clip implementation per shape kind, not a second one here)
 * and filled through `drawSvgPath`, which applies opacity the same way `drawRectangle` does.
 */
export function paintGradientFill(paint: GradientFillPaint): void {
  const { page, pageHeightPt, box, gradient, alpha } = paint;
  if (!(box.width > 0) || !(box.height > 0)) return;

  const unrotated = linearGradientAxis(box, gradient.angleDeg);
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const mirrored = flipGradientAxis(unrotated, box, paint.flip?.flipX, paint.flip?.flipY);
  const axis = rotateGradientAxis(mirrored, centre, paint.rotationDeg ?? 0);

  const start = parseColor(gradient.startColor);
  const end = parseColor(gradient.endColor);
  const mix = (t: number): ReturnType<typeof rgb> =>
    rgb(
      start.color.red + (end.color.red - start.color.red) * t,
      start.color.green + (end.color.green - start.color.green) * t,
      start.color.blue + (end.color.blue - start.color.blue) * t,
    );

  // Page space → PDF space (y up); the single flip, once per endpoint.
  const x1 = axis.x1;
  const y1 = toPdfY(pageHeightPt, axis.y1);
  const x2 = axis.x2;
  const y2 = toPdfY(pageHeightPt, axis.y2);
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  if (!(length > 0)) return;
  const ux = dx / length;
  const uy = dy / length;
  // Perpendicular: the box's half diagonal on each side. Any spill past the outline is clipped, so
  // the bands need not be shortened per angle (which would leave the far corners flat).
  const halfExtent = Math.hypot(box.width, box.height) / 2;
  const vx = -uy * halfExtent;
  const vy = ux * halfExtent;

  const clip =
    paint.clip ??
    ((target: PDFPage): void => {
      pushRoundedRectClip(
        target,
        box.x,
        toPdfY(pageHeightPt, box.y + box.height),
        box.width,
        box.height,
        0,
      );
    });

  page.pushOperators(pushGraphicsState());
  clip(page);
  for (let index = 0; index < GRADIENT_BANDS; index += 1) {
    const t0 = index / GRADIENT_BANDS;
    const t1 = (index + 1) / GRADIENT_BANDS;
    const ax = x1 + dx * t0;
    const ay = y1 + dy * t0;
    const bx = x1 + dx * t1;
    const by = y1 + dy * t1;
    // drawSvgPath flips its local y axis, so PDF y is emitted negated (as drawPolygon does).
    // Uppercase `L`: SVG's lowercase `l` is relative to the previous point, which shears the quad.
    const path = [
      `${ax - vx} ${-(ay - vy)}`,
      `${bx - vx} ${-(by - vy)}`,
      `${bx + vx} ${-(by + vy)}`,
      `${ax + vx} ${-(ay + vy)}`,
    ].join(" L ");
    // The first band carries `startColor` and the last `endColor` verbatim (so both stops appear in
    // the content stream); every band between them samples the interpolated midpoint.
    const t = index / (GRADIENT_BANDS - 1);
    page.drawSvgPath(`M ${path} Z`, {
      x: 0,
      y: 0,
      color: mix(t),
      opacity: (start.opacity + (end.opacity - start.opacity) * t) * alpha,
    });
  }
  page.pushOperators(popGraphicsState());
}

/**
 * Paints `objects` bottom-to-top, recursing into groups with their children's relative offsets.
 *
 * `alpha` is the opacity inherited from enclosing groups; `offsetX`/`offsetY` translate a group's
 * children (their coordinates are relative to the group's top-left corner).
 */
export function paintObjects(
  objects: readonly PageObject[],
  deps: ObjectPaintDeps,
  alpha = 1,
  offsetX = 0,
  offsetY = 0,
): void {
  for (const object of objects) {
    if (!object.visible) continue;
    const effectiveAlpha = alpha * object.opacity;
    switch (object.type) {
      case "text":
        deps.drawTextFrame(object, effectiveAlpha, offsetX, offsetY);
        break;
      case "shape":
        drawShape(deps, object, effectiveAlpha, offsetX, offsetY);
        break;
      case "image":
        drawImage(deps, object, effectiveAlpha, offsetX, offsetY);
        break;
      case "table":
        drawTable(deps, object, effectiveAlpha, offsetX, offsetY);
        break;
      case "group":
        paintGroup(deps, object, effectiveAlpha, offsetX, offsetY);
        break;
    }
  }
}

/**
 * Groups are painted by recursing with the group's translation added to every child.
 *
 * A group's own `rotationDeg` is not composed onto its children yet; child coordinates are
 * translated only. Text frames inside a group are laid out by the engine (#356) at the same
 * accumulated origin, so their lines are already in page space and only the frame box needs the
 * offset.
 */
function paintGroup(
  deps: ObjectPaintDeps,
  group: GroupObject,
  alpha: number,
  offsetX: number,
  offsetY: number,
): void {
  paintObjects(group.children, deps, alpha, offsetX + group.x, offsetY + group.y);
}

function drawShape(
  deps: ObjectPaintDeps,
  shape: ShapeObject,
  alpha: number,
  offsetX: number,
  offsetY: number,
): void {
  const x = shape.x + offsetX;
  const y = shape.y + offsetY;
  const fill =
    shape.fillColor === null || shape.fillColor === undefined
      ? undefined
      : parseColor(shape.fillColor);
  const stroke =
    shape.strokeColor === null || shape.strokeColor === undefined
      ? undefined
      : parseColor(shape.strokeColor);
  const strokeWidth = shape.strokeWidthPt > 0 ? shape.strokeWidthPt : HAIRLINE_PT;
  const dash =
    shape.strokeDash === undefined || shape.strokeDash.length === 0
      ? undefined
      : [...shape.strokeDash];

  // Accessible tagging: shapes are decoration, not content, so each painted shape sits in a
  // `/Artifact BMC … EMC` sequence and registers no MCID. When tagging is off, no operator is added.
  const tagging = deps.tagTable !== undefined || deps.tagFigure !== undefined;
  if (tagging) deps.page.pushOperators(artifactMarkedContent());

  switch (shape.shapeKind) {
    case "rect":
      drawRect(deps, shape, x, y, fill, stroke, strokeWidth, dash, alpha);
      break;
    case "ellipse":
      drawEllipse(deps, shape, x, y, fill, stroke, strokeWidth, dash, alpha);
      break;
    case "line":
    case "arrow":
      drawStraightLine(
        deps,
        shape,
        x,
        y,
        stroke,
        strokeWidth,
        alpha,
        shape.shapeKind === "arrow",
        dash,
      );
      break;
    case "polygon":
      drawPolygon(deps, shape, x, y, fill, stroke, strokeWidth, alpha, dash);
      break;
    case "star":
      // Same polygon primitive as the canvas: alternating outer/inner radii about the frame centre.
      drawPolygon(deps, shape, x, y, fill, stroke, strokeWidth, alpha, dash);
      break;
  }

  if (tagging) deps.page.pushOperators(endMarkedContent());
}

type ParsedColor = ReturnType<typeof parseColor>;

/**
 * How many layered silhouettes approximate a Gaussian blur (#223) in the PDF.
 *
 * pdf-lib has no blur primitive, so a soft shadow is painted as overlapping copies of the object's
 * own silhouette: each pass grows by a share of the blur radius and fades to an equal share of the
 * colour's alpha. The object itself is painted afterwards, so only the fringe around it stays
 * visible — which is what a soft shadow is.
 */
const SHADOW_BLUR_PASSES = 5;

/** One object's outline, in page coordinates (top-left origin, +y down), as a shadow sees it. */
type ShadowSilhouette =
  | {
      readonly kind: "rect";
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly radiusPt: number;
      readonly rotationDeg: number;
    }
  | {
      readonly kind: "ellipse";
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly rotationDeg: number;
    }
  | {
      /**
       * A box already in PDF coordinates (bottom-left origin), for the paths that paint inside a
       * translated/rotated CTM — a text frame's box, whose geometry helper has already applied the
       * bleed offset and the y flip. `y` is the box's bottom edge.
       */
      readonly kind: "pdfRect";
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly radiusPt: number;
    }
  | { readonly kind: "polygon"; readonly points: readonly { x: number; y: number }[] }
  | {
      readonly kind: "line";
      readonly start: { x: number; y: number };
      readonly end: { x: number; y: number };
      readonly thicknessPt: number;
    };

/**
 * Paint `shadow` under the object whose outline is `silhouette` (#223), or nothing when the object
 * carries no shadow or its colour is fully transparent.
 *
 * Called only AFTER the caller's own "nothing to paint" guard, so a shape that paints nothing never
 * leaves a shadow behind for a body that is not there. The offset is in page points and follows the
 * document's +y-down convention, so a positive `offsetYPt` moves the shadow down the page.
 */
export function paintSoftShadow(
  deps: Pick<ObjectPaintDeps, "page" | "pageHeightPt">,
  shadow: Shadow | null | undefined,
  alpha: number,
  silhouette: ShadowSilhouette,
  flip?: FlipFlags,
): void {
  if (shadow === null || shadow === undefined) return;
  const paint = parseColor(shadow.color);
  const opacity = paint.opacity * alpha;
  if (!(opacity > 0)) return;
  const blur = Number.isFinite(shadow.blurPt) ? Math.max(0, shadow.blurPt) : 0;
  const passes = blur > 0 ? SHADOW_BLUR_PASSES : 1;
  const passOpacity = opacity / passes;
  for (let pass = 0; pass < passes; pass += 1) {
    const grow = passes === 1 ? 0 : (blur / 2) * ((pass + 1) / passes);
    paintShadowPass(deps, silhouette, shadow, grow, paint.color, passOpacity, flip);
  }
}

/** One grown, faded silhouette of {@link paintSoftShadow}. */
function paintShadowPass(
  deps: Pick<ObjectPaintDeps, "page" | "pageHeightPt">,
  silhouette: ShadowSilhouette,
  shadow: Shadow,
  grow: number,
  color: ParsedColor["color"],
  opacity: number,
  flip: FlipFlags | undefined,
): void {
  // The silhouette is already in its flipped place, so the offset crosses the frame centre with it.
  const offset = flipShadowOffset(shadow.offsetXPt, shadow.offsetYPt, flip);
  const dx = offset.x;
  const dy = offset.y;
  switch (silhouette.kind) {
    case "rect": {
      const width = silhouette.width + grow * 2;
      const height = silhouette.height + grow * 2;
      const place = placement(
        deps.pageHeightPt,
        silhouette.x - grow + dx,
        silhouette.y - grow + dy,
        width,
        height,
        silhouette.rotationDeg,
      );
      if (silhouette.radiusPt > 0) {
        const bottom = toPdfY(deps.pageHeightPt, silhouette.y - grow + dy + height);
        deps.page.drawSvgPath(
          roundedRectPath(
            silhouette.x - grow + dx,
            bottom,
            width,
            height,
            silhouette.radiusPt + grow,
            silhouette.rotationDeg,
            silhouette.x + silhouette.width / 2 + dx,
            toPdfY(deps.pageHeightPt, silhouette.y + silhouette.height / 2 + dy),
          ),
          { x: 0, y: 0, color, opacity },
        );
        return;
      }
      deps.page.drawRectangle({
        x: place.x,
        y: place.y,
        width,
        height,
        ...(silhouette.rotationDeg === 0 ? {} : { rotate: degrees(-silhouette.rotationDeg) }),
        color,
        opacity,
      });
      return;
    }
    case "ellipse": {
      const centreX = silhouette.x + silhouette.width / 2 + dx;
      const centreY = toPdfY(deps.pageHeightPt, silhouette.y + silhouette.height / 2 + dy);
      deps.page.drawEllipse({
        x: centreX,
        y: centreY,
        xScale: silhouette.width / 2 + grow,
        yScale: silhouette.height / 2 + grow,
        ...(silhouette.rotationDeg === 0 ? {} : { rotate: degrees(-silhouette.rotationDeg) }),
        color,
        opacity,
      });
      return;
    }
    case "pdfRect": {
      const width = silhouette.width + grow * 2;
      const height = silhouette.height + grow * 2;
      const x = silhouette.x - grow + dx;
      const y = silhouette.y - grow - dy;
      if (silhouette.radiusPt > 0) {
        deps.page.drawSvgPath(
          roundedRectPath(
            x,
            y,
            width,
            height,
            silhouette.radiusPt + grow,
            0,
            x + width / 2,
            y + height / 2,
          ),
          { x: 0, y: 0, color, opacity },
        );
        return;
      }
      deps.page.drawRectangle({ x, y, width, height, color, opacity });
      return;
    }
    case "polygon": {
      if (silhouette.points.length < 3) return;
      const xs = silhouette.points.map((point) => point.x);
      const ys = silhouette.points.map((point) => point.y);
      const centreX = (Math.min(...xs) + Math.max(...xs)) / 2;
      const centreY = (Math.min(...ys) + Math.max(...ys)) / 2;
      const extent = Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
      // Grown about the centroid, which is what a blur does to a convex outline.
      const scale = 1 + (extent > 1e-6 ? (grow * 2) / extent : 0);
      const path = silhouette.points
        .map((point, index) => {
          const px = centreX + (point.x - centreX) * scale + dx;
          const py = -toPdfY(deps.pageHeightPt, centreY + (point.y - centreY) * scale + dy);
          return `${index === 0 ? "M" : "L"} ${px} ${py}`;
        })
        .join(" ");
      deps.page.drawSvgPath(`${path} Z`, { x: 0, y: 0, color, opacity });
      return;
    }
    case "line": {
      deps.page.drawLine({
        start: {
          x: silhouette.start.x + dx,
          y: toPdfY(deps.pageHeightPt, silhouette.start.y + dy),
        },
        end: { x: silhouette.end.x + dx, y: toPdfY(deps.pageHeightPt, silhouette.end.y + dy) },
        thickness: silhouette.thicknessPt + grow * 2,
        color,
        opacity,
      });
      return;
    }
  }
}

function drawRect(
  deps: ObjectPaintDeps,
  shape: ShapeObject,
  x: number,
  y: number,
  fill: ParsedColor | undefined,
  stroke: ParsedColor | undefined,
  strokeWidth: number,
  dash: number[] | undefined,
  alpha: number,
): void {
  const rotation = shape.rotationDeg;
  const gradient = hasGradientFill(shape.gradientFill) ? shape.gradientFill : undefined;
  const stroked = stroke !== undefined && shape.strokeWidthPt > 0;
  // Three clauses, now four states: solid fill, gradient fill, stroke, or nothing.
  if (fill === undefined && gradient === undefined && !stroked) return;
  // A gradient takes precedence over `fillColor` (schema doc): never paint both.
  const solidFill = gradient === undefined ? fill : undefined;
  // The shadow goes down first (#223), under the body it belongs to. A flipped shape mirrors its
  // shadow's offset with itself, so `shape` is passed as the flip flags.
  paintSoftShadow(
    deps,
    shape.shadow,
    alpha,
    {
      kind: "rect",
      x,
      y,
      width: shape.width,
      height: shape.height,
      radiusPt: shape.cornerRadiusPt ?? 0,
      rotationDeg: rotation,
    },
    shape,
  );

  const radius = shape.cornerRadiusPt ?? 0;
  const bottom = toPdfY(deps.pageHeightPt, y + shape.height);
  const centreX = x + shape.width / 2;
  const centreY = toPdfY(deps.pageHeightPt, y + shape.height / 2);
  if (gradient !== undefined) {
    paintGradientFill({
      page: deps.page,
      pageHeightPt: deps.pageHeightPt,
      box: { x, y, width: shape.width, height: shape.height },
      gradient,
      alpha,
      rotationDeg: rotation,
      flip: shape,
      clip: (page) =>
        pushRoundedRectClip(
          page,
          x,
          bottom,
          shape.width,
          shape.height,
          radius,
          rotation,
          centreX,
          centreY,
        ),
    });
  }
  if (radius > 0) {
    // A rounded rect is one closed Bezier outline rather than the `re` operator, so the corners
    // match the canvas's `rx`/`ry`. Zero stays on `drawRectangle`, byte-identical to before.
    if (solidFill === undefined && !stroked) return;
    const path = roundedRectPath(
      x,
      bottom,
      shape.width,
      shape.height,
      radius,
      rotation,
      centreX,
      centreY,
    );
    deps.page.drawSvgPath(path, {
      x: 0,
      y: 0,
      ...(solidFill === undefined
        ? {}
        : { color: solidFill.color, opacity: solidFill.opacity * alpha }),
      ...(stroke === undefined || !(shape.strokeWidthPt > 0)
        ? {}
        : {
            borderColor: stroke.color,
            borderWidth: strokeWidth,
            borderOpacity: stroke.opacity * alpha,
            ...(dash === undefined ? {} : { borderDashArray: dash }),
          }),
    });
    return;
  }

  if (solidFill === undefined && !stroked) return;
  const place = placement(deps.pageHeightPt, x, y, shape.width, shape.height, rotation);

  deps.page.drawRectangle({
    x: place.x,
    y: place.y,
    width: shape.width,
    height: shape.height,
    ...(rotation === 0 ? {} : { rotate: degrees(-rotation) }),
    ...(solidFill === undefined
      ? {}
      : { color: solidFill.color, opacity: solidFill.opacity * alpha }),
    ...(stroke === undefined || !(shape.strokeWidthPt > 0)
      ? {}
      : {
          borderColor: stroke.color,
          borderWidth: strokeWidth,
          borderOpacity: stroke.opacity * alpha,
          ...(dash === undefined ? {} : { borderDashArray: dash }),
        }),
  });
}

function drawEllipse(
  deps: ObjectPaintDeps,
  shape: ShapeObject,
  x: number,
  y: number,
  fill: ParsedColor | undefined,
  stroke: ParsedColor | undefined,
  strokeWidth: number,
  dash: number[] | undefined,
  alpha: number,
): void {
  const gradient = hasGradientFill(shape.gradientFill) ? shape.gradientFill : undefined;
  const stroked = stroke !== undefined && shape.strokeWidthPt > 0;
  if (fill === undefined && gradient === undefined && !stroked) return;
  const centreX = x + shape.width / 2;
  const centreY = toPdfY(deps.pageHeightPt, y + shape.height / 2);
  const rotation = shape.rotationDeg;
  const solidFill = gradient === undefined ? fill : undefined;
  paintSoftShadow(
    deps,
    shape.shadow,
    alpha,
    {
      kind: "ellipse",
      x,
      y,
      width: shape.width,
      height: shape.height,
      rotationDeg: rotation,
    },
    shape,
  );
  if (gradient !== undefined) {
    paintGradientFill({
      page: deps.page,
      pageHeightPt: deps.pageHeightPt,
      box: { x, y, width: shape.width, height: shape.height },
      gradient,
      alpha,
      rotationDeg: rotation,
      flip: shape,
      clip: (page) =>
        pushEllipseClip(page, centreX, centreY, shape.width / 2, shape.height / 2, rotation),
    });
  }
  if (solidFill === undefined && !stroked) return;

  deps.page.drawEllipse({
    x: centreX,
    y: centreY,
    xScale: shape.width / 2,
    yScale: shape.height / 2,
    ...(rotation === 0 ? {} : { rotate: degrees(-rotation) }),
    ...(solidFill === undefined
      ? {}
      : { color: solidFill.color, opacity: solidFill.opacity * alpha }),
    ...(stroke === undefined || !(shape.strokeWidthPt > 0)
      ? {}
      : {
          borderColor: stroke.color,
          borderWidth: strokeWidth,
          borderOpacity: stroke.opacity * alpha,
          ...(dash === undefined ? {} : { borderDashArray: dash }),
        }),
  });
}

/**
 * `line` runs from the frame's top-left corner to its bottom-right; `arrow` adds a head at the
 * end. A line has no fill, so its colour falls back from `strokeColor` to `fillColor`, and a zero
 * `strokeWidthPt` becomes a 1 pt hairline rather than an invisible stroke.
 */
function drawStraightLine(
  deps: ObjectPaintDeps,
  shape: ShapeObject,
  x: number,
  y: number,
  stroke: ParsedColor | undefined,
  strokeWidth: number,
  alpha: number,
  arrow: boolean,
  dash: number[] | undefined,
): void {
  const colour = stroke ?? (shape.fillColor ? parseColor(shape.fillColor) : undefined);
  if (colour === undefined) return;

  const frame = { x, y, width: shape.width, height: shape.height };
  const start = placeObjectPoint(frame, { x, y }, shape.rotationDeg, shape);
  const end = placeObjectPoint(
    frame,
    { x: x + shape.width, y: y + shape.height },
    shape.rotationDeg,
    shape,
  );
  const startPdf = { x: start.x, y: toPdfY(deps.pageHeightPt, start.y) };
  const endPdf = { x: end.x, y: toPdfY(deps.pageHeightPt, end.y) };
  // A stroked line casts a stroked shadow, so its silhouette is the shaft, not a box.
  paintSoftShadow(
    deps,
    shape.shadow,
    alpha,
    {
      kind: "line",
      start,
      end,
      thicknessPt: strokeWidth,
    },
    shape,
  );

  // pdf-lib's `drawLine` has no dash option; a dash array is a graphics-state operator. The arrow
  // head is drawn inside the same `q`/`Q` pair so it inherits the shaft's pattern.
  if (dash !== undefined && dash.length > 0) {
    deps.page.pushOperators(pushGraphicsState(), setDashPattern(dash, 0));
  }

  deps.page.drawLine({
    start: startPdf,
    end: endPdf,
    thickness: strokeWidth,
    color: colour.color,
    opacity: colour.opacity * alpha,
  });

  if (arrow) {
    const angle = Math.atan2(end.y - start.y, end.x - start.x);
    for (const sign of [-1, 1] as const) {
      const headAngle = angle + Math.PI + sign * ARROW_HEAD_ANGLE;
      const head = {
        x: end.x + Math.cos(headAngle) * ARROW_HEAD_PT,
        y: end.y + Math.sin(headAngle) * ARROW_HEAD_PT,
      };
      deps.page.drawLine({
        start: endPdf,
        end: { x: head.x, y: toPdfY(deps.pageHeightPt, head.y) },
        thickness: strokeWidth,
        color: colour.color,
        opacity: colour.opacity * alpha,
      });
    }
  }

  if (dash !== undefined && dash.length > 0) deps.page.pushOperators(popGraphicsState());
}

/** A regular `polygonSides`-gon inscribed in the frame box, rotated about its centre. */
function drawPolygon(
  deps: ObjectPaintDeps,
  shape: ShapeObject,
  x: number,
  y: number,
  fill: ParsedColor | undefined,
  stroke: ParsedColor | undefined,
  strokeWidth: number,
  alpha: number,
  dash: number[] | undefined,
): void {
  const gradient = hasGradientFill(shape.gradientFill) ? shape.gradientFill : undefined;
  const stroked = stroke !== undefined && shape.strokeWidthPt > 0;
  // Same early return as drawRect/drawEllipse: pdf-lib would otherwise paint a default black stroke
  // for an unfilled polygon/star whose stroke width is zero.
  if (fill === undefined && gradient === undefined && !stroked) return;
  const solidFill = gradient === undefined ? fill : undefined;

  const centreX = x + shape.width / 2;
  const centreY = y + shape.height / 2;
  const frame = { x, y, width: shape.width, height: shape.height };
  // Mirror-then-rotate in one place: the same helper the canvas uses, so a flipped polygon or star
  // lands on identical vertices in the export (#483).
  const vertex = (pointX: number, pointY: number): { x: number; y: number } =>
    placeObjectPoint(frame, { x: pointX, y: pointY }, shape.rotationDeg, shape);
  const points: { x: number; y: number }[] = [];
  if (shape.shapeKind === "star") {
    const spikes = shape.starPoints ?? 5;
    const ratio = shape.starInnerRadiusRatio ?? 0.5;
    for (let index = 0; index < spikes * 2; index += 1) {
      const angle = -Math.PI / 2 + (index * Math.PI) / spikes;
      const scale = index % 2 === 0 ? 1 : ratio;
      points.push(
        vertex(
          centreX + (shape.width / 2) * scale * Math.cos(angle),
          centreY + (shape.height / 2) * scale * Math.sin(angle),
        ),
      );
    }
  } else {
    const sides = shape.polygonSides ?? 3;
    for (let index = 0; index < sides; index += 1) {
      const angle = -Math.PI / 2 + (index * 2 * Math.PI) / sides;
      points.push(
        vertex(
          centreX + (shape.width / 2) * Math.cos(angle),
          centreY + (shape.height / 2) * Math.sin(angle),
        ),
      );
    }
  }
  if (points.length < 3) return;
  paintSoftShadow(deps, shape.shadow, alpha, { kind: "polygon", points }, shape);

  if (gradient !== undefined) {
    paintGradientFill({
      page: deps.page,
      pageHeightPt: deps.pageHeightPt,
      box: { x, y, width: shape.width, height: shape.height },
      gradient,
      alpha,
      rotationDeg: shape.rotationDeg,
      flip: shape,
      clip: (page) =>
        pushPolygonClip(
          page,
          points.map((point) => ({ x: point.x, y: toPdfY(deps.pageHeightPt, point.y) })),
        ),
    });
  }
  if (solidFill === undefined && !stroked) return;

  const path = points
    .map((point, index) => {
      const px = point.x;
      // drawSvgPath flips its local y axis, so a PDF y lands at local -y.
      const py = -toPdfY(deps.pageHeightPt, point.y);
      return `${index === 0 ? "M" : "L"} ${px} ${py}`;
    })
    .join(" ");
  deps.page.drawSvgPath(`${path} Z`, {
    x: 0,
    y: 0,
    ...(solidFill === undefined
      ? {}
      : { color: solidFill.color, opacity: solidFill.opacity * alpha }),
    ...(stroke === undefined || !(shape.strokeWidthPt > 0)
      ? {}
      : {
          borderColor: stroke.color,
          borderWidth: strokeWidth,
          borderOpacity: stroke.opacity * alpha,
          ...(dash === undefined ? {} : { borderDashArray: dash }),
        }),
  });
}

function drawImage(
  deps: ObjectPaintDeps,
  object: ImageFrameObject,
  alpha: number,
  offsetX: number,
  offsetY: number,
): void {
  const entry = deps.images.get(object.assetId);
  if (entry === undefined) {
    throw new Error(
      `exportToPdf has no embedded image for asset "${object.assetId}": pass its bytes in options.images or options.loadImage`,
    );
  }

  const x = object.x + offsetX;
  const y = object.y + offsetY;
  const frame = { x, y, width: object.width, height: object.height };
  const rotation = object.rotationDeg;
  // The frame's own outline is core's mask geometry (#211): it casts the shadow and strokes the
  // border, so a circular frame never shows square corners in either.
  const frameGeometry = imageClipGeometry(
    object.width,
    object.height,
    object.maskShape,
    object.cornerRadiusPt ?? 0,
  );
  // The frame's own outline casts the shadow, whatever the image inside it is clipped to. A flipped
  // frame mirrors its shadow's offset with itself (#483).
  paintSoftShadow(
    deps,
    object.shadow,
    alpha,
    frameGeometry.kind === "ellipse"
      ? { kind: "ellipse", ...frame, rotationDeg: rotation }
      : { kind: "rect", ...frame, radiusPt: frameGeometry.radiusPt, rotationDeg: rotation },
    object,
  );

  // A refused SVG is a reported warning, not an error: everything else on the page still paints.
  if (entry.kind !== "refused") {
    // Alt text (#494) wraps the painted image in `/Figure << /Alt (…) >> BDC … EMC`, so a
    // screen reader announces the frame's alternative text. Absent alt text emits no marked
    // content at all, keeping the historical content stream byte-for-byte. With tagging on, the
    // caller's `tagFigure` registers the `/Figure` structure element and returns the page-local
    // MCID that the same `BDC` carries, so the element and the content stream cannot disagree.
    const altText = object.altText;
    const hasAltText = altText !== undefined && altText.length > 0;
    if (hasAltText) {
      const mcid = deps.tagFigure?.(altText);
      deps.page.pushOperators(figureMarkedContent(altText, mcid));
    }
    const intrinsic =
      entry.kind === "raster"
        ? { width: entry.image.width, height: entry.image.height }
        : entry.kind === "svg"
          ? svgIntrinsicSize(entry.scene)
          : pdfPageIntrinsic(entry, object);
    const placed = imageFitPlacement(intrinsic, frame, {
      fit: object.fit,
      cropOffsetX: object.cropOffsetX,
      cropOffsetY: object.cropOffsetY,
      scale: object.scale,
    });
    // One clip authority (#211): core decides whether the fitted image overflows and what outline
    // the frame's mask is. `null` means paint the image with no clip at all.
    const clipGeometry = imageFrameClip(
      frame,
      placed,
      object.maskShape,
      object.cornerRadiusPt ?? 0,
    );

    if (entry.kind === "raster") {
      drawRaster(deps, entry.image, object, x, y, placed, alpha, rotation, clipGeometry);
    } else if (entry.kind === "svg") {
      drawVectorSvg(deps, entry.scene, object, x, y, placed, alpha, rotation, clipGeometry);
    } else {
      drawVectorPdfPage(
        deps,
        pdfPageFor(entry, object),
        object,
        x,
        y,
        placed,
        alpha,
        rotation,
        clipGeometry,
      );
    }
    if (hasAltText) deps.page.pushOperators(endMarkedContent());
  }

  const stroke =
    object.strokeColor === null || object.strokeColor === undefined
      ? undefined
      : parseColor(object.strokeColor);
  if (stroke !== undefined && object.strokeWidthPt > 0) {
    const centreX = x + object.width / 2;
    const centreY = toPdfY(deps.pageHeightPt, y + object.height / 2);
    if (frameGeometry.kind === "ellipse") {
      // The border is the same inscribed ellipse the canvas draws, stroked rather than clipped.
      deps.page.drawEllipse({
        x: centreX,
        y: centreY,
        xScale: object.width / 2,
        yScale: object.height / 2,
        ...(rotation === 0 ? {} : { rotate: degrees(-rotation) }),
        borderColor: stroke.color,
        borderWidth: object.strokeWidthPt,
        borderOpacity: stroke.opacity * alpha,
      });
      return;
    }
    if (frameGeometry.kind === "roundedRect") {
      // The border is the same rounded outline the canvas draws with `rx`/`ry`, stroked rather
      // than clipped; a square `re` here would show corners outside the rounded image.
      const bottom = toPdfY(deps.pageHeightPt, y + object.height);
      const path = roundedRectPath(
        x,
        bottom,
        object.width,
        object.height,
        frameGeometry.radiusPt,
        rotation,
        centreX,
        centreY,
      );
      deps.page.drawSvgPath(path, {
        x: 0,
        y: 0,
        borderColor: stroke.color,
        borderWidth: object.strokeWidthPt,
        borderOpacity: stroke.opacity * alpha,
      });
      return;
    }
    const place = placement(
      deps.pageHeightPt,
      x,
      y,
      object.width,
      object.height,
      object.rotationDeg,
    );
    deps.page.drawRectangle({
      x: place.x,
      y: place.y,
      width: object.width,
      height: object.height,
      ...(rotation === 0 ? {} : { rotate: degrees(-rotation) }),
      borderColor: stroke.color,
      borderWidth: object.strokeWidthPt,
      borderOpacity: stroke.opacity * alpha,
    });
  }
}

/** Paints one embedded raster, optionally clipped to the frame and rotated about its centre. */
function drawRaster(
  deps: ObjectPaintDeps,
  image: PDFImage,
  object: ImageFrameObject,
  x: number,
  y: number,
  placed: { x: number; y: number; width: number; height: number },
  alpha: number,
  rotation: number,
  clipGeometry: ImageClipGeometry | null,
): void {
  // Everything below happens in the frame's own local frame (origin at the frame centre, rotated
  // with the frame), so the clip outline and the image share one coordinate system. Emitting a
  // page-space origin here while a centre translate is still on the CTM would translate the image a
  // second frame-offset away from its clip — which is exactly the blank cover-fit bug: it painted
  // outside the clip and nothing survived. The offsets below are the fitted box relative to the
  // frame centre in that local frame, i.e. the crop offset, not an absolute page position.
  const centreX = x + object.width / 2;
  const centreY = toPdfY(deps.pageHeightPt, y + object.height / 2);
  const doClip = clipGeometry !== null;
  // A flipped frame mirrors its own content about the frame centre, so the mirror is the innermost
  // transform: mirror first, then rotate — the order `placeObjectPoint` bakes for point geometry.
  const mirror = flipScale(object);
  const mirrored = mirror.sx !== 1 || mirror.sy !== 1;
  const transformed = doClip || rotation !== 0 || mirrored;
  // Inside the local frame the image is placed relative to the frame centre; with no transform
  // there is no CTM, so the same box is expressed in page space instead.
  const drawX = transformed ? placed.x - centreX : placed.x;
  const drawY = transformed
    ? y + object.height / 2 - (placed.y + placed.height)
    : toPdfY(deps.pageHeightPt, placed.y + placed.height);

  if (transformed) {
    deps.page.pushOperators(
      pushGraphicsState(),
      translate(centreX, centreY),
      ...(rotation === 0 ? [] : [rotateRadians((-rotation * Math.PI) / 180)]),
      ...(mirrored ? [scale(mirror.sx, mirror.sy)] : []),
    );
  }
  if (clipGeometry !== null) {
    pushClipGeometry(deps.page, clipGeometry);
  }

  deps.page.drawImage(image, {
    x: drawX,
    y: drawY,
    width: placed.width,
    height: placed.height,
    opacity: alpha,
  });

  if (transformed) deps.page.pushOperators(popGraphicsState());
}

/** The embedded page a frame shows, or a diagnostic naming the asset and the page. */
function pdfPageFor(
  entry: { readonly kind: "pdf"; readonly pages: ReadonlyMap<string, PDFEmbeddedPage> },
  object: ImageFrameObject,
): PDFEmbeddedPage {
  const pageIndex = pdfPageIndexOf(object);
  const page = entry.pages.get(embeddedPdfPageKey(object.assetId, pageIndex));
  if (page === undefined) {
    throw new Error(
      `exportToPdf has no embedded page ${pageIndex} for PDF asset "${object.assetId}" (frame "${object.id}"): pass its bytes in options.images or options.loadImage`,
    );
  }
  return page;
}

/**
 * The intrinsic size of a placed PDF page, in points.
 *
 * Taken from the embedded page, which is the source PDF's own `/MediaBox` — the same number the
 * importer records as the asset's `widthPx`/`heightPx` at 72 dpi (1 in = 72 pt). Reading it here
 * rather than from the declared asset entry means the exporter's fit and the canvas's fit resolve
 * to the same aspect even if a hand-written entry omits the pixel size.
 */
function pdfPageIntrinsic(
  entry: { readonly kind: "pdf"; readonly pages: ReadonlyMap<string, PDFEmbeddedPage> },
  object: ImageFrameObject,
): { width: number; height: number } {
  const page = pdfPageFor(entry, object);
  return { width: page.width, height: page.height };
}

/**
 * Paints one embedded PDF page as vector artwork — the twin of {@link drawRaster}.
 *
 * Same frame-centred local frame, same clip, same flip-then-rotate order, so a placed PDF composes
 * with masks and rotation exactly like a raster does; only the primitive differs (`drawPage` emits
 * a `Do` on a Form XObject instead of an `Do` on an Image XObject). The rect is converted through
 * {@link toPdfY} — the one y-flip in this package — and never by subtracting from the page height
 * here.
 */
function drawVectorPdfPage(
  deps: ObjectPaintDeps,
  imagePage: PDFEmbeddedPage,
  object: ImageFrameObject,
  x: number,
  y: number,
  placed: { x: number; y: number; width: number; height: number },
  alpha: number,
  rotation: number,
  clipGeometry: ImageClipGeometry | null,
): void {
  const centreX = x + object.width / 2;
  const centreY = toPdfY(deps.pageHeightPt, y + object.height / 2);
  const doClip = clipGeometry !== null;
  const mirror = flipScale(object);
  const mirrored = mirror.sx !== 1 || mirror.sy !== 1;
  const transformed = doClip || rotation !== 0 || mirrored;
  const drawX = transformed ? placed.x - centreX : placed.x;
  const drawY = transformed
    ? y + object.height / 2 - (placed.y + placed.height)
    : toPdfY(deps.pageHeightPt, placed.y + placed.height);

  if (transformed) {
    deps.page.pushOperators(
      pushGraphicsState(),
      translate(centreX, centreY),
      ...(rotation === 0 ? [] : [rotateRadians((-rotation * Math.PI) / 180)]),
      ...(mirrored ? [scale(mirror.sx, mirror.sy)] : []),
    );
  }
  if (clipGeometry !== null) {
    pushClipGeometry(deps.page, clipGeometry);
  }

  deps.page.drawPage(imagePage, {
    x: drawX,
    y: drawY,
    width: placed.width,
    height: placed.height,
    opacity: alpha,
  });

  if (transformed) deps.page.pushOperators(popGraphicsState());
}

/**
 * Paints one sanitised SVG as vector geometry.
 *
 * A leading `cm` puts the page into a frame-centred, y-up local frame, so rotation composes with
 * the shape operators exactly as it does for rasters, and the clip is a local rectangle. The
 * scene's own `viewBox` scaling happens inside {@link paintSvg}.
 */
function drawVectorSvg(
  deps: ObjectPaintDeps,
  scene: SvgScene,
  object: ImageFrameObject,
  x: number,
  y: number,
  placed: { x: number; y: number; width: number; height: number },
  alpha: number,
  rotation: number,
  clipGeometry: ImageClipGeometry | null,
): void {
  const centreX = x + object.width / 2;
  const centreY = toPdfY(deps.pageHeightPt, y + object.height / 2);
  const localX = placed.x - centreX;
  const localY = y + object.height / 2 - (placed.y + placed.height);
  // Same innermost mirror as `drawRaster`: the SVG content flips with the frame (#483).
  const mirror = flipScale(object);
  const mirrored = mirror.sx !== 1 || mirror.sy !== 1;

  deps.page.pushOperators(
    pushGraphicsState(),
    translate(centreX, centreY),
    ...(rotation === 0 ? [] : [rotateRadians((-rotation * Math.PI) / 180)]),
    ...(mirrored ? [scale(mirror.sx, mirror.sy)] : []),
  );
  if (clipGeometry !== null) {
    pushClipGeometry(deps.page, clipGeometry);
  }
  paintSvg(scene, {
    page: deps.page,
    x: localX,
    y: localY,
    width: placed.width,
    height: placed.height,
    alpha,
  });
  deps.page.pushOperators(popGraphicsState());
}

/**
 * The object's box in PDF space, honouring `rotationDeg` about its centre.
 *
 * pdf-lib rotates a rectangle/image about the `(x, y)` it is given, so the origin is placed
 * pre-rotated such that the rotated box is centred on the object's centre.
 */
function placement(
  pageHeightPt: number,
  x: number,
  y: number,
  width: number,
  height: number,
  rotationDeg: number,
): { x: number; y: number } {
  if (rotationDeg === 0) return { x, y: toPdfY(pageHeightPt, y + height) };
  const centreX = x + width / 2;
  const centreY = toPdfY(pageHeightPt, y + height / 2);
  const rad = (-rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const halfWidth = width / 2;
  const halfHeight = height / 2;
  return {
    x: centreX - (halfWidth * cos - halfHeight * sin),
    y: centreY - (halfWidth * sin + halfHeight * cos),
  };
}

/**
 * One merged block of a table, in grid tracks: the anchor's position and what it covers.
 *
 * The shape is the schema's `TableCell.span`, clamped to the grid so a malformed span can never
 * make a painter read a track that does not exist. A span clamped to a single cell is not a merge
 * and is never recorded here, matching the layout engine's rule.
 */
interface TableBlock {
  /** 0-based row of the anchor. */
  readonly row: number;
  /** 0-based column of the anchor. */
  readonly column: number;
  /** Grid rows the block covers, at least 1. */
  readonly rows: number;
  /** Grid columns the block covers, at least 1. */
  readonly cols: number;
}

/**
 * The merged blocks of `table`, and the grid positions they cover.
 *
 * A merge is authored once, on the anchor, and the covered cells keep their own text so a split can
 * restore the grid. Painters must therefore treat a covered position as *not there*: it is not a
 * cell box, so nothing may be filled, ruled or lettered in it. The block list is the single answer
 * to "which positions are covered" for both the fills and the grid rules below.
 */
function tableBlocks(table: TableObject): {
  readonly blocks: readonly TableBlock[];
  readonly covered: ReadonlySet<string>;
} {
  const blocks: TableBlock[] = [];
  const covered = new Set<string>();
  for (let row = 0; row < table.rows; row += 1) {
    const rowCells = table.cells[row] ?? [];
    for (let column = 0; column < table.cols; column += 1) {
      const span = rowCells[column]?.span;
      if (span === undefined) continue;
      const rows = Math.max(1, Math.min(span.rows, table.rows - row));
      const cols = Math.max(1, Math.min(span.cols, table.cols - column));
      if (rows === 1 && cols === 1) continue;
      blocks.push({ row, column, rows, cols });
      for (let coveredRow = row; coveredRow < row + rows; coveredRow += 1) {
        for (let coveredColumn = column; coveredColumn < column + cols; coveredColumn += 1) {
          if (coveredRow === row && coveredColumn === column) continue;
          covered.add(`${String(coveredRow)}:${String(coveredColumn)}`);
        }
      }
    }
  }
  return { blocks, covered };
}

/** The box one merged block occupies, in page space (top-left origin), from the grid tracks. */
function blockBox(
  block: TableBlock,
  columnLefts: readonly number[],
  rowTops: readonly number[],
  table: TableObject,
): {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
} {
  const left = columnLefts[block.column] ?? 0;
  const top = rowTops[block.row] ?? 0;
  let width = 0;
  for (let index = block.column; index < block.column + block.cols; index += 1) {
    width += table.colWidthsPt[index] ?? 0;
  }
  let height = 0;
  for (let index = block.row; index < block.row + block.rows; index += 1) {
    height += table.rowHeightsPt[index] ?? 0;
  }
  return { left, top, width, height };
}

function drawTable(
  deps: ObjectPaintDeps,
  table: TableObject,
  alpha: number,
  offsetX: number,
  offsetY: number,
): void {
  const x = table.x + offsetX;
  const y = table.y + offsetY;
  const border = table.borderWidthPt > 0 ? parseColor(table.borderColor) : undefined;
  const headerFill =
    table.headerRowFill === null || table.headerRowFill === undefined
      ? undefined
      : parseColor(table.headerRowFill);
  const alternatingFill =
    table.alternatingRowFill === null || table.alternatingRowFill === undefined
      ? undefined
      : parseColor(table.alternatingRowFill);

  const columnLefts: number[] = [];
  let columnLeft = x;
  for (const width of table.colWidthsPt) {
    columnLefts.push(columnLeft);
    columnLeft += width;
  }
  const rowTops: number[] = [];
  let rowTop = y;
  for (const height of table.rowHeightsPt) {
    rowTops.push(rowTop);
    rowTop += height;
  }

  // Cell text geometry comes from the layout engine, indexed by row:column. The exporter paints
  // these runs; it never measures or re-wraps a cell string, so the canvas and the PDF agree.
  const layout = deps.tableLayouts.get(table.id);
  if (layout === undefined && tableHasText(table)) {
    throw new Error(
      `exportToPdf needs a LayoutResult entry for table "${table.id}" (run layoutDocument on this document)`,
    );
  }
  const textCells = new Map<string, TableCellLayout>();
  for (const cellLayout of layout?.cells ?? []) {
    textCells.set(`${cellLayout.row}:${cellLayout.column}`, cellLayout);
  }

  const { blocks, covered } = tableBlocks(table);
  const blockAt = new Map<string, TableBlock>();
  for (const block of blocks) blockAt.set(`${block.row}:${block.column}`, block);

  // Structure tagging (#494): one `/TR` per grid row and one `/TD` per painted cell box, so a
  // merge anchor carries its span and a covered position owns no cell. `cellIndex` maps a grid
  // position to its index in the row's collapsed `/TD` list.
  const singleCell: TaggedTableCell = { colSpan: 1, rowSpan: 1 };
  const tagRows: TaggedTableCell[][] = [];
  const cellIndex = new Map<string, number>();
  for (let row = 0; row < table.rows; row += 1) {
    const rowCells: TaggedTableCell[] = [];
    for (let column = 0; column < table.cols; column += 1) {
      if (covered.has(`${String(row)}:${String(column)}`)) continue;
      const block = blockAt.get(`${String(row)}:${String(column)}`);
      cellIndex.set(`${String(row)}:${String(column)}`, rowCells.length);
      rowCells.push(
        block === undefined ? singleCell : { colSpan: block.cols, rowSpan: block.rows },
      );
    }
    tagRows.push(rowCells);
  }
  const headerRows = table.headerRows ?? 0;
  const tableTag: PdfTableStructure | undefined = deps.tagTable?.(tagRows, headerRows);

  for (let row = 0; row < table.rows; row += 1) {
    const top = rowTops[row];
    const rowHeight = table.rowHeightsPt[row];
    if (top === undefined || rowHeight === undefined) continue;
    const cells = table.cells[row] ?? [];

    for (let column = 0; column < table.cols; column += 1) {
      const left = columnLefts[column];
      const columnWidth = table.colWidthsPt[column];
      if (left === undefined || columnWidth === undefined) continue;

      // A covered position is part of its anchor's block, so it owns no box: no fill of its own,
      // and no rule may cross it (see `drawTableGrid`). The anchor fills the whole block instead.
      if (covered.has(`${String(row)}:${String(column)}`)) continue;

      const block = blockAt.get(`${String(row)}:${String(column)}`);
      const box =
        block === undefined
          ? { left, top, width: columnWidth, height: rowHeight }
          : blockBox(block, columnLefts, rowTops, table);

      const cell = cells[column];
      const fill = cell?.fillColor
        ? parseColor(cell.fillColor)
        : row === 0 && headerFill !== undefined
          ? headerFill
          : row % 2 === 1 && alternatingFill !== undefined
            ? alternatingFill
            : undefined;
      if (fill !== undefined) {
        deps.page.drawRectangle({
          x: box.left,
          y: toPdfY(deps.pageHeightPt, box.top + box.height),
          width: box.width,
          height: box.height,
          color: fill.color,
          opacity: fill.opacity * alpha,
        });
      }

      // One cell box per `TableLayout.cells` entry, which is one per merged block, not per covered
      // cell: the layout already laid the anchor's folded text out inside this box.
      const cellLayout = textCells.get(`${row}:${column}`);
      if (cellLayout !== undefined) {
        // A cell claims an MCID only when it paints at least one glyph run: an empty `/TD` then
        // carries no marked-content reference the parent tree would have to resolve.
        const paints = cellLayout.runs.some((run) => run.fontSizePt > 0 && run.text.length > 0);
        const index = cellIndex.get(`${String(row)}:${String(column)}`);
        const mcid =
          paints && tableTag !== undefined && index !== undefined
            ? tableTag.beginCell(row, index)
            : undefined;
        if (mcid !== undefined) {
          deps.page.pushOperators(cellMarkedContent(mcid, row < headerRows ? "TH" : "TD"));
        }
        drawCellText(deps, cellLayout, box.left, box.top, box.width, box.height, alpha);
        if (mcid !== undefined) deps.page.pushOperators(endMarkedContent());
      }
    }
  }

  if (border !== undefined) {
    // The grid rules honour the span too: a boundary that runs *inside* a merged block is not a
    // boundary, so it is painted in the segments outside the block and nowhere else.
    drawTableGrid(deps, table, x, y, columnLefts, rowTops, blocks, border, alpha);
  }
}

/** True when any cell of `table` carries non-empty text. */
function tableHasText(table: TableObject): boolean {
  return table.cells.some((row) => row.some((cell) => cell !== undefined && cell.text.length > 0));
}

/**
 * Draws one laid-out cell's runs, clipped to the cell.
 *
 * Every number that positions the text — run x, baseline y, point size — comes from the layout
 * engine's {@link TableCellLayout}; this function only flips y and paints. No string is measured,
 * shaped or wrapped here, so the cell can never re-flow differently from the canvas.
 */
function drawCellText(
  deps: ObjectPaintDeps,
  cellLayout: TableCellLayout,
  left: number,
  top: number,
  width: number,
  height: number,
  alpha: number,
): void {
  const clipBottom = toPdfY(deps.pageHeightPt, top + height);
  const baselineY = toPdfY(deps.pageHeightPt, cellLayout.baselineY);

  deps.page.pushOperators(
    pushGraphicsState(),
    rectangle(left, clipBottom, width, height),
    clip(),
    endPath(),
  );
  for (const run of cellLayout.runs) {
    if (!(run.fontSizePt > 0) || run.text.length === 0) continue;
    // The run names its own face (the layout resolved it), so a styled cell keeps parity with the
    // canvas instead of inheriting one document-wide table font.
    const font = deps.tableFaces.get(run.resolvedFace.file);
    if (font === undefined) {
      throw new Error(
        `exportToPdf needs the face "${run.resolvedFace.file}" for table cell text: it was not embedded`,
      );
    }
    // Tracking is a text-state parameter, so it is set for this run and cleared right after it —
    // the layout already reserved the tracked width, the exporter only paints what it reserved.
    const tracking = runTracking(run.letterSpacingPt);
    if (tracking !== undefined) deps.page.pushOperators(tracking);
    deps.page.drawText(run.text, {
      x: run.x,
      y: baselineY,
      size: run.fontSizePt,
      font,
      color: parseColor(run.color).color,
      opacity: alpha,
    });
    if (tracking !== undefined) deps.page.pushOperators(resetTracking());
  }
  deps.page.pushOperators(popGraphicsState());
}

/**
 * Contiguous runs of `count` grid positions where `skip` is false, as `[from, to)` index pairs.
 *
 * A boundary that is only partly interior to a merged block must still rule the cells outside it,
 * so the rule becomes several segments rather than one line; this is what splits it.
 */
function gridRuns(
  count: number,
  skip: (index: number) => boolean,
): Array<readonly [number, number]> {
  const runs: Array<readonly [number, number]> = [];
  let start = -1;
  for (let index = 0; index <= count; index += 1) {
    const paintable = index < count && !skip(index);
    if (paintable && start < 0) start = index;
    if (!paintable && start >= 0) {
      runs.push([start, index]);
      start = -1;
    }
  }
  return runs;
}

/** Grid lines: a stroked outline plus one rule per interior column and row boundary. */
function drawTableGrid(
  deps: ObjectPaintDeps,
  table: TableObject,
  x: number,
  y: number,
  columnLefts: readonly number[],
  rowTops: readonly number[],
  blocks: readonly TableBlock[],
  border: ParsedColor,
  alpha: number,
): void {
  const totalWidth = table.colWidthsPt.reduce((sum, value) => sum + value, 0);
  const totalHeight = table.rowHeightsPt.reduce((sum, value) => sum + value, 0);
  const thickness = table.borderWidthPt;

  deps.page.drawRectangle({
    x,
    y: toPdfY(deps.pageHeightPt, y + totalHeight),
    width: totalWidth,
    height: totalHeight,
    borderColor: border.color,
    borderWidth: thickness,
    borderOpacity: border.opacity * alpha,
  });

  // A vertical boundary is interior to a block when the block spans the columns on both sides of
  // it, and over the block's rows only: the rule is painted in the runs below and above the block.
  for (let column = 1; column < table.cols; column += 1) {
    const left = columnLefts[column];
    if (left === undefined) continue;
    const runs = gridRuns(table.rows, (row) =>
      blocks.some(
        (block) =>
          column > block.column &&
          column < block.column + block.cols &&
          row >= block.row &&
          row < block.row + block.rows,
      ),
    );
    for (const [from, to] of runs) {
      const top = rowTops[from];
      const bottomTrack = rowTops[to - 1];
      const bottomHeight = table.rowHeightsPt[to - 1];
      if (top === undefined || bottomTrack === undefined || bottomHeight === undefined) continue;
      deps.page.drawLine({
        start: { x: left, y: toPdfY(deps.pageHeightPt, top) },
        end: { x: left, y: toPdfY(deps.pageHeightPt, bottomTrack + bottomHeight) },
        thickness,
        color: border.color,
        opacity: border.opacity * alpha,
      });
    }
  }

  for (let row = 1; row < table.rows; row += 1) {
    const top = rowTops[row];
    if (top === undefined) continue;
    const runs = gridRuns(table.cols, (column) =>
      blocks.some(
        (block) =>
          row > block.row &&
          row < block.row + block.rows &&
          column >= block.column &&
          column < block.column + block.cols,
      ),
    );
    for (const [from, to] of runs) {
      const startX = columnLefts[from];
      const endTrack = columnLefts[to - 1];
      const endWidth = table.colWidthsPt[to - 1];
      if (startX === undefined || endTrack === undefined || endWidth === undefined) continue;
      deps.page.drawLine({
        start: { x: startX, y: toPdfY(deps.pageHeightPt, top) },
        end: { x: endTrack + endWidth, y: toPdfY(deps.pageHeightPt, top) },
        thickness,
        color: border.color,
        opacity: border.opacity * alpha,
      });
    }
  }
}

/**
 * Embeds every image the document's image objects name, in sorted asset-id order.
 *
 * PNG and JPEG go through pdf-lib's raster embedders. An `image/svg+xml` asset is sanitised
 * ({@link sanitizeSvg}) and kept as a paint-ready vector scene: no rasteriser is available in this
 * browser-safe package, so an SVG is drawn as PDF geometry at export time. An SVG that fails
 * sanitisation is reported as an `svg-rejected` warning and painted as nothing — one bad icon never
 * fails a whole export. A MIME type that is none of those three is still an error, because a
 * missing image in print is a print error.
 */
export async function embedImages(
  pdfDoc: PDFDocument,
  doc: Document,
  pageObjects: readonly (readonly PageObject[])[],
  options: PdfImageOptions,
): Promise<Map<string, EmbeddedImage>> {
  const requests = new Map<string, Set<number>>();
  for (const objects of pageObjects) collectImageAssets(objects, requests);

  // Optimisation is opt-in per export: `imageOptimization` alone does nothing without a raster
  // backend, and silently embedding the originals would look like the option was honoured.
  const optimization = options.imageOptimization;
  if (optimization !== undefined && options.downsampleImage === undefined) {
    throw new Error(
      "exportToPdf needs options.downsampleImage when imageOptimization is set: pass " +
        "createNodeImageDownsampler() or createBrowserImageDownsampler().",
    );
  }
  if (optimization !== undefined) assertImageOptimization(optimization);
  // Every placement of every image on the exported pages, so the dpi cap honours the largest use.
  const frames =
    optimization === undefined
      ? null
      : collectImageFrames(pageObjects.flatMap((objects) => [...objects]));

  const embedded = new Map<string, EmbeddedImage>();
  for (const assetId of [...requests.keys()].sort()) {
    let bytes = toUint8Array(await resolveImageBytes(assetId, options));
    let mimeType = doc.assets[assetId]?.mimeType ?? sniffImageMime(bytes);
    // A placed PDF is vector artwork, not a raster: downsampling it would destroy the very page
    // embedded just below, so the optimisation step applies to raster mimes only.
    if (
      optimization !== undefined &&
      options.downsampleImage !== undefined &&
      mimeType !== "application/pdf"
    ) {
      const optimized = await optimizeImageAsset({
        bytes,
        mimeType,
        ...(frames === null ? {} : { frames: frames.get(assetId) ?? [] }),
        optimization,
        downsampler: options.downsampleImage,
      });
      if (optimized !== null) {
        bytes = optimized.bytes;
        mimeType = optimized.mimeType;
      }
    }
    if (mimeType === "image/svg+xml") {
      embedded.set(assetId, embedSvg(assetId, bytes, options.onWarning));
      continue;
    }
    if (mimeType === "application/pdf") {
      // One asset, one place per page: embed exactly the pages some visible frame names, once each.
      // `embedPdf` takes the index list, so a document that places ten pages of one PDF parses that
      // file once instead of ten times. The cache key is the (asset, page) pair, so two frames that
      // show the same page share one embedded Form XObject.
      const indices = [...requests.get(assetId)!].sort((a, b) => a - b);
      const pages = await pdfDoc.embedPdf(bytes, indices);
      const byPage = new Map<string, PDFEmbeddedPage>();
      indices.forEach((index, position) => {
        byPage.set(embeddedPdfPageKey(assetId, index), pages[position]!);
      });
      embedded.set(assetId, { kind: "pdf", pages: byPage });
      continue;
    }
    const image =
      mimeType === "image/png"
        ? await pdfDoc.embedPng(bytes)
        : mimeType === "image/jpeg"
          ? await pdfDoc.embedJpg(bytes)
          : undefined;
    if (image === undefined) {
      throw new Error(
        `exportToPdf cannot embed asset "${assetId}" (${mimeType}): only PNG, JPEG, SVG and PDF images are supported`,
      );
    }
    embedded.set(assetId, { kind: "raster", image });
  }
  return embedded;
}

/** Sanitises one SVG; refuses unsafe or unplaceable documents with a warning, never an exception. */
function embedSvg(
  assetId: string,
  bytes: Uint8Array,
  onWarning: PdfWarningHandler | undefined,
): EmbeddedImage {
  try {
    const { scene, warnings } = sanitizeSvg(bytes);
    if (scene === null) {
      const reason = warnings[warnings.length - 1]?.message ?? "the SVG cannot be placed";
      onWarning?.({ code: "svg-rejected", assetId, message: reason });
      return { kind: "refused" };
    }
    for (const warning of warnings) {
      onWarning?.({ code: warning.code, assetId, message: warning.message });
    }
    return { kind: "svg", scene };
  } catch (error) {
    if (!(error instanceof SvgError)) throw error;
    onWarning?.({ code: "svg-rejected", assetId, message: error.message });
    return { kind: "refused" };
  }
}

function collectImageAssets(objects: readonly PageObject[], out: Map<string, Set<number>>): void {
  for (const object of objects) {
    // Hidden objects are never painted, so their bytes are never needed: embedding them would make
    // a hidden image demand bytes at export time for an edit the reader cannot see.
    if (!object.visible) continue;
    if (object.type === "image") {
      const pages = out.get(object.assetId) ?? new Set<number>();
      // Only a placed PDF cares which page; recording it for every image keeps the walk one pass.
      pages.add(pdfPageIndexOf(object));
      out.set(object.assetId, pages);
    }
    if (object.type === "group") collectImageAssets(object.children, out);
  }
}

async function resolveImageBytes(
  assetId: string,
  options: PdfImageOptions,
): Promise<PdfImageBytes> {
  const preloaded = lookupImage(options.images, assetId);
  if (preloaded !== undefined) return preloaded;
  if (options.loadImage !== undefined) return options.loadImage(assetId);
  throw new Error(
    `exportToPdf needs image bytes for asset "${assetId}": pass options.images (preloaded) or options.loadImage`,
  );
}

function lookupImage(
  source: PdfImageSource | undefined,
  assetId: string,
): PdfImageBytes | undefined {
  if (source === undefined) return undefined;
  const maybeMap = source as ReadonlyMap<string, PdfImageBytes>;
  if (typeof maybeMap.get === "function") return maybeMap.get(assetId);
  return (source as Readonly<Record<string, PdfImageBytes>>)[assetId];
}

/** `image/png`, `image/jpeg` or `image/svg+xml` from the bytes, or `application/octet-stream`. */
function sniffImageMime(bytes: Uint8Array): string {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.every((byte, index) => bytes[index] === byte)) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  // SVG is text: a BOM/whitespace prefix then `<?xml`/`<svg`/`<!DOCTYPE svg`. Only the head is
  // inspected so a large asset is not decoded twice.
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 512));
  const trimmed = head.replace(/^\uFEFF/, "").trimStart();
  if (/^(<\?xml|<!doctype svg|<svg[\s>])/i.test(trimmed)) return "image/svg+xml";
  return "application/octet-stream";
}

/** Parses `#RRGGBB` / `#RRGGBBAA` from the document model. Alpha becomes PDF opacity. */
export function parseColor(value: string): {
  readonly color: ReturnType<typeof rgb>;
  readonly opacity: number;
} {
  const match = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(value);
  if (match === null) {
    throw new Error(`Expected a #RRGGBB or #RRGGBBAA colour (got "${value}")`);
  }
  const hex = match[1] as string;
  const alpha = match[2];
  return {
    color: rgb(
      Number.parseInt(hex.slice(0, 2), 16) / 255,
      Number.parseInt(hex.slice(2, 4), 16) / 255,
      Number.parseInt(hex.slice(4, 6), 16) / 255,
    ),
    opacity: alpha === undefined ? 1 : Number.parseInt(alpha, 16) / 255,
  };
}

function toUint8Array(data: PdfImageBytes): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}
