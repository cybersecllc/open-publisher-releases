/**
 * Preflight checks for issue #169: is this document fit to export?
 *
 * Three detectors, one per acceptance criterion, all pure — the panel, the export gate and the
 * tests read the same report:
 *
 *   - `text-overflow`   a text frame whose chain still has `hasOverflow`, i.e. the red `+` badge:
 *                       the rest of the story would never reach the PDF. **Blocking**.
 *   - `missing-image`   an image frame whose `assetId` has no bytes in the asset side-car: the
 *                       exporter throws on it (`runExport` / `assetsForDocument`), so blocking it
 *                       here turns a mid-export error into a panel entry. **Blocking**.
 *   - `low-res-image`   a raster image frame whose effective placed resolution is below
 *                       {@link MIN_PRINT_DPI} on either axis: it will print soft. **Warning** —
 *                       a small image can be an intentional design choice, but the user should
 *                       know before the press. SVG and any asset without pixel dimensions are
 *                       exempt: vector art has no print resolution, and a missing measurement is
 *                       not evidence of a low one.
 *   - `outside-page`    an object whose (rotation-aware) bounds do not touch the page at all.
 *                       **Warning**.
 *   - `outside-bleed`   an object that sits on the page but crosses the trim edge by more than the
 *                       document's bleed, so the trim would cut through it. **Warning**.
 *
 * Geometry is advisory on purpose: a full-bleed photo or a deliberately off-page element is a
 * legitimate design, and #169 asks for blocking vs advisory to be *distinguished*, not for every
 * finding to stop the press. Content loss and a guaranteed exporter failure are the two cases where
 * continuing would produce a wrong file silently, so only those block.
 *
 * Scope: page objects plus the objects of the master applied to that page, because both are what
 * the exporter paints. A finding is reported once per page it appears on, so a bad master object
 * shows up on every page that uses it — the panel names the page, and the page is where the user
 * fixes it. Descending into groups is done for geometry: the top-level group is reported (it is
 * what selection can select), with the union of its own and its children's bounds.
 *
 * `layout` is `null` until the bundled fonts load — the overflow flag does not exist before then,
 * so no overflow finding is claimed either way.
 */
import {
  imageFitScale,
  type AssetEntry,
  type Document,
  type ImageFrameObject,
  type PageObject,
} from "@opub/core";
import type { LayoutResult } from "@opub/layout";

import { objectBounds } from "../selection/objects.js";
import { unionBoxes, type Box } from "../selection/geometry.js";

export const PREFLIGHT_CODES = [
  "missing-image",
  "low-res-image",
  "text-overflow",
  "outside-page",
  "outside-bleed",
] as const;

export type PreflightCode = (typeof PREFLIGHT_CODES)[number];

export type PreflightSeverity = "blocking" | "warning";

/** One thing the panel lists: a page, an object on it, and why it matters. */
export interface PreflightFinding {
  /** Stable key for React and for de-duplication: `code:pageIndex:objectId`. */
  readonly id: string;
  readonly code: PreflightCode;
  readonly severity: PreflightSeverity;
  /** 0-based index into `document.pages`. */
  readonly pageIndex: number;
  /** Id of the object to select when the finding is clicked. */
  readonly objectId: string;
  /** What the panel shows as the object's name: its `name`, else `type id`. */
  readonly objectName: string;
  readonly message: string;
  /**
   * Effective placed resolution, DPI — set only by `low-res-image`, so the panel can show the
   * number next to the object name without re-deriving the placement.
   */
  readonly dpi?: number;
}

/** The whole run: every finding, split by severity, plus the two gate answers. */
export interface PreflightReport {
  /** Blocking first, then by page, then by code — deterministic, so the panel cannot reorder. */
  readonly findings: readonly PreflightFinding[];
  readonly blocking: readonly PreflightFinding[];
  readonly warnings: readonly PreflightFinding[];
  /** True when there is nothing at all to report. */
  readonly ok: boolean;
  /** False when a blocking finding exists: the export button must be disabled. */
  readonly canExport: boolean;
}

export interface PreflightInput {
  readonly document: Document;
  /** `useDocumentLayout().layout`, or `null` before the bundled fonts have loaded. */
  readonly layout: LayoutResult | null;
  /** Asset ids that have bytes in the side-car (`currentAssets()` keys). */
  readonly assetBytes: ReadonlySet<string>;
}

/** Tolerance for float comparisons: page points are doubles and edges are computed. */
const EPSILON = 1e-6;

/** Bleed-band tolerance, points — a rect drawn flush to the trim edge must not warn. */
const TRIM_TOLERANCE_PT = 0.01;

/**
 * The print floor for a placed raster image, DPI (docs/SPEC.md §3.6). Advisory: a deliberate
 * small image is a design choice, not an export blocker.
 */
export const MIN_PRINT_DPI = 150;

const SEVERITY_RANK: Record<PreflightSeverity, number> = { blocking: 0, warning: 1 };
const CODE_RANK: Record<PreflightCode, number> = {
  "missing-image": 0,
  "low-res-image": 1,
  "text-overflow": 2,
  "outside-page": 3,
  "outside-bleed": 4,
};

