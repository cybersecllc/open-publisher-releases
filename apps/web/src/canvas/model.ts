/**
 * `layoutToSvgModel` — the pure, DOM-free half of the SVG page renderer (#24).
 *
 * The canvas must not measure text: every glyph position comes from the `LayoutResult` the
 * engine produced, and this module only *re-arranges* those numbers into a flat, renderable
 * tree. It never breaks a line, never wraps, and never touches `measureText`,
 * `getBoundingClientRect` or a `foreignObject`.
 *
 * One number the contract does not carry is the run's point size (`LayoutRun` is pinned to
 * text/x/widthPt/resolvedFace). It is recovered arithmetically from the measured advance:
 * `widthPt` divided by the face's advance at 1 pt. Callers pass that reciprocal through
 * `options.advanceAtUnitSize`; {@link registryAdvanceAtUnitSize} builds it from the same
 * `FontRegistry` the layout used, so the size the canvas draws at is the size the engine broke
 * against.
 *
 * Coordinates are page points, top-left origin, +y down (LAYOUT_CONTRACT §2). No transform is
 * needed to place a line; the model is already in page space.
 */
import {
  flipGradientAxis,
  flipShadowOffset,
  imageFitPlacement as coreImageFitPlacement,
  imageFrameClip,
  linearGradientAxis,
  pdfPageIndexOf,
  placeObjectPoint,
  rotateGradientAxis,
  type Document,
  type FlipFlags,
  type GradientFill,
  type GroupObject,
  type ImageClipGeometry,
  type ImageFit,
  type ImageFrameObject,
  type ImageMaskShape,
  type Page,
  type PageObject,
  type Shadow,
  type ShapeObject,
  type TableObject,
  type TextFrameObject,
} from "@opub/core";
import type {
  DecorationSegment,
  FrameLayout,
  LayoutResult,
  LayoutRun,
  TableCellLayout,
  TableLayout,
} from "@opub/layout";
import type { FontFaceInfo, FontRegistry } from "@opub/templates";

import { pageSides } from "../state/pageLayout.js";

/** A point in page space, points. */
export interface SvgPoint {
  readonly x: number;
  readonly y: number;
}

/** An axis-aligned box in page space, points. */
export interface SvgBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A resolved paint: opaque colour plus the alpha to apply. */
export interface SvgPaint {
  readonly color: string;
  readonly opacity: number;
}

/**
 * A linear gradient fill, resolved to SVG's `userSpaceOnUse` line (#266).
 *
 * The endpoints are page points from `linearGradientAxis`, so the canvas emits a
 * `<linearGradient>` that is geometrically identical to the PDF shading: same axis, same two
 * stops, same alphas. `id` is the value to reference (`url(#…)`) and the `<defs>` entry's id.
 */
