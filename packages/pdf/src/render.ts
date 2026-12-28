/**
 * `exportToPdf` — paints a `LayoutResult` and the document's page objects into a PDF with pdf-lib.
 *
 * What this module owns:
 *
 *   - **Exact page geometry.** Every `doc.pages` entry becomes one PDF page whose MediaBox is
 *     `doc.pageSetup.widthPt × heightPt` (612 × 792 for US Letter). No scaling, no imposition.
 *   - **Placement from the layout result only.** Each `LayoutLine` is drawn at its absolute page
 *     coordinates; each `LayoutRun` is drawn at its own `x` on the line's baseline. The exporter
 *     never breaks, wraps, measures or re-flows a line — `packages/pdf/src` does not import the
 *     layout breaker (enforced by `test/no-linebreak.test.ts`).
 *   - **Z-order.** Each page is painted as one ordered list — the master's objects first (when the
 *     page names a master), then the page's own objects — in array order, which the schema defines
 *     as bottom-to-top. Text frames are painted at their own array position rather than in a
 *     second pass, so a shape that follows a text frame covers it. `objects.ts` owns the walk.
 *   - **The measured binaries.** Every run's `resolvedFace.file` is embedded, subset to the glyphs
 *     the document actually uses. The bytes come from the caller (`fonts` or `loadFont`), because
 *     `src/` must stay browser-safe and may not touch `node:fs`.
 *   - **The single flip.** All PDF y coordinates come from {@link toPdfY}; nothing else in the
 *     package subtracts a y value from a page height.
 *   - **Deterministic bytes.** Creation/modification dates are a fixed epoch unless the caller
 *     overrides `timestamp`, the trailer `/ID` is a fixed constant, fonts and images are embedded
 *     in sorted key order, and pdf-lib's internal object graph is walked in insertion order. The
 *     same document, layout and image bytes therefore serialise to byte-identical output.
 *
 * Frame fill and stroke are painted from the `TextFrameObject` the layout names, not invented from
 * the layout tree: `FrameLayout` carries text geometry only, so the object is looked up by
 * `frameId` on the page (including that page's master objects).
 */
import fontkit from "@pdf-lib/fontkit";
import {
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFString,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  rotateRadians,
  translate,
  type PDFFont,
  type PDFPage,
} from "pdf-lib";

import {
  hasGradientFill,
  type Document,
  type Page,
  type PageObject,
  type TextFrameObject,
} from "@opub/core";
import type { FrameLayout, LayoutLine, LayoutResult, TableLayout } from "@opub/layout";

import { toPdfY } from "./coords.js";
import type { ImageDownsampler, ImageOptimization } from "./imageOptimize.js";
import { annotatePageLinks } from "./links.js";
import {
  cropMarkSegments,
  DEFAULT_BLEED_PT,
  MARK_STROKE_WIDTH_PT,
  registrationMarkSegments,
  resolveMarkGeometry,
  type MarkGeometry,
  type PdfMarkOptions,
} from "./marks.js";
import {
  embedImages,
  paintGradientFill,
  paintObjects,
  paintSoftShadow,
  parseColor,
  type PdfImageLoader,
  type PdfImageSource,
  type PdfWarningHandler,
} from "./objects.js";
import { resetTracking, runTracking } from "./tracking.js";
import {
  artifactMarkedContent,
  createStructureTree,
  endMarkedContent,
  paragraphMarkedContent,
  paragraphStyleContext,
  textBlockElementTag,
  textBlocks,
  type TaggedTableCell,
  type TextBlockContext,
} from "./tags.js";

/** A font binary: raw bytes as carried by a `.opub` asset or read from disk by the caller. */
export type PdfFontBytes = Uint8Array | ArrayBuffer;

/** Loads one face file named by `LayoutRun.resolvedFace.file`. */
export type PdfFontLoader = (file: string) => PdfFontBytes | Promise<PdfFontBytes>;

/** Preloaded font binaries keyed by the exact `resolvedFace.file` string. */
export type PdfFontSource =
  Readonly<Record<string, PdfFontBytes>> | ReadonlyMap<string, PdfFontBytes>;

