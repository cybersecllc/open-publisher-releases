/**
 * `@opub/pdf` — renders a `LayoutResult` into PDF via pdf-lib.
 *
 * The exporter is intentionally dumb: it consumes the same absolute page coordinates the SVG
 * canvas draws and never breaks, wraps, or re-measures a line. See `render.ts` for the placement
 * rules and `coords.ts` for the single bottom-left flip. `@opub/layout` is imported for types only
 * — the renderer never pulls the line breaker into its runtime graph, which is what makes
 * layout/render parity true by construction.
 */

export { toPdfY } from "./coords.js";

export {
  BOOKLET_DEFAULT_GUTTER_PT,
  BOOKLET_DEFAULT_MARGIN_PT,
  exportBookletPdf,
  imposeBooklet,
  type BookletExportOptions,
} from "./impose.js";

export {
  exportToPdf,
  PDF_DOCUMENT_ID,
  PDF_EXPORT_TIMESTAMP_MS,
  type PdfExportOptions,
  type PdfFontBytes,
  type PdfFontLoader,
  type PdfFontSource,
} from "./render.js";

export {
  exportNupPdf,
  NUP_DEFAULT_COLS,
  NUP_DEFAULT_GUTTER_PT,
  NUP_DEFAULT_MARGIN_PT,
  NUP_DEFAULT_ROWS,
  nupLayout,
  type NupCutSegment,
  type NupExportOptions,
  type NupLayout,
  type NupLayoutOptions,
  type NupTile,
} from "./nup.js";

export {
  CROP_MARK_GAP_PT,
  CROP_MARK_LENGTH_PT,
  CROP_MARK_ROOM_PT,
  cropMarkSegments,
  DEFAULT_BLEED_PT,
  MARK_STROKE_WIDTH_PT,
  type MarkGeometry,
  type MarkSegment,
  type PdfMarkOptions,
  type PdfRect,
  REGISTRATION_ARM_PT,
  registrationMarkSegments,
  resolveMarkGeometry,
} from "./marks.js";
export {
  type EmbeddedImage,
  type PdfImageBytes,
  type PdfImageLoader,
  type PdfImageSource,
  type PdfWarning,
  type PdfWarningHandler,
} from "./objects.js";

export {
  assertImageOptimization,
  collectImageFrames,
  DEFAULT_IMAGE_JPEG_QUALITY,
  IMAGE_JPEG_QUALITY_MAX,
  IMAGE_JPEG_QUALITY_MIN,
  IMAGE_MAX_DPIS,
  ImageOptimizationError,
  maxPlacedSize,
  optimizeImageAsset,
  planImageDownsample,
  readRasterInfo,
  type ImageDownsampler,
  type ImageDownsampleTask,
  type ImageMaxDpi,
  type ImageOptimization,
  type OptimizeImageAssetInput,
  type OptimizedImage,
  type PlacedSize,
  type RasterInfo,
} from "./imageOptimize.js";

export {
  paintSvg,
  sanitizeSvg,
  SvgError,
  svgIntrinsicSize,
  type SvgColour,
  type SvgErrorCode,
  type SvgGeometry,
  type SvgPaint,
  type SvgPaintTarget,
  type SvgPoint,
  type SvgPreserveAspectRatio,
  type SvgSanitizeResult,
  type SvgScene,
  type SvgSegment,
  type SvgShape,
  type SvgViewBox,
  type SvgWarning,
} from "./svg.js";

/** Package identity, used by the app shell to prove workspace wiring. */
export const PDF_PACKAGE = "@opub/pdf" as const;