export interface SvgGradientModel {
  readonly id: string;
  readonly startColor: string;
  readonly startOpacity: number;
  readonly endColor: string;
  readonly endOpacity: number;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

/**
 * A drop shadow resolved for painting (#223): the document's offsets and blur, plus an opaque
 * colour and the alpha to paint it at.
 *
 * The shadow's own `#rrggbbaa` alpha is folded into `opacity` here, multiplied by the object's
 * inherited opacity — exactly what the PDF painter does — so the canvas filter and the exported
 * soft shadow are the same strength. Geometry stays in points, page convention (+y down).
 */
export interface SvgShadowValue {
  readonly offsetXPt: number;
  readonly offsetYPt: number;
  readonly blurPt: number;
  readonly color: string;
  readonly opacity: number;
}

/**
 * One `<filter>` in the page's `<defs>`: a shadow value plus the id the painted element
 * references (`filter="url(#…)"`). Distinct shadows share one entry.
 */
export interface SvgShadowModel extends SvgShadowValue {
  readonly id: string;
}

/** A `LayoutRun` placed where the engine placed it, with the point size recovered. */
export interface SvgRunModel {
  readonly text: string;
  readonly x: number;
  readonly baselineY: number;
  readonly widthPt: number;
  readonly fontSizePt: number;
  /**
   * Tracking the run was measured with (#481), in points, straight off `LayoutRun`. The canvas
   * passes it as the SVG `letter-spacing`; it is never recovered from `widthPt`. `0` means the
   * run is untouched by the feature.
   */
  readonly letterSpacingPt: number;
  readonly fontFamily: string;
  readonly fontWeight: 400 | 700;
  readonly fontStyle: "normal" | "italic";
  readonly faceFile: string;
  readonly fill: string;
}

/** A drawn underline/strikethrough, in page points. */
export interface SvgDecorationModel {
  readonly kind: DecorationSegment["kind"];
  readonly xStartPt: number;
  readonly xEndPt: number;
  /** Centre line of the rule. */
  readonly yPt: number;
  readonly thicknessPt: number;
  readonly stroke: string;
}

/** One laid-out line, straight from `LayoutLine`. */
export interface SvgLineModel {
  readonly x: number;
  readonly baselineY: number;
  readonly widthPt: number;
  readonly runs: readonly SvgRunModel[];
  readonly decorations: readonly SvgDecorationModel[];
}

/** A text frame and the lines the layout engine placed inside it. */
export interface SvgTextModel {
  readonly kind: "text";
  readonly id: string;
  readonly box: SvgBox;
  /** Clockwise rotation about the box centre, as the document stores it. */
  readonly rotationDeg: number;
  readonly fill: SvgPaint | null;
  /** Linear gradient fill, painted over `fill` when present (#266). */
  readonly gradient: SvgGradientModel | null;
  /** Soft drop shadow painted under this object's silhouette (#223), or `null` for none. */
  readonly shadow?: SvgShadowValue | null;
  readonly stroke: SvgPaint | null;
  readonly strokeWidthPt: number;
  readonly opacity: number;
  readonly lines: readonly SvgLineModel[];
}

/** A rectangle, with optional rounded corners and rotation about its centre. */
export interface SvgRectModel {
  readonly kind: "rect";
  /** The source `ShapeObject.id` (several primitives can share an arrow's id). */
  readonly id: string;
  readonly box: SvgBox;
  readonly cornerRadiusPt: number;
  readonly rotationDeg: number;
  readonly fill: SvgPaint | null;
  /** Linear gradient fill, painted over `fill` when present (#266). */
  readonly gradient: SvgGradientModel | null;
  /** Soft drop shadow painted under this object's silhouette (#223), or `null` for none. */
  readonly shadow?: SvgShadowValue | null;
  readonly stroke: SvgPaint | null;
  readonly strokeWidthPt: number;
  readonly dash: readonly number[] | null;
  readonly opacity: number;
}

/** An ellipse inscribed in the object's box. */
export interface SvgEllipseModel {
  readonly kind: "ellipse";
  readonly id: string;
  readonly cx: number;
  readonly cy: number;
  readonly rx: number;
  readonly ry: number;
  readonly rotationDeg: number;
  readonly fill: SvgPaint | null;
  /** Linear gradient fill, painted over `fill` when present (#266). */
  readonly gradient: SvgGradientModel | null;
  /** Soft drop shadow painted under this object's silhouette (#223), or `null` for none. */
  readonly shadow?: SvgShadowValue | null;
  readonly stroke: SvgPaint | null;
  readonly strokeWidthPt: number;
  readonly dash: readonly number[] | null;
  readonly opacity: number;
}

/** A straight segment, in page space. */
export interface SvgLineShapeModel {
  readonly kind: "line";
  readonly id: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly stroke: SvgPaint | null;
  readonly strokeWidthPt: number;
  readonly opacity: number;
  /** Soft drop shadow painted under the rule (#223), or `null` for none. */
  readonly shadow?: SvgShadowValue | null;
}

/** A closed polygon, in page space. */
export interface SvgPolygonModel {
  readonly kind: "polygon";
  readonly id: string;
  readonly points: readonly SvgPoint[];
  readonly fill: SvgPaint | null;
  /** Linear gradient fill, painted over `fill` when present (#266). */
  readonly gradient: SvgGradientModel | null;
  /** Soft drop shadow painted under this object's silhouette (#223), or `null` for none. */
  readonly shadow?: SvgShadowValue | null;
  readonly stroke: SvgPaint | null;
  readonly strokeWidthPt: number;
  readonly opacity: number;
}

export type SvgShapeModel = SvgRectModel | SvgEllipseModel | SvgLineShapeModel | SvgPolygonModel;

/** One grid cell: its box, resolved fill, and the laid-out runs of its text. */
export interface SvgTableCellModel {
  readonly row: number;
  readonly column: number;
  readonly box: SvgBox;
  readonly fill: SvgPaint | null;
  readonly runs: readonly SvgRunModel[];
}

/**
 * A table: the grid tracks, border and cell fills resolved from the `TableObject`, plus the cell
 * text the layout engine placed (`LayoutResult.tables`). Every text position is the engine's, so
 * the canvas and the PDF export cannot disagree on where a cell's glyphs sit.
 */
export interface SvgTableModel {
  readonly kind: "table";
  readonly id: string;
  readonly box: SvgBox;
  /** Clockwise rotation about the box centre, as the document stores it. */
  readonly rotationDeg: number;
  readonly opacity: number;
  readonly rows: number;
  readonly cols: number;
  /** Absolute page x of each column's left edge (running sum of `colWidthsPt`). */
  readonly columnLefts: readonly number[];
  /** Absolute page y of each row's top edge (running sum of `rowHeightsPt`). */
  readonly rowTops: readonly number[];
  readonly border: SvgPaint | null;
  readonly borderWidthPt: number;
  /** One entry per grid position, row-major; empty cells carry no runs. */
  readonly cells: readonly SvgTableCellModel[];
}

/** One placed page of an `application/pdf` asset (#492), as a renderer needs it. */
export interface SvgPdfPageModel {
  /** 0-based page the frame shows, from core's `pdfPageIndexOf` (absent means page 1). */
  readonly index: number;
  /** How many pages the asset declares, or `null` when the document does not say. */
  readonly pageCount: number | null;
}

/**
 * An image frame: the frame box, the fitted placement, and the mask clip the renderers paint.
 */
export interface SvgImageModel {
  readonly kind: "image";
  readonly id: string;
  readonly assetId: string;
  /**
   * The PDF page this frame shows (#492), or `null` when the asset is not an `application/pdf`.
   *
   * Carried on the model so a renderer can ask for the page's rasterised preview without reading
   * the document: `index` is core's `pdfPageIndexOf` (an absent `pdfPageIndex` is page 1) and
   * `pageCount` is the asset's declared `pdfPageCount`, or `null` when the document does not
   * declare one. Geometry is unaffected — a PDF frame lays out exactly like a raster one.
   */
  readonly pdfPage: SvgPdfPageModel | null;
  readonly box: SvgBox;
  readonly placed: SvgBox;
  /** Fit mode and crop pan, carried so the crop interaction never has to re-read the document. */
  readonly fit: ImageFit;
  readonly cropOffsetX: number;
  readonly cropOffsetY: number;
  readonly scale: number;
  readonly rotationDeg: number;
  /**
   * The frame's flip (#483). The renderer mirrors the frame's content about the box centre, which
   * is what the PDF exporter's innermost `scale(-1, 1)` does — mirror first, then rotate.
   */
  readonly flipX?: boolean;
  readonly flipY?: boolean;
  readonly cornerRadiusPt: number;
  /** The frame's shape mask (#211), as the document stores it. */
  readonly maskShape: ImageMaskShape;
  readonly stroke: SvgPaint | null;
  readonly strokeWidthPt: number;
  readonly opacity: number;
  /** True when `clipGeometry` is non-null; the renderer clips to the frame. */
  readonly clip: boolean;
  /**
   * The frame's clip outline (#211), computed once by `imageFrameClip` in `@opub/core`, or `null`
   * for "no clip". Renderers paint this geometry as-is: neither the canvas nor the PDF exporter
   * derives an ellipse radius or a corner radius of its own.
   */
  readonly clipGeometry: ImageClipGeometry | null;
  /** Soft drop shadow painted under the frame's silhouette (#223), or `null` for none. */
  readonly shadow?: SvgShadowValue | null;
}

export type SvgObjectModel = SvgTextModel | SvgShapeModel | SvgImageModel | SvgTableModel;

/** Bounds of a model object in page points. Shapes without a box derive one from their geometry. */
function modelBounds(object: SvgObjectModel): SvgBox {
  switch (object.kind) {
    case "text":
    case "rect":
    case "image":
    case "table":
      return object.box;
    case "ellipse":
      return {
        x: object.cx - object.rx,
        y: object.cy - object.ry,
        width: object.rx * 2,
        height: object.ry * 2,
      };
    case "line":
      return {
        x: Math.min(object.x1, object.x2),
        y: Math.min(object.y1, object.y2),
        width: Math.abs(object.x2 - object.x1),
        height: Math.abs(object.y2 - object.y1),
      };
    case "polygon": {
      const xs = object.points.map((point) => point.x);
      const ys = object.points.map((point) => point.y);
      const minX = Math.min(...xs);
      const minY = Math.min(...ys);
      return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
    }
  }
}

/** Point-in-box test over model geometry (page points); rotation is not modelled, as on canvas. */
function modelBoxContains(box: SvgBox, point: { readonly x: number; readonly y: number }): boolean {
  return (
    point.x >= box.x &&
    point.x <= box.x + box.width &&
    point.y >= box.y &&
    point.y <= box.y + box.height
  );
}

/**
 * The top-most painted object whose bounds contain `point`, or `null` over bare page.
 *
 * `objects` is in paint order — master furniture first, then the page's own, each group flattened
 * into place — so the last match is the one a press lands on. Double-click entry asks this before
 * treating a point as a frame: a text frame painted *under* a table, shape or image must not claim
 * the gesture, or the table cell beneath it can never be entered (#168).
 */
export function topmostObjectAt(
  objects: readonly SvgObjectModel[],
  point: { readonly x: number; readonly y: number },
): SvgObjectModel | null {
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    const object = objects[index]!;
    if (modelBoxContains(modelBounds(object), point)) return object;
  }
  return null;
}

