/**
 * Insert → Icon… asset construction (issue #210).
 *
 * The geometry lives in `./icons.ts`; the dialog/panel lives in the components tree. What is left
 * is the small, decision-free step that turns "this icon in this colour" into the pair an image
 * frame needs: the exact SVG bytes, their `sha256`, and the `AssetEntry` that names them.
 *
 * It is a pure function on purpose. `@opub/core` verifies an asset's `sha256` on load
 * (`packages/core/src/opub.ts`), so the digest here has to be the digest of the bytes written to
 * the side-car, not of some intermediate string — computing both in one place makes that
 * impossible to get wrong, and `tests/unit/icon-insert.test.ts` pins it.
 */
import { sha256Hex, type AssetEntry } from "@opub/core";

import { iconSvgBytes, normalizeIconColour, type IconDefinition } from "./icons.js";

/** The square the inserted icon gets, in points — comfortable at badge/label size. */
export const ICON_FRAME_SIZE_PT = 96;

export interface IconInsertAsset {
  /** What the frame's `assetId` points at, and what lands in `document.assets`. */
  readonly asset: AssetEntry;
  /** The `image/svg+xml` bytes the asset side-car stores. */
  readonly bytes: Uint8Array;
  /** The lowercase hex digest of {@link bytes}; also the asset id's stem. */
  readonly sha256: string;
}

/**
 * Builds the asset for one icon at one colour.
 *
 * The colour is normalised first, so the bytes — and therefore the digest — are a function of the
 * icon and the *effective* colour only. A caller that passes `"  #FFF "` gets the bytes of `#fff`,
 * which is what prevents two spellings of the same colour from declaring two assets.
 */
export function iconInsertAsset(icon: IconDefinition, colour: string): IconInsertAsset {
  const bytes = iconSvgBytes(icon, normalizeIconColour(colour));
  const sha256 = sha256Hex(bytes);
  const asset: AssetEntry = {
    id: `asset_${sha256.slice(0, 16)}`,
    filename: `${icon.id}.svg`,
    mimeType: "image/svg+xml",
    sha256,
  };
  return { asset, bytes, sha256 };
}
