/**
 * The export dialog's form → a validated {@link ExportRequest}, with no React and no pdf-lib in the
 * dependency graph.
 *
 * Everything the dialog decides before it starts rendering lives here: which mode, which pages,
 * which marks, how much bleed, and what the file is called. That makes the interesting parts —
 * page-range parsing, page selection, the sheet count the result is validated against — testable
 * in Node, and leaves the dialog itself with nothing but widget state.
 */
import type { Document } from "@opub/core";
import type { LayoutResult } from "@opub/layout";
import { DEFAULT_BLEED_PT, type ImageOptimization } from "@opub/pdf";

/** How the pages are arranged on the sheets. */
export const EXPORT_MODES = ["standard", "booklet", "nup"] as const;

export type ExportMode = (typeof EXPORT_MODES)[number];

/**
 * The two image-quality presets the PDF dialog offers (M9.2).
 *
 * `print` keeps photos at up to 300 dpi of their placed size; `compact` caps them at 150 dpi for
 * email and web. Only opaque rasters placed smaller than the cap are re-encoded; vectors and
 * transparent PNGs keep their original bytes, and the `.opub` side-car is never touched.
 */
export const IMAGE_QUALITY_OPTIONS = ["print", "compact"] as const;

export type ImageQuality = (typeof IMAGE_QUALITY_OPTIONS)[number];

/** Human labels, in {@link IMAGE_QUALITY_OPTIONS} order. */
export const IMAGE_QUALITY_LABELS: Readonly<Record<ImageQuality, string>> = {
  print: "Print - up to 300 dpi",
  compact: "Email/Web - compact 150 dpi",
};

/** Used when the dialog has no other choice; press quality is the safe default for a PDF. */
export const DEFAULT_IMAGE_QUALITY: ImageQuality = "print";

/** The `@opub/pdf` option a preset asks for. Validated by the package before any asset is read. */
export function imageOptimizationFor(quality: ImageQuality): ImageOptimization {
  switch (quality) {
    case "print":
      return { maxDpi: 300, jpegQuality: 90 };
    case "compact":
      return { maxDpi: 150, jpegQuality: 80 };
  }
}

/** Human labels, in the order the dialog offers them. */
export const EXPORT_MODE_LABELS: Readonly<Record<ExportMode, string>> = {
  standard: "Standard (one page per sheet)",
  booklet: "Booklet (saddle-stitch, 2-up)",
  nup: "N-up (repeat on one sheet)",
};

/** Print-production marks, as the dialog exposes them. `registration` is opt-in, off by default. */
export interface ExportMarks {
  readonly bleed: boolean;
  readonly crop: boolean;
  readonly registration: boolean;
}

/** The dialog's form state. `pageCount` and `title` come from the store's document. */
export interface ExportDialogState {
  readonly mode: ExportMode;
  /** Free text: `""`, `"all"`, `"3"`, `"1-4,7"`. Parsed by {@link parsePageRange}. */
  readonly pageRange: string;
  readonly bleed: boolean;
  readonly crop: boolean;
  /** Optional; defaults to `false`. */
  readonly registration?: boolean;
  /** Bleed distance in points, used only when `bleed` is on. Defaults to `DEFAULT_BLEED_PT`. */
  readonly bleedPt?: number;
  /** N-up grid rows; defaults to `NUP_DEFAULT_ROWS` at export time. */
  readonly rows?: number;
  /** N-up grid columns; defaults to `NUP_DEFAULT_COLS` at export time. */
  readonly cols?: number;
  /** PDF image quality; defaults to {@link DEFAULT_IMAGE_QUALITY}. Ignored for image output. */
  readonly imageQuality?: ImageQuality;
  readonly pageCount: number;
  readonly title: string;
}

