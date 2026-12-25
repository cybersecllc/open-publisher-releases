/**
 * The SVG canvas module (#24): a React page renderer plus the pure model helpers it draws from.
 *
 * `PageCanvas` needs a `Document`, the engine's `LayoutResult` and the loaded `FontRegistry`; the
 * pure helpers (`layoutToSvgModel`, `fitImagePlacement`, `recoverFontSizePt`,
 * `registryAdvanceAtUnitSize`, `pageObjectsFor`) are importable in Node tests without a DOM.
 */
export { PageCanvas, type PageCanvasProps } from "./PageCanvas.js";
export { buildDemoCanvas, createDemoDocument, type DemoCanvasModel } from "./demo.js";
export {
  fitImagePlacement,
  layoutToSvgModel,
  pageObjectsFor,
  parsePaint,
  recoverFontSizePt,
  registryAdvanceAtUnitSize,
  type AdvanceAtUnitSize,
  type SvgBox,
  type SvgDecorationModel,
  type SvgDocumentModel,
  type SvgEllipseModel,
  type SvgFontFaceModel,
  type SvgGuideModel,
  type SvgImageModel,
  type SvgLineModel,
  type SvgLineShapeModel,
  type SvgModelOptions,
  type SvgObjectModel,
  type SvgPageModel,
  type SvgPaint,
  type SvgPoint,
  type SvgPolygonModel,
  type SvgRectModel,
  type SvgRunModel,
  type SvgShapeModel,
  type SvgTableCellModel,
  type SvgTableModel,
  type SvgTextModel,
} from "./model.js";