/** Options for {@link exportToPdf}. Every field is optional; the defaults are deterministic. */
export interface PdfExportOptions {
  /**
   * Preloaded binaries, keyed by `resolvedFace.file`. Use this in a browser when the caller already
   * holds the bytes; otherwise pass {@link PdfExportOptions.loadFont}.
   */
  readonly fonts?: PdfFontSource;
  /** Loader invoked at most once per distinct face file that the visible text uses. */
  readonly loadFont?: PdfFontLoader;
  /**
   * Preloaded image bytes keyed by `ImageFrameObject.assetId`; see also
   * {@link PdfExportOptions.loadImage}. PNG and JPEG embed as rasters; `image/svg+xml` is
   * sanitised and painted as PDF vectors (see `svg.ts` for the supported subset).
   */
  readonly images?: PdfImageSource;
  /** Loader invoked once per distinct image asset id, in sorted asset-id order. */
  readonly loadImage?: PdfImageLoader;
  /**
   * Optional export-time image downsampling (M9.2). Opaque raster images whose placed size exceeds
   * `maxDpi` are re-encoded as JPEG at `jpegQuality`; SVG and transparent PNG assets stay
   * lossless. Source bytes are never mutated, so the `.opub` assets are unchanged.
   */
  readonly imageOptimization?: ImageOptimization;
  /** Raster backend for {@link PdfExportOptions.imageOptimization}; see `imageOptimizeNode.ts`. */
  readonly downsampleImage?: ImageDownsampler;
  /**
   * Receives one warning per skipped SVG construct (`svg-unsupported`) or refused SVG asset
   * (`svg-rejected`). Warnings never stop the export; nothing is reported for a clean document, so
   * determinism is unaffected.
   */
  readonly onWarning?: PdfWarningHandler;
  /** Document title; defaults to `doc.title`. */
  readonly title?: string;
  readonly author?: string;
  readonly subject?: string;
  readonly keywords?: readonly string[];
  /** Defaults to `"opub-pdf"`. */
  readonly creator?: string;
  /** Defaults to `"opub-pdf"`. */
  readonly producer?: string;
  /**
   * Fixed CreationDate/ModDate. Defaults to {@link PDF_EXPORT_TIMESTAMP_MS}. Passing a moving clock
   * makes the output non-deterministic; that is the caller's explicit choice.
   */
  readonly timestamp?: Date;
  /**
   * Print-production marks. All flags default to `false`, so a plain export is unchanged: MediaBox
   * equals the trim size, no TrimBox and no marks. See {@link PdfMarkOptions}.
   */
  readonly marks?: PdfMarkOptions;
  /**
   * Bleed distance in points, used only when `marks.bleed` is on. Defaults to 9 pt (0.125 in).
   * Expanding by bleed makes the MediaBox `trim + 2·bleed` and offsets the content by `bleed`.
   */
  readonly bleedPt?: number;
  /**
   * Write a basic structure tree (`/MarkInfo`, `/StructTreeRoot` with `Document → P`, `H1`–`H6`,
   * `L → LI`, `Figure` and `Table → TR → TD` elements). Defaults to `true`; set `false` for a
   * plain, untagged content stream — no `BDC`/`EMC` for text blocks or table cells and no structure
   * objects, which keeps the historical bytes. Tagging is intentionally limited: no list labels
   * (`/Lbl`), no `/TH`; see `tags.ts` for the full list of what is not covered.
   */
  readonly tagged?: boolean;
}

/**
 * The fixed PDF timestamp: 2000-01-01T00:00:00Z.
 *
 * A PDF that embeds "now" changes bytes on every export, which breaks the project's determinism
 * rule (same input → same output). A constant epoch gives readers a truthful "generated by a
 * deterministic export" value instead of a lie about the wall clock.
 */
export const PDF_EXPORT_TIMESTAMP_MS = Date.UTC(2000, 0, 1);

/**
 * Fixed 16-byte trailer `/ID`, reused for both entries. The document identity is "opub-pdf-layout"
 * — a constant, so the trailer never carries entropy or time.
 */
export const PDF_DOCUMENT_ID = "6f7075622d7064662d6c61796f7574" as const;