/** Everything {@link runExport} needs, already validated. */
export interface ExportRequest {
  readonly mode: ExportMode;
  /** The range exactly as the user typed it, for the run report. */
  readonly pageRangeText: string;
  /** Selected pages, 0-based and ascending, deduplicated. */
  readonly pageIndices: readonly number[];
  readonly marks: ExportMarks;
  readonly bleedPt: number;
  readonly rows?: number;
  readonly cols?: number;
  /** Which image-quality preset the PDF was asked for (M9.2). Always resolved. */
  readonly imageQuality: ImageQuality;
  /** Suggested download name, ending in `.pdf`. */
  readonly fileName: string;
}

/** Raised for a form the user can fix; the message is shown verbatim in the dialog. */
export class ExportRequestError extends Error {
  override readonly name = "ExportRequestError";
}

const RANGE_SEPARATOR_RE = /,|;/;
/** A single token: `N` or `A-B`, with `-`, `–` or `..` accepted as the dash. */
const RANGE_TOKEN_RE = /^(\d+)(?:\s*(?:-|–|—|\.\.)\s*(\d+))?$/;

/**
 * Parses the dialog's page-range text into 0-based page indices.
 *
 * `""` and `"all"` (any case) mean every page. Otherwise the text is a comma/semicolon list of
 * `N` or `A-B` tokens, 1-based and inclusive; a reversed range (`7-3`) is accepted as `3-7`.
 * Indices come back sorted and deduplicated, so `"3,1-2,1"` is `[0, 1, 2]`. Anything outside
 * `1..pageCount`, a malformed token, or a selection with no pages is a {@link ExportRequestError}
 * carrying a message written for a person.
 */
export function parsePageRange(input: string, pageCount: number): number[] {
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw new ExportRequestError("The document has no pages to export.");
  }
  const text = input.trim();
  if (text === "" || text.toLowerCase() === "all") {
    return Array.from({ length: pageCount }, (_unused, index) => index);
  }

  const selected = new Set<number>();
  for (const rawToken of text.split(RANGE_SEPARATOR_RE)) {
    const token = rawToken.trim();
    if (token === "") continue;

    const match = RANGE_TOKEN_RE.exec(token);
    if (match === null) {
      throw new ExportRequestError(
        `“${token}” is not a page or page range. Use forms like 3, 1-4 or 1,3-5.`,
      );
    }

    const first = Number(match[1]);
    const last = match[2] === undefined ? first : Number(match[2]);
    const from = Math.min(first, last);
    const to = Math.max(first, last);
    assertPageInDocument(from, pageCount);
    assertPageInDocument(to, pageCount);

    for (let page = from; page <= to; page += 1) selected.add(page - 1);
  }

  if (selected.size === 0) {
    throw new ExportRequestError("Select at least one page to export.");
  }
  return [...selected].sort((a, b) => a - b);
}

function assertPageInDocument(pageNumber: number, pageCount: number): void {
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pageCount) {
    throw new ExportRequestError(`Page ${pageNumber} is outside this document (1–${pageCount}).`);
  }
}

/**
 * Turns the dialog's state into a validated request.
 *
 * Marks are normalised here rather than in the dialog: crop marks without bleed are meaningless
 * (the marks are drawn in the bleed band and the MediaBox would not contain them), so turning on
 * crop implicitly turns on bleed. Registration marks live in that band too, so they imply bleed
 * for the same reason `@opub/pdf` refuses them without it. The bleed distance is only forwarded
 * when bleed is on, so a standard export keeps its MediaBox equal to the trim size.
 */
export function buildExportRequest(state: ExportDialogState): ExportRequest {
  if (!EXPORT_MODES.includes(state.mode)) {
    throw new ExportRequestError(`Unknown export mode: ${String(state.mode)}`);
  }

  const pageIndices = parsePageRange(state.pageRange, state.pageCount);
  const registration = state.registration ?? false;
  const bleed = state.bleed || state.crop || registration;
  const bleedPt = state.bleedPt ?? DEFAULT_BLEED_PT;
  if (bleed && (!Number.isFinite(bleedPt) || bleedPt <= 0)) {
    throw new ExportRequestError(`Bleed must be a positive number of points (got ${bleedPt}).`);
  }

  if (state.mode === "nup") {
    assertGridValue("rows", state.rows);
    assertGridValue("cols", state.cols);
  }

  return {
    mode: state.mode,
    pageRangeText: state.pageRange.trim() === "" ? "all" : state.pageRange.trim(),
    pageIndices,
    marks: { bleed, crop: state.crop, registration },
    bleedPt,
    imageQuality: state.imageQuality ?? DEFAULT_IMAGE_QUALITY,
    ...(state.mode === "nup" ? { rows: state.rows, cols: state.cols } : {}),
    fileName: exportFileName(state.title, state.mode),
  };
}

