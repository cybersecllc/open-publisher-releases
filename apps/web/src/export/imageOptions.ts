/**
 * `imageOptions` — the export dialog's **PDF | PNG | JPEG** switch and the **72 / 96 / 150 / 300 dpi**
 * choice behind it, with no canvas, no pdf.js, no React and no pdf-lib.
 *
 * `@opub/pdf` has rasterised pages at four resolutions since M6 (`rasterisePdf`, `RASTER_DPIS`,
 * pinned by `packages/pdf/test/raster.test.ts`), but no user could reach it: `ExportDialog` offered
 * three *PDF* layouts and nothing else. The missing piece is not the renderer, it is the decision
 * that comes before it — what output the user asked for, and therefore which controls the dialog
 * shows. That decision is modelled here, once, as plain values.
 *
 * Why a separate module rather than fields on `ExportDialogState`:
 *
 *   - **The option set is a different request.** A PDF export goes through `buildExportRequest`
 *     (layout mode, bleed, crop, registration); an image export goes through the raster request
 *     builder (`buildRasterRequest`). They share the page range and nothing else. Keeping the
 *     switch in its own module means the dialog picks a builder instead of a boolean threading
 *     through `buildExportRequest`, and `buildExportRequest` keeps its existing contract.
 *   - **The DPI list is `@opub/pdf`'s, not a second copy.** {@link IMAGE_DPIS} *is* `RASTER_DPIS`,
 *     re-exported by `@opub/pdf/raster-browser` from `rasterOptions.ts` with no native module in
 *     the graph, so "the dialog offers exactly the resolutions the rasteriser accepts" is true by
 *     reference, and
 *     `tests/web-image-export-options.test.ts` pins the reference so it stays a visible coupling
 *     rather than an assumption.
 *   - **It is the part that survives a restart.** The dialog should reopen on the output the user
 *     last chose; {@link serialiseImageOptions} / {@link parseStoredImageOptions} make that a pure
 *     string round trip, with a defined fallback for a stale or hand-edited value.
 *
 * What is deliberately *not* here: pixel arithmetic (`round(pt · dpi/72)`), file naming
 * (`<title>-p1.png`) and JPEG quality normalisation. Those belong to the raster request builder,
 * which is the single place a test can assert "US Letter at 300 dpi is 2550 × 3300 px". This module
 * only answers "which options may the dialog offer, and which controls follow from them".
 */
import { RASTER_DPIS, type RasterDpi } from "@opub/pdf/raster-browser";

/** The outputs the dialog offers, in the order it offers them. */
export const EXPORT_OUTPUTS = ["pdf", "png", "jpeg"] as const;

/** One selectable output: a paginated PDF, or one image per page. */
export type ExportOutput = (typeof EXPORT_OUTPUTS)[number];

/** Human labels, in {@link EXPORT_OUTPUTS} order. */
export const EXPORT_OUTPUT_LABELS: Readonly<Record<ExportOutput, string>> = {
  pdf: "PDF",
  png: "PNG",
  jpeg: "JPEG",
};

/**
 * One-line explanations for the output select, used as the visible hint beside the control so the
 * choice is not colour- or icon-only.
 */
export const EXPORT_OUTPUT_DESCRIPTIONS: Readonly<Record<ExportOutput, string>> = {
  pdf: "One paginated file — layout, marks and booklet/N-up apply.",
  png: "One lossless image per page at the chosen resolution.",
  jpeg: "One compressed image per page — smallest files, best for photos.",
};

/** Human labels for the resolution select, in {@link IMAGE_DPIS} order. */
export const IMAGE_DPI_LABELS: Readonly<Record<RasterDpi, string>> = {
  72: "72 dpi — screen proof",
  96: "96 dpi — social / web pixels",
  150: "150 dpi — draft print",
  300: "300 dpi — press",
};

/** The outputs that produce images rather than a PDF document. */
export const IMAGE_OUTPUTS = ["png", "jpeg"] as const;