/** A page guide; `margin` marks one derived from `pageSetup.margins`. */
export interface SvgGuideModel {
  readonly axis: "x" | "y";
  readonly positionPt: number;
  readonly margin: boolean;
}

/** One page, ready to render as an `<svg viewBox>` in points. */
export interface SvgPageModel {
  readonly index: number;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly bleedPt: number;
  /** Trim (page) box at the origin. */
  readonly trimBox: SvgBox;
  /** Trim box grown by `bleedPt` on every side. */
  readonly bleedBox: SvgBox;
  /** The rendered viewBox: the trim box, or the bleed box when bleed is shown. */
  readonly viewBox: SvgBox;
  /** Page objects in paint order (master objects first, then the page's own). */
  readonly objects: readonly SvgObjectModel[];
  /** Every linear gradient those objects reference, for the renderer's `<defs>` (#266). */
  readonly gradients: readonly SvgGradientModel[];
  /**
   * Every distinct drop shadow those objects apply, one `<filter>` each (#223). An object's
   * `shadow` resolves to one of these ids through {@link shadowFilterId}.
   */
  readonly shadows: readonly SvgShadowModel[];
  readonly guides: readonly SvgGuideModel[];
}

/** One distinct face the page model draws with, for the renderer's `@font-face` block. */
export interface SvgFontFaceModel {
  readonly family: string;
  readonly weight: 400 | 700;
  readonly style: "normal" | "italic";
  readonly file: string;
}

/** The whole document, one entry per page, index-aligned with `doc.pages`. */
export interface SvgDocumentModel {
  readonly pages: readonly SvgPageModel[];
  readonly fonts: readonly SvgFontFaceModel[];
}

/** Advance of `text` at 1 pt, in points — the reciprocal used to recover a run's point size. */
export type AdvanceAtUnitSize = (face: FontFaceInfo, text: string) => number;

/** Everything a caller may tune. */
export interface SvgModelOptions {
  /**
   * Advance at 1 pt for a face and run text. Required for a real point size; when omitted the
   * recovered size is `0` and the run is not drawn (`SvgRunModel.fontSizePt` is still present).
   * Pass {@link registryAdvanceAtUnitSize} to use the same numbers the layout engine measured.
   */
  readonly advanceAtUnitSize?: AdvanceAtUnitSize;
  /** Fallback size when the advance is unusable (empty run, zero-width run). Default 12 pt. */
  readonly fallbackFontSizePt?: number;
  /** Include `pageSetup.bleedPt` in the viewBox. Default true. */
  readonly includeBleed?: boolean;
}

/** The reciprocal measure built from a loaded registry: exactly what the engine measured. */
export function registryAdvanceAtUnitSize(registry: FontRegistry): AdvanceAtUnitSize {
  return (face, text) => (text.length === 0 ? 0 : registry.measure(face, text, 1).advanceWidthPt);
}

/** True for the shapes that are drawn as a stroked segment rather than a closed figure. */
const HAIRLINE_PT = 1;

/** Arrow-head leg length and half-angle, matching the PDF exporter. */
const ARROW_HEAD_PT = 8;
const ARROW_HEAD_ANGLE = Math.PI / 6;

/** `#RRGGBB` / `#RRGGBBAA` → opaque colour + alpha, or `null` for an absent value. */
export function parsePaint(value: string | null | undefined): SvgPaint | null {
  if (value === null || value === undefined) return null;
  const match = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(value);
  if (match === null) return null;
  const hex = match[1] as string;
  const alpha = match[2];
  return {
    color: `#${hex.toLowerCase()}`,
    opacity: alpha === undefined ? 1 : Number.parseInt(alpha, 16) / 255,
  };
}

/** Multiplies a paint's own alpha by an object/group alpha. */
function scalePaint(paint: SvgPaint | null, factor: number): SvgPaint | null {
  if (paint === null) return null;
  const opacity = paint.opacity * factor;
  return opacity > 0 ? { color: paint.color, opacity } : null;
}

