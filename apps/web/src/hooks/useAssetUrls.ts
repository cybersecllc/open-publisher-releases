import { sanitizeSvg } from "@opub/pdf";
import { useEffect, useState } from "react";

import { sha256Hex } from "@opub/core";

import { useAssetStore } from "../io/assetStore.js";

/**
 * Bytes that are safe to hand to the engine as a `blob:` URL, or `null` to skip the asset.
 *
 * A raster is passed through untouched; an SVG is re-run through the shared sanitizer that the PDF
 * exporter uses. An unsafe SVG (script, `foreignObject`, event handler, external reference…) yields
 * `null`, so {@link useAssetUrls} never creates a URL for it — the page shows nothing instead of
 * asking the engine to execute the document.
 */
export function safeAssetBytes(mimeType: string, bytes: Uint8Array): Uint8Array | null {
  if (mimeType !== "image/svg+xml") return bytes;
  try {
    sanitizeSvg(bytes);
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Object URLs for every asset byte blob currently in the side-car, keyed by asset id.
 *
 * `PageCanvas` needs a URL, not bytes. The MIME type comes from the document's `AssetEntry`; a
 * missing entry falls back to a byte sniff via `application/octet-stream`, which browsers still
 * render for PNG/JPEG. Bytes that fail {@link safeAssetBytes} are skipped rather than rendered.
 *
 * **A blob URL is reused while the asset's content is unchanged, and only a replaced or deleted
 * asset is revoked.** React runs an effect more than once for one state change (StrictMode in dev,
 * and undo/redo re-publishing the same bytes as a fresh `Uint8Array`), so the old "mint every URL,
 * revoke the previous set on cleanup" minted a fresh URL on each run and revoked the one the DOM
 * had already painted: the browser logged `Failed to load resource: net::ERR_FILE_NOT_FOUND` for a
 * `blob:` URL that had existed a frame earlier (undo then redo of an inserted QR code caught it,
 * #206). Identity of the byte array is not enough — redo hands back a new array with the same
 * bytes — so the cache key is the asset's declared `sha256`, which is exactly the document's notion
 * of "same asset". Bytes without a declared digest (a side-car key the document does not describe)
 * fall back to array identity.
 */

interface UrlCacheEntry {
  /** What minted this URL: the declared sha256 when the document has one, else byte identity. */
  readonly key: string | Uint8Array;
  readonly url: string;
  /** The MIME type baked into the blob, so a re-typed asset gets a new blob. */
  readonly type: string;
}

/**
 * One URL per asset id, kept across effect runs.
 *
 * Module-level rather than a hook-local ref: the cache owns the URL lifecycle for the mounted app,
 * and a per-render copy would revoke and re-mint every blob on each state change.
 */
const cache = new Map<string, UrlCacheEntry>();

/** Grace period before a removed asset's blob URL is revoked, so a painted frame cannot outlive it. */
const DELETED_ASSET_REVOKE_MS = 10_000;

/**
 * Whether the cached URL can serve a render that computed `key`.
 *
 * A side-car entry can gain its declared digest one render later (the document declares the asset
 * after the bytes land), so the key upgrades from byte identity to `sha256`. That is the same blob:
 * compare the digest against the cached bytes (once per asset, at most) instead of minting a second
 * URL and revoking the one the canvas painted.
 */
function sameAsset(cached: UrlCacheEntry, key: string | Uint8Array): boolean {
  if (cached.key === key) return true;
  if (typeof key !== "string" || typeof cached.key === "string") return false;
  return sha256Hex(cached.key) === key;
}

export function useAssetUrls(
  mimeById: Readonly<Record<string, string | undefined>>,
  sha256ById: Readonly<Record<string, string | undefined>> = {},
): Readonly<Record<string, string>> {
  const assets = useAssetStore((state) => state.assets);
  const [urls, setUrls] = useState<Readonly<Record<string, string>>>({});

  useEffect(() => {
    if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
    const next: Record<string, string> = {};
    for (const [assetId, bytes] of Object.entries(assets)) {
      const type = mimeById[assetId] ?? "application/octet-stream";
      const safe = safeAssetBytes(type, bytes);
      if (safe === null) continue;
      const key = sha256ById[assetId] ?? bytes;
      const cached = cache.get(assetId);
      if (cached !== undefined && cached.type === type && sameAsset(cached, key)) {
        // Adopt the stronger key: a URL minted before the document declared the asset's digest is
        // the same blob, and re-minting it would revoke a URL the canvas has already painted.
        cache.set(assetId, { key, url: cached.url, type });
        next[assetId] = cached.url;
        continue;
      }
      // Same grace period as a deletion: the canvas may still paint the previous href for a frame.
      if (cached !== undefined) {
        const previous = cached.url;
        setTimeout(() => URL.revokeObjectURL(previous), DELETED_ASSET_REVOKE_MS);
      }
      const url = URL.createObjectURL(new Blob([safe as BlobPart], { type }));
      cache.set(assetId, { key, url, type });
      next[assetId] = url;
    }
    // An asset that left the side-car entirely (undo of an insert, a delete) is dropped from the
    // map, but its blob is revoked on a short delay rather than now: the effect runs before React
    // re-renders the canvas, so revoking here pulled the URL out from under an `<image>` that still
    // carried the old `href`, and the browser logged `Failed to load resource: net::ERR_FILE_NOT_FOUND`
    // (undo of an inserted QR code, #206). Ten seconds is long past the next paint and keeps a
    // undo/redo cycle from accumulating blobs.
    for (const [assetId, entry] of cache) {
      if (next[assetId] === undefined) {
        cache.delete(assetId);
        setTimeout(() => URL.revokeObjectURL(entry.url), DELETED_ASSET_REVOKE_MS);
      }
    }
    setUrls(next);
    // The descriptor maps are rebuilt from the document; depend on their serialised value so a new
    // object identity with the same content does not churn every blob URL.
  }, [assets, JSON.stringify(mimeById), JSON.stringify(sha256ById)]);

  return urls;
}