/** Runs every check over the document and returns the report, ordered and split. */
export function runPreflight(input: PreflightInput): PreflightReport {
  const { document, layout, assetBytes } = input;
  const findings: PreflightFinding[] = [];

  for (let pageIndex = 0; pageIndex < document.pages.length; pageIndex += 1) {
    const page = document.pages[pageIndex]!;
    const master =
      page.masterPageId === undefined || page.masterPageId === null
        ? null
        : (document.masterPages[page.masterPageId] ?? null);
    // Page content first, then the master it paints: the order is the painting order.
    const objects: readonly PageObject[] =
      master === null ? page.objects : [...page.objects, ...master.objects];

    for (const object of objects) {
      if (!object.visible) continue;
      findings.push(...objectFindings(document, pageIndex, object, assetBytes));
    }
  }

  if (layout !== null) {
    for (const frame of layout.frames) {
      if (!frame.hasOverflow) continue;
      const page = document.pages[frame.pageIndex];
      if (page === undefined) continue;
      const object = findObject(document, page.id, frame.frameId);
      findings.push({
        id: `text-overflow:${frame.pageIndex}:${frame.frameId}`,
        code: "text-overflow",
        severity: "blocking",
        pageIndex: frame.pageIndex,
        objectId: frame.frameId,
        objectName: object === undefined ? frame.frameId : objectName(object),
        message:
          "Text overflows this frame: the rest of the story is not in the PDF. Enlarge the frame, link one after it, or cut the copy.",
      });
    }
  }

  const sorted = findings.sort(
    (left, right) =>
      SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity] ||
      left.pageIndex - right.pageIndex ||
      CODE_RANK[left.code] - CODE_RANK[right.code] ||
      left.objectId.localeCompare(right.objectId),
  );
  const blocking = sorted.filter((finding) => finding.severity === "blocking");
  const warnings = sorted.filter((finding) => finding.severity === "warning");

  return {
    findings: sorted,
    blocking,
    warnings,
    ok: sorted.length === 0,
    canExport: blocking.length === 0,
  };
}

/** One line for the panel header and the export dialog's gate note. */
export function preflightHeadline(report: PreflightReport): string {
  if (report.ok) return "No issues";
  const parts: string[] = [];
  if (report.blocking.length > 0) {
    parts.push(`${report.blocking.length} blocking ${plural(report.blocking.length, "issue")}`);
  }
  if (report.warnings.length > 0) {
    parts.push(`${report.warnings.length} ${plural(report.warnings.length, "warning")}`);
  }
  return parts.join(", ");
}

function plural(count: number, word: string): string {
  return count === 1 ? word : `${word}s`;
}

/** The findings for one object: image bytes, resolution, then geometry. Text overflow comes from the layout. */
function objectFindings(
  document: Document,
  pageIndex: number,
  object: PageObject,
  assetBytes: ReadonlySet<string>,
): PreflightFinding[] {
  const findings: PreflightFinding[] = [];

  for (const image of imageFrames(object)) {
    if (assetBytes.has(image.assetId)) continue;
    findings.push({
      id: `missing-image:${pageIndex}:${object.id}`,
      code: "missing-image",
      severity: "blocking",
      pageIndex,
      objectId: object.id,
      objectName: objectName(object),
      message: `Image asset ${image.assetId} has no bytes in this document, so the export cannot place it.`,
    });
    // One per frame: a group holding two unbacked images is one fix, not two entries.
    break;
  }

  const lowRes = lowResImageFinding(document, pageIndex, object);
  if (lowRes !== null) findings.push(lowRes);

  const geometry = geometryFinding(document, pageIndex, object);
  if (geometry !== null) findings.push(geometry);

  return findings;
}

/**
 * The image frames `object` contains — itself when it is one, its children when it is a group.
 *
 * Callers report at most one finding per object, so a group holding two images is one entry to
 * select, not two — the same rule `missing-image` already follows.
 */
function imageFrames(object: PageObject): readonly ImageFrameObject[] {
  if (object.type === "image") return [object];
  if (object.type === "group") return object.children.flatMap(imageFrames);
  return [];
}

/**
 * Effective placed resolution of a raster image, DPI, on each axis.
 *
 * The image is painted at `intrinsic × imageFitScale`, so `contain`/`cover` scale both axes by the
 * same factor and one number is enough (cover's zoom and cropping change which pixels show, not how
 * many points each pixel covers). `stretch` is the exception: it distorts, so the two axes scale
 * independently and each is measured against the frame. Vector assets and assets without pixel
 * dimensions return `null` — there is no resolution to judge (#468).
 */
