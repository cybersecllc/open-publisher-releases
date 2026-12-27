/**
 * Document invariant validation — the cross-field and cross-object rules that the structural Zod
 * schema in `schema.ts` deliberately does not check (see `docs/DOCUMENT_SCHEMA.md` §3).
 *
 * The schema describes what each field *is*; this module checks how fields and objects *relate*:
 * linked-frame chain integrity, referential integrity between objects and the document's maps,
 * geometric sanity, table shape consistency and id uniqueness.
 *
 * `validateDocument` never throws: it returns every violation it finds so a caller can surface the
 * complete set of problems in one pass. `assertValidDocument` is the throwing convenience for load
 * paths that must refuse a broken document outright.
 *
 * A `Violation`'s `path` is an array of keys and numeric indices from the document root down to the
 * offending node (for example `["pages", 0, "objects", 3, "children", 1, "width"]`); use
 * `violationPathString` to render it in dotted form (`pages.0.objects.3.children.1.width`).
 *
 * Pure and browser-safe: no DOM, no node: APIs, no mutation of the input document.
 */

import type { AssetEntry, Document, ImageFrameObject, Link, PageObject } from "./schema.js";
import { MAX_GROUP_DEPTH, pdfPageIndexOf } from "./schema.js";

/** Every kind of invariant a document can violate. */
export type ViolationCode =
  | "bad-page-dimension"
  | "duplicate-page-id"
  | "missing-master-page"
  | "duplicate-object-id"
  | "bad-object-dimension"
  | "bad-opacity"
  | "bad-stroke-width"
  | "bad-cell-padding"
  | "bad-table-header-rows"
  | "missing-story"
  | "missing-asset"
  | "missing-character-style"
  | "missing-paragraph-style"
  | "missing-run-character-style"
  | "table-shape-mismatch"
  | "bad-table-span"
  | "bad-polygon-sides"
  | "missing-star-geometry"
  | "bad-star-points"
  | "bad-star-ratio"
  | "unpaintable-gradient"
  | "frame-cycle"
  | "dangling-frame-link"
  | "asymmetric-frame-link"
  | "frame-story-mismatch"
  | "id-key-mismatch"
  | "preview-asset-mime"
  | "duplicate-preview-asset"
  | "pdf-page-out-of-range"
  | "pdf-page-index-not-pdf"
  | "group-too-deep"
  | "dangling-link-target";

/** Path from the document root to the offending node: keys and numeric indices. */
export type ViolationPath = ReadonlyArray<string | number>;

/** One invariant violation. Never thrown: returned by `validateDocument`. */
export interface Violation {
  code: ViolationCode;
  path: ViolationPath;
  message: string;
}

/** A text frame, located in the document so link violations can report where they were found. */
interface FrameRef {
  id: string;
  path: ViolationPath;
  nextFrameId: string | null | undefined;
  prevFrameId: string | null | undefined;
  storyId: string;
}

/**
 * Renders a violation path in dotted form, e.g. `pages.0.objects.3.children.1.width`.
 * An empty path renders as `<root>`.
 */
export function violationPathString(path: ViolationPath): string {
  return path.length === 0 ? "<root>" : path.map(String).join(".");
}

/**
 * Checks a document against all invariants from `docs/DOCUMENT_SCHEMA.md` §3 plus the cross-field
 * rules the structural schema leaves to this layer.
 *
 * Never throws, regardless of how broken the input is: it returns the full list of violations, in
 * a deterministic order (styles, map-key/id agreement, story style references, then page setup,
 * then pages in order, then master pages, then the global linked-frame chain checks over every
 * frame from both). An empty array means the document satisfies every invariant.
 */
