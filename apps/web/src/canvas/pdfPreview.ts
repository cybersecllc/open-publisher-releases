/**
 * Canvas previews of a placed `application/pdf` page (#492).
 *
 * A PDF asset is embedded in the exported file as a vector Form XObject (`embedPdf` in
 * `packages/pdf`), but the editor paints SVG: an `<image>` needs an `href`, and a `blob:` URL
 * pointing at a PDF file renders nothing. So the canvas rasterises the one page the frame shows and
 * paints the result into the geometry the layout engine already computed — the preview never
 * decides where the frame is or how big it is, and nothing here measures text, wraps a line or asks
 * `@opub/layout` for anything.
 *
 * `pdfjs-dist` is loaded through a dynamic `import()` on purpose: it is several hundred kilobytes
 * and only a document that actually places a PDF should pay for it, so the build emits it (and its
 * worker) as separate chunks and the editor's first paint is unaffected.
 *
 * A raster is cached for the session, keyed by asset + page + scale. The asset id is the content
 * hash, so a replaced asset is a different id and can never be served a stale preview.
 */

/** Device pixels per PDF point in a preview raster; 2 is ≈ 144 dpi, crisp at ordinary zoom. */
export const PDF_PREVIEW_SCALE = 2;

/** Longest edge of a preview raster, in pixels: a plot-size sheet must not allocate 8000 px. */
const MAX_PREVIEW_EDGE_PX = 2400;

/** Resolved `data:` URLs, keyed by {@link pdfPreviewKey}. */
const resolved = new Map<string, string>();

/** Rasterisations in flight, so two frames showing one page share a single render. */
const pending = new Map<string, Promise<string>>();

/**
 * The cache key for one preview.
 *
 * `scale` is part of the key because a raster is only valid at the resolution it was drawn at; the
 * edge cap inside {@link rasterisePage} can lower the *effective* scale of a very large page, but
 * the key stays the requested one so a cache lookup never has to load the document first.
 */
export function pdfPreviewKey(
  assetId: string,
  pageIndex: number,
  scale = PDF_PREVIEW_SCALE,
): string {
  return `${assetId}|${pageIndex}|${scale}`;
}

/** The preview already rasterised for this asset+page, or `null` when it is not cached yet. */
export function cachedPdfPreview(
  assetId: string,
  pageIndex: number,
  scale = PDF_PREVIEW_SCALE,
): string | null {
  return resolved.get(pdfPreviewKey(assetId, pageIndex, scale)) ?? null;
}

/**
 * A `data:` URL of one page of a PDF asset, rasterised on first use and cached afterwards.
 *
 * `bytes` must be the asset side-car's own array: the PDF is handed to the worker as a *copy*
 * (`Uint8Array.prototype.slice`) because `getDocument` transfers its buffer and would detach the
 * bytes the document would then save.
 */
export async function pdfPagePreview(
  bytes: Uint8Array,
  pageIndex: number,
  assetId: string,
  scale = PDF_PREVIEW_SCALE,
): Promise<string> {
  const key = pdfPreviewKey(assetId, pageIndex, scale);
  const done = resolved.get(key);
  if (done !== undefined) return done;
  const running = pending.get(key);
  if (running !== undefined) return running;
  const task = rasterisePage(bytes, pageIndex).then(
    (url) => {
      resolved.set(key, url);
      pending.delete(key);
      return url;
    },
    (error: unknown) => {
      // A page that will not rasterise must be retryable: the next mount asks again rather than
      // painting nothing for the rest of the session.
      pending.delete(key);
      throw error;
    },
  );
  pending.set(key, task);
  return task;
}

/** Drops every cached preview. Exposed for tests and for a document swap. */
export function clearPdfPreviews(): void {
  resolved.clear();
  pending.clear();
}

/** Loads pdf.js and its worker, both lazily, and paints one page onto an off-screen canvas. */
async function rasterisePage(bytes: Uint8Array, pageIndex: number): Promise<string> {
  const [pdfjs, worker] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  const loading = pdfjs.getDocument({
    // A copy: `getDocument` transfers the buffer to the worker, detaching the original.
    data: bytes.slice(),
  });
  try {
    const pdfDocument = await loading.promise;
    const page = await pdfDocument.getPage(pageIndex + 1);
    const natural = page.getViewport({ scale: 1 });
    const scale = Math.min(
      PDF_PREVIEW_SCALE,
      MAX_PREVIEW_EDGE_PX / Math.max(natural.width, natural.height),
    );
    const viewport = page.getViewport({ scale });
    const canvas = globalThis.document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    await page.render({ canvas, viewport }).promise;
    page.cleanup();
    return canvas.toDataURL("image/png");
  } finally {
    // Teardown belongs to the load task: `PDFDocumentProxy` has no `destroy()` of its own, and
    // destroying the task is what releases the worker and the page's resources.
    await loading.destroy();
  }
}