/**
 * Resolves a `gradientFill` into a renderable gradient (#266), or `null` when it cannot paint.
 *
 * The stops come from the same `parsePaint` the solid fill uses, so `#rrggbbaa` becomes a stop
 * colour plus `stop-opacity`, and an unparseable colour degrades to the solid `fillColor` instead of
 * a blank fill. The axis is `linearGradientAxis` — the identical geometry the PDF shading uses.
 */
function gradientModel(
  id: string,
  gradient: GradientFill,
  box: SvgBox,
  alpha: number,
  flip?: FlipFlags,
): SvgGradientModel | null {
  const start = scalePaint(parsePaint(gradient.startColor), alpha);
  const end = scalePaint(parsePaint(gradient.endColor), alpha);
  if (start === null || end === null) return null;
  // A flipped object's gradient runs the way the mirrored shape does (#483): mirror the axis about
  // the box centre first, then rotation is applied on top — the same order as `placeObjectPoint`.
  const axis = flipGradientAxis(
    linearGradientAxis(box, gradient.angleDeg),
    box,
    flip?.flipX,
    flip?.flipY,
  );
  return {
    id: `gradient-${id}`,
    startColor: start.color,
    startOpacity: start.opacity,
    endColor: end.color,
    endOpacity: end.opacity,
    x1: axis.x1,
    y1: axis.y1,
    x2: axis.x2,
    y2: axis.y2,
  };
}

/** The gradient a shape or text frame paints with, if any. */
function objectGradient(
  object: { readonly id: string; readonly gradientFill?: GradientFill | null },
  box: SvgBox,
  alpha: number,
  flip?: FlipFlags,
): SvgGradientModel | null {
  const gradient = object.gradientFill;
  return gradient === null || gradient === undefined
    ? null
    : gradientModel(object.id, gradient, box, alpha, flip);
}

/**
 * Resolves a document `shadow` into a paintable value (#223), or `null` for nothing to paint.
 *
 * The colour's own `#rrggbbaa` alpha is folded into `opacity` and multiplied by `alpha` (the
 * object's inherited opacity), so a shadow fades with the object it belongs to and disappears
 * entirely at zero alpha instead of lingering as an invisible `<filter>`.
 */
export function shadowModel(
  shadow: Shadow | null | undefined,
  alpha: number,
  flip?: FlipFlags,
): SvgShadowValue | null {
  if (shadow === null || shadow === undefined) return null;
  const paint = parsePaint(shadow.color);
  if (paint === null) return null;
  const opacity = paint.opacity * alpha;
  if (!(opacity > 0)) return null;
  // The filter is painted in the object's own (untransformed) user space, so a flipped object's
  // shadow offset crosses the frame centre here rather than in the renderer (#483).
  const offset = flipShadowOffset(shadow.offsetXPt, shadow.offsetYPt, flip);
  return {
    offsetXPt: offset.x,
    offsetYPt: offset.y,
    blurPt: shadow.blurPt,
    color: paint.color,
    opacity,
  };
}

/** Stable identity of one shadow value, so equal shadows share a single `<filter>`. */
function shadowKey(shadow: SvgShadowValue): string {
  return [shadow.offsetXPt, shadow.offsetYPt, shadow.blurPt, shadow.color, shadow.opacity].join(
    "\u0000",
  );
}

/**
 * The id of the page `<filter>` an object's shadow paints with, or `null` when it has none.
 *
 * The page owns the de-duplicated `<defs>` list, so an object carries the *value* and this resolves
 * it to the id the renderer references. Two objects with the same shadow reference one filter, as
 * two objects with the same gradient reference one `<linearGradient>`.
 */
export function shadowFilterId(page: SvgPageModel, shadow: SvgShadowValue | null): string | null {
  if (shadow === null) return null;
  const key = shadowKey(shadow);
  const match = page.shadows.find((candidate) => shadowKey(candidate) === key);
  return match === undefined ? null : match.id;
}

/**
 * Rotates a resolved gradient about a box centre (#266).
 *
 * Rect/ellipse/text primitives carry a `rotate()` transform, which rotates a `userSpaceOnUse`
 * gradient with the shape, so their model keeps the unrotated axis. A polygon's points are baked
 * rotated instead, so its gradient must be rotated here — otherwise the SVG canvas and the PDF
 * band fill, which rotates the axis the same way, would disagree on a rotated polygon.
 */
function rotateModelGradient(
  gradient: SvgGradientModel | null,
  box: SvgBox,
  rotationDeg: number,
): SvgGradientModel | null {
  if (gradient === null || rotationDeg === 0) return gradient;
  const axis = rotateGradientAxis(
    { x1: gradient.x1, y1: gradient.y1, x2: gradient.x2, y2: gradient.y2 },
    { x: box.x + box.width / 2, y: box.y + box.height / 2 },
    rotationDeg,
  );
  return { ...gradient, x1: axis.x1, y1: axis.y1, x2: axis.x2, y2: axis.y2 };
}

/**
 * Recovers a run's point size from its measured advance.
 *
 * `LayoutRun` carries `widthPt` but not the size the face was measured at. Width divided by the
 * face's advance at 1 pt is the size, because advance scales linearly with point size. This is
 * arithmetic on the engine's output, not a re-measure of the string.
 */
export function recoverFontSizePt(
  run: Pick<LayoutRun, "text" | "widthPt">,
  advanceAtUnitSize: AdvanceAtUnitSize,
  face: FontFaceInfo,
  fallbackFontSizePt = 12,
): number {
  if (run.text.length === 0 || !(run.widthPt > 0)) return fallbackFontSizePt;
  const advance = advanceAtUnitSize(face, run.text);
  if (!Number.isFinite(advance) || !(advance > 0)) return fallbackFontSizePt;
  return run.widthPt / advance;
}