/**
 * Text colour falls back to black only when a caller hands in a layout result built before colour
 * was part of the run contract (`color` absent at runtime). A well-formed result always carries the
 * resolved string, painted as authored.
 */
const FALLBACK_TEXT_COLOR = "#000000";
const RULE_COLOR = rgb(0, 0, 0);

interface EmbeddedFace {
  readonly pdfFont: PDFFont;
}

/** Paints every page of `doc` from `layoutResult`. Never mutates either input. */
export async function exportToPdf(
  doc: Document,
  layoutResult: LayoutResult,
  options: PdfExportOptions = {},
): Promise<Uint8Array> {
  const layoutsByPage = indexFrameLayouts(doc, layoutResult);
  // The document's `bleedPt` is the default; an explicit option overrides it. A document value of
  // 0 means "no configured bleed" (the schema default), so the historical 9 pt default still
  // applies when `marks.bleed` is on and neither the document nor the caller names a distance.
  const bleedPt =
    options.bleedPt ?? (doc.pageSetup.bleedPt > 0 ? doc.pageSetup.bleedPt : DEFAULT_BLEED_PT);
  const geometry = resolveMarkGeometry(
    doc.pageSetup.widthPt,
    doc.pageSetup.heightPt,
    bleedPt,
    options.marks ?? {},
  );
  // Objects and text frames flip with the trim height and paint at raw x; the bleed offset is
  // applied once, as a leading graphics translate plus the flip-height adjustment below.
  const plainGeometry: MarkGeometry = { ...geometry, offsetXPt: 0, offsetYPt: 0 };

  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);

  const timestamp = options.timestamp ?? new Date(PDF_EXPORT_TIMESTAMP_MS);
  assertValidDate(timestamp);
  pdfDoc.setCreationDate(timestamp);
  pdfDoc.setModificationDate(timestamp);
  // Document metadata (#494) is the default; an explicit option still wins. Empty strings mean
  // "not authored", so the corresponding Info entry is omitted rather than written blank.
  const metadata = doc.metadata;
  const metadataTitle =
    metadata?.title !== undefined && metadata.title.length > 0 ? metadata.title : undefined;
  const metadataAuthor =
    metadata?.author !== undefined && metadata.author.length > 0 ? metadata.author : undefined;
  const metadataSubject =
    metadata?.subject !== undefined && metadata.subject.length > 0 ? metadata.subject : undefined;
  const metadataKeywords =
    metadata !== undefined && metadata.keywords.length > 0 ? metadata.keywords : undefined;
  pdfDoc.setTitle(options.title ?? metadataTitle ?? doc.title);
  pdfDoc.setCreator(options.creator ?? "opub-pdf");
  pdfDoc.setProducer(options.producer ?? "opub-pdf");
  const author = options.author ?? metadataAuthor;
  if (author !== undefined) pdfDoc.setAuthor(author);
  const subject = options.subject ?? metadataSubject;
  if (subject !== undefined) pdfDoc.setSubject(subject);
  const keywords = options.keywords ?? metadataKeywords;
  if (keywords !== undefined) pdfDoc.setKeywords([...keywords]);
  // The catalog's `/Lang` makes the language explicit for assistive technology. Written only when
  // metadata was authored, so a document without it exports exactly as it did before #494.
  if (metadata !== undefined) {
    pdfDoc.catalog.set(PDFName.of("Lang"), PDFString.of(metadata.language));
  }
  setFixedDocumentId(pdfDoc);
  // Structure tagging (#494): the tree is filled while the pages are painted, so it describes the
  // exact marked content that was emitted. `tagged: false` skips it entirely and leaves the
  // historical untagged content stream byte-for-byte.
  const structure = options.tagged === false ? undefined : createStructureTree();

  // Paragraph styles are resolved from the document, not the layout, so a block's element follows
  // the authored `styles.paragraph[styleId].name` / `.listType`. One resolver per story, built on
  // demand and memoised per paragraph index, so a frame painted on several pages reads it once.
  const styleContexts = new Map<string, TextBlockContext>();
  const styleContextFor = (storyId: string): TextBlockContext => {
    const existing = styleContexts.get(storyId);
    if (existing !== undefined) return existing;
    const created = paragraphStyleContext(doc, storyId);
    styleContexts.set(storyId, created);
    return created;
  };

  const pages = doc.pages.map(() => {
    const page = pdfDoc.addPage([geometry.mediaWidthPt, geometry.mediaHeightPt]);
    if (geometry.bleedPt > 0) {
      page.setTrimBox(
        geometry.trimBox.x,
        geometry.trimBox.y,
        geometry.trimBox.width,
        geometry.trimBox.height,
      );
    }
    return page;
  });
  // One ordered object list per page: master objects first, then the page's own objects.
  const pageObjects = doc.pages.map((page) => objectsOnPage(doc, page));
  // `{ kind: "page" }` links resolve by page id, once, before any page is painted.
  const pageIndexById = new Map<string, number>();
  doc.pages.forEach((page, pageIndex) => {
    if (!pageIndexById.has(page.id)) pageIndexById.set(page.id, pageIndex);
  });
  // Cell text is placed by the layout engine, keyed by the table it belongs to on each page.
  const tableLayoutsByPage = indexTableLayouts(doc, layoutResult);

  const faces = await embedFaces(
    pdfDoc,
    layoutsByPage,
    tableLayoutsByPage.flatMap((byId) => [...byId.values()]),
    options,
  );
  const images = await embedImages(pdfDoc, doc, pageObjects, options);
  // Cell runs name their own face (as body runs do), so the painter looks it up per run instead of
  // assuming one table face.
  const tableFaces = new Map<string, PDFFont>();
  for (const [file, face] of faces) tableFaces.set(file, face.pdfFont);

  const bled = geometry.offsetXPt !== 0 || geometry.offsetYPt !== 0;

  pages.forEach((page, pageIndex) => {
    const objects = pageObjects[pageIndex] ?? [];
    const layouts = layoutsByPage[pageIndex];

    // With bleed the sheet grows on all four sides: a leading translate moves every content
    // operator by the bleed in x and y, so objects and text frames keep their trim-space positions
    // inside the expanded MediaBox. Marks are drawn after the matching pop, in media coordinates.
    if (bled) {
      page.pushOperators(pushGraphicsState(), translate(geometry.offsetXPt, geometry.offsetYPt));
    }

    paintObjects(objects, {
      page,
      pageHeightPt: geometry.trimHeightPt,
      images,
      tableFaces,
      tableLayouts: tableLayoutsByPage[pageIndex] ?? new Map(),
      ...(structure === undefined
        ? {}
        : {
            tagFigure: (altText: string) => structure.beginFigure(pageIndex, altText),
            tagTable: (rows: readonly (readonly TaggedTableCell[])[], headerRows: number) =>
              structure.beginTable(pageIndex, rows, headerRows),
          }),
      drawTextFrame: (object, alpha, offsetX, offsetY) => {
        const layout = layouts?.get(object.id);
        // Every text frame the layout engine places has an entry here, including a frame nested in
        // a group (#356): layout baked the group origin into the line coordinates, so the lines are
        // already in page space. Only the frame box and rotation centre stay object-relative and
        // need the same origin added.
        if (layout === undefined) return;
        // The canvas rotates a text frame as one group about its centre; mirror that with a
        // translate/rotate/translate sandwich around the fill, the glyph runs and the stroke.
        const rotation = object.rotationDeg;
        const placed =
          offsetX === 0 && offsetY === 0
            ? object
            : { ...object, x: object.x + offsetX, y: object.y + offsetY };
        if (rotation !== 0) {
          const centreX = contentX(plainGeometry, placed.x + placed.width / 2);
          const centreY = contentY(plainGeometry, placed.y + placed.height / 2);
          page.pushOperators(
            pushGraphicsState(),
            translate(centreX, centreY),
            rotateRadians((-rotation * Math.PI) / 180),
            translate(-centreX, -centreY),
          );
        }
        drawFrameBox(page, plainGeometry, placed, alpha);
        // One structure element per paragraph block, wrapped in `BDC … EMC` with a page-local MCID
        // that the element references: `/P` by default, `/H1`–`/H6` for a heading style and
        // `/LI` (inside the `/L` the tree groups it into) for a list paragraph. Blocks come from
        // the layout's own `paragraphIndex`, so no boundary is inferred from spacing or geometry.
        for (const block of textBlocks(layout.lines, styleContextFor(object.storyId))) {
          if (block.lines.length === 0) continue;
          const mcid = structure?.beginTextBlock(pageIndex, block.tag);
          if (mcid !== undefined) {
            page.pushOperators(paragraphMarkedContent(mcid, textBlockElementTag(block.tag)));
          }
          for (const line of block.lines) drawLine(page, plainGeometry, line, faces, alpha);
          if (mcid !== undefined) page.pushOperators(endMarkedContent());
        }
        if (rotation !== 0) page.pushOperators(popGraphicsState());
      },
    });

    if (bled) page.pushOperators(popGraphicsState());

    // Hyperlink annotations (#486): object and run bounds are already resolved, so this only maps
    // those bounds into PDF user space and appends the `/Annots` entries for this page.
    annotatePageLinks({
      pdfDoc,
      page,
      objects,
      frameLayouts: layouts ?? new Map(),
      pages,
      pageIndexById,
      pageHeightPt: geometry.trimHeightPt,
      offsetXPt: geometry.offsetXPt,
      offsetYPt: geometry.offsetYPt,
    });

    // Marks are painted last, after every content operator, so nothing the layout placed can cover
    // them; their coordinates are all outside the trim box, so they cannot cover content either.
    // When tagging is on they are page furniture, not content: one `/Artifact BMC … EMC` sequence
    // encloses every mark on the page and registers no MCID, matching how shapes are wrapped. A
    // page with no marks paints no wrapper, and with tagging off no operator is added, so the
    // historical untagged content stream stays byte-for-byte.
    const marks = options.marks ?? {};
    const tagging = structure !== undefined && (marks.crop === true || marks.registration === true);
    if (tagging) page.pushOperators(artifactMarkedContent());
    drawMarks(page, geometry, marks);
    if (tagging) page.pushOperators(endMarkedContent());
  });

  structure?.finish(pdfDoc);
  return pdfDoc.save();
}

