import { safeAssetBytes } from "../hooks/useAssetUrls.js";

/**
 * Preview `blob:` URLs for a template card's assets (issue #502).
 *
 * A picker card renders through the same `PageCanvas` the editor does, so it needs the same gate
 * in front of the bytes: an `.opub-template` arrives from another machine and can carry an SVG with
 * script, `<foreignObject>`, an event handler or a `<style>` element. `TemplatePicker` used to hand
 * every asset straight to `URL.createObjectURL`, which is exactly the path `useAssetUrls` closed for
 * the open document. Routing through {@link safeAssetBytes} — the single copy of that rule — means
 * there is one answer to "which bytes may become a URL", not two that can drift.
 *
 * An asset that fails sanitisation is **skipped**: it gets no URL at all, so `PageCanvas` paints
 * nothing for that frame rather than asking the engine to parse a hostile document. A raster is
 * passed through untouched. Pure and DOM-free apart from the two `URL` calls, so Vitest can cover
 * the skip without rendering React.
 */
export function previewAssetUrls(
  mimeById: Readonly<Record<string, string | undefined>>,
  assets: Readonly<Record<string, Uint8Array>>,
): Record<string, string> {
  const next: Record<string, string> = {};
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return next;
  for (const [assetId, bytes] of Object.entries(assets)) {
    const type = mimeById[assetId] ?? "application/octet-stream";
    const safe = safeAssetBytes(type, bytes);
    if (safe === null) continue;
    next[assetId] = URL.createObjectURL(new Blob([safe as BlobPart], { type }));
  }
  return next;
}