function assertGridValue(name: "rows" | "cols", value: number | undefined): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 1) {
    throw new ExportRequestError(`N-up ${name} must be a whole number of at least 1.`);
  }
}

/**
 * How many PDF pages {@link runExport} must find in the produced bytes.
 *
 * Standard is one sheet per selected page; a booklet is two sides per four pages (padded);
 * N-up packs `rows × cols` pages per sheet, repeating the page list to fill the last one.
 * This is the number the built PDF is parsed and checked against before anything is saved.
 */
export function expectedPageCount(request: ExportRequest): number {
  const pages = request.pageIndices.length;
  switch (request.mode) {
    case "standard":
      return pages;
    case "booklet":
      return Math.ceil(pages / 4) * 2;
    case "nup": {
      const rows = request.rows ?? 5;
      const cols = request.cols ?? 2;
      return Math.ceil(pages / (rows * cols));
    }
  }
}

/** `title` → a filesystem-safe stem, with a mode suffix, ending in `.pdf`. */
export function exportFileName(title: string, mode: ExportMode): string {
  const stem =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "document";
  const suffix = mode === "standard" ? "" : `-${mode}`;
  return `${stem}${suffix}.pdf`;
}

export interface SelectedPages {
  readonly document: Document;
  readonly layout: LayoutResult;
}

/**
 * Restricts `document` and its layout to `pageIndices`, preserving page order.
 *
 * Selecting every page returns the inputs untouched, so the common case costs nothing and the
 * memoised {@link LayoutResult} is reused as-is. A real subset rebuilds both halves consistently:
 * `pages` is sliced and every `FrameLayout.pageIndex` is remapped to its new position, because
 * `exportToPdf` validates that a frame points at a page that really carries its text object.
 * Frames on dropped pages are removed, and warnings that name one of those frames are dropped
 * with them. Nothing is re-laid out — the geometry is only re-indexed.
 */
export function selectPages(
  document: Document,
  layout: LayoutResult,
  pageIndices: readonly number[],
): SelectedPages {
  const pageCount = document.pages.length;
  if (pageIndices.length === 0) {
    throw new ExportRequestError("Select at least one page to export.");
  }
  for (const index of pageIndices) {
    if (!Number.isInteger(index) || index < 0 || index >= pageCount) {
      throw new ExportRequestError(
        `Page index ${index} is outside this document (0–${pageCount - 1}).`,
      );
    }
  }

  const isFullSelection =
    pageIndices.length === pageCount && pageIndices.every((index, at) => index === at);
  if (isFullSelection) return { document, layout };

  const positionByPage = new Map<number, number>();
  pageIndices.forEach((pageIndex, position) => positionByPage.set(pageIndex, position));

  const frames = layout.frames.flatMap((frame) => {
    const position = positionByPage.get(frame.pageIndex);
    return position === undefined ? [] : [{ ...frame, pageIndex: position }];
  });

  const keptFrameIds = new Set(frames.map((frame) => frame.frameId));
  const warnings = layout.warnings.filter(
    (warning) =>
      !("frameId" in warning) || warning.frameId === undefined || keptFrameIds.has(warning.frameId),
  );

  const pages = pageIndices.map((index) => {
    const page = document.pages[index];
    if (page === undefined) {
      throw new ExportRequestError(`Page index ${index} is outside this document.`);
    }
    return page;
  });

  return {
    document: { ...document, pages },
    layout: { ...layout, frames, warnings },
  };
}