/** Objects painted for one page, bottom-to-top: the master's objects, then the page's own. */
function objectsOnPage(doc: Document, page: Page): readonly PageObject[] {
  const masterId = page.masterPageId;
  const master =
    masterId === null || masterId === undefined ? undefined : doc.masterPages[masterId];
  return master === undefined ? page.objects : [...master.objects, ...page.objects];
}

/**
 * Whether `id` names a text object on this page, descending into groups the same way layout does
 * (#356): a grouped frame is laid out at the accumulated group origin, so its layout entry is
 * expected here and must not be rejected as orphaned.
 */
function hasTextObject(objects: readonly PageObject[], id: string): boolean {
  for (const object of objects) {
    if (object.type === "text" && object.id === id) return true;
    if (object.type === "group" && hasTextObject(object.children, id)) return true;
  }
  return false;
}

/**
 * Validates every `FrameLayout` against the page it names and indexes it by `pageIndex` + frame id.
 *
 * A master-page frame is laid out once per page that paints it, so the frame id alone is not a key;
 * `(pageIndex, frameId)` is. Hidden frames stay in the index (their object is skipped during the
 * paint walk, which is what `visible: false` means in the document model).
 */
function indexFrameLayouts(doc: Document, layoutResult: LayoutResult): Map<string, FrameLayout>[] {
  const byPage: Map<string, FrameLayout>[] = doc.pages.map(() => new Map<string, FrameLayout>());

  for (const layout of layoutResult.frames) {
    const pageIndex = layout.pageIndex;
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= doc.pages.length) {
      throw new Error(
        `LayoutResult frame "${layout.frameId}" points at page ${pageIndex}, but the document has ${doc.pages.length} page(s)`,
      );
    }
    const page = doc.pages[pageIndex] as Page;
    const onPage = hasTextObject(objectsOnPage(doc, page), layout.frameId);
    if (!onPage) {
      throw new Error(
        `LayoutResult frame "${layout.frameId}" has no text object on page ${pageIndex}`,
      );
    }
    byPage[pageIndex]?.set(layout.frameId, layout);
  }

  return byPage;
}