export function validateDocument(doc: Document): Violation[] {
  const violations: Violation[] = [];
  const frames: FrameRef[] = [];

  checkStyles(doc, violations);
  checkIdKeyAgreement(doc, violations);
  checkPreviewAssets(doc, violations);
  checkStoryStyles(doc, violations);
  checkPageSetup(doc, violations);

  // Link targets (#486): a `{ kind: "page" }` link is only meaningful when the page it names is
  // in this document. The scheme allowlist is a single-field rule and lives in `schema.ts`; what
  // page ids exist is document-wide, so it is checked here, after the ids are known.
  const pageIds = new Set<string>();
  for (const page of doc.pages) pageIds.add(page.id);

  const firstPageIndexById = new Map<string, number>();
  doc.pages.forEach((page, pageIndex) => {
    const firstIndex = firstPageIndexById.get(page.id);
    if (firstIndex !== undefined) {
      violations.push({
        code: "duplicate-page-id",
        path: ["pages", pageIndex],
        message: `Page id "${page.id}" is used more than once (first at ${violationPathString([
          "pages",
          firstIndex,
        ])})`,
      });
    } else {
      firstPageIndexById.set(page.id, pageIndex);
    }

    if (page.masterPageId !== undefined && page.masterPageId !== null) {
      if (!Object.hasOwn(doc.masterPages, page.masterPageId)) {
        violations.push({
          code: "missing-master-page",
          path: ["pages", pageIndex, "masterPageId"],
          message: `Page "${page.id}" references missing master page "${page.masterPageId}"`,
        });
      }
    }

    checkObjects(
      doc,
      page.objects,
      ["pages", pageIndex, "objects"],
      violations,
      frames,
      new Map(),
      1,
      pageIds,
    );
  });

  // Master pages carry text frames too, and a chain may run from a page frame onto a master frame,
  // so their frames join the same list before the global chain checks (issue #147).
  for (const [masterId, master] of Object.entries(doc.masterPages)) {
    checkObjects(
      doc,
      master.objects,
      ["masterPages", masterId, "objects"],
      violations,
      frames,
      new Map(),
      1,
      pageIds,
    );
  }

  // Run-level links (#486) live on stories, which are shared by every frame that flows them, so
  // they are checked once over the story graph rather than per frame.
  for (const [storyId, story] of Object.entries(doc.stories)) {
    story.paragraphs.forEach((paragraph, paragraphIndex) => {
      paragraph.runs.forEach((run, runIndex) => {
        checkLinkTarget(
          run.link,
          ["stories", storyId, "paragraphs", paragraphIndex, "runs", runIndex, "link"],
          pageIds,
          violations,
        );
      });
    });
  }

  checkFrameLinks(frames, violations);

  return violations;
}

/**
 * Throws an `Error` listing every invariant violation, formatted one per line, or returns silently
 * when the document is valid. Intended for load paths that must refuse a broken document.
 */
export function assertValidDocument(doc: Document): void {
  const violations = validateDocument(doc);
  if (violations.length === 0) return;

  const details = violations
    .map(
      (violation) =>
        `- ${violation.code} at ${violationPathString(violation.path)}: ${violation.message}`,
    )
    .join("\n");
  throw new Error(`Document violates invariants (${violations.length} found):\n${details}`);
}

// ---------------------------------------------------------------------------------------------
// Named styles: referential integrity of the style maps
// ---------------------------------------------------------------------------------------------

/**
 * A paragraph style may delegate character formatting to a named character style through
 * `characterStyleId`; that id must exist in `styles.character`. The structural schema only checks
 * the id's shape, so a document whose character style was dropped (or renamed) would otherwise
 * resolve through a warning at render time instead of being rejected on load.
 */
function checkStyles(doc: Document, violations: Violation[]): void {
  for (const [styleId, style] of Object.entries(doc.styles.paragraph)) {
    const characterStyleId = style.characterStyleId;
    if (characterStyleId === undefined) continue;
    if (!Object.hasOwn(doc.styles.character, characterStyleId)) {
      violations.push({
        code: "missing-character-style",
        path: ["styles", "paragraph", styleId, "characterStyleId"],
        message: `Paragraph style "${styleId}" references missing character style "${characterStyleId}"`,
      });
    }
  }
}

