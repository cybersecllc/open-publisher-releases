/**
 * The browser rasteriser's contract, tested where it can be: option validation, shared pixel
 * arithmetic, and the loud failure when there is no canvas.
 *
 * `rasterisePdfInBrowser` cannot paint in Node (there is no `OffscreenCanvas` and no `document`),
 * so its pixels are covered by the native backend's suite (`raster.test.ts`), which uses the same
 * `rasterOptions.ts` functions. What is specific to this module — and what a browser-only feature
 * gets wrong — is that a bad request must fail *before* any backend is loaded, and that a missing
 * canvas must be a named error rather than an empty page list that looks like a successful run.
 */
import { describe, expect, it } from "vitest";

import {
  NoBrowserCanvasError,
  rasterisePdfInBrowser,
  rasterPixelSize,
  RasterOptionError,
} from "@opub/pdf/raster-browser";

describe("rasterisePdfInBrowser — request validation", () => {
  it("rejects an unsupported dpi before touching pdf.js or a canvas", async () => {
    await expect(
      rasterisePdfInBrowser(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        dpi: 75 as never,
        format: "png",
      }),
    ).rejects.toThrow(RasterOptionError);
  });

  it("rejects an unknown format and a bad JPEG quality", async () => {
    await expect(
      rasterisePdfInBrowser(new Uint8Array([0]), { dpi: 72, format: "webp" as never }),
    ).rejects.toThrow(/format must be "png" or "jpeg"; received webp/);
    await expect(
      rasterisePdfInBrowser(new Uint8Array([0]), { dpi: 72, format: "jpeg", quality: 0 }),
    ).rejects.toThrow(/quality must be a number in \(0, 100\]/);
  });

  it("derives US Letter pixels from the MediaBox at every offered dpi", () => {
    expect(rasterPixelSize(612, 792, 72)).toEqual({ widthPx: 612, heightPx: 792 });
    expect(rasterPixelSize(612, 792, 96)).toEqual({ widthPx: 816, heightPx: 1056 });
    expect(rasterPixelSize(612, 792, 150)).toEqual({ widthPx: 1275, heightPx: 1650 });
    expect(rasterPixelSize(612, 792, 300)).toEqual({ widthPx: 2550, heightPx: 3300 });
  });

  it("swaps the axes for a rotated page", () => {
    expect(rasterPixelSize(612, 792, 72, 90)).toEqual({ widthPx: 792, heightPx: 612 });
    expect(rasterPixelSize(612, 792, 72, 270)).toEqual({ widthPx: 792, heightPx: 612 });
    expect(rasterPixelSize(612, 792, 72, 180)).toEqual({ widthPx: 612, heightPx: 792 });
  });

  it("fails by name when the environment has no canvas", async () => {
    await expect(
      rasterisePdfInBrowser(new Uint8Array([0]), { dpi: 72, format: "png" }),
    ).rejects.toThrow(NoBrowserCanvasError);
  });
});