/** Maps one line, recovering each run's size and painting each run in its own colour. */
function lineModel(
  line: FrameLayout["lines"][number],
  options: Required<Pick<SvgModelOptions, "fallbackFontSizePt">> & {
    readonly advanceAtUnitSize?: AdvanceAtUnitSize;
  },
): SvgLineModel {
  const runs = line.runs.map((run): SvgRunModel => {
    // The layout run carries its own size (#58): draw at that size instead of recovering it from
    // widthPt, which is the re-measurement the single-engine rule forbids.
    const fontSizePt =
      run.fontSizePt > 0
        ? run.fontSizePt
        : options.advanceAtUnitSize === undefined
          ? options.fallbackFontSizePt
          : recoverFontSizePt(
              run,
              options.advanceAtUnitSize,
              run.resolvedFace,
              options.fallbackFontSizePt,
            );
    return {
      text: run.text,
      x: run.x,
      baselineY: line.baselineY,
      widthPt: run.widthPt,
      fontSizePt,
      // Tracking travels on the run (#481): `letter-spacing` here, `Tc` in the exporter, and the
      // width the run reserved already includes it, so neither renderer measures again.
      letterSpacingPt: run.letterSpacingPt,
      fontFamily: run.resolvedFace.family,
      fontWeight: run.resolvedFace.weight,
      fontStyle: run.resolvedFace.style,
      faceFile: run.resolvedFace.file,
      // Per-run colour (#190): the engine resolved it onto `LayoutRun`, so character formatting
      // paints here exactly as the PDF exporter paints it. A frame has no single text colour.
      fill: run.color,
    };
  });

  const decorations = line.decorations.map((decoration: DecorationSegment): SvgDecorationModel => ({
    kind: decoration.kind,
    xStartPt: decoration.xStartPt,
    xEndPt: decoration.xEndPt,
    yPt: decoration.yPt,
    thicknessPt: decoration.thicknessPt,
    // The rule takes the colour of the run it decorates (#190), as the exporter strokes it.
    stroke: decoration.color,
  }));

  return {
    x: line.x,
    baselineY: line.baselineY,
    widthPt: line.widthPt,
    runs,
    decorations,
  };
}

/** The frame's fill/stroke box, as the PDF exporter paints it. */
function framePaint(
  frame: TextFrameObject,
  box: SvgBox,
  alpha: number,
): Pick<SvgTextModel, "fill" | "gradient" | "shadow" | "stroke" | "strokeWidthPt" | "opacity"> {
  const strokeWidthPt =
    frame.strokeColor !== null && frame.strokeColor !== undefined && frame.strokeWidthPt > 0
      ? frame.strokeWidthPt
      : 0;
  return {
    fill: scalePaint(parsePaint(frame.fillColor), alpha),
    gradient: objectGradient(frame, box, alpha),
    shadow: shadowModel(frame.shadow, alpha),
    stroke: strokeWidthPt > 0 ? scalePaint(parsePaint(frame.strokeColor), alpha) : null,
    strokeWidthPt,
    opacity: alpha,
  };
}

/** Shapes → drawable primitives, with rotation baked where the PDF exporter rotates. */
function shapeModels(shape: ShapeObject, alpha: number): SvgShapeModel[] {
  const x = shape.x;
  const y = shape.y;
  const width = shape.width;
  const height = shape.height;
  const fill = scalePaint(parsePaint(shape.fillColor), alpha);
  const gradient = objectGradient(shape, { x, y, width, height }, alpha, shape);
  const stroke = scalePaint(parsePaint(shape.strokeColor), alpha);
  const strokeWidthPt = shape.strokeWidthPt;
  const dash =
    shape.strokeDash === undefined || shape.strokeDash.length === 0 ? null : shape.strokeDash;
  const common = {
    id: shape.id,
    fill,
    gradient,
    shadow: shadowModel(shape.shadow, alpha, shape),
    stroke,
    strokeWidthPt,
    dash,
    opacity: alpha,
    rotationDeg: shape.rotationDeg,
  };

  switch (shape.shapeKind) {
    case "rect":
      return [
        {
          kind: "rect",
          box: { x, y, width, height },
          cornerRadiusPt: shape.cornerRadiusPt ?? 0,
          ...common,
        },
      ];
    case "ellipse":
      return [
        {
          kind: "ellipse",
          cx: x + width / 2,
          cy: y + height / 2,
          rx: width / 2,
          ry: height / 2,
          ...common,
        },
      ];
    case "line":
    case "arrow": {
      // A line runs corner to corner of its frame, rotated about the frame centre; a line has no
      // fill, so its colour falls back from stroke to fill, and a zero width is a hairline.
      const colour = stroke ?? fill;
      if (colour === null) return [];
      const lineStroke = { ...colour, opacity: colour.opacity };
      // A line runs corner to corner of its frame; `rotatePoint` mirrors it first when flipped, so a
      // flipped arrow mirrors its own shaft and head instead of spinning (#483).
      const centreX = x + width / 2;
      const centreY = y + height / 2;
      const start = rotatePoint(centreX, centreY, x, y, shape.rotationDeg, shape);
      const end = rotatePoint(centreX, centreY, x + width, y + height, shape.rotationDeg, shape);
      const lineWidth = strokeWidthPt > 0 ? strokeWidthPt : HAIRLINE_PT;
      const models: SvgShapeModel[] = [
        {
          kind: "line",
          id: shape.id,
          x1: start.x,
          y1: start.y,
          x2: end.x,
          y2: end.y,
          stroke: lineStroke,
          strokeWidthPt: lineWidth,
          opacity: alpha,
          shadow: common.shadow,
        },
      ];
      if (shape.shapeKind === "arrow") {
        const angle = Math.atan2(end.y - start.y, end.x - start.x);
        for (const sign of [-1, 1] as const) {
          const headAngle = angle + Math.PI + sign * ARROW_HEAD_ANGLE;
          const head = {
            x: end.x + Math.cos(headAngle) * ARROW_HEAD_PT,
            y: end.y + Math.sin(headAngle) * ARROW_HEAD_PT,
          };
          models.push({
            kind: "line",
            id: shape.id,
            x1: end.x,
            y1: end.y,
            x2: head.x,
            y2: head.y,
            stroke: lineStroke,
            strokeWidthPt: lineWidth,
            opacity: alpha,
            shadow: common.shadow,
          });
        }
      }
      return models;
    }
    case "polygon": {
      const sides = shape.polygonSides ?? 3;
      const centreX = x + width / 2;
      const centreY = y + height / 2;
      const points: SvgPoint[] = [];
      for (let index = 0; index < sides; index += 1) {
        const angle = -Math.PI / 2 + (index * 2 * Math.PI) / sides;
        points.push(
          rotatePoint(
            centreX,
            centreY,
            centreX + (width / 2) * Math.cos(angle),
            centreY + (height / 2) * Math.sin(angle),
            shape.rotationDeg,
            shape,
          ),
        );
      }
      if (points.length < 3) return [];
      return [
        {
          kind: "polygon",
          id: shape.id,
          points,
          fill,
          gradient: rotateModelGradient(gradient, { x, y, width, height }, shape.rotationDeg),
          stroke,
          strokeWidthPt,
          opacity: alpha,
        },
      ];
    }
    case "star": {
      // A star alternates outer and inner radii around the frame centre; #51 owns the schema, so the
      // canvas renders it as the same polygon primitive the exporter paints.
      const spikes = shape.starPoints ?? 5;
      const ratio = shape.starInnerRadiusRatio ?? 0.5;
      const centreX = x + width / 2;
      const centreY = y + height / 2;
      const points: SvgPoint[] = [];
      for (let index = 0; index < spikes * 2; index += 1) {
        const angle = -Math.PI / 2 + (index * Math.PI) / spikes;
        const scale = index % 2 === 0 ? 1 : ratio;
        points.push(
          rotatePoint(
            centreX,
            centreY,
            centreX + (width / 2) * scale * Math.cos(angle),
            centreY + (height / 2) * scale * Math.sin(angle),
            shape.rotationDeg,
            shape,
          ),
        );
      }
      return [
        {
          kind: "polygon",
          id: shape.id,
          points,
          fill,
          gradient: rotateModelGradient(gradient, { x, y, width, height }, shape.rotationDeg),
          stroke,
          strokeWidthPt,
          opacity: alpha,
        },
      ];
    }
  }
}

