/**
 * `PageThumbnail` — a miniature of one page in the Pages rail.
 *
 * A thumbnail is *paint only*. Its geometry comes from the same `LayoutResult` the pasteboard
 * painted (`layoutToSvgModel`, built once per document in {@link PagesRail}); nothing here measures
 * text, wraps a line or asks the font registry for an advance. The SVG's `viewBox` is the page in
 * points, so the whole page scales into the rail's 64 px box without a second layout path.
 *
 * Kept separate from `PageCanvas` on purpose: the pasteboard canvas is interactive and carries
 * `data-testid="page-canvas"`, while the rail renders sixteen of these beside it and only needs the
 * page's objects. Both read the same model, so a thumbnail can never disagree with the page.
 */
import { imageClipGeometry, type Document } from "@opub/core";
import type { LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { clipOutline } from "../canvas/clipShape.js";
import { pdfPreviewKey } from "../canvas/pdfPreview.js";
import { usePdfPageUrls } from "../canvas/usePdfPageUrls.js";
import {
  layoutToSvgModel,
  registryAdvanceAtUnitSize,
  type SvgBox,
  type SvgDocumentModel,
  type SvgFontFaceModel,
  type SvgImageModel,
  type SvgPageModel,
  type SvgPaint,
  type SvgTableModel,
  type SvgTextModel,
} from "../canvas/model.js";

/** Width of one rail thumbnail, in CSS px. */
export const PAGE_THUMBNAIL_WIDTH_PX = 64;

const DEFAULT_FONT_URL = (file: string): string => `/fonts/${file}`;

/** CSS pixel size of a thumbnail whose width is fixed, keeping the page's aspect ratio. */
export function thumbnailPixelSize(
  widthPt: number,
  heightPt: number,
  widthPx = PAGE_THUMBNAIL_WIDTH_PX,
): { width: number; height: number } {
  const width = Math.max(1, Math.round(widthPx));
  const height = widthPt > 0 ? Math.round((width * heightPt) / widthPt) : width;
  return { width, height: Math.max(1, height) };
}

/**
 * The renderable model for every page, built with the same registry the layout used.
 *
 * Memoise the result on `(document, layout, registry)` — `PagesRail` does — so a rail of sixteen
 * thumbnails rebuilds one model per document change instead of one per thumbnail.
 */
export function thumbnailSvgModel(
  document: Document,
  layout: LayoutResult,
  registry: FontRegistry,
): SvgDocumentModel {
  return layoutToSvgModel(document, layout, {
    advanceAtUnitSize: registryAdvanceAtUnitSize(registry),
    includeBleed: false,
  });
}

function svgBox(box: SvgBox): { x: number; y: number; width: number; height: number } {
  return { x: box.x, y: box.y, width: box.width, height: box.height };
}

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

/** `<defs>` for every `userSpaceOnUse` linear gradient on the page (#266). */
function gradientDefs(page: SvgPageModel) {
  if (page.gradients.length === 0) return null;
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
    </defs>
  );
}

function transformFor(rotationDeg: number, cx: number, cy: number): string | undefined {
  return rotationDeg === 0 ? undefined : `rotate(${rotationDeg} ${cx} ${cy})`;
}

