/**
 * `preview.png` for a saved `.opub` (issue #472, `docs/SPEC.md` §3.7).
 *
 * `serializeOpub` has always accepted an optional preview entry; nothing ever produced one, so the
 * thumbnail the format documents (`docs/DOCUMENT_SCHEMA.md` §1 — "optional thumbnail of page 1")
 * never existed in a saved archive. This module is the producer.
 *
 * What it guarantees:
 *
 *   - **The layout is handed in, never recomputed.** The caller passes the {@link LayoutResult} the
 *     canvas drew (the editor's one layout, from `useDocumentLayout`); the renderer only *slices*
 *     page 1 out of it (`selectPages`, a pure re-index) and paints. Nothing here measures, breaks or
 *     re-wraps text, so a thumbnail can never disagree with the page on screen — see
 *     [the development repository's LESSONS page](../../../../docs/LESSONS.md) rule 28.
 *   - **One raster path.** The PDF bytes come from the same `exportToPdf` the PDF button uses, and
 *     the PNG from the shared raster contract (`RasteriseOptions` / `RasterPage`, the same option
 *     validation and `round(pt · dpi/72)` geometry as `rasterisePdf`). There is no second
 *     rasteriser and no second encoder here.
 *   - **The editor's backend, not the Node one.** `@opub/pdf/raster` is the *native* backend — it
 *     imports `@napi-rs/canvas`, which a page (or the Tauri webview) cannot load, which is why the
 *     repo's own lesson says the rasteriser "has no editor control" yet. The bytes the editor must
 *     ship are produced by the browser backend (`@opub/pdf/raster-browser`) through the identical
 *     option contract, loaded lazily so the module stays importable in Node. A caller that already
 *     has a rasteriser (a test, a worker) injects it through {@link PreviewRasteriser}.
 *   - **Cheap.** Page 1 only, PNG, and {@link PREVIEW_DPI} (72) — a US Letter page is 612 × 792 px,
 *     one sixteenth of the pixels a 300 dpi export allocates. Press resolution in a file thumbnail
 *     buys nothing and costs the user a save stall.
 *   - **Never on the save path.** A thumbnail is produced off-path (`schedulePreviewPng`, debounced
 *     while the user edits) and cached; `serializeCurrentDocument` only *reads* the cache. A
 *     failure here therefore cannot fail a save — it means the archive is written without a
 *     `preview.png`, logged once, and everything else is unchanged.
 *   - **Deterministic.** `exportToPdf` is handed its fixed timestamp default and the PNG encode is a
 *     pure function of the painted pixels, so the same document + layout produce the same preview
 *     bytes; `serializeOpub`'s determinism is untouched (it stores the bytes verbatim).
 */
import { PREVIEW_ASSET_ID, withPreviewAsset, withoutPreviewAsset, type Document } from "@opub/core";
import type { LayoutResult } from "@opub/layout";
import {
  exportToPdf,
  type PdfFontLoader,
  type PdfFontSource,
  type PdfImageSource,
} from "@opub/pdf";
import type { RasterDpi, RasterPage, RasteriseOptions } from "@opub/pdf/raster-browser";

import { selectPages } from "../export/request.js";
import { assetsForDocument, currentAssets } from "./assetStore.js";
import { createDocumentFontLoader } from "./fontAsset.js";

/** The page a `.opub` thumbnail shows: the first one, as the schema doc specifies. */
export const PREVIEW_PAGE_INDEX = 0;

/**
 * Resolution of the thumbnail. 72 dpi is the cheapest resolution the raster contract offers and is
 * what a thumbnail is for; 150/300 dpi would multiply the pixel count (and the save-time stall) by
 * 4× and 16× for a 400 px preview nobody zooms into.
 */
export const PREVIEW_DPI: RasterDpi = 72;

/**
 * How long the editor waits after a document change before rendering a preview. Long enough that a
 * burst of typing costs one render, short enough that a preview exists by the time the user reaches
 * for Save.
 */
export const PREVIEW_DEBOUNCE_MS = 1_500;

/** A page rasteriser: the browser backend in the app, a fake in tests. */
export type PreviewRasteriser = (
  pdfBytes: Uint8Array,
  options: RasteriseOptions,
) => Promise<readonly RasterPage[]>;

/** A document plus the layout the editor already computed for it. */
export interface PreviewTarget {
  readonly document: Document;
  readonly layout: LayoutResult;
}