/** A point rotated clockwise (the page convention) about a centre, in +y-down space. */
function rotatePoint(
  centreX: number,
  centreY: number,
  pointX: number,
  pointY: number,
  rotationDeg: number,
  flip?: FlipFlags,
): SvgPoint {
  // A flipped point-based shape routes through the one shared definition (#483) so a mirrored
  // arrow/polygon/star lands on the same page coordinates here and in the PDF exporter.
  if (flip?.flipX === true || flip?.flipY === true) {
    return placeObjectPoint(
      { x: centreX, y: centreY, width: 0, height: 0 },
      { x: pointX, y: pointY },
      rotationDeg,
      flip,
    );
  }
  if (rotationDeg === 0) return { x: pointX, y: pointY };
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = pointX - centreX;
  const dy = pointY - centreY;
  return {
    x: centreX + dx * cos - dy * sin,
    y: centreY + dx * sin + dy * cos,
  };
}

/**
 * The fitted image box inside its frame, matching the PDF exporter's `fitImage`: `contain`
 * letterboxes, `cover` fills and overflows, `stretch` distorts, and `cropOffset` slides a `cover`
 * image inside the frame.
 */
export function fitImagePlacement(
  intrinsic: { readonly width: number; readonly height: number },
  frame: SvgBox,
  object: Pick<ImageFrameObject, "fit" | "cropOffsetX" | "cropOffsetY"> &
    Partial<Pick<ImageFrameObject, "scale">>,
): SvgBox {
  return coreImageFitPlacement(intrinsic, frame, {
    fit: object.fit,
    cropOffsetX: object.cropOffsetX,
    cropOffsetY: object.cropOffsetY,
    scale: object.scale ?? 1,
  });
}

/** The intrinsic pixel size the document declares for an asset, when it declares one. */
function intrinsicSize(
  doc: Document,
  assetId: string,
): { readonly width: number; readonly height: number } {
  const asset = doc.assets[assetId];
  return {
    width: asset?.widthPx ?? 0,
    height: asset?.heightPx ?? 0,
  };
}

/**
 * One `TableObject` → a renderable table model, the canvas twin of the PDF exporter's `drawTable`.
 *
 * Grid geometry comes from `colWidthsPt`/`rowHeightsPt` (the same running sums the exporter builds).
 * A cell's fill is its own `fillColor`, else the header row's `headerRowFill` (row 0), else the
 * odd-row `alternatingRowFill` — the exporter's exact precedence. Cell text is *not* re-measured:
 * `layout` (from `LayoutResult.tables`) already placed every run at its page position.
 */
function tableModel(
  table: TableObject,
  layout: TableLayout | undefined,
  options: Parameters<typeof lineModel>[1],
  effectiveAlpha: number,
  offsetX: number,
  offsetY: number,
): SvgTableModel {
  const x = table.x + offsetX;
  const y = table.y + offsetY;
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

  const headerFill =
    table.headerRowFill === null || table.headerRowFill === undefined
      ? null
      : scalePaint(parsePaint(table.headerRowFill), effectiveAlpha);
  const alternatingFill =
    table.alternatingRowFill === null || table.alternatingRowFill === undefined
      ? null
      : scalePaint(parsePaint(table.alternatingRowFill), effectiveAlpha);

  const textCells = new Map<string, TableCellLayout>();
  for (const cellLayout of layout?.cells ?? []) {
    textCells.set(`${cellLayout.row}:${cellLayout.column}`, cellLayout);
  }

  const cells: SvgTableCellModel[] = [];
  for (let row = 0; row < table.rows; row += 1) {
    const top = rowTops[row] ?? y;
    const rowHeight = table.rowHeightsPt[row] ?? 0;
    const rowCells = table.cells[row] ?? [];
    for (let column = 0; column < table.cols; column += 1) {
      const left = columnLefts[column] ?? x;
      const columnWidth = table.colWidthsPt[column] ?? 0;
      const cell = rowCells[column];
      const ownFill =
        cell?.fillColor === null || cell?.fillColor === undefined
          ? null
          : scalePaint(parsePaint(cell.fillColor), effectiveAlpha);
      const fill =
        ownFill ?? (row === 0 ? headerFill : null) ?? (row % 2 === 1 ? alternatingFill : null);

      const cellLayout = textCells.get(`${row}:${column}`);
      const runs = (cellLayout?.runs ?? []).map((run): SvgRunModel => ({
        text: run.text,
        x: run.x,
        baselineY: cellLayout?.baselineY ?? top,
        widthPt: run.widthPt,
        fontSizePt: run.fontSizePt > 0 ? run.fontSizePt : options.fallbackFontSizePt,
        letterSpacingPt: run.letterSpacingPt,
        fontFamily: run.resolvedFace.family,
        fontWeight: run.resolvedFace.weight,
        fontStyle: run.resolvedFace.style,
        faceFile: run.resolvedFace.file,
        fill: run.color,
      }));

      cells.push({
        row,
        column,
        box: { x: left, y: top, width: columnWidth, height: rowHeight },
        fill,
        runs,
      });
    }
  }

  return {
    kind: "table",
    id: table.id,
    box: { x, y, width: table.width, height: table.height },
    rotationDeg: table.rotationDeg,
    opacity: effectiveAlpha,
    rows: table.rows,
    cols: table.cols,
    columnLefts,
    rowTops,
    border:
      table.borderWidthPt > 0 ? scalePaint(parsePaint(table.borderColor), effectiveAlpha) : null,
    borderWidthPt: table.borderWidthPt,
    cells,
  };
}