function renderText(model: SvgTextModel, key: string) {
  return (
    <g
      key={key}
      data-object-id={model.id}
      transform={transformFor(
        model.rotationDeg,
        model.box.x + model.box.width / 2,
        model.box.y + model.box.height / 2,
      )}
    >
      {(model.fill !== null || model.gradient !== null) && (
        <rect
          {...svgBox(model.box)}
          fill={fillValue(model.fill, model.gradient)}
          fillOpacity={fillOpacity(model.fill, model.gradient)}
        />
      )}
      {model.lines.map((line, lineIndex) => (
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

function renderTable(model: SvgTableModel, key: string) {
  const border = model.border;
  return (
    <g
      key={key}
      data-object-id={model.id}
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
        <g>
          <rect
            {...svgBox(model.box)}
            fill="none"
            stroke={border.color}
            strokeOpacity={border.opacity}
            strokeWidth={model.borderWidthPt}
          />
          {model.columnLefts.slice(1).map((left, index) => (
            <line
              key={`col-${index}`}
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
              key={`row-${index}`}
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
      {model.cells.map((cell) =>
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

function renderImage(
  model: SvgImageModel,
  key: string,
  assets?: Readonly<Record<string, string>>,
  pdfUrls?: Readonly<Record<string, string>>,
) {
  // Same rule as the pasteboard canvas (#492): a PDF frame shows its rasterised page, a raster
  // frame its blob URL. Without this the rail would paint nothing for a placed PDF.
  const href =
    model.pdfPage === null
      ? assets?.[model.assetId]
      : pdfUrls?.[pdfPreviewKey(model.assetId, model.pdfPage.index)];
  const clipId = `thumb-clip-${model.id}`;
  // Same core geometry the pasteboard paints: this miniature never derives its own outline.
  const outline =
    model.clipGeometry ??
    imageClipGeometry(model.box.width, model.box.height, model.maskShape, model.cornerRadiusPt);
  return (
    <g
      key={key}
      data-object-id={model.id}
      transform={transformFor(
        model.rotationDeg,
        model.box.x + model.box.width / 2,
        model.box.y + model.box.height / 2,
      )}
    >
      {model.clipGeometry !== null && (
        <clipPath id={clipId}>{clipOutline(model.clipGeometry, model.box)}</clipPath>
      )}
      {href !== undefined && (
        <image
          href={href}
          {...svgBox(model.placed)}
          preserveAspectRatio="none"
          opacity={model.opacity}
          clipPath={model.clipGeometry !== null ? `url(#${clipId})` : undefined}
        />
      )}
      {model.stroke !== null && model.strokeWidthPt > 0 && (
        <g>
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

/** Paints one object, dispatching on its kind; only the geometry the model carries is drawn. */
function renderObject(
  object: SvgPageModel["objects"][number],
  index: number,
  assets?: Readonly<Record<string, string>>,
  pdfUrls?: Readonly<Record<string, string>>,
) {
  const key = `object-${index}`;

  switch (object.kind) {
    case "text":
      return renderText(object, key);
    case "table":
      return renderTable(object, key);
    case "image":
      return renderImage(object, key, assets, pdfUrls);
    case "rect":
      return (
        <rect
          key={key}
          data-object-id={object.id}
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
        />
      );
    case "ellipse":
      return (
        <ellipse
          key={key}
          data-object-id={object.id}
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
        />
      );
    case "line":
      return (
        <line
          key={key}
          data-object-id={object.id}
          x1={object.x1}
          y1={object.y1}
          x2={object.x2}
          y2={object.y2}
          stroke={object.stroke?.color ?? "none"}
          strokeOpacity={object.stroke?.opacity}
          strokeWidth={object.strokeWidthPt}
          strokeLinecap="butt"
          opacity={object.opacity}
        />
      );
    case "polygon":
      return (
        <polygon
          key={key}
          data-object-id={object.id}
          points={object.points.map((point) => `${point.x},${point.y}`).join(" ")}
          fill={fillValue(object.fill, object.gradient)}
          fillOpacity={fillOpacity(object.fill, object.gradient)}
          stroke={object.stroke?.color ?? "none"}
          strokeOpacity={object.stroke?.opacity}
          strokeWidth={object.stroke === null ? undefined : object.strokeWidthPt}
          opacity={object.opacity}
        />
      );
  }
}

/** `@font-face` declarations for exactly the faces this page's objects draw with. */
export function thumbnailFontCss(
  page: SvgPageModel,
  fonts: readonly SvgFontFaceModel[],
  fontUrlFor = DEFAULT_FONT_URL,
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

export interface PageThumbnailProps {
  /** The page model built by {@link thumbnailSvgModel}. */
  readonly page: SvgPageModel;
  /** Every face the document model may draw with; filtered per page. */
  readonly fonts: readonly SvgFontFaceModel[];
  /** CSS pixel width of the miniature. Defaults to {@link PAGE_THUMBNAIL_WIDTH_PX}. */
  readonly widthPx?: number;
  /** Asset id → image URL, so image frames paint in the miniature too. */
  readonly assets?: Readonly<Record<string, string>>;
  /** Draw the active page's thumbnail with a brighter frame. */
  readonly active?: boolean;
}

/**
 * One scaled page miniature.
 *
 * The SVG's `viewBox` is the page's trim box in points, so the browser scales every object into
 * the rail's fixed-width box — no per-thumbnail re-layout, no DOM measurement. `data-testid` is
 * deliberately not `page-canvas`: Playwright and the shell treat the pasteboard canvas as the
 * editable one, and sixteen rail minis must not inflate that count.
 */
export function PageThumbnail({
  page,
  fonts,
  widthPx = PAGE_THUMBNAIL_WIDTH_PX,
  assets,
  active = false,
}: PageThumbnailProps) {
  const { width, height } = thumbnailPixelSize(page.widthPt, page.heightPt, widthPx);
  const css = thumbnailFontCss(page, fonts);
  // A placed PDF paints its rasterised page here too (#492), so the rail's miniature matches the
  // pasteboard instead of showing an empty frame.
  const pdfUrls = usePdfPageUrls(page.objects);

  return (
    <svg
      aria-hidden="true"
      data-testid="page-thumbnail"
      width={width}
      height={height}
      viewBox={`${page.viewBox.x} ${page.viewBox.y} ${page.viewBox.width} ${page.viewBox.height}`}
      className="shrink-0 border bg-white"
      style={{
        borderColor: active ? "#818cf8" : "#737373",
        boxShadow: active ? "0 0 0 1px #818cf8" : undefined,
      }}
    >
      {css.length > 0 && <style>{css}</style>}
      {gradientDefs(page)}
      <rect
        x={page.trimBox.x}
        y={page.trimBox.y}
        width={page.trimBox.width}
        height={page.trimBox.height}
        fill="#ffffff"
      />
      {page.objects.map((object, index) => renderObject(object, index, assets, pdfUrls))}
    </svg>
  );
}
