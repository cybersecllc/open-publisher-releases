/**
 * Blob-URL creation for side-car assets (issue #232).
 *
 * `useAssetUrls` turns asset bytes into `blob:` URLs for the WebView. An `.opub` opened from an
 * untrusted source can carry an SVG with script or `<foreignObject>`, so the bytes are re-checked
 * before any URL exists: an unsafe SVG is skipped (no URL, nothing to render) instead of being
 * handed to the engine. Rasters are passed through untouched.
 */
import { describe, expect, it } from "vitest";

import { safeAssetBytes } from "../apps/web/src/hooks/useAssetUrls.js";

function svgOf(body: string, attributes = ""): Uint8Array {
  return new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"${attributes}>${body}</svg>`,
  );
}

describe("safeAssetBytes", () => {
  it("returns the bytes of an inert SVG", () => {
    const bytes = svgOf("<rect width='5' height='5'/>");
    expect(safeAssetBytes("image/svg+xml", bytes)).toBe(bytes);
  });

  it("refuses an SVG carrying a script element", () => {
    expect(safeAssetBytes("image/svg+xml", svgOf("<script>alert(1)</script>"))).toBeNull();
  });

  it("refuses an SVG carrying a foreignObject", () => {
    expect(
      safeAssetBytes("image/svg+xml", svgOf("<foreignObject><div/></foreignObject>")),
    ).toBeNull();
  });

  it("refuses an SVG with an event-handler attribute", () => {
    expect(safeAssetBytes("image/svg+xml", svgOf("<rect onload='alert(1)'/>"))).toBeNull();
  });

  it("passes raster bytes through without parsing them", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    expect(safeAssetBytes("image/png", png)).toBe(png);
  });
});