/**
 * Indexes `LayoutResult.tables` by page and table id.
 *
 * The layout engine places cell text; the exporter only paints it. A table layout that names a page
 * outside the document is an error, the same rule `indexFrameLayouts` applies to frames.
 */
function indexTableLayouts(doc: Document, layoutResult: LayoutResult): Map<string, TableLayout>[] {
  const byPage: Map<string, TableLayout>[] = doc.pages.map(() => new Map<string, TableLayout>());
  for (const table of layoutResult.tables) {
    const pageIndex = table.pageIndex;
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= doc.pages.length) {
      throw new Error(
        `LayoutResult table "${table.tableId}" points at page ${pageIndex}, but the document has ${doc.pages.length} page(s)`,
      );
    }
    byPage[pageIndex]?.set(table.tableId, table);
  }
  return byPage;
}

/** Embeds each used face file once, in sorted file order, subset to the glyphs drawn. */
async function embedFaces(
  pdfDoc: PDFDocument,
  layoutsByPage: readonly (ReadonlyMap<string, FrameLayout> | undefined)[],
  tableLayoutsByPage: readonly TableLayout[],
  options: PdfExportOptions,
): Promise<Map<string, EmbeddedFace>> {
  const files = new Set<string>();
  // Table cell runs name their own face, exactly like body runs: embed each one the layout used.
  for (const tableLayout of tableLayoutsByPage) {
    for (const cell of tableLayout.cells) {
      for (const run of cell.runs) {
        if (run.text.length > 0) files.add(run.resolvedFace.file);
      }
    }
  }
  for (const layouts of layoutsByPage) {
    if (layouts === undefined) continue;
    for (const layout of layouts.values()) {
      for (const line of layout.lines) {
        for (const run of line.runs) {
          if (run.text.length > 0) files.add(run.resolvedFace.file);
        }
      }
    }
  }
  const faces = new Map<string, EmbeddedFace>();
  for (const file of [...files].sort()) {
    const bytes = await resolveFontBytes(file, options);
    const pdfFont = await pdfDoc.embedFont(bytes, { subset: true });
    faces.set(file, { pdfFont });
  }
  return faces;
}