/** An output that produces images. Narrowed out of {@link ExportOutput} by {@link isImageOutput}. */
export type ImageOutput = (typeof IMAGE_OUTPUTS)[number];

/** Output used when the dialog opens with no stored preference. */
export const DEFAULT_EXPORT_OUTPUT: ExportOutput = "pdf";

/** Resolution used when the dialog opens on an image output with no stored preference. */
export const DEFAULT_IMAGE_DPI: RasterDpi = 300;

/** Where the last choice is kept. Namespaced so it cannot collide with editor state. */
export const IMAGE_OPTIONS_STORAGE_KEY = "opub.export.image-options";

/**
 * The resolutions the dialog may offer — exactly the ones the rasteriser accepts.
 *
 * `RASTER_DPIS` is `[72, 96, 150, 300]`; this alias exists so the dialog imports one name from the
 * export feature, and so the pinning test has a single thing to compare against the package.
 */
export const IMAGE_DPIS: readonly RasterDpi[] = RASTER_DPIS;

/** Raised for an output or resolution the dialog cannot offer; the message is shown verbatim. */
export class ImageOptionError extends Error {
  override readonly name = "ImageOptionError";
}

/**
 * Whether `output` produces images.
 *
 * A type predicate, so `if (!isImageOutput(output)) return …` narrows the else branch to
 * {@link ImageOutput} and a caller cannot hand a `"pdf"` into the raster request builder.
 */
export function isImageOutput(output: ExportOutput): output is ImageOutput {
  return (IMAGE_OUTPUTS as readonly ExportOutput[]).includes(output);
}

/**
 * Narrows an arbitrary string — a `<select>` value, a stored preference, a URL parameter — to an
 * {@link ExportOutput}.
 *
 * Throws {@link ImageOptionError} naming the options for anything else, so a typo surfaces as "PNG,
 * JPEG or PDF was expected" rather than as a dialog that quietly exports the wrong thing.
 */
export function parseExportOutput(raw: string): ExportOutput {
  const match = EXPORT_OUTPUTS.find((output) => output === raw);
  if (match === undefined) {
    throw new ImageOptionError(
      `Output must be one of ${EXPORT_OUTPUTS.join(", ")}; received "${raw}".`,
    );
  }
  return match;
}

/**
 * Narrows a select value or a stored number to a {@link RasterDpi}.
 *
 * A `<select>` hands back `"150"`, so strings are parsed; `Number("")` is `0` and `Number("96dpi")`
 * is `NaN`, both of which fall through to the error. 96 dpi is offered because it is the CSS pixel
 * canvas the social presets are authored against (1 px = 0.75 pt); anything else, 75 dpi included,
 * is rejected by name, matching `RasterOptionError` in `@opub/pdf`.
 */
export function parseImageDpi(raw: string | number): RasterDpi {
  const value = typeof raw === "number" ? raw : Number(raw.trim());
  const match = RASTER_DPIS.find((dpi) => dpi === value);
  if (match === undefined) {
    throw new ImageOptionError(
      `Resolution must be one of ${RASTER_DPIS.join(", ")} dpi; received "${String(raw)}".`,
    );
  }
  return match;
}

/** The dialog's image choice: an output, and the resolution that only matters for images. */
export interface ImageOptions {
  readonly output: ExportOutput;
  /** Ignored for PDF output; kept so switching PDF → PNG and back does not reset the user's DPI. */
  readonly dpi: RasterDpi;
}

/** A fresh copy of the defaults — a new object each call so callers cannot mutate a shared one. */
export function defaultImageOptions(): ImageOptions {
  return { output: DEFAULT_EXPORT_OUTPUT, dpi: DEFAULT_IMAGE_DPI };
}

