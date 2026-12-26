/**
 * Unit tests for the export dialog's PNG/JPEG path (`apps/web/src/export/raster.ts`).
 *
 * Same split as `web-export.test.ts`: `buildRasterRequest` is pure form handling and is tested as
 * such — format, dpi, quality, pages, pixel size, filenames. `runRasterExport` is tested with a
 * fake engine and a fake save port, so the wiring (stage order, page pairing, nothing saved when a
 * page is missing) is exercised in Node without a canvas or a download.
 *
 * The pixel arithmetic is not re-derived here: the expectations are the issue's own numbers — US
 * Letter 612 × 792 at 72 dpi, 816 × 1056 at 96, 1275 × 1650 at 150, 2550 × 3300 at 300 — so a
 * drift in `@opub/pdf/raster-browser`'s `rasterPixelSize` fails this file.
 */
import { describe, expect, it } from "vitest";

import {
  buildRasterRequest,
  describeRasterOutput,
  RasterRequestError,
  rasterExtension,
  rasterFileStem,
  rasterMimeType,
  RASTER_FORMATS,
  runRasterExport,
  type RasterDialogState,
  type RasterProgress,
  type RasterSavedFile,
} from "../apps/web/src/export/raster.js";
import { RASTER_DPIS, type RasterPage, type RasteriseOptions } from "@opub/pdf/raster-browser";

const LETTER = { widthPt: 612, heightPt: 792 };

function state(overrides: Partial<RasterDialogState> = {}): RasterDialogState {
  return {
    format: "png",
    dpi: 300,
    pageIndices: [0],
    title: "Quarterly Review",
    ...LETTER,
    ...overrides,
  };
}

/** A page the fake engine returns, with recognisable bytes per page. */
function page(pageIndex: number, widthPx = 10, heightPx = 20): RasterPage {
  return {
    pageIndex,
    bytes: new Uint8Array([pageIndex, 0xaa]),
    widthPx,
    heightPx,
  };
}

describe("buildRasterRequest", () => {
  it("computes US Letter pixels at every offered dpi", () => {
    expect(buildRasterRequest(state({ dpi: 72 }))).toMatchObject({ widthPx: 612, heightPx: 792 });
    expect(buildRasterRequest(state({ dpi: 96 }))).toMatchObject({ widthPx: 816, heightPx: 1056 });
    expect(buildRasterRequest(state({ dpi: 150 }))).toMatchObject({
      widthPx: 1275,
      heightPx: 1650,
    });
    expect(buildRasterRequest(state({ dpi: 300 }))).toMatchObject({
      widthPx: 2550,
      heightPx: 3300,
    });
  });

  it("sends the engine the same options it advertises", () => {
    const request = buildRasterRequest(state({ dpi: 150, format: "png" }));
    expect(request.options).toEqual({ dpi: 150, format: "png", pages: [0] });
    expect(request.dpi).toBe(150);
    expect(request.format).toBe("png");
  });

  it("names one file per page, in document order, sorted and deduplicated", () => {
    const request = buildRasterRequest(
      state({ pageIndices: [2, 0, 2, 1], title: "Quarterly Review", dpi: 150 }),
    );
    expect(request.files.map((file) => file.fileName)).toEqual([
      "quarterly-review-p1-150dpi.png",
      "quarterly-review-p2-150dpi.png",
      "quarterly-review-p3-150dpi.png",
    ]);
    expect(request.options.pages).toEqual([0, 1, 2]);
    expect(request.files.every((file) => file.mimeType === "image/png")).toBe(true);
  });

  it("drops the page suffix for a single-page export", () => {
    const request = buildRasterRequest(state({ pageIndices: [1], dpi: 72 }));
    expect(request.files.map((file) => file.fileName)).toEqual(["quarterly-review-72dpi.png"]);
  });

  it("defaults JPEG quality and forwards it; PNG never carries a quality", () => {
    expect(buildRasterRequest(state({ format: "jpeg" })).options.quality).toBe(85);
    expect(buildRasterRequest(state({ format: "jpeg", quality: 40 })).options.quality).toBe(40);
    expect(buildRasterRequest(state({ format: "jpeg", quality: 40.4 })).options.quality).toBe(40);
    expect(
      buildRasterRequest(state({ format: "png", quality: 40 })).options.quality,
    ).toBeUndefined();
  });

  it("rejects a dpi, format, quality or page selection the exporter cannot serve", () => {
    expect(() => buildRasterRequest(state({ dpi: 75 as never }))).toThrow(RasterRequestError);
    expect(() => buildRasterRequest(state({ dpi: 75 as never }))).toThrow(
      /Unsupported resolution: 75 dpi\. Choose 72, 96, 150, 300\./,
    );
    expect(() => buildRasterRequest(state({ format: "webp" as never }))).toThrow(
      /Unknown image format: webp/,
    );
    expect(() => buildRasterRequest(state({ format: "jpeg", quality: 0 }))).toThrow(
      /JPEG quality must be between 1 and 100/,
    );
    expect(() => buildRasterRequest(state({ pageIndices: [] }))).toThrow(
      /Select at least one page/,
    );
    expect(() => buildRasterRequest(state({ pageIndices: [-1] }))).toThrow(
      /Page index -1 is not a page in this document/,
    );
  });

  it("rejects a degenerate page size rather than naming a 0 × 0 image", () => {
    expect(() => buildRasterRequest(state({ widthPt: 0 }))).toThrow(RasterRequestError);
  });

  it("describes the output in one line for the dialog", () => {
    expect(describeRasterOutput(buildRasterRequest(state({ dpi: 300 })))).toBe(
      "1 PNG image · 300 dpi · 2550 × 3300 px",
    );
    const jpeg = buildRasterRequest(state({ format: "jpeg", pageIndices: [0, 1], dpi: 72 }));
    expect(describeRasterOutput(jpeg)).toBe("2 JPEG images · 72 dpi · 612 × 792 px");
  });

  it("offers the two formats and four resolutions the exporter accepts", () => {
    expect(RASTER_FORMATS).toEqual(["png", "jpeg"]);
    expect(RASTER_DPIS).toEqual([72, 96, 150, 300]);
    expect(rasterExtension("png")).toBe("png");
    expect(rasterExtension("jpeg")).toBe("jpg");
    expect(rasterMimeType("png")).toBe("image/png");
    expect(rasterMimeType("jpeg")).toBe("image/jpeg");
  });

  it("makes a filesystem-safe stem and falls back for an unusable title", () => {
    expect(rasterFileStem("  Q1 / Q2: Review!  ")).toBe("q1-q2-review");
    expect(rasterFileStem("***")).toBe("document");
    expect(rasterFileStem("x".repeat(80))).toHaveLength(64);
  });
});