async function resolveFontBytes(file: string, options: PdfExportOptions): Promise<PdfFontBytes> {
  const preloaded = lookupFont(options.fonts, file);
  if (preloaded !== undefined) return preloaded;
  if (options.loadFont !== undefined) return options.loadFont(file);
  throw new Error(
    `exportToPdf needs font bytes for "${file}": pass options.fonts (preloaded) or options.loadFont`,
  );
}

function lookupFont(source: PdfFontSource | undefined, file: string): PdfFontBytes | undefined {
  if (source === undefined) return undefined;
  const maybeMap = source as ReadonlyMap<string, PdfFontBytes>;
  if (typeof maybeMap.get === "function") return maybeMap.get(file);
  return (source as Readonly<Record<string, PdfFontBytes>>)[file];
}

function contentX(geometry: MarkGeometry, xPt: number): number {
  return xPt + geometry.offsetXPt;
}

/**
 * Trim-space y (top-left origin, +y down) → PDF y. This is the single documented flip
 * ({@link toPdfY}) applied to the *trim* height, then shifted up by the bleed distance. Expanding
 * the MediaBox grows the sheet symmetrically, so a trim point lands `bleed` above its un-bled PDF y.
 */
function contentY(geometry: MarkGeometry, yPt: number): number {
  return toPdfY(geometry.trimHeightPt, yPt) + geometry.offsetYPt;
}

function drawMarks(page: PDFPage, geometry: MarkGeometry, marks: PdfMarkOptions): void {
  const segments = [
    ...(marks.crop === true ? cropMarkSegments(geometry) : []),
    ...(marks.registration === true ? registrationMarkSegments(geometry) : []),
  ];
  for (const segment of segments) {
    page.drawLine({
      start: { x: segment.x0, y: segment.y0 },
      end: { x: segment.x1, y: segment.y1 },
      thickness: MARK_STROKE_WIDTH_PT,
      color: RULE_COLOR,
    });
  }
}