/**
 * Which control groups the dialog shows for `output`.
 *
 * The page range applies to every output (image export writes one file per selected page); the
 * arrangement controls — layout mode, the N-up grid, bleed/crop/registration marks — are PDF-only,
 * because marks are painted onto a sheet and there is no sheet in an image-per-page export. `dpi`
 * is image-only and `quality` is JPEG-only, so the two selects never appear together with controls
 * that would have no effect.
 *
 * Accessibility: the dialog renders this as visibility, not as `disabled` widgets it never
 * explains, and announces the change (`Export to PNG — 3 pages at 300 dpi`) so a switch of output
 * is not a silent change of subject.
 */
export interface ExportControlGroups {
  /** Page range. Always shown: it selects pages for PDF *and* image export. */
  readonly pages: boolean;
  /** Layout mode, N-up grid and print marks. */
  readonly arrangement: boolean;
  /** The resolution select, one entry per {@link IMAGE_DPIS}. */
  readonly dpi: boolean;
  /** JPEG quality. */
  readonly quality: boolean;
}

/** Derives the visible control groups from the chosen output. See {@link ExportControlGroups}. */
export function controlsFor(output: ExportOutput): ExportControlGroups {
  const image = isImageOutput(output);
  return {
    pages: true,
    arrangement: !image,
    dpi: image,
    quality: output === "jpeg",
  };
}

/**
 * The stored form of the choice: `{"output":"png","dpi":150}`.
 *
 * A plain object with two fields, not a versioned envelope — the value is a UI preference, and the
 * reader below is required to survive anything it does not recognise, so there is nothing to
 * migrate.
 */
export function serialiseImageOptions(options: ImageOptions): string {
  return JSON.stringify({ output: options.output, dpi: options.dpi });
}

/**
 * Reads a stored preference, falling back field by field.
 *
 * `null`/`""` (never stored) and unparsable text both give {@link defaultImageOptions}. A
 * recognisable output with an unrecognisable dpi keeps the output and takes
 * {@link DEFAULT_IMAGE_DPI}; an unrecognisable output resets both, because a stale format string is
 * the more surprising of the two to honour. Nothing throws — a corrupt preference must not make
 * the export dialog unusable.
 */
export function parseStoredImageOptions(raw: string | null | undefined): ImageOptions {
  const defaults = defaultImageOptions();
  if (raw === null || raw === undefined || raw.trim() === "") return defaults;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaults;
  }
  if (typeof parsed !== "object" || parsed === null) return defaults;

  const record = parsed as Record<string, unknown>;
  const output = EXPORT_OUTPUTS.find((candidate) => candidate === record["output"]);
  if (output === undefined) return defaults;

  const dpi = RASTER_DPIS.find((candidate) => candidate === record["dpi"]) ?? DEFAULT_IMAGE_DPI;
  return { output, dpi };
}

/**
 * The two methods of `Storage` this feature uses.
 *
 * Declared structurally rather than as `Storage` so the dialog can pass `window.localStorage`, and
 * a test can pass a `Map`-backed fake with no DOM.
 */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * The stored choice, or the defaults.
 *
 * `null`/`undefined` (server render, a test) and a `localStorage` that throws — Safari's private
 * mode and a cross-origin frame both do — fall back to {@link defaultImageOptions} rather than
 * making the export dialog unusable over a preference.
 */
export function loadImageOptions(storage: StorageLike | null | undefined): ImageOptions {
  if (storage === null || storage === undefined) return defaultImageOptions();
  try {
    return parseStoredImageOptions(storage.getItem(IMAGE_OPTIONS_STORAGE_KEY));
  } catch {
    return defaultImageOptions();
  }
}

/**
 * Remembers the choice for the next open. Never throws: a full or blocked store costs the user a
 * defaulted dialog, not a failed export.
 */
export function saveImageOptions(
  storage: StorageLike | null | undefined,
  options: ImageOptions,
): void {
  if (storage === null || storage === undefined) return;
  try {
    storage.setItem(IMAGE_OPTIONS_STORAGE_KEY, serialiseImageOptions(options));
  } catch {
    // Quota or a denied origin: the export itself is unaffected.
  }
}