describe("runRasterExport", () => {
  it("renders, rasterises and saves one file per page in request order", async () => {
    const request = buildRasterRequest(state({ pageIndices: [0, 3], dpi: 150 }));
    const stages: string[] = [];
    const saved: RasterSavedFile[] = [];
    const calls: { bytes: Uint8Array; options: RasteriseOptions }[] = [];

    const result = await runRasterExport({
      request,
      producePdf: async () => new Uint8Array([1, 2, 3]),
      rasterise: async (bytes, options) => {
        calls.push({ bytes, options });
        return [page(0, 1275, 1650), page(3, 1275, 1650)];
      },
      save: (file) => {
        saved.push(file);
      },
      onProgress: (progress) => stages.push(progress.stage),
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls[0]?.options).toEqual({ dpi: 150, format: "png", pages: [0, 3] });
    expect(stages).toEqual(["rendering", "rasterising", "saving", "done"]);
    expect(saved.map((file) => [file.fileName, file.pageIndex, file.widthPx])).toEqual([
      ["quarterly-review-p1-150dpi.png", 0, 1275],
      ["quarterly-review-p4-150dpi.png", 3, 1275],
    ]);
    expect(saved[0]?.bytes).toEqual(new Uint8Array([0, 0xaa]));
    expect(result).toMatchObject({ dpi: 150, format: "png" });
    expect(result.files).toHaveLength(2);
  });

  it("saves nothing when the engine returns too few pages", async () => {
    const request = buildRasterRequest(state({ pageIndices: [0, 1], dpi: 300 }));
    const saved: RasterSavedFile[] = [];

    await expect(
      runRasterExport({
        request,
        producePdf: async () => new Uint8Array([1]),
        rasterise: async () => [page(0)],
        save: (file) => {
          saved.push(file);
        },
      }),
    ).rejects.toThrow(/returned 1 image\(s\) for 2 requested page\(s\)/);
    expect(saved).toEqual([]);
  });

  it("rejects a page the engine returned out of order and saves nothing", async () => {
    const request = buildRasterRequest(state({ pageIndices: [0, 1], dpi: 72 }));
    const saved: RasterSavedFile[] = [];

    await expect(
      runRasterExport({
        request,
        producePdf: async () => new Uint8Array([1]),
        rasterise: async () => [page(1), page(0)],
        save: (file) => {
          saved.push(file);
        },
      }),
    ).rejects.toThrow(/returned page 2 where page 1 was requested/);
    expect(saved).toEqual([]);
  });

  it("stops before rasterising when the PDF render fails", async () => {
    const request = buildRasterRequest(state());
    const reports: RasterProgress[] = [];
    let rasterised = false;

    await expect(
      runRasterExport({
        request,
        producePdf: async () => {
          throw new Error("export failed");
        },
        rasterise: async () => {
          rasterised = true;
          return [page(0)];
        },
        save: () => undefined,
        onProgress: (progress) => reports.push(progress),
      }),
    ).rejects.toThrow(/export failed/);

    expect(rasterised).toBe(false);
    expect(reports.map((progress) => progress.stage)).toEqual(["rendering"]);
  });
});