function drawLine(
  page: PDFPage,
  geometry: MarkGeometry,
  line: LayoutLine,
  faces: ReadonlyMap<string, EmbeddedFace>,
  alpha = 1,
): void {
  const baselineY = contentY(geometry, line.baselineY);

  for (const run of line.runs) {
    const face = faces.get(run.resolvedFace.file);
    if (face === undefined) continue;
    const size = run.fontSizePt;
    if (!(size > 0)) continue;
    // The run's colour is layout's resolved value; the exporter never re-resolves style.
    const colour = parseColor(run.color ?? FALLBACK_TEXT_COLOR);
    // Tracking (#481): the run's own `letterSpacingPt`, measured by the engine, becomes `Tc` for
    // this `Tj` and is cleared straight after so the next run starts untracked.
    const tracking = runTracking(run.letterSpacingPt);
    if (tracking !== undefined) page.pushOperators(tracking);
    page.drawText(run.text, {
      x: contentX(geometry, run.x),
      y: baselineY,
      size,
      opacity: colour.opacity * alpha,
      font: face.pdfFont,
      color: colour.color,
    });
    if (tracking !== undefined) page.pushOperators(resetTracking());
  }

  for (const decoration of line.decorations) {
    const y = contentY(geometry, decoration.yPt);
    if (!(decoration.thicknessPt > 0)) continue;
    page.drawLine({
      start: { x: contentX(geometry, decoration.xStartPt), y },
      end: { x: contentX(geometry, decoration.xEndPt), y },
      thickness: decoration.thicknessPt,
      color: RULE_COLOR,
      opacity: alpha,
    });
  }
}

function drawFrameBox(
  page: PDFPage,
  geometry: MarkGeometry,
  frame: TextFrameObject,
  alpha = 1,
): void {
  const y = contentY(geometry, frame.y + frame.height);
  const box = {
    x: contentX(geometry, frame.x),
    y,
    width: frame.width,
    height: frame.height,
  };

  const fill =
    frame.fillColor === null || frame.fillColor === undefined
      ? undefined
      : parseColor(frame.fillColor);
  const gradient = hasGradientFill(frame.gradientFill) ? frame.gradientFill : undefined;

  const stroke =
    frame.strokeColor === null || frame.strokeColor === undefined || frame.strokeWidthPt <= 0
      ? undefined
      : parseColor(frame.strokeColor);
  // Same "nothing to paint" guard as the shape painters: a frame with no fill, no gradient and no
  // positive stroke returns before pdf-lib defaults a stroke to opaque black.
  if (fill === undefined && gradient === undefined && stroke === undefined) return;

  // The frame's box casts the shadow (#223), under the body the guard above just proved exists.
  paintSoftShadow({ page, pageHeightPt: geometry.trimHeightPt }, frame.shadow, alpha, {
    kind: "pdfRect",
    ...box,
    radiusPt: 0,
  });

  // A gradient takes precedence over `fillColor`; the solid fill is skipped when one is present.
  if (gradient !== undefined) {
    paintGradientFill({
      page,
      pageHeightPt: geometry.trimHeightPt,
      box: { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
      gradient,
      alpha,
      // The caller's translate/rotate/translate sandwich is already on the CTM for a rotated
      // frame, so the painted axis rotates with it and needs no second rotation here.
      rotationDeg: 0,
    });
  } else if (fill !== undefined) {
    page.drawRectangle({ ...box, color: fill.color, opacity: fill.opacity * alpha });
  }

  if (stroke !== undefined) {
    page.drawRectangle({
      ...box,
      borderColor: stroke.color,
      borderWidth: frame.strokeWidthPt,
      borderOpacity: stroke.opacity * alpha,
    });
  }
}

/** Parses `#RRGGBB` / `#RRGGBBAA` from the document model. Alpha becomes PDF opacity. */
function setFixedDocumentId(pdfDoc: PDFDocument): void {
  const id = PDFHexString.of(PDF_DOCUMENT_ID);
  pdfDoc.context.trailerInfo.ID = pdfDoc.context.obj([id, id]);
}

function assertValidDate(date: Date): void {
  if (!Number.isFinite(date.getTime())) {
    throw new Error(`PdfExportOptions.timestamp is not a valid Date (${String(date)})`);
  }
}