/** Everything {@link renderPreviewPng} needs. Every port has a default except the layout. */
export interface PreviewRenderInput extends PreviewTarget {
  /** Preloaded font binaries keyed by `resolvedFace.file` (tests, or a caller that holds them). */
  readonly fonts?: PdfFontSource;
  /**
   * Loader for the faces the layout names. Defaults to {@link appFontLoader} — the very
   * `createDocumentFontLoader()` the export dialog hands `runExport` — so the thumbnail embeds the
   * same face bytes the PDF button does (an embedded asset by id, a bundled face from `/fonts`).
   */
  readonly loadFont?: PdfFontLoader;
  /** Image bytes keyed by asset id; defaults to the asset side-car's bytes for this document. */
  readonly images?: PdfImageSource;
  /** Defaults to the browser rasteriser. */
  readonly rasterise?: PreviewRasteriser;
}

/**
 * The app's face loader, built once (issue #609).
 *
 * `@opub/pdf` needs the binaries behind every `resolvedFace.file` in the layout; without one it
 * throws `exportToPdf needs font bytes for "Inter-Bold.ttf"` and the whole preview is skipped.
 * The editor's scheduler has no caller to inject that port, so the default lives here — and it is
 * the exporter's own loader ({@link createDocumentFontLoader}), not a second one: an imported face
 * resolves from the asset side-car, a bundled face from `/fonts`. Built lazily so importing this
 * module under Node (where there is no `/fonts` route) costs nothing until a render runs.
 */
let appFontLoader: PdfFontLoader | undefined;

function defaultLoadFont(): PdfFontLoader {
  appFontLoader ??= createDocumentFontLoader();
  return appFontLoader;
}

/**
 * Renders page 1 of `document` to PNG bytes, ready to be declared as the document's preview asset
 * ({@link saveInputWithPreview} is what puts it into an archive).
 *
 * Throws when the document has no pages, when the PDF could not be produced, or when the rasteriser
 * refuses — {@link refreshPreviewPng} is the resilient wrapper the editor uses, and this one stays
 * a plain function so a test can assert the failure rather than a silence.
 */
export async function renderPreviewPng(input: PreviewRenderInput): Promise<Uint8Array> {
  const firstPage = selectPages(input.document, input.layout, [PREVIEW_PAGE_INDEX]);

  const pdfBytes = await exportToPdf(firstPage.document, firstPage.layout, {
    title: input.document.title,
    // A thumbnail is rasterised immediately, so a structure tree would only add bytes (#494).
    tagged: false,
    // No print mark geometry: a thumbnail is the page, not a proof sheet.
    marks: {},
    ...(input.fonts === undefined ? {} : { fonts: input.fonts }),
    // Always resolved, never optional: `exportToPdf` throws for any text without face bytes, and
    // the editor's scheduler cannot inject a port (#609).
    loadFont: input.loadFont ?? defaultLoadFont(),
    ...(input.images === undefined ? {} : { images: input.images }),
  });

  const rasterise = input.rasterise ?? rasteriseInBrowser;
  const [page] = await rasterise(pdfBytes, {
    dpi: PREVIEW_DPI,
    format: "png",
    pages: [0],
  });
  if (page === undefined) {
    throw new Error("the rasteriser returned no page for the preview");
  }
  return page.bytes;
}

/** The browser backend, imported lazily so this module also loads under Node (tests). */
async function rasteriseInBrowser(
  pdfBytes: Uint8Array,
  options: RasteriseOptions,
): Promise<readonly RasterPage[]> {
  const { rasterisePdfInBrowser } = await import("@opub/pdf/raster-browser");
  return rasterisePdfInBrowser(pdfBytes, options);
}

// ---------------------------------------------------------------------------------------------
// The cache the save path reads
// ---------------------------------------------------------------------------------------------

/**
 * The newest successful preview, bound to the document it was rendered for by identity: the store
 * replaces the whole document object on every edit, so an edit invalidates the cache for free and a
 * stale thumbnail can never be written beside newer pages.
 */
let cached: { document: Document; png: Uint8Array } | undefined;

/** The render in flight, so a burst of schedules renders once. */
let running: { document: Document; promise: Promise<Uint8Array | undefined> } | undefined;

/** The pending debounce timer. */
let timer: ReturnType<typeof setTimeout> | undefined;

/** True once a thumbnail failure has been logged, so a broken backend warns once per session. */
let loggedFailure = false;

