import type { Document } from "@opub/core";
import {
  missingEmbeddedFontWarning,
  registerEmbeddedFonts,
  type FontRegistry,
  type EmbeddedFontWarning,
} from "@opub/templates";

/**
 * The document's embedded faces, registered on a copy of the bundled registry (issue #477, M8.1).
 *
 * There is exactly one place that decides which registry the editor measures with, and it is this
 * one: the layout engine, the canvas, the character panels' font lists, the PDF exporter and the
 * status bar all read the registry `useBundledFonts` publishes, so an imported face reaches them
 * together or not at all.
 *
 * The composition is a *fork* per font-asset set, never a mutation of the bundled registry:
 *
 *   - undoing `AddFontAsset` (or `RemoveFontAsset`) drops the declaration, and the next
 *     composition is a fresh fork that no longer carries the face — the family disappears from the
 *     dropdowns and layout falls back, exactly as if it had never been imported;
 *   - another document opened in the same session cannot inherit this one's faces;
 *   - `FontRegistry.fork` shares the parsed `Font` objects, so a fork costs one map copy and no
 *     re-parse — the only parse is the embedded faces' own.
 *
 * Parsing is memoised on the declaration set (`fontAssetKey`), not on the document object: every
 * keystroke replaces the document, and re-parsing a 700 KiB font per keystroke would stall the
 * editor. A document with no font assets returns the bundled registry itself, so the common case
 * allocates nothing.
 */

/**
 * `asset_<hex>` plus its declared digest and whether the side-car currently holds its bytes, in a
 * stable order — a declaration-set fingerprint.
 *
 * The bytes flag matters: a document can be adopted a moment before its asset side-car is filled
 * (open is two store writes), and a key that ignored it would memoise the "no bytes" composition
 * and never rebuild once the bytes arrived.
 */
export function fontAssetKey(
  document: Document | null | undefined,
  assets: Readonly<Record<string, Uint8Array>> = {},
): string {
  if (document === null || document === undefined) return "";
  const parts: string[] = [];
  for (const assetId of Object.keys(document.assets).sort()) {
    const entry = document.assets[assetId];
    if (entry === undefined) continue;
    if (entry.mimeType !== "font/ttf" && entry.mimeType !== "font/otf") continue;
    parts.push(`${assetId}:${entry.sha256}:${assets[assetId] === undefined ? 0 : 1}`);
  }
  return parts.join("|");
}

interface RegistryCacheEntry {
  readonly base: FontRegistry;
  readonly key: string;
  readonly registry: FontRegistry;
  readonly warnings: readonly EmbeddedFontWarning[];
}

/**
 * One-slot cache. The editor renders the same declaration set from several components in a single
 * commit (`useFontRegistry` is called by the canvas, the inspector and the status bar), and they
 * must all receive the *same* registry instance or `layoutMemo` would recompute per caller.
 */
let cache: RegistryCacheEntry | undefined;

/** What a composition produced: the registry to measure with, plus any refused assets. */
export interface DocumentFontRegistry {
  readonly registry: FontRegistry;
  /** `font-invalid` warnings for declared fonts whose bytes are missing or unparseable. */
  readonly warnings: readonly EmbeddedFontWarning[];
}

/**
 * `base` extended with every embedded face `document` declares, using the side-car's bytes.
 *
 * `assets` are the raw bytes (`useAssetStore`); an id with no bytes is reported as a warning and
 * skipped, which is what `layoutDocument` itself does for the same document. Never throws: a
 * damaged import must not stop a document from opening.
 */
export function documentFontRegistry(
  base: FontRegistry,
  document: Document,
  assets: Readonly<Record<string, Uint8Array>>,
): DocumentFontRegistry {
  const key = fontAssetKey(document, assets);
  if (key === "") return { registry: base, warnings: [] };

  if (cache !== undefined && cache.base === base && cache.key === key) {
    return { registry: cache.registry, warnings: cache.warnings };
  }

  const registry = base.fork();
  // Mirrors `layoutDocument`'s embedded-font pass, asset-id order included, so the editor and the
  // print/export layout agree on a broken declaration: a font the document declares but whose bytes
  // the side-car does not hold is a `font-invalid` warning, never a silently skipped asset.
  const warnings: EmbeddedFontWarning[] = [];
  for (const assetId of Object.keys(document.assets).sort()) {
    const entry = document.assets[assetId];
    if (entry === undefined) continue;
    if (entry.mimeType !== "font/ttf" && entry.mimeType !== "font/otf") continue;

    const data = assets[assetId];
    if (data === undefined) {
      warnings.push(missingEmbeddedFontWarning(assetId));
      continue;
    }

    warnings.push(
      ...registerEmbeddedFonts(registry, [{ assetId, mimeType: entry.mimeType, data }]),
    );
  }
  cache = { base, key, registry, warnings };
  return { registry, warnings };
}

/** Drops the memo; tests only, so one case cannot see the previous case's fork. */
export function resetDocumentFontRegistryCacheForTests(): void {
  cache = undefined;
}