function placedDpi(
  image: ImageFrameObject,
  asset: AssetEntry | undefined,
): { readonly dpiX: number; readonly dpiY: number } | null {
  if (asset === undefined) return null;
  if (asset.mimeType === "image/svg+xml") return null;
  const { widthPx, heightPx } = asset;
  if (widthPx === undefined || heightPx === undefined) return null;

  if (image.fit === "stretch") {
    const dpiX = widthPx / (image.width / 72);
    const dpiY = heightPx / (image.height / 72);
    return Number.isFinite(dpiX) && Number.isFinite(dpiY) ? { dpiX, dpiY } : null;
  }

  const scale = imageFitScale(
    { width: widthPx, height: heightPx },
    { width: image.width, height: image.height },
    { fit: image.fit, scale: image.scale },
  );
  if (!(scale > 0)) return null;
  // Same factor on both axes, so the placed density is 72 / (pt per px).
  const dpi = 72 / scale;
  return Number.isFinite(dpi) ? { dpiX: dpi, dpiY: dpi } : null;
}

/** One warning per object whose worst placed axis is below {@link MIN_PRINT_DPI}. */
function lowResImageFinding(
  document: Document,
  pageIndex: number,
  object: PageObject,
): PreflightFinding | null {
  for (const image of imageFrames(object)) {
    const dpi = placedDpi(image, document.assets[image.assetId]);
    if (dpi === null) continue;
    const worst = Math.min(dpi.dpiX, dpi.dpiY);
    if (worst >= MIN_PRINT_DPI - EPSILON) continue;
    return {
      id: `low-res-image:${pageIndex}:${object.id}`,
      code: "low-res-image",
      severity: "warning",
      pageIndex,
      objectId: object.id,
      objectName: objectName(object),
      message: `Placed at ${formatDpi(worst)} DPI (${formatPt(image.width)} × ${formatPt(image.height)} pt frame); print needs at least ${MIN_PRINT_DPI} DPI.`,
      dpi: worst,
    };
  }
  return null;
}

/** The object's own bounds unioned with its descendants', so a child off the page is caught. */
function boundsOf(object: PageObject): Box {
  if (object.type === "group") {
    return (
      unionBoxes([objectBounds(object), ...object.children.map(boundsOf)]) ?? objectBounds(object)
    );
  }
  return objectBounds(object);
}

function geometryFinding(
  document: Document,
  pageIndex: number,
  object: PageObject,
): PreflightFinding | null {
  const { widthPt, heightPt, bleedPt } = document.pageSetup;
  const bounds = boundsOf(object);
  const shared = {
    pageIndex,
    objectId: object.id,
    objectName: objectName(object),
  } as const;

  if (!intersects(bounds, { x: 0, y: 0, width: widthPt, height: heightPt })) {
    return {
      id: `outside-page:${pageIndex}:${object.id}`,
      code: "outside-page",
      severity: "warning",
      ...shared,
      message: `Sits completely outside the page (${formatPt(widthPt)} × ${formatPt(heightPt)} pt) and will not print.`,
    };
  }

  const overhang = overhangPast(
    { x: -bleedPt, y: -bleedPt, width: widthPt + 2 * bleedPt, height: heightPt + 2 * bleedPt },
    bounds,
  );
  if (overhang > TRIM_TOLERANCE_PT) {
    return {
      id: `outside-bleed:${pageIndex}:${object.id}`,
      code: "outside-bleed",
      severity: "warning",
      ...shared,
      message:
        bleedPt > 0
          ? `Extends ${formatPt(overhang)} pt past the bleed box (${formatPt(bleedPt)} pt bleed), so the trim cuts into it.`
          : `Extends ${formatPt(overhang)} pt past the trim edge and the document has no bleed.`,
    };
  }

  return null;
}

/** True when two boxes overlap by more than {@link EPSILON} on both axes. */
function intersects(left: Box, right: Box): boolean {
  return (
    left.x < right.x + right.width - EPSILON &&
    right.x < left.x + left.width - EPSILON &&
    left.y < right.y + right.height - EPSILON &&
    right.y < left.y + left.height - EPSILON
  );
}

/** How far `box` reaches outside `outer`, points: the largest single-edge overhang. */
function overhangPast(outer: Box, box: Box): number {
  return Math.max(
    outer.x - box.x,
    box.x + box.width - (outer.x + outer.width),
    outer.y - box.y,
    box.y + box.height - (outer.y + outer.height),
    0,
  );
}

function findObject(document: Document, pageId: string, objectId: string): PageObject | undefined {
  const page = document.pages.find((candidate) => candidate.id === pageId);
  if (page === undefined) return undefined;
  const onPage = page.objects.find((object) => object.id === objectId);
  if (onPage !== undefined) return onPage;
  const master =
    page.masterPageId === undefined || page.masterPageId === null
      ? undefined
      : document.masterPages[page.masterPageId];
  return master?.objects.find((object) => object.id === objectId);
}

function objectName(object: PageObject): string {
  return object.name ?? `${object.type} ${object.id}`;
}

/** Trimmed, one-decimal point formatting, so messages read `18.5` and not `18.500000001`. */
function formatPt(value: number): string {
  return String(Math.round(value * 10) / 10);
}

/** DPI as a whole number unless it is under 10, where a decimal still carries information. */
function formatDpi(value: number): string {
  if (value >= 10) return String(Math.round(value));
  return String(Math.round(value * 10) / 10);
}