/** One page object → models, recursing into groups with their children's relative offsets. */
function objectModels(
  doc: Document,
  object: PageObject,
  layouts: ReadonlyMap<string, FrameLayout>,
  tables: ReadonlyMap<string, TableLayout>,
  options: Parameters<typeof lineModel>[1],
  alpha: number,
  offsetX: number,
  offsetY: number,
  out: SvgObjectModel[],
): void {
  if (!object.visible) return;
  const effectiveAlpha = alpha * object.opacity;

  switch (object.type) {
    case "text": {
      const layout = layouts.get(object.id);
      const box = {
        x: object.x + offsetX,
        y: object.y + offsetY,
        width: object.width,
        height: object.height,
      };
      out.push({
        kind: "text",
        id: object.id,
        box,
        rotationDeg: object.rotationDeg,
        ...framePaint(object, box, effectiveAlpha),
        lines: layout === undefined ? [] : layout.lines.map((line) => lineModel(line, options)),
      });
      return;
    }
    case "shape": {
      const shifted = { ...object, x: object.x + offsetX, y: object.y + offsetY };
      out.push(...shapeModels(shifted, effectiveAlpha));
      return;
    }
    case "image": {
      const box = {
        x: object.x + offsetX,
        y: object.y + offsetY,
        width: object.width,
        height: object.height,
      };
      const placed = fitImagePlacement(intrinsicSize(doc, object.assetId), box, object);
      // One clip authority (#211): core's `imageFrameClip` decides whether there is a clip at all
      // and what outline it is; the renderers below only paint the returned geometry.
      const clipGeometry = imageFrameClip(
        box,
        placed,
        object.maskShape,
        object.cornerRadiusPt ?? 0,
      );
      const strokeWidthPt =
        object.strokeColor !== null && object.strokeColor !== undefined && object.strokeWidthPt > 0
          ? object.strokeWidthPt
          : 0;
      // A frame over an `application/pdf` asset paints a rasterised page (#492): the MIME type
      // decides, so a raster asset never grows a `pdfPage`, and `pdfPageIndexOf` keeps one
      // definition of "absent means page 1".
      const asset = doc.assets[object.assetId];
      const pdfPage: SvgPdfPageModel | null =
        asset?.mimeType === "application/pdf"
          ? { index: pdfPageIndexOf(object), pageCount: asset.pdfPageCount ?? null }
          : null;
      out.push({
        kind: "image",
        id: object.id,
        assetId: object.assetId,
        pdfPage,
        box,
        placed,
        fit: object.fit,
        cropOffsetX: object.cropOffsetX,
        cropOffsetY: object.cropOffsetY,
        scale: object.scale,
        rotationDeg: object.rotationDeg,
        flipX: object.flipX,
        flipY: object.flipY,
        cornerRadiusPt: object.cornerRadiusPt,
        maskShape: object.maskShape,
        stroke:
          strokeWidthPt > 0 ? scalePaint(parsePaint(object.strokeColor), effectiveAlpha) : null,
        strokeWidthPt,
        opacity: effectiveAlpha,
        clip: clipGeometry !== null,
        clipGeometry,
        shadow: shadowModel(object.shadow, effectiveAlpha, object),
      });
      return;
    }
    case "group": {
      const group = object as GroupObject;
      for (const child of group.children) {
        objectModels(
          doc,
          child,
          layouts,
          tables,
          options,
          effectiveAlpha,
          offsetX + group.x,
          offsetY + group.y,
          out,
        );
      }
      return;
    }
    case "table":
      out.push(
        tableModel(object, tables.get(object.id), options, effectiveAlpha, offsetX, offsetY),
      );
      return;
  }
}

/**
 * Alpha every object of a `watermark: true` master paints at (#34).
 *
 * The schema only records the flag; both renderers own the look. A watermark is a background
 * layer, so its objects sit below the page's own and are faded enough to read through. The value
 * is exported so tests (and the PDF exporter, when it grows the same treatment) share one number.
 */
export const WATERMARK_OPACITY = 0.15;

/** The master a page names, or `undefined` for none and for a dangling id. */
function masterOf(doc: Document, page: Page) {
  const masterId = page.masterPageId;
  return masterId === null || masterId === undefined ? undefined : doc.masterPages[masterId];
}

/** Master objects first, then the page's own — the schema's bottom-to-top paint order. */
export function pageObjectsFor(doc: Document, page: Page): readonly PageObject[] {
  const master = masterOf(doc, page);
  return master === undefined ? page.objects : [...master.objects, ...page.objects];
}

