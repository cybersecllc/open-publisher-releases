/**
 * `PageCanvas` — renders one page of a {@link SvgDocumentModel} inside an `<svg>` whose viewBox is
 * in points.
 *
 * Text is painted as `<text>` at the exact `x`/`baselineY` the layout engine produced; each run is
 * its own element so the inter-word gaps the engine implied by `x` are preserved without a space
 * character, and nothing here relies on CSS text wrapping or a `<foreignObject>`. Sizes come from
 * the model (`run.fontSizePt`), which recovered them from the measured advance.
 *
 * Tracking (#481) rides the run: `run.letterSpacingPt` becomes the SVG `letter-spacing`, whose
 * width the engine already reserved in `run.widthPt`, so the canvas never measures. `run.text` is
 * also already shaped with the run's `textTransform`, so no CSS transform is applied here — doing
 * both would uppercase twice.
 *
 * The component is intentionally presentation-only: it takes a `Document`, a `LayoutResult` and an
 * optional face-file URL resolver, builds the model with {@link layoutToSvgModel}, and draws.
 */
import { useEffect, useMemo, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

import { imageClipGeometry, panCropOffset, type Document } from "@opub/core";
import type { LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { objectLabel } from "../components/objectLabels.js";
import { canvasObjectElementId } from "../selection/canvasKeyboard.js";
import { clipOutline } from "./clipShape.js";
import { pdfPreviewKey } from "./pdfPreview.js";
import { usePdfPageUrls } from "./usePdfPageUrls.js";
import {
  layoutToSvgModel,
  pageObjectsFor,
  registryAdvanceAtUnitSize,
  shadowFilterId,
  type SvgBox,
  type SvgImageModel,
  type SvgObjectModel,
  type SvgPageModel,
  type SvgPaint,
  type SvgShadowValue,
  type SvgTableModel,
  type SvgTextModel,
  topmostObjectAt,
} from "./model.js";

/** Props for {@link PageCanvas}. */
export interface PageCanvasProps {
  /** The document whose objects are painted. */
  readonly document: Document;
  /** The engine output the text geometry comes from. */
  readonly layout: LayoutResult;
  /** Face files for size recovery and for @font-face; the same registry that ran layout. */
  readonly registry: FontRegistry;
  /** 0-based page to render. Defaults to 0. */
  readonly pageIndex?: number;
  /** Maps a face file (`Inter-Regular.ttf`) to a URL. Defaults to `/fonts/<file>`. */
  readonly fontUrlFor?: (file: string) => string;
  /** Asset id → image URL (a `data:` URL or a served asset). Defaults to no images. */
  readonly assets?: Readonly<Record<string, string>>;
  /** CSS pixel width of the rendered page. Defaults to two-thirds of the page's points. */
  readonly pixelWidth?: number;
  /**
   * CSS pixel height of the rendered page. Defaults to `pixelWidth` times the viewBox aspect.
   * The editor shell passes the page's point height so the svg fills its page box exactly, with no
   * rounding drift between the box and the trim.
   */
  readonly pixelHeight?: number;
  /** Show page guides (explicit + margin). Defaults to true. */
  readonly showGuides?: boolean;
  /** Draw the bleed area. Defaults to true. */
  readonly showBleed?: boolean;
  /**
   * Paint objects whose boxes lie outside the page's viewBox (issue #258). Only the interactive
   * pasteboard sets this: parked objects stay visible on the scratch area, while thumbnails,
   * template previews, mail-merge previews and export keep the page clip.
   */
  readonly overflowVisible?: boolean;
  /** Image object currently in on-canvas crop mode; drag/wheel edit it. */
  readonly cropObjectId?: string | null;
  /**
   * Text frame currently being edited in the DOM overlay (issue #28). Its painted glyphs are
   * skipped here so the overlay's own layout-driven text is not doubled; the frame box still
   * paints so the editing surface keeps its background/border.
   */
  readonly editingObjectId?: string | null;
  /**
   * Table cell currently being edited in the DOM overlay (#168). Only that cell's painted runs are
   * skipped, exactly as `editingObjectId` skips a whole frame's glyphs: the overlay re-paints the
   * draft text from the same `LayoutResult.tables` the canvas would have used, and every other cell
   * keeps painting its committed text.
   */
  readonly editingCell?: {
    readonly objectId: string;
    readonly row: number;
    readonly column: number;
  } | null;
  /**
   * A text frame was double-clicked, at a point in page coordinates. The page uses it to enter the
   * editing overlay with the caret placed from the layout (never from a DOM text measurement).
   */
  readonly onTextDoubleClick?: (
    objectId: string,
    point: { readonly x: number; readonly y: number },
  ) => void;
  /** Crop pan changed by dragging; call with normalised `-1..1` offsets. */
  readonly onCropOffsets?: (
    objectId: string,
    offsets: { readonly cropOffsetX: number; readonly cropOffsetY: number },
  ) => void;
  /** Cover zoom changed by wheel/pinch in crop mode; `scale >= 1`. */
  readonly onCropScale?: (objectId: string, scale: number) => void;
  /** Enter/Escape left crop mode. */
  readonly onCropDone?: () => void;
  /**
   * Object-level accessibility for the interactive editor canvas (#40, audit item A8).
   *
   * When set, the page stops being one opaque `role="img"`: every object becomes an `option` of the
   * page's object list, with a stable element id, a human label and its selection state, so the
   * pane's `Tab` run and `aria-activedescendant` have something real to name. Thumbnails, template
   * previews, mail-merge previews and export omit it and keep the image semantics they had.
   */
  readonly objectSelection?: { readonly selectedObjectIds: readonly string[] } | undefined;
  readonly className?: string;
  readonly "aria-label"?: string;
}

const DEFAULT_FONT_URL = (file: string): string => `/fonts/${file}`;
const GUIDE_COLOR = "#38bdf8";

/**
 * The object list of a page that does not exist. A shared frozen array, because a fresh `[]` on
 * every render would invalidate the PDF-preview hook's memo each time and loop (#492).
 */
const NO_OBJECTS: readonly SvgObjectModel[] = [];

/** RGBA string for a model paint, falling back to opaque black. */
function paintColour(paint: SvgPaint | null, fill: string): string {
  return paint?.color ?? fill;
}

/** The `fill` attribute for a primitive: its gradient when present, else its solid paint (#266). */
function fillValue(
  paint: SvgPaint | null,
  gradient: { readonly id: string } | null,
  fallback = "none",
): string {
  return gradient === null ? paintColour(paint, fallback) : `url(#${gradient.id})`;
}

/** `fillOpacity` only applies to a solid paint; a gradient's stops carry their own alpha (#266). */
function fillOpacity(
  paint: SvgPaint | null,
  gradient: { readonly id: string } | null,
): number | undefined {
  return gradient === null ? paint?.opacity : undefined;
}

/** `<defs>` for every `userSpaceOnUse` linear gradient (#266) and drop-shadow filter (#223). */
function pageDefs(page: SvgPageModel) {
  if (page.gradients.length === 0 && page.shadows.length === 0) return null;
  return (
    <defs>
      {page.gradients.map((gradient) => (
        <linearGradient
          key={gradient.id}
          id={gradient.id}
          gradientUnits="userSpaceOnUse"
          x1={gradient.x1}
          y1={gradient.y1}
          x2={gradient.x2}
          y2={gradient.y2}
        >
          <stop offset="0%" stopColor={gradient.startColor} stopOpacity={gradient.startOpacity} />
          <stop offset="100%" stopColor={gradient.endColor} stopOpacity={gradient.endOpacity} />
        </linearGradient>
      ))}
      {page.shadows.map((shadow) => (
        <filter
          key={shadow.id}
          id={shadow.id}
          x="-50%"
          y="-50%"
          width="200%"
          height="200%"
          colorInterpolationFilters="sRGB"
        >
          {/* CSS's blur radius is twice the Gaussian's standard deviation, so a shadow of
              `blurPt` blurs exactly as the PDF painter's grown silhouette does. The default
              filter region (±10% / 120%) would clip a wide blur, hence the room above. */}
          <feDropShadow
            dx={shadow.offsetXPt}
            dy={shadow.offsetYPt}
            stdDeviation={shadow.blurPt / 2}
            floodColor={shadow.color}
            floodOpacity={shadow.opacity}
          />
        </filter>
      ))}
    </defs>
  );
}

/**
 * `filter="url(#…)"` for one object's shadow (#223), or `undefined` when it has none — an object
 * without a shadow must emit no `filter` attribute at all, not `filter="none"`.
 */
function shadowFilter(page: SvgPageModel, shadow: SvgShadowValue | null): string | undefined {
  const id = shadowFilterId(page, shadow);
  return id === null ? undefined : `url(#${id})`;
}

function svgBox(box: SvgBox): { x: number; y: number; width: number; height: number } {
  return { x: box.x, y: box.y, width: box.width, height: box.height };
}

function transformFor(rotationDeg: number, cx: number, cy: number): string | undefined {
  return rotationDeg === 0 ? undefined : `rotate(${rotationDeg} ${cx} ${cy})`;
}

/**
 * The transform for an image frame: a rotation about the box centre, with the frame's mirror
 * (#483) nested inside it.
 *
 * A flip mirrors the frame's content about its own centre, so the box maps onto itself and only
 * the raster/SVG inside it moves. Nesting the mirror inside the rotation is the same order the PDF
 * exporter emits (`translate(centre) rotate scale`) and the order `placeObjectPoint` bakes for the
 * point-based shapes, so a flipped, rotated frame is oriented identically in both.
 */
function imageTransform(model: SvgImageModel): string | undefined {
  const cx = model.box.x + model.box.width / 2;
  const cy = model.box.y + model.box.height / 2;
  const parts: string[] = [];
  const rotation = transformFor(model.rotationDeg, cx, cy);
  if (rotation !== undefined) parts.push(rotation);
  const sx = model.flipX === true ? -1 : 1;
  const sy = model.flipY === true ? -1 : 1;
  if (sx !== 1 || sy !== 1) {
    parts.push(`translate(${cx} ${cy})`, `scale(${sx} ${sy})`, `translate(${-cx} ${-cy})`);
  }
  return parts.length === 0 ? undefined : parts.join(" ");
}

/** What one painted object exposes to the accessibility tree as an option of the canvas list (#40, A8). */
interface SvgObjectA11y {
  readonly id: string;
  readonly role: "option";
  readonly "aria-label": string;
  readonly "aria-selected": boolean;
}

/** Resolves the a11y props for an object id; `undefined` for a canvas that is one picture. */
type ObjectA11yLookup = ((objectId: string) => SvgObjectA11y) | undefined;

/** Renders one text frame: its optional fill/stroke box, then every line and decoration. */
function renderText(
  model: SvgTextModel,
  key: string,
  hideGlyphs: boolean,
  page: SvgPageModel,
  a11y?: SvgObjectA11y,
) {
  // The shadow belongs to the frame's box silhouette (#223): the filter sits on the painted box
  // rect, not on the `<g>`, so the glyphs are not doubled into the shadow.
  const filter = shadowFilter(page, model.shadow ?? null);
  const boxed = model.fill !== null || model.gradient !== null;
  return (
    <g
      key={key}
      data-object-id={model.id}
      data-testid={`object-${model.id}`}
      data-editing={hideGlyphs ? "true" : undefined}
      {...a11y}
      transform={transformFor(
        model.rotationDeg,
        model.box.x + model.box.width / 2,
        model.box.y + model.box.height / 2,
      )}
    >
      {boxed && (
        <rect
          {...svgBox(model.box)}
          fill={fillValue(model.fill, model.gradient)}
          fillOpacity={fillOpacity(model.fill, model.gradient)}
          filter={filter}
        />
      )}
      {model.stroke !== null && model.strokeWidthPt > 0 && (
        <rect
          {...svgBox(model.box)}
          fill="none"
          stroke={model.stroke.color}
          strokeOpacity={model.stroke.opacity}
          strokeWidth={model.strokeWidthPt}
          filter={boxed ? undefined : filter}
        />
      )}
      {!hideGlyphs &&
        model.lines.map((line, lineIndex) => (
          <g key={`line-${lineIndex}`}>
            {line.runs.map((run, runIndex) => (
              <text
                key={`run-${runIndex}`}
                x={run.x}
                y={run.baselineY}
                fontFamily={run.fontFamily}
                fontWeight={run.fontWeight}
                fontStyle={run.fontStyle}
                fontSize={run.fontSizePt}
                letterSpacing={run.letterSpacingPt === 0 ? undefined : run.letterSpacingPt}
                fill={run.fill}
                fillOpacity={model.opacity}
                xmlSpace="preserve"
              >
                {run.text}
              </text>
            ))}
            {line.decorations.map((decoration, decorationIndex) => (
              <line
                key={`decoration-${decorationIndex}`}
                x1={decoration.xStartPt}
                x2={decoration.xEndPt}
                y1={decoration.yPt}
                y2={decoration.yPt}
                stroke={decoration.stroke}
                strokeWidth={decoration.thicknessPt}
              />
            ))}
          </g>
        ))}
    </g>
  );
}

/**
 * One table: cell fills first, then the border and the interior rules, then every cell's text.
 *
 * Each fill and the border already carry the object's alpha (`scalePaint` in the model), so no
 * group-level opacity is applied here; text uses `fillOpacity` like text frames. Coordinates are
 * the model's page-space numbers — nothing is measured in the browser.
 */
function renderTable(
  model: SvgTableModel,
  key: string,
  a11y?: SvgObjectA11y,
  editingCell?: { readonly row: number; readonly column: number } | null,
) {
  const border = model.border;
  return (
    <g
      key={key}
      data-object-id={model.id}
      data-testid={`object-${model.id}`}
      data-object-kind="table"
      {...a11y}
      transform={transformFor(
        model.rotationDeg,
        model.box.x + model.box.width / 2,
        model.box.y + model.box.height / 2,
      )}
    >
      {model.cells.map((cell) =>
        cell.fill === null ? null : (
          <rect
            key={`fill-${cell.row}-${cell.column}`}
            {...svgBox(cell.box)}
            fill={cell.fill.color}
            fillOpacity={cell.fill.opacity}
          />
        ),
      )}
      {border !== null && model.borderWidthPt > 0 && (
        <g data-testid={`table-grid-${model.id}`}>
          <rect
            {...svgBox(model.box)}
            fill="none"
            stroke={border.color}
            strokeOpacity={border.opacity}
            strokeWidth={model.borderWidthPt}
          />
          {model.columnLefts.slice(1).map((left, index) => (
            <line
              key={`col-rule-${index}`}
              x1={left}
              x2={left}
              y1={model.box.y}
              y2={model.box.y + model.box.height}
              stroke={border.color}
              strokeOpacity={border.opacity}
              strokeWidth={model.borderWidthPt}
            />
          ))}
          {model.rowTops.slice(1).map((top, index) => (
            <line
              key={`row-rule-${index}`}
              x1={model.box.x}
              x2={model.box.x + model.box.width}
              y1={top}
              y2={top}
              stroke={border.color}
              strokeOpacity={border.opacity}
              strokeWidth={model.borderWidthPt}
            />
          ))}
        </g>
      )}
      {model.cells
        // The cell being edited paints its draft text in the overlay instead (#168), exactly as
        // `editingObjectId` hides a frame's committed glyphs.
        .filter(
          (cell) =>
            editingCell === undefined ||
            editingCell === null ||
            cell.row !== editingCell.row ||
            cell.column !== editingCell.column,
        )
        .map((cell) =>
          cell.runs.map((run, runIndex) => (
            <text
              key={`text-${cell.row}-${cell.column}-${runIndex}`}
              x={run.x}
              y={run.baselineY}
              fontFamily={run.fontFamily}
              fontWeight={run.fontWeight}
              fontStyle={run.fontStyle}
              fontSize={run.fontSizePt}
              letterSpacing={run.letterSpacingPt === 0 ? undefined : run.letterSpacingPt}
              fill={run.fill}
              fillOpacity={model.opacity}
              xmlSpace="preserve"
            >
              {run.text}
            </text>
          )),
        )}
    </g>
  );
}

/** True when `point` (page points) lies inside a model box; rotated frames use their unrotated box. */
function boxContains(box: SvgBox, point: { readonly x: number; readonly y: number }): boolean {
  return (
    point.x >= box.x &&
    point.x <= box.x + box.width &&
    point.y >= box.y &&
    point.y <= box.y + box.height
  );
}

/** Maps a client point to page points through the SVG's own screen CTM (no DOM text measuring). */
function toPagePoint(svg: SVGSVGElement, clientX: number, clientY: number) {
  const matrix = svg.getScreenCTM();
  if (matrix === null) return { x: 0, y: 0 };
  const point = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse());
  return { x: point.x, y: point.y };
}

interface ImageObjectProps {
  readonly model: SvgImageModel;
  readonly assets: PageCanvasProps["assets"];
  /** `pdfPreviewKey` → rasterised page, for a frame over an `application/pdf` asset (#492). */
  readonly pdfUrls: Readonly<Record<string, string>>;
  readonly cropping: boolean;
  readonly onCropOffsets: PageCanvasProps["onCropOffsets"];
  readonly onCropScale: PageCanvasProps["onCropScale"];
  /** `url(#…)` of the frame's shadow filter (#223), or `undefined` for none. */
  readonly filter: string | undefined;
  /** Object-list semantics for the interactive canvas, or `undefined` for a picture. */
  readonly a11y?: SvgObjectA11y;
}

/**
 * One image frame. In crop mode it owns the drag-to-pan interaction (and a non-passive wheel
 * listener so pinch/ctrl-wheel zooms the image instead of the pasteboard); outside crop mode it is
 * purely painted geometry.
 */
function ImageObject({
  model,
  assets,
  pdfUrls,
  cropping,
  onCropOffsets,
  onCropScale,
  filter,
  a11y,
}: ImageObjectProps) {
  // A PDF frame paints the rasterised page the hook produced; a raster frame paints its blob URL.
  // The two never mix: `pdfPage` non-null means the asset is a PDF, and its blob URL would render
  // nothing in an `<image>`.
  const href =
    model.pdfPage === null
      ? assets?.[model.assetId]
      : pdfUrls[pdfPreviewKey(model.assetId, model.pdfPage.index)];
  const clipId = `opub-clip-${model.id}`;
  const groupRef = useRef<SVGGElement | null>(null);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    cropOffsetX: number;
    cropOffsetY: number;
  } | null>(null);

  const overflowX = Math.max(0, model.placed.width - model.box.width);
  const overflowY = Math.max(0, model.placed.height - model.box.height);
  // The frame border follows the mask: an ellipse for `circle`, a rounded rectangle for `rounded`
  // (or a non-zero radius), a plain rectangle otherwise. With no clip to apply the geometry is
  // still core's — the frame's own shape never comes from a second radius derivation.
  const outline =
    model.clipGeometry ??
    imageClipGeometry(model.box.width, model.box.height, model.maskShape, model.cornerRadiusPt);

  useEffect(() => {
    const group = groupRef.current;
    if (!cropping || group === null || onCropScale === undefined) return;
    const onWheel = (event: WheelEvent) => {
      // The image is the crop target: zoom it, and keep the pasteboard from panning/zooming.
      event.preventDefault();
      event.stopPropagation();
      const next = Math.max(1, model.scale * Math.exp(-event.deltaY * 0.002));
      onCropScale(model.id, next);
    };
    group.addEventListener("wheel", onWheel, { passive: false });
    return () => group.removeEventListener("wheel", onWheel);
  }, [cropping, model.id, model.scale, onCropScale]);

  const onPointerDown = (event: ReactPointerEvent<SVGGElement>) => {
    if (!cropping || event.button !== 0) return;
    const svg = event.currentTarget.ownerSVGElement;
    if (svg === null) return;
    event.stopPropagation();
    event.preventDefault();
    const start = toPagePoint(svg, event.clientX, event.clientY);
    dragRef.current = {
      startX: start.x,
      startY: start.y,
      cropOffsetX: model.cropOffsetX,
      cropOffsetY: model.cropOffsetY,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<SVGGElement>) => {
    const drag = dragRef.current;
    if (!cropping || drag === null || onCropOffsets === undefined) return;
    const svg = event.currentTarget.ownerSVGElement;
    if (svg === null) return;
    event.stopPropagation();
    const point = toPagePoint(svg, event.clientX, event.clientY);
    onCropOffsets(model.id, {
      cropOffsetX: panCropOffset(drag.cropOffsetX, point.x - drag.startX, overflowX),
      cropOffsetY: panCropOffset(drag.cropOffsetY, point.y - drag.startY, overflowY),
    });
  };

  const endDrag = (event: ReactPointerEvent<SVGGElement>) => {
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return (
    <g
      ref={groupRef}
      data-object-id={model.id}
      data-testid={`object-${model.id}`}
      data-cropping={cropping ? "true" : undefined}
      {...a11y}
      transform={imageTransform(model)}
      style={cropping ? { cursor: "move", touchAction: "none" } : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      {model.clipGeometry !== null && (
        <clipPath id={clipId} data-testid={`image-clip-${model.id}`}>
          {clipOutline(model.clipGeometry, model.box)}
        </clipPath>
      )}
      {href !== undefined && (
        <image
          href={href}
          {...svgBox(model.placed)}
          preserveAspectRatio="none"
          opacity={model.opacity}
          filter={filter}
          clipPath={model.clipGeometry !== null ? `url(#${clipId})` : undefined}
          data-testid="image-frame"
          data-asset-id={model.assetId}
        />
      )}
      {cropping && (
        <rect
          data-testid="image-crop-outline"
          {...svgBox(model.box)}
          fill="none"
          stroke="#fbbf24"
          strokeWidth={1}
          strokeDasharray="4 3"
          pointerEvents="none"
        />
      )}
      {model.stroke !== null && model.strokeWidthPt > 0 && (
        <g data-testid={`image-frame-border-${model.id}`}>
          {clipOutline(outline, model.box, {
            fill: "none",
            stroke: model.stroke.color,
            strokeOpacity: model.stroke.opacity,
            strokeWidth: model.strokeWidthPt,
          })}
        </g>
      )}
    </g>
  );
}

/** Renders one page object, dispatching on its kind. */
function renderObject(
  object: SvgObjectModel,
  index: number,
  page: SvgPageModel,
  assets: PageCanvasProps["assets"],
  pdfUrls: Readonly<Record<string, string>>,
  crop: Pick<PageCanvasProps, "cropObjectId" | "onCropOffsets" | "onCropScale">,
  editingObjectId: string | null,
  editingCell: PageCanvasProps["editingCell"],
  lookup: ObjectA11yLookup,
) {
  const key = `object-${index}`;
  const filter = object.kind === "table" ? undefined : shadowFilter(page, object.shadow ?? null);
  // The object-list semantics for this object (#40, A8) — `undefined` on a canvas that is one
  // picture, which is why every branch spreads it rather than branching on it twice.
  const a11y = lookup?.(object.id);

  switch (object.kind) {
    case "text":
      return renderText(object, key, object.id === editingObjectId, page, a11y);
    case "table":
      return renderTable(
        object,
        key,
        a11y,
        editingCell !== null && editingCell !== undefined && editingCell.objectId === object.id
          ? editingCell
          : null,
      );
    case "image":
      return (
        <ImageObject
          key={key}
          model={object}
          assets={assets}
          pdfUrls={pdfUrls}
          cropping={crop.cropObjectId === object.id}
          onCropOffsets={crop.onCropOffsets}
          onCropScale={crop.onCropScale}
          filter={filter}
          a11y={a11y}
        />
      );
    case "rect":
      return (
        <rect
          key={key}
          data-object-id={object.id}
          data-testid={`object-${object.id}`}
          {...a11y}
          {...svgBox(object.box)}
          rx={object.cornerRadiusPt}
          ry={object.cornerRadiusPt}
          transform={transformFor(
            object.rotationDeg,
            object.box.x + object.box.width / 2,
            object.box.y + object.box.height / 2,
          )}
          fill={fillValue(object.fill, object.gradient)}
          fillOpacity={fillOpacity(object.fill, object.gradient)}
          stroke={object.stroke?.color ?? "none"}
          strokeOpacity={object.stroke?.opacity}
          strokeWidth={object.stroke === null ? undefined : object.strokeWidthPt}
          strokeDasharray={object.dash?.join(" ")}
          opacity={object.opacity}
          filter={filter}
          fillRule="nonzero"
        />
      );
    case "ellipse":
      return (
        <ellipse
          key={key}
          data-object-id={object.id}
          data-testid={`object-${object.id}`}
          {...a11y}
          cx={object.cx}
          cy={object.cy}
          rx={object.rx}
          ry={object.ry}
          transform={transformFor(object.rotationDeg, object.cx, object.cy)}
          fill={fillValue(object.fill, object.gradient)}
          fillOpacity={fillOpacity(object.fill, object.gradient)}
          stroke={object.stroke?.color ?? "none"}
          strokeOpacity={object.stroke?.opacity}
          strokeWidth={object.stroke === null ? undefined : object.strokeWidthPt}
          strokeDasharray={object.dash?.join(" ")}
          opacity={object.opacity}
          filter={filter}
        />
      );
    case "line":
      return (
        <line
          key={key}
          data-object-id={object.id}
          data-testid={`object-${object.id}`}
          {...a11y}
          x1={object.x1}
          y1={object.y1}
          x2={object.x2}
          y2={object.y2}
          stroke={object.stroke?.color ?? "none"}
          strokeOpacity={object.stroke?.opacity}
          strokeWidth={object.strokeWidthPt}
          strokeLinecap="butt"
          opacity={object.opacity}
          filter={filter}
        />
      );
    case "polygon":
      return (
        <polygon
          key={key}
          data-object-id={object.id}
          data-testid={`object-${object.id}`}
          {...a11y}
          points={object.points.map((point) => `${point.x},${point.y}`).join(" ")}
          fill={fillValue(object.fill, object.gradient)}
          fillOpacity={fillOpacity(object.fill, object.gradient)}
          stroke={object.stroke?.color ?? "none"}
          strokeOpacity={object.stroke?.opacity}
          strokeWidth={object.stroke === null ? undefined : object.strokeWidthPt}
          opacity={object.opacity}
          filter={filter}
        />
      );
  }
}

/** `@font-face` declarations for the faces this page model draws with. */
function fontCss(
  page: SvgPageModel,
  fonts: ReturnType<typeof layoutToSvgModel>["fonts"],
  fontUrlFor: (file: string) => string,
): string {
  const used = new Set(
    page.objects.flatMap((object) => {
      if (object.kind === "text") {
        return object.lines.flatMap((line) => line.runs.map((run) => run.faceFile));
      }
      if (object.kind === "table") {
        return object.cells.flatMap((cell) => cell.runs.map((run) => run.faceFile));
      }
      return [];
    }),
  );
  return fonts
    .filter((face) => used.has(face.file))
    .map(
      (face) =>
        `@font-face{font-family:"${face.family}";font-weight:${face.weight};font-style:${face.style};src:url("${fontUrlFor(face.file)}") format("truetype");}`,
    )
    .join("");
}

/** Renders one page as an SVG element with a viewBox in points. */
export function PageCanvas({
  document: doc,
  layout,
  registry,
  pageIndex = 0,
  fontUrlFor = DEFAULT_FONT_URL,
  assets,
  pixelWidth,
  pixelHeight,
  showGuides = true,
  showBleed = true,
  overflowVisible = false,
  cropObjectId = null,
  editingObjectId = null,
  editingCell = null,
  onTextDoubleClick,
  onCropOffsets,
  onCropScale,
  onCropDone,
  objectSelection,
  className,
  "aria-label": ariaLabel = "Page canvas",
}: PageCanvasProps) {
  const model = useMemo(
    () =>
      layoutToSvgModel(doc, layout, {
        advanceAtUnitSize: registryAdvanceAtUnitSize(registry),
        includeBleed: showBleed,
      }),
    [doc, layout, registry, showBleed],
  );

  /**
   * The page model this canvas paints, resolved once: the PDF-preview hook below has to run on
   * every render (hooks are unconditional), so the `undefined` page is handled after the hooks
   * rather than by an early return above them (#492).
   */
  const pageModel = model.pages[pageIndex];
  const pageObjects = pageModel?.objects ?? NO_OBJECTS;
  /**
   * Rasterised pages of any `application/pdf` frame this page paints (#492). One hook call per
   * painted page, and it rasterises nothing until a PDF frame is actually on screen.
   */
  const pdfUrls = usePdfPageUrls(pageObjects);

  /**
   * The object-list lookup (#40, A8): one mapping from an object id to the props its painted
   * element carries, or `undefined` when the caller did not ask for object selection — thumbnails,
   * template previews, mail-merge previews and export all omit the prop and keep `role="img"`.
   *
   * Labels come from `objectLabel` over the *same* document the canvas painted, in the schema's
   * paint order (`pageObjectsFor` puts master objects first), so a master's text frame is named too
   * and nothing here measures text. A page index the document does not have yields no lookup; the
   * canvas then paints nothing, as before.
   */
  const objectA11y = useMemo<ObjectA11yLookup>(() => {
    if (objectSelection === undefined) return undefined;
    const docPage = doc.pages[pageIndex];
    if (docPage === undefined) return undefined;
    const context = { stories: doc.stories, assets: doc.assets };
    const labels = new Map(
      pageObjectsFor(doc, docPage).map((object): [string, string] => [
        object.id,
        objectLabel(object, context),
      ]),
    );
    const selected = new Set(objectSelection.selectedObjectIds);
    return (objectId: string): SvgObjectA11y => ({
      id: canvasObjectElementId(objectId),
      role: "option",
      "aria-label": labels.get(objectId) ?? objectId,
      "aria-selected": selected.has(objectId),
    });
  }, [doc, objectSelection, pageIndex]);

  useEffect(() => {
    if (cropObjectId === null || onCropDone === undefined) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        onCropDone();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cropObjectId, onCropDone]);

  /**
   * Double-click detection happens on `pointerdown`, captured at the window: the pasteboard sets
   * pointer capture on the first press, so Chromium retargets the following pointer events and
   * `dblclick` never reaches this SVG. A capture-phase listener still sees every press, and only
   * the second press inside the same text frame is consumed here — the first stays a normal
   * selection press, and the second can no longer start a pasteboard drag.
   */
  const svgRef = useRef<SVGSVGElement | null>(null);
  const lastPressRef = useRef<{ timeMs: number; x: number; y: number } | null>(null);
  useEffect(() => {
    if (onTextDoubleClick === undefined) return;
    const pageModel = model.pages[pageIndex];
    if (pageModel === undefined) return;
    const onPress = (event: PointerEvent) => {
      if (event.button !== 0) return;
      // A live session already owns presses inside its frame (word selection, caret drags).
      if (editingObjectId !== null) return;
      // Chrome that floats over the canvas is not the canvas (#273): the Replace/Crop pill sits
      // above a text frame, so two quick pill clicks (Crop, then Done) would otherwise read as a
      // double-click on the frame underneath and start an inline edit, dropping the selection the
      // pill is anchored to.
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('[data-testid="image-quick-pill"]') !== null
      ) {
        lastPressRef.current = null;
        return;
      }
      const svg = svgRef.current;
      if (svg === null) return;
      const point = toPagePoint(svg, event.clientX, event.clientY);
      if (!boxContains(pageModel.trimBox, point)) {
        lastPressRef.current = null;
        return;
      }
      const hit = topmostObjectAt(pageModel.objects, point);
      // Only the top-most object may claim the gesture: a text frame painted under a table, shape
      // or image must not open a frame session over it, or the table cell beneath can never be
      // entered (#168). When the top-most object is not text, leave the press alone — the
      // table-cell handler in PageView and the normal selection path still own it.
      if (hit === null || hit.kind !== "text") {
        lastPressRef.current = null;
        return;
      }
      const now = event.timeStamp;
      const last = lastPressRef.current;
      const isSecond =
        last !== null &&
        now - last.timeMs <= 400 &&
        Math.hypot(point.x - last.x, point.y - last.y) <= 6;
      if (!isSecond) {
        lastPressRef.current = { timeMs: now, x: point.x, y: point.y };
        return;
      }
      lastPressRef.current = null;
      event.preventDefault();
      event.stopPropagation();
      onTextDoubleClick(hit.id, point);
    };
    window.addEventListener("pointerdown", onPress, true);
    return () => window.removeEventListener("pointerdown", onPress, true);
  }, [editingObjectId, model, onTextDoubleClick, pageIndex]);

  const page = pageModel;
  if (page === undefined) return null;
  const aspect = page.viewBox.width / page.viewBox.height;
  const width = pixelWidth ?? Math.round(page.widthPt * (2 / 3));
  const height = pixelHeight ?? Math.round(width / aspect);
  const guides = showGuides ? page.guides : [];
  const bleed = showBleed ? page.bleedPt : 0;
  const css = fontCss(page, model.fonts, fontUrlFor);

  /**
   * Object selection (#40, A8): the page becomes a named group of `option` children, which is what
   * the pane's `aria-activedescendant` has to name. Without `objectSelection` the page is one
   * picture — the semantics every non-interactive caller (thumbnail, preview, export) still wants.
   */
  return (
    <svg
      aria-label={ariaLabel}
      role={objectSelection === undefined ? "img" : "group"}
      ref={svgRef}
      data-testid="page-canvas"
      className={className ?? "shadow-2xl"}
      width={width}
      height={height}
      viewBox={`${page.viewBox.x} ${page.viewBox.y} ${page.viewBox.width} ${page.viewBox.height}`}
      style={overflowVisible ? { overflow: "visible" } : undefined}
    >
      {css.length > 0 && <style>{css}</style>}
      {pageDefs(page)}
      {bleed > 0 && (
        <rect
          x={page.trimBox.x - bleed}
          y={page.trimBox.y - bleed}
          width={page.trimBox.width + bleed * 2}
          height={page.trimBox.height + bleed * 2}
          fill="#ffffff"
        />
      )}
      <rect
        x={page.trimBox.x}
        y={page.trimBox.y}
        width={page.trimBox.width}
        height={page.trimBox.height}
        fill="#ffffff"
      />
      {page.objects.map((object, index) =>
        renderObject(
          object,
          index,
          page,
          assets,
          pdfUrls,
          { cropObjectId, onCropOffsets, onCropScale },
          editingObjectId,
          editingCell,
          objectA11y,
        ),
      )}
      {guides.map((guide, index) =>
        guide.axis === "x" ? (
          <line
            key={`guide-${index}`}
            x1={guide.positionPt}
            x2={guide.positionPt}
            y1={page.trimBox.y}
            y2={page.trimBox.y + page.trimBox.height}
            stroke={GUIDE_COLOR}
            strokeOpacity={guide.margin ? 0.25 : 0.6}
            strokeWidth={0.5}
          />
        ) : (
          <line
            key={`guide-${index}`}
            x1={page.trimBox.x}
            x2={page.trimBox.x + page.trimBox.width}
            y1={guide.positionPt}
            y2={guide.positionPt}
            stroke={GUIDE_COLOR}
            strokeOpacity={guide.margin ? 0.25 : 0.6}
            strokeWidth={0.5}
          />
        ),
      )}
      {bleed > 0 && (
        <rect
          x={page.trimBox.x - bleed}
          y={page.trimBox.y - bleed}
          width={page.trimBox.width + bleed * 2}
          height={page.trimBox.height + bleed * 2}
          fill="none"
          stroke="#f472b6"
          strokeOpacity={0.5}
          strokeWidth={0.5}
          strokeDasharray="4 4"
        />
      )}
    </svg>
  );
}
