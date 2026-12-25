/**
 * Unit tests for the Insert → Icon… asset builder (#210).
 *
 * The contract: `iconInsertAsset` is the only place that turns "this icon in this colour" into the
 * `AssetEntry` + bytes pair an image frame carries, and the digest in the entry has to be the digest
 * of *those* bytes. `@opub/core` re-verifies `AssetEntry.sha256` when it reads a package
 * (`packages/core/src/opub.ts`, `asset-sha256-mismatch`), so a digest computed from anything other
 * than the stored bytes would produce a document that saves fine and fails to reopen. These tests
 * pin the pairing rather than the SVG markup, which `tests/icon-library.test.ts` already covers.
 */
import { describe, expect, it } from "vitest";

import { sha256Hex } from "@opub/core";

import { ICON_FRAME_SIZE_PT, iconInsertAsset } from "../../apps/web/src/lib/iconInsert.js";
import {
  DEFAULT_ICON_COLOUR,
  iconSvgBytes,
  normalizeIconColour,
  findIcon,
} from "../../apps/web/src/lib/icons.js";

function iconOrThrow(id: string) {
  const icon = findIcon(id);
  if (icon === undefined) throw new Error(`no bundled icon "${id}"`);
  return icon;
}

describe("iconInsertAsset", () => {
  it("declares an SVG asset whose digest is the digest of its own bytes", () => {
    const icon = iconOrThrow("calendar");
    const { asset, bytes, sha256 } = iconInsertAsset(icon, "#1d4ed8");

    expect(asset.mimeType).toBe("image/svg+xml");
    expect(asset.filename).toBe("calendar.svg");
    expect(sha256).toBe(sha256Hex(bytes));
    expect(asset.sha256).toBe(sha256);
    // The id is derived from the digest, so equal bytes always name the same asset.
    expect(asset.id).toBe(`asset_${sha256.slice(0, 16)}`);
    expect(asset.id).toMatch(/^asset_[0-9a-f]{16}$/);
  });

  it("stores exactly the bytes iconSvgBytes produces for the effective colour", () => {
    const icon = iconOrThrow("star");
    const { bytes } = iconInsertAsset(icon, "#0f766e");

    expect(bytes).toEqual(iconSvgBytes(icon, normalizeIconColour("#0f766e")));
    expect(new TextDecoder().decode(bytes)).toContain('stroke="#0f766e"');
  });

  it("normalises the colour, so two spellings of one colour declare one asset", () => {
    const icon = iconOrThrow("person");
    const canonical = iconInsertAsset(icon, DEFAULT_ICON_COLOUR);
    const sloppy = iconInsertAsset(icon, `  ${DEFAULT_ICON_COLOUR.toUpperCase()}  `);

    expect(sloppy.asset.id).toBe(canonical.asset.id);
    expect(sloppy.sha256).toBe(canonical.sha256);
    expect(sloppy.bytes).toEqual(canonical.bytes);
  });

  it("falls back to the default colour for an unparsable colour instead of storing it", () => {
    const icon = iconOrThrow("person");
    const fallback = iconInsertAsset(icon, "not-a-colour");

    expect(fallback.bytes).toEqual(iconInsertAsset(icon, DEFAULT_ICON_COLOUR).bytes);
  });

  it("distinguishes colours and icons by digest", () => {
    const icon = iconOrThrow("check");
    const otherIcon = iconOrThrow("close");

    expect(iconInsertAsset(icon, "#b91c1c").sha256).not.toBe(
      iconInsertAsset(icon, "#7e22ce").sha256,
    );
    expect(iconInsertAsset(icon, DEFAULT_ICON_COLOUR).sha256).not.toBe(
      iconInsertAsset(otherIcon, DEFAULT_ICON_COLOUR).sha256,
    );
  });

  it("sizes the inserted square in points", () => {
    // Points are canonical (1 in = 72 pt); the frame size is a constant, never a CSS pixel value.
    expect(ICON_FRAME_SIZE_PT).toBe(96);
    expect(Number.isInteger(ICON_FRAME_SIZE_PT)).toBe(true);
  });
});