/** Groups `LayoutResult.frames` by `pageIndex` and frame id. */
function indexFrames(doc: Document, layoutResult: LayoutResult): Map<string, FrameLayout>[] {
  const byPage = doc.pages.map(() => new Map<string, FrameLayout>());
  for (const frame of layoutResult.frames) {
    if (frame.pageIndex < 0 || frame.pageIndex >= byPage.length) continue;
    byPage[frame.pageIndex]?.set(frame.frameId, frame);
  }
  return byPage;
}

/**
 * Groups `LayoutResult.tables` by `pageIndex` and table id.
 *
 * A master-page table repeats on every page that names the master, so the same `tableId` has one
 * layout entry per page; keying by page first keeps a page's own copy from drifting to another's.
 */
function indexTables(doc: Document, layoutResult: LayoutResult): Map<string, TableLayout>[] {
  const byPage = doc.pages.map(() => new Map<string, TableLayout>());
  for (const table of layoutResult.tables) {
    if (table.pageIndex < 0 || table.pageIndex >= byPage.length) continue;
    byPage[table.pageIndex]?.set(table.tableId, table);
  }
  return byPage;
}

/** Adds a face to the page's `@font-face` set, keyed by file + weight + style. */
function collectFace(fonts: Map<string, SvgFontFaceModel>, run: SvgRunModel): void {
  const key = `${run.faceFile}\u0000${run.fontWeight}\u0000${run.fontStyle}`;
  if (fonts.has(key)) return;
  fonts.set(key, {
    family: run.fontFamily,
    weight: run.fontWeight,
    style: run.fontStyle,
    file: run.faceFile,
  });
}

/**
 * The four margin guides of a page, as positions along their axis.
 *
 * With facing pages the `inside` margin faces the spine, so it is the left margin on a recto and the
 * right margin on a verso (`pageSides` owns that decision, shared with the pasteboard).
 */
function marginGuides(doc: Document, index: number): SvgGuideModel[] {
  const { widthPt, heightPt, margins } = doc.pageSetup;
  const sides = pageSides(doc, index);
  return [
    { axis: "x", positionPt: sides.left, margin: true },
    { axis: "x", positionPt: widthPt - sides.right, margin: true },
    { axis: "y", positionPt: margins.top, margin: true },
    { axis: "y", positionPt: heightPt - margins.bottom, margin: true },
  ];
}

/** Builds the renderable model for every page of `doc` from the engine's `layoutResult`. */
export function layoutToSvgModel(
  doc: Document,
  layoutResult: LayoutResult,
  options: SvgModelOptions = {},
): SvgDocumentModel {
  const resolved = {
    fallbackFontSizePt: options.fallbackFontSizePt ?? 12,
    ...(options.advanceAtUnitSize === undefined
      ? {}
      : { advanceAtUnitSize: options.advanceAtUnitSize }),
  };
  const includeBleed = options.includeBleed ?? true;
  const framesByPage = indexFrames(doc, layoutResult);
  const tablesByPage = indexTables(doc, layoutResult);
  const { widthPt, heightPt, bleedPt } = doc.pageSetup;
  const trimBox: SvgBox = { x: 0, y: 0, width: widthPt, height: heightPt };
  const bleedBox: SvgBox = {
    x: -bleedPt,
    y: -bleedPt,
    width: widthPt + 2 * bleedPt,
    height: heightPt + 2 * bleedPt,
  };
  const fonts = new Map<string, SvgFontFaceModel>();

  const pages = doc.pages.map((page, index): SvgPageModel => {
    const objects: SvgObjectModel[] = [];
    const layouts = framesByPage[index] ?? new Map<string, FrameLayout>();
    const tables = tablesByPage[index] ?? new Map<string, TableLayout>();
    const master = masterOf(doc, page);
    const masterAlpha = master?.watermark === true ? WATERMARK_OPACITY : 1;
    if (master !== undefined) {
      for (const object of master.objects) {
        objectModels(doc, object, layouts, tables, resolved, masterAlpha, 0, 0, objects);
      }
    }
    for (const object of page.objects) {
      objectModels(doc, object, layouts, tables, resolved, 1, 0, 0, objects);
    }
    for (const object of objects) {
      if (object.kind === "text") {
        for (const line of object.lines) {
          for (const run of line.runs) collectFace(fonts, run);
        }
      } else if (object.kind === "table") {
        for (const cell of object.cells) {
          for (const run of cell.runs) collectFace(fonts, run);
        }
      }
    }

    const explicit = page.guides.map((guide): SvgGuideModel => ({
      axis: guide.axis,
      positionPt: guide.positionPt,
      margin: false,
    }));

    // One `<defs>` entry per gradient, however many primitives reference it (a `line`/`arrow`
    // cannot carry one; an arrow head may reference the same id twice).
    const gradients = new Map<string, SvgGradientModel>();
    for (const object of objects) {
      if (
        object.kind === "text" ||
        object.kind === "rect" ||
        object.kind === "ellipse" ||
        object.kind === "polygon"
      ) {
        if (object.gradient !== null) gradients.set(object.gradient.id, object.gradient);
      }
    }

    // One `<filter>` per distinct shadow value (#223), in document order: two objects that chose
    // the same preset reference one filter instead of duplicating its primitive subtree.
    const shadows = new Map<string, SvgShadowModel>();
    for (const object of objects) {
      if (object.kind === "table") continue;
      const shadow = object.shadow;
      if (shadow === null || shadow === undefined) continue;
      const key = shadowKey(shadow);
      if (!shadows.has(key)) {
        shadows.set(key, { ...shadow, id: `shadow-${shadows.size}` });
      }
    }

    return {
      index,
      widthPt,
      heightPt,
      bleedPt,
      trimBox,
      bleedBox,
      viewBox: includeBleed && bleedPt > 0 ? bleedBox : trimBox,
      objects,
      gradients: [...gradients.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      shadows: [...shadows.values()],
      guides: [...explicit, ...marginGuides(doc, index)],
    };
  });

  return {
    pages,
    fonts: [...fonts.values()].sort(
      (a, b) =>
        (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
        a.weight - b.weight ||
        (a.style < b.style ? -1 : a.style > b.style ? 1 : 0),
    ),
  };
}