/**
 * A document carries at most one preview thumbnail, it is a PNG, and it is addressed by the
 * container's own `preview.png` entry (issue #472).
 *
 * The thumbnail is declared in `document.assets` — rather than left as an unverified root entry —
 * so its bytes are covered by an `AssetEntry.sha256` like every other asset and the reader refuses
 * a tampered preview with the same `asset-sha256-mismatch` code. Two declarations would collide on
 * that one container path, and a non-PNG cannot be rasterised back into the format's named entry,
 * so both are refused before a writer can produce an archive nobody can open.
 */
function checkPreviewAssets(doc: Document, violations: Violation[]): void {
  const previewIds = Object.keys(doc.assets)
    .filter((assetId) => doc.assets[assetId]?.role === "preview")
    .sort();
  previewIds.forEach((assetId, index) => {
    const entry = doc.assets[assetId]!;
    if (index > 0) {
      violations.push({
        code: "duplicate-preview-asset",
        path: ["assets", assetId],
        message: `Asset "${assetId}" declares the preview role, but "${previewIds[0]}" already does; a document has one preview.png`,
      });
    }
    if (entry.mimeType !== "image/png") {
      violations.push({
        code: "preview-asset-mime",
        path: ["assets", assetId, "mimeType"],
        message: `Preview asset "${assetId}" must be image/png (got "${entry.mimeType}"); preview.png is a PNG`,
      });
    }
  });
}

/**
 * Every entity lives in a map keyed by its own id (`stories`, `assets`, `masterPages`,
 * `styles.paragraph`, `styles.character`). A key that disagrees with the stored `id` makes the map
 * the authority for lookups while the object claims another identity — the two must be one value,
 * or a reference resolves to an object that calls itself something else (issue #147).
 */
function checkIdKeyAgreement(doc: Document, violations: Violation[]): void {
  const report = (map: Record<string, { id: string }>, path: ViolationPath, noun: string): void => {
    for (const [key, entity] of Object.entries(map)) {
      if (entity.id !== key) {
        violations.push({
          code: "id-key-mismatch",
          path: [...path, key],
          message: `${noun} stored under key "${key}" declares id "${entity.id}"; they must match`,
        });
      }
    }
  };

  report(doc.stories, ["stories"], "Story");
  report(doc.assets, ["assets"], "Asset");
  report(doc.styles.paragraph, ["styles", "paragraph"], "Paragraph style");
  report(doc.styles.character, ["styles", "character"], "Character style");
  report(doc.masterPages, ["masterPages"], "Master page");
}

/**
 * Paragraph and run `styleId`s must name an existing named style. The schema checks only the id's
 * shape, so a document whose style was deleted would otherwise reach the renderer, where the
 * cascade falls back to the defaults instead of the document being refused on load (issue #147).
 */
