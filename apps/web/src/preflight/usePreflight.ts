/**
 * `usePreflight` — the report for the open document, recomputed only when the inputs change.
 *
 * The layout already carries `hasOverflow`, so the expensive work (measurement) is the layout that
 * `useDocumentLayout` memoises; this hook only walks pages and frames. It is memoised on the layout
 * identity (which changes whenever the document or the font registry does) plus the asset byte
 * record's identity (which changes on every `setAsset`), so a pan or a selection never re-runs it.
 *
 * `null` while the bundled fonts are still loading: the overflow flag does not exist yet, and the
 * panel and the export gate both render a "waiting for fonts" line instead of a claim.
 */
import { useMemo } from "react";

import { useDocumentLayout } from "../hooks/useDocumentLayout.js";
import { useAssetStore } from "../io/assetStore.js";
import { runPreflight, type PreflightReport } from "./checks.js";

export function usePreflight(): PreflightReport | null {
  const documentLayout = useDocumentLayout();
  const assets = useAssetStore((state) => state.assets);

  return useMemo(() => {
    if (documentLayout === null) return null;
    return runPreflight({
      document: documentLayout.document,
      layout: documentLayout.layout,
      assetBytes: new Set(Object.keys(assets)),
    });
  }, [documentLayout, assets]);
}
