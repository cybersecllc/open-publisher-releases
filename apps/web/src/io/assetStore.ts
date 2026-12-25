import type { Document, PageObject } from "@opub/core";
import { create } from "zustand";

/**
 * Raw bytes for every asset referenced by the open document, keyed by asset id.
 *
 * `Document` only carries asset *metadata* (`AssetEntry`: mime type, size, sha256) — the bytes live
 * beside it, exactly as they do in the `.opub` container (`assets/<id>.<ext>`). This store is that
 * side-car: `deserializeOpub` fills it on open, `serializeOpub` and the autosave record read it on
 * save. Byte arrays are stored by reference and never mutated (the sha256 in the document would
 * stop matching); replacing an asset means setting a new `Uint8Array`.
 *
 * The store is deliberately *looser* than the document: bytes for an asset can outlive the
 * document's declaration of it (undoing a `ReplaceImageAsset` or an image paste reverts
 * `document.assets`, and a rejected replace leaves bytes behind). `serializeOpub` refuses bytes no
 * declaration can name (`undeclared-asset-bytes`), so writers must go through
 * {@link assetsForDocument} rather than handing it the whole store.
 */
export interface AssetStore {
  assets: Record<string, Uint8Array>;
  /** Replaces the whole set — used when a document is opened or restored. */
  setAssets: (assets: Record<string, Uint8Array>) => void;
  setAsset: (assetId: string, bytes: Uint8Array) => void;
  removeAsset: (assetId: string) => void;
  clear: () => void;
}

export const useAssetStore = create<AssetStore>()((set) => ({
  assets: {},

  setAssets: (assets) => set({ assets: { ...assets } }),

  setAsset: (assetId, bytes) => set((state) => ({ assets: { ...state.assets, [assetId]: bytes } })),

  removeAsset: (assetId) =>
    set((state) => {
      if (!(assetId in state.assets)) return state;
      const next = { ...state.assets };
      delete next[assetId];
      return { assets: next };
    }),

  clear: () => set({ assets: {} }),
}));

/** Current bytes record, for non-React callers (save, autosave). */
export function currentAssets(): Record<string, Uint8Array> {
  return useAssetStore.getState().assets;
}

/** Adds every image asset id in `objects` to `into`, descending into groups. */
function collectImageAssetIds(objects: readonly PageObject[], into: Set<string>): void {
  for (const object of objects) {
    if (object.type === "image") into.add(object.assetId);
    else if (object.type === "group") collectImageAssetIds(object.children, into);
  }
}

/**
 * Every asset id the document's content points at: image frames on pages and on master pages,
 * nested groups included. Stories carry text only — no object in the model references an asset
 * except an image frame — so pages and master pages are the complete set.
 */
export function referencedAssetIds(document: Document): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const page of document.pages) collectImageAssetIds(page.objects, ids);
  for (const master of Object.values(document.masterPages))
    collectImageAssetIds(master.objects, ids);
  return ids;
}

/**
 * The asset bytes that belong in an `.opub` written from `document`.
 *
 * Wanted = what the content references (image frames, master pages and groups included) plus what
 * the document declares without a frame yet — an embedded `font/ttf` asset, or an image asset a
 * command declared. `serializeOpub` needs a byte stream for every declared asset, so the
 * declaration wins in the end: an id that is referenced but not declared is dropped, because the
 * container has no mime type to name its file with. Everything else in `assets` is a leftover of an
 * undone or rejected edit — undoing an image paste or a `ReplaceImageAsset` reverts
 * `document.assets` but never the side-car — and passing those through is what made File → Save
 * fail forever with `undeclared-asset-bytes`.
 */
export function assetsForDocument(
  document: Document,
  assets: Readonly<Record<string, Uint8Array>>,
): Record<string, Uint8Array> {
  const wanted = new Set<string>(referencedAssetIds(document));
  for (const assetId of Object.keys(document.assets)) wanted.add(assetId);

  const out: Record<string, Uint8Array> = {};
  for (const assetId of wanted) {
    // Only declared assets can be stored: `document.assets` supplies the file name.
    if (!(assetId in document.assets)) continue;
    const bytes = assets[assetId];
    if (bytes !== undefined) out[assetId] = bytes;
  }
  return out;
}