function checkStoryStyles(doc: Document, violations: Violation[]): void {
  for (const [storyId, story] of Object.entries(doc.stories)) {
    story.paragraphs.forEach((paragraph, paragraphIndex) => {
      if (
        paragraph.styleId !== undefined &&
        !Object.hasOwn(doc.styles.paragraph, paragraph.styleId)
      ) {
        violations.push({
          code: "missing-paragraph-style",
          path: ["stories", storyId, "paragraphs", paragraphIndex, "styleId"],
          message: `Paragraph ${paragraphIndex} of story "${storyId}" references missing paragraph style "${paragraph.styleId}"`,
        });
      }
      paragraph.runs.forEach((run, runIndex) => {
        if (run.styleId !== undefined && !Object.hasOwn(doc.styles.character, run.styleId)) {
          violations.push({
            code: "missing-run-character-style",
            path: ["stories", storyId, "paragraphs", paragraphIndex, "runs", runIndex, "styleId"],
            message: `Run ${runIndex} of paragraph ${paragraphIndex} in story "${storyId}" references missing character style "${run.styleId}"`,
          });
        }
      });
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Page setup
// ---------------------------------------------------------------------------------------------

function checkPageSetup(doc: Document, violations: Violation[]): void {
  const { widthPt, heightPt } = doc.pageSetup;
  if (!Number.isFinite(widthPt) || widthPt <= 0) {
    violations.push({
      code: "bad-page-dimension",
      path: ["pageSetup", "widthPt"],
      message: `Page width must be a finite number > 0 pt (got ${widthPt})`,
    });
  }
  if (!Number.isFinite(heightPt) || heightPt <= 0) {
    violations.push({
      code: "bad-page-dimension",
      path: ["pageSetup", "heightPt"],
      message: `Page height must be a finite number > 0 pt (got ${heightPt})`,
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Objects (recursing into groups; ids are unique per page/master page)
// ---------------------------------------------------------------------------------------------

function checkObjects(
  doc: Document,
  objects: PageObject[],
  basePath: ViolationPath,
  violations: Violation[],
  frames: FrameRef[],
  seenIds: Map<string, ViolationPath>,
  depth: number,
  pageIds: ReadonlySet<string>,
): void {
  objects.forEach((object, index) => {
    const path: ViolationPath = [...basePath, index];

    const firstPath = seenIds.get(object.id);
    if (firstPath !== undefined) {
      violations.push({
        code: "duplicate-object-id",
        path,
        message: `Object id "${object.id}" is used more than once on this page (first at ${violationPathString(firstPath)})`,
      });
    } else {
      seenIds.set(object.id, path);
    }

    checkObjectLink(object.link, [...path, "link"], pageIds, violations);
    checkObject(doc, object, path, violations);

    if (object.type === "text") {
      frames.push({
        id: object.id,
        path,
        nextFrameId: object.nextFrameId,
        prevFrameId: object.prevFrameId,
        storyId: object.storyId,
      });
    }

    if (object.type === "group") {
      // `MAX_GROUP_DEPTH` is enforced here as well as in the schema: `validateDocument` also runs
      // on documents assembled in memory, and it must keep its never-throws contract on a hostile
      // `children` chain. Past the limit the walk stops, so a 5 000-deep chain costs 64 frames
      // instead of overflowing the stack (issue #147).
      if (depth > MAX_GROUP_DEPTH) {
        violations.push({
          code: "group-too-deep",
          path,
          message: `Group nesting depth exceeds MAX_GROUP_DEPTH (${MAX_GROUP_DEPTH}); deeper children were not validated`,
        });
        return;
      }
      checkObjects(
        doc,
        object.children,
        [...path, "children"],
        violations,
        frames,
        seenIds,
        depth + 1,
        pageIds,
      );
    }
  });
}

/**
 * Checks one link's target (#486). A `url` link was already scheme-checked by the schema and is
 * not re-validated here; a `page` link names a page that must exist in this document.
 */
function checkLinkTarget(
  link: Link | undefined,
  path: ViolationPath,
  pageIds: ReadonlySet<string>,
  violations: Violation[],
): void {
  if (link === undefined || link.kind !== "page") return;
  if (pageIds.has(link.pageId)) return;
  violations.push({
    code: "dangling-link-target",
    path,
    message: `Link references missing page "${link.pageId}"`,
  });
}

/** @see checkLinkTarget — the object-level entry, kept named for symmetry with the run-level call. */
function checkObjectLink(
  link: Link | undefined,
  path: ViolationPath,
  pageIds: ReadonlySet<string>,
  violations: Violation[],
): void {
  checkLinkTarget(link, path, pageIds, violations);
}

function checkObject(
  doc: Document,
  object: PageObject,
  path: ViolationPath,
  violations: Violation[],
): void {
  checkDimensions(object, path, violations);
  checkCommonFields(object, path, violations);

  switch (object.type) {
    case "text":
      if (!Object.hasOwn(doc.stories, object.storyId)) {
        violations.push({
          code: "missing-story",
          path,
          message: `Text frame "${object.id}" references missing story "${object.storyId}"`,
        });
      }
      break;
    case "image":
      if (!Object.hasOwn(doc.assets, object.assetId)) {
        violations.push({
          code: "missing-asset",
          path,
          message: `Image frame "${object.id}" references missing asset "${object.assetId}"`,
        });
      } else {
        checkPlacedPdfPage(doc.assets[object.assetId]!, object, path, violations);
      }
      break;
    case "shape":
      if (object.shapeKind === "polygon" && object.polygonSides !== undefined) {
        if (!Number.isInteger(object.polygonSides) || object.polygonSides < 3) {
          violations.push({
            code: "bad-polygon-sides",
            path: [...path, "polygonSides"],
            message: `Polygon must have an integer number of sides >= 3 (got ${object.polygonSides})`,
          });
        }
      }
      if (object.shapeKind === "star") checkStarGeometry(object, path, violations);
      // A line/arrow is a stroked segment with no interior (both painters fall back from fill to
      // stroke), so a gradient fill on one would be accepted by the schema and paint nothing.
      if (
        (object.shapeKind === "line" || object.shapeKind === "arrow") &&
        object.gradientFill !== null &&
        object.gradientFill !== undefined
      ) {
        violations.push({
          code: "unpaintable-gradient",
          path: [...path, "gradientFill"],
          message: `Shape "${object.id}" is a ${object.shapeKind} and has no fill area, so its gradientFill cannot be painted`,
        });
      }
      break;
    case "table":
      checkTableShape(object, path, violations);
      break;
    case "group":
      break;
  }
}

/**
 * A placed PDF page must be a page that exists: `pdfPageIndex` is only meaningful when the
 * referenced asset is an `application/pdf` (the importer records `pdfPageCount` from the file), and
 * the index must fall inside that count. Both are relational — the bytes and the count live on the
 * asset while the index lives on the frame — so they are checked here, not in the zod layer.
 *
 * An absent `pdfPageIndex` means page 1 (`pdfPageIndexOf` returns 0), which is in range for every
 * PDF that has at least one page, so only an explicit index can fail the range check.
 */
function checkPlacedPdfPage(
  asset: AssetEntry,
  object: ImageFrameObject,
  path: ViolationPath,
  violations: Violation[],
): void {
  const index = pdfPageIndexOf(object);
  if (asset.mimeType !== "application/pdf") {
    if (object.pdfPageIndex !== undefined) {
      violations.push({
        code: "pdf-page-index-not-pdf",
        path: [...path, "pdfPageIndex"],
        message: `Image frame "${object.id}" sets pdfPageIndex, but asset "${asset.id}" is ${asset.mimeType}, not application/pdf`,
      });
    }
    return;
  }
  if (asset.pdfPageCount !== undefined && index >= asset.pdfPageCount) {
    violations.push({
      code: "pdf-page-out-of-range",
      path: [...path, "pdfPageIndex"],
      message: `Image frame "${object.id}" shows page ${index} of asset "${asset.id}", which declares ${asset.pdfPageCount} page${asset.pdfPageCount === 1 ? "" : "s"} (0-based indices 0..${asset.pdfPageCount - 1})`,
    });
  }
}

/**
 * Finite positive dimensions: every object needs width/height >= 1 pt, except lines and arrows,
 * where at most one axis may be exactly 0 (the other axis must still be >= 1 pt).
 */
function checkDimensions(object: PageObject, path: ViolationPath, violations: Violation[]): void {
  if (object.type === "shape" && (object.shapeKind === "line" || object.shapeKind === "arrow")) {
    if (
      !Number.isFinite(object.width) ||
      (object.width < 1 && !(object.width === 0 && object.height >= 1))
    ) {
      violations.push({
        code: "bad-object-dimension",
        path: [...path, "width"],
        message: `Line/arrow width must be >= 1 pt or exactly 0 when the height is >= 1 pt (got ${object.width})`,
      });
    }
    if (
      !Number.isFinite(object.height) ||
      (object.height < 1 && !(object.height === 0 && object.width >= 1))
    ) {
      violations.push({
        code: "bad-object-dimension",
        path: [...path, "height"],
        message: `Line/arrow height must be >= 1 pt or exactly 0 when the width is >= 1 pt (got ${object.height})`,
      });
    }
    return;
  }

  if (!Number.isFinite(object.width) || object.width < 1) {
    violations.push({
      code: "bad-object-dimension",
      path: [...path, "width"],
      message: `Object "${object.id}" width must be a finite number >= 1 pt (got ${object.width})`,
    });
  }
  if (!Number.isFinite(object.height) || object.height < 1) {
    violations.push({
      code: "bad-object-dimension",
      path: [...path, "height"],
      message: `Object "${object.id}" height must be a finite number >= 1 pt (got ${object.height})`,
    });
  }
}

function checkCommonFields(object: PageObject, path: ViolationPath, violations: Violation[]): void {
  if (!Number.isFinite(object.opacity) || object.opacity < 0 || object.opacity > 1) {
    violations.push({
      code: "bad-opacity",
      path: [...path, "opacity"],
      message: `Object "${object.id}" opacity must be within [0, 1] (got ${object.opacity})`,
    });
  }
  // Only stroked object kinds carry `strokeWidthPt`; tables use `borderWidthPt` (checked with the
  // table shape rules), groups carry neither.
  if (object.type === "text" || object.type === "image" || object.type === "shape") {
    if (!Number.isFinite(object.strokeWidthPt) || object.strokeWidthPt < 0) {
      violations.push({
        code: "bad-stroke-width",
        path: [...path, "strokeWidthPt"],
        message: `Object "${object.id}" strokeWidthPt must be >= 0 (got ${object.strokeWidthPt})`,
      });
    }
  }
}

/**
 * Star shapes (issue #51) must carry both geometry fields, and both must be usable:
 * `starPoints` an integer 3..50 and `starInnerRadiusRatio` a finite number strictly inside
 * `(0, 1)` — 0 collapses the star and 1 degenerates it into a polygon.
 * The schema already rejects out-of-range values on the way in; this check also catches documents
 * assembled in memory without going through `parseDocument`, and reports missing fields, which the
 * structural schema deliberately leaves optional (same policy as `polygonSides`).
 */
function checkStarGeometry(
  object: Extract<PageObject, { type: "shape" }>,
  path: ViolationPath,
  violations: Violation[],
): void {
  const { starPoints, starInnerRadiusRatio } = object;
  if (starPoints === undefined) {
    violations.push({
      code: "missing-star-geometry",
      path: [...path, "starPoints"],
      message: `Star "${object.id}" is missing starPoints (integer 3..50)`,
    });
  } else if (!Number.isInteger(starPoints) || starPoints < 3 || starPoints > 50) {
    violations.push({
      code: "bad-star-points",
      path: [...path, "starPoints"],
      message: `Star "${object.id}" starPoints must be an integer in 3..50 (got ${starPoints})`,
    });
  }
  if (starInnerRadiusRatio === undefined) {
    violations.push({
      code: "missing-star-geometry",
      path: [...path, "starInnerRadiusRatio"],
      message: `Star "${object.id}" is missing starInnerRadiusRatio (0 < r < 1)`,
    });
  } else if (
    !Number.isFinite(starInnerRadiusRatio) ||
    starInnerRadiusRatio <= 0 ||
    starInnerRadiusRatio >= 1
  ) {
    violations.push({
      code: "bad-star-ratio",
      path: [...path, "starInnerRadiusRatio"],
      message: `Star "${object.id}" starInnerRadiusRatio must be > 0 and < 1 (got ${starInnerRadiusRatio})`,
    });
  }
}

/** Table shape consistency: declared rows/cols must match the arrays that describe them. */
function checkTableShape(
  object: Extract<PageObject, { type: "table" }>,
  path: ViolationPath,
  violations: Violation[],
): void {
  if (!Number.isFinite(object.borderWidthPt) || object.borderWidthPt < 0) {
    violations.push({
      code: "bad-stroke-width",
      path: [...path, "borderWidthPt"],
      message: `Table "${object.id}" borderWidthPt must be >= 0 (got ${object.borderWidthPt})`,
    });
  }
  // #469: the cell inset is layout input, so a hand-built object (never through the schema) must
  // not hand the engine a negative or NaN padding. Layout clamps it to half a cell; this rule only
  // enforces the authoring bound the schema states.
  if (!Number.isFinite(object.cellPaddingPt) || object.cellPaddingPt < 0) {
    violations.push({
      code: "bad-cell-padding",
      path: [...path, "cellPaddingPt"],
      message: `Table "${object.id}" cellPaddingPt must be >= 0 (got ${object.cellPaddingPt})`,
    });
  }
  // #637: `headerRows` counts leading rows tagged `/TH` inside `/THead`, so the count is relational
  // to the grid (`0 <= headerRows <= rows`). The schema owns the non-negative integer shape; this
  // check also catches a hand-built object and a header count past the last row.
  if (!Number.isInteger(object.headerRows) || object.headerRows < 0) {
    violations.push({
      code: "bad-table-header-rows",
      path: [...path, "headerRows"],
      message: `Table "${object.id}" headerRows must be a non-negative integer (got ${String(object.headerRows)})`,
    });
  }
  if (object.headerRows > object.rows) {
    violations.push({
      code: "bad-table-header-rows",
      path: [...path, "headerRows"],
      message: `Table "${object.id}" declares ${object.headerRows} header rows but has only ${object.rows} rows`,
    });
  }
  if (object.colWidthsPt.length !== object.cols) {
    violations.push({
      code: "table-shape-mismatch",
      path: [...path, "colWidthsPt"],
      message: `Table "${object.id}" declares ${object.cols} columns but colWidthsPt has ${object.colWidthsPt.length} entries`,
    });
  }
  if (object.rowHeightsPt.length !== object.rows) {
    violations.push({
      code: "table-shape-mismatch",
      path: [...path, "rowHeightsPt"],
      message: `Table "${object.id}" declares ${object.rows} rows but rowHeightsPt has ${object.rowHeightsPt.length} entries`,
    });
  }
  if (object.cells.length !== object.rows) {
    violations.push({
      code: "table-shape-mismatch",
      path: [...path, "cells"],
      message: `Table "${object.id}" declares ${object.rows} rows but cells has ${object.cells.length}`,
    });
  }
  object.cells.forEach((row, rowIndex) => {
    if (row.length !== object.cols) {
      violations.push({
        code: "table-shape-mismatch",
        path: [...path, "cells", rowIndex],
        message: `Table "${object.id}" declares ${object.cols} columns but row ${rowIndex} of cells has ${row.length}`,
      });
    }
  });

  // Merged cells (issue #168): a span must fit inside the declared grid, and no cell may be covered
  // twice or anchor a second merge - the canvas paints one block per span, so overlaps and nested
  // anchors have no well-defined rendering. A 1x1 span is pointless but harmless and is ignored.
  const coveredBy = new Map<string, string>();
  const key = (rowIndex: number, colIndex: number): string =>
    `${String(rowIndex)}:${String(colIndex)}`;
  object.cells.forEach((row, rowIndex) => {
    row.forEach((cell, colIndex) => {
      const span = cell.span;
      if (span === undefined || (span.rows === 1 && span.cols === 1)) return;
      const cellPath = [...path, "cells", rowIndex, colIndex, "span"];
      if (rowIndex + span.rows > object.rows || colIndex + span.cols > object.cols) {
        violations.push({
          code: "bad-table-span",
          path: cellPath,
          message: `Table "${object.id}" cell at row ${rowIndex}, column ${colIndex} spans ${span.rows}x${span.cols}, which runs past the ${object.rows}x${object.cols} grid`,
        });
        return;
      }
      const anchor = `${String(rowIndex)},${String(colIndex)}`;
      for (let row = rowIndex; row < rowIndex + span.rows; row += 1) {
        for (let column = colIndex; column < colIndex + span.cols; column += 1) {
          const slot = key(row, column);
          const owner = coveredBy.get(slot);
          if (owner !== undefined) {
            violations.push({
              code: "bad-table-span",
              path: cellPath,
              message: `Table "${object.id}" cell at row ${row}, column ${column} is covered by the merged cell at ${owner} and again by the one at ${anchor}`,
            });
            continue;
          }
          coveredBy.set(slot, anchor);
        }
      }
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Linked text frames: cycles, pointer symmetry, shared story
// ---------------------------------------------------------------------------------------------

function checkFrameLinks(frames: FrameRef[], violations: Violation[]): void {
  const frameById = new Map(frames.map((frame) => [frame.id, frame]));

  // 1. Following nextFrameId from any frame must terminate without revisiting a frame.
  //    Each cycle is reported once, at the frame whose nextFrameId closes the loop, with the cycle
  //    spelled out in walk order (the revisited frame repeats at the end to close the loop).
  const reportedCycles = new Set<string>();
  for (const frame of frames) {
    const chain: string[] = [frame.id];
    const position = new Map<string, number>([[frame.id, 0]]);
    let current = frame;
    for (;;) {
      const nextId = current.nextFrameId;
      if (nextId === undefined || nextId === null) break;
      const firstIndex = position.get(nextId);
      if (firstIndex !== undefined) {
        const cycle = chain.slice(firstIndex);
        const signature = canonicalCycleSignature(cycle);
        if (!reportedCycles.has(signature)) {
          reportedCycles.add(signature);
          const head = cycle[0];
          if (head !== undefined) {
            violations.push({
              code: "frame-cycle",
              path: current.path,
              message: `Linked frames form a cycle: ${[...cycle, head].join(" → ")}`,
            });
          }
        }
        break;
      }
      const nextFrame = frameById.get(nextId);
      if (nextFrame === undefined) break; // dangling link: the chain simply ends
      position.set(nextId, chain.length);
      chain.push(nextId);
      current = nextFrame;
    }
  }

  // 2. Symmetric doubly-linked pointers + shared story, checked from both directions. Each broken
  //    pointer is reported once, at the frame that owns it; a pointer naming no frame is dangling.
  for (const frame of frames) {
    if (frame.nextFrameId !== undefined && frame.nextFrameId !== null) {
      const target = frameById.get(frame.nextFrameId);
      if (target === undefined) {
        violations.push({
          code: "dangling-frame-link",
          path: frame.path,
          message: `Frame "${frame.id}" points to "${frame.nextFrameId}" via nextFrameId, which is not a frame in this document`,
        });
      } else {
        if (target.prevFrameId !== frame.id) {
          violations.push({
            code: "asymmetric-frame-link",
            path: frame.path,
            message: `Frame "${frame.id}" points to "${target.id}" via nextFrameId but "${target.id}".prevFrameId is ${formatPointer(
              target.prevFrameId,
            )} (expected "${frame.id}")`,
          });
        }
        if (frame.storyId !== target.storyId) {
          violations.push({
            code: "frame-story-mismatch",
            path: frame.path,
            message: `Linked frames "${frame.id}" and "${target.id}" must share one story (got "${frame.storyId}" vs "${target.storyId}")`,
          });
        }
      }
    }
    if (frame.prevFrameId !== undefined && frame.prevFrameId !== null) {
      const target = frameById.get(frame.prevFrameId);
      if (target === undefined) {
        violations.push({
          code: "dangling-frame-link",
          path: frame.path,
          message: `Frame "${frame.id}" points to "${frame.prevFrameId}" via prevFrameId, which is not a frame in this document`,
        });
      } else if (target.nextFrameId !== frame.id) {
        violations.push({
          code: "asymmetric-frame-link",
          path: frame.path,
          message: `Frame "${frame.id}" points to "${target.id}" via prevFrameId but "${target.id}".nextFrameId is ${formatPointer(
            target.nextFrameId,
          )} (expected "${frame.id}")`,
        });
      }
    }
  }
}

function formatPointer(value: string | null | undefined): string {
  return value === undefined || value === null ? "null" : `"${value}"`;
}

/** Normalizes a cycle to a rotation-independent signature so each cycle is reported once. */
function canonicalCycleSignature(cycle: readonly string[]): string {
  let minIndex = 0;
  for (let i = 1; i < cycle.length; i++) {
    const here = cycle[i];
    const min = cycle[minIndex];
    if (here !== undefined && min !== undefined && here < min) minIndex = i;
  }
  return [...cycle.slice(minIndex), ...cycle.slice(0, minIndex)].join(">");
}