/** The cached preview for exactly `document`, or `undefined` when there is none for it. */
export function cachedPreviewPng(document: Document): Uint8Array | undefined {
  return cached !== undefined && cached.document === document ? cached.png : undefined;
}

/**
 * Adopts the `preview.png` an archive was opened with as the cached thumbnail for `document`
 * (issue #472), so re-saving an untouched document does not drop a preview it already had.
 *
 * Only `openOpubBytes` seeds the cache this way, and it seeds it with the *document it is about to
 * install*: the cache is bound by identity, so the first edit invalidates the seeded thumbnail
 * exactly like a rendered one and a stale preview is never written beside newer pages.
 */
export function seedPreviewPng(document: Document, png: Uint8Array): void {
  cached = { document, png };
}

/**
 * The document plus asset bytes `serializeOpub` should write, with the cached thumbnail folded in.
 *
 * `preview.png` is a declared asset on save (issue #472): `withPreviewAsset` stamps the entry's
 * sha256 from the bytes and its pixel size from the PNG header, and the bytes travel in the same
 * `assets` map every other asset comes from. When nothing is cached the preview declaration is
 * stripped instead of written, so the archive is a normal, thumbnail-less one — a missing render
 * never fails a save, and a declaration without bytes can never reach the writer.
 *
 * The input document is not mutated; both core helpers return copies.
 */
export function saveInputWithPreview(document: Document): {
  document: Document;
  assets: Record<string, Uint8Array>;
} {
  const preview = cachedPreviewPng(document);
  const assets = assetsForDocument(document, currentAssets());
  if (preview === undefined) return { document: withoutPreviewAsset(document), assets };
  return {
    document: withPreviewAsset(withoutPreviewAsset(document), preview),
    assets: { ...assets, [PREVIEW_ASSET_ID]: preview },
  };
}

/**
 * Renders a preview for `target` and caches it, swallowing every failure.
 *
 * This is the function the editor schedules and the only place a thumbnail error is reported: the
 * message goes to the console once per session and the archive is then written without a
 * `preview.png`. Returns the bytes on success and `undefined` on failure, so a test can drive both.
 */
export function refreshPreviewPng(
  target: PreviewTarget,
  overrides: Omit<PreviewRenderInput, "document" | "layout"> = {},
): Promise<Uint8Array | undefined> {
  const known = cachedPreviewPng(target.document);
  if (known !== undefined) return Promise.resolve(known);
  if (running !== undefined && running.document === target.document) return running.promise;

  // The side-car's bytes for exactly the assets this document declares: an image frame paints, an
  // orphan left behind by an undo is not handed to the exporter.
  const input: PreviewRenderInput = {
    document: target.document,
    layout: target.layout,
    images: assetsForDocument(target.document, currentAssets()),
    ...overrides,
  };
  const promise = renderPreviewPng(input).then(
    (png) => {
      cached = { document: target.document, png };
      return png;
    },
    (error: unknown) => {
      if (!loggedFailure) {
        loggedFailure = true;
        console.warn(
          "Could not render the .opub preview thumbnail; saving without preview.png.",
          error,
        );
      }
      return undefined;
    },
  );

  const owned: { document: Document; promise: Promise<Uint8Array | undefined> } = {
    document: target.document,
    promise,
  };
  running = owned;
  void promise.finally(() => {
    if (running === owned) running = undefined;
  });
  return promise;
}

/**
 * Queues a preview render for `target` after {@link PREVIEW_DEBOUNCE_MS} of quiet.
 *
 * Called by `useDocumentLayout` with the layout the canvas already computed, so there is no second
 * layout pass and no work at all when the document did not change. Repeated calls for the same
 * document (one per canvas that mounts) collapse into one timer.
 *
 * `overrides` exists for the same reason it does on {@link refreshPreviewPng} — a test drives the
 * app's scheduler with no browser canvas — and the app itself passes none, so the font loader and
 * the rasteriser are the module's defaults.
 */
export function schedulePreviewPng(
  target: PreviewTarget,
  overrides: Omit<PreviewRenderInput, "document" | "layout"> = {},
): void {
  if (cachedPreviewPng(target.document) !== undefined) return;
  if (running !== undefined && running.document === target.document) return;
  if (timer !== undefined) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    void refreshPreviewPng(target, overrides);
  }, PREVIEW_DEBOUNCE_MS);
}

/** Clears the cache, the pending timer and the once-only log flag. */
export function resetPreviewCacheForTests(): void {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  cached = undefined;
  running = undefined;
  loggedFailure = false;
}
