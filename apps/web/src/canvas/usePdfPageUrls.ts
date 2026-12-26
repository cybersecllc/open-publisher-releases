/**
 * The `data:` previews of every placed PDF page on one painted page (#492).
 *
 * A page model names each PDF frame's asset and page (`SvgImageModel.pdfPage`), so this hook never
 * reads the document: it collects the distinct (asset, page) pairs under the objects it is given,
 * rasterises the ones that are not cached yet and hands back `pdfPreviewKey → data URL`. Only the
 * objects a renderer is about to paint are considered, so opening a document with a PDF on page
 * twelve costs nothing until page twelve is on screen.
 *
 * Failures are swallowed: a PDF that will not parse paints nothing, exactly as a missing image asset
 * does, rather than replacing the page with an error.
 */
import { useEffect, useMemo, useState } from "react";

import { useAssetStore } from "../io/assetStore.js";
import type { SvgObjectModel } from "./model.js";
import { cachedPdfPreview, pdfPagePreview, pdfPreviewKey } from "./pdfPreview.js";

interface PlacedPage {
  readonly assetId: string;
  readonly pageIndex: number;
}

/** One entry per distinct (asset, page) pair among the image frames, in paint order. */
function placedPages(
  objects: readonly SvgObjectModel[],
): readonly (readonly [string, PlacedPage])[] {
  const pairs = new Map<string, PlacedPage>();
  for (const object of objects) {
    if (object.kind !== "image" || object.pdfPage === null) continue;
    const key = pdfPreviewKey(object.assetId, object.pdfPage.index);
    if (!pairs.has(key))
      pairs.set(key, { assetId: object.assetId, pageIndex: object.pdfPage.index });
  }
  return [...pairs];
}

export function usePdfPageUrls(
  objects: readonly SvgObjectModel[],
): Readonly<Record<string, string>> {
  const pages = useMemo(() => placedPages(objects), [objects]);
  // Byte arrays are stored by reference in the side-car, so this record's identity changes only when
  // the assets do — one subscription per painted page, however many frames it holds.
  const assets = useAssetStore((state) => state.assets);
  const [urls, setUrls] = useState<Readonly<Record<string, string>>>({});

  useEffect(() => {
    let cancelled = false;
    const found: Record<string, string> = {};
    for (const [key, page] of pages) {
      // A preview that is already on screen is published in this same pass, so a re-mount (zoom,
      // page switch) never blanks a frame that was painted a moment ago.
      const ready = cachedPdfPreview(page.assetId, page.pageIndex);
      if (ready !== null) {
        found[key] = ready;
        continue;
      }
      const bytes = assets[page.assetId];
      if (bytes === undefined) continue;
      void pdfPagePreview(bytes, page.pageIndex, page.assetId).then(
        (url) => {
          found[key] = url;
          if (!cancelled) setUrls({ ...found });
        },
        () => {
          // Nothing to paint: the frame keeps its geometry and shows the page's background.
        },
      );
    }
    setUrls(found);
    return () => {
      cancelled = true;
    };
  }, [pages, assets]);

  return urls;
}
