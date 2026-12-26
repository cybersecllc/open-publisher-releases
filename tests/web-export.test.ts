/**
 * Unit and integration tests for the export dialog's engine (`apps/web/src/export`).
 *
 * Two halves, matching the two functions the dialog is built on. `buildExportRequest` is pure form
 * handling and is tested as such — ranges, marks, filenames, sheet counts. `runExport` is tested
 * against the bytes it produces: the result is re-parsed with pdf-lib and the page count, MediaBox
 * and TrimBox are checked against what the selected mode implies. Fonts come from the real bundled
 * binaries through `node:fs`, exactly as the exporter's own suite does, because the point of the
 * wiring is that the registry's faces are the ones embedded.
 */
import { createHash } from "node:crypto";

import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";

import {
  buildExportRequest,
  expectedPageCount,
  ExportRequestError,
  exportFileName,
  imageOptimizationFor,
  parsePageRange,
  selectPages,
  type ExportDialogState,
  type ExportMode,
  type ExportRequest,
} from "../apps/web/src/export/request.js";
import { runExport } from "../apps/web/src/export/runExport.js";
import { createStarterDocument } from "../apps/web/src/state/starterDocument.js";
import { loadTestRegistry } from "../packages/layout/test/helpers.js";
import { readFontBinary } from "../packages/pdf/test/helpers.js";

const registry = await loadTestRegistry();

function state(overrides: Partial<ExportDialogState> = {}): ExportDialogState {
  return {
    mode: "standard",
    pageRange: "all",
    bleed: false,
    crop: false,
    pageCount: 4,
    title: "Quarterly Review",
    ...overrides,
  };
}

/** A document plus its layout, as `useDocumentLayout` would hand them over. */
function fixture(pageCount: number) {
  const document = createStarterDocument({ pageCount });
  return { document, layout: layoutDocument(document, registry) };
}

async function pageGeometries(bytes: Uint8Array) {
  const parsed = await PDFDocument.load(bytes, { updateMetadata: false });
  return {
    count: parsed.getPageCount(),
    sizes: parsed.getPages().map((page) => page.getSize()),
    trimBoxes: parsed.getPages().map((page) => page.getTrimBox()),
    title: parsed.getTitle(),
  };
}

describe("parsePageRange", () => {
  it("treats an empty range and 'all' as the whole document", () => {
    expect(parsePageRange("", 3)).toEqual([0, 1, 2]);
    expect(parsePageRange("  ALL ", 3)).toEqual([0, 1, 2]);
  });

  it("parses single pages, ranges and lists, sorted and deduplicated", () => {
    expect(parsePageRange("3,1-2,1", 5)).toEqual([0, 1, 2]);
    expect(parsePageRange("4-6", 8)).toEqual([3, 4, 5]);
    expect(parsePageRange(" 7 ; 2 ", 8)).toEqual([1, 6]);
  });

  it("accepts a reversed range and en/em dashes as the dash", () => {
    expect(parsePageRange("5-3", 6)).toEqual([2, 3, 4]);
    expect(parsePageRange("2–4", 6)).toEqual([1, 2, 3]);
    expect(parsePageRange("2—4", 6)).toEqual([1, 2, 3]);
  });

  it("rejects a page outside the document, naming it", () => {
    expect(() => parsePageRange("9", 3)).toThrow(ExportRequestError);
    expect(() => parsePageRange("9", 3)).toThrow(/Page 9 is outside this document \(1–3\)/);
    expect(() => parsePageRange("1-4", 3)).toThrow(/Page 4 is outside/);
  });

  it("rejects malformed tokens and a document with no pages", () => {
    expect(() => parsePageRange("1,x", 3)).toThrow(/not a page or page range/);
    expect(() => parsePageRange("", 0)).toThrow(/no pages to export/);
  });
});

describe("buildExportRequest", () => {
  it("resolves the form into pages, marks and a filename", () => {
    const request = buildExportRequest(state({ pageRange: "1-2", bleed: true }));

    expect(request.pageIndices).toEqual([0, 1]);
    expect(request.marks).toEqual({ bleed: true, crop: false, registration: false });
    expect(request.bleedPt).toBe(9);
    expect(request.fileName).toBe("quarterly-review.pdf");
    expect(request.pageRangeText).toBe("1-2");
  });

  it("turns crop marks on implies bleed, because marks live in the bleed band", () => {
    const request = buildExportRequest(state({ bleed: false, crop: true }));
    expect(request.marks.bleed).toBe(true);
    expect(request.marks.crop).toBe(true);
  });

  it("keeps registration marks off by default and carries the ticked value", () => {
    // The default (box unchecked) is the behaviour every export had before #184.
    expect(buildExportRequest(state()).marks.registration).toBe(false);

    const ticked = buildExportRequest(state({ registration: true }));
    expect(ticked.marks.registration).toBe(true);
    // Registration marks are painted in the bleed band, so the request opens one for them —
    // `@opub/pdf` refuses registration marks on a page with no bleed.
    expect(ticked.marks.bleed).toBe(true);
    expect(ticked.bleedPt).toBe(9);

    const unticked = buildExportRequest(state({ registration: false, bleed: true }));
    expect(unticked.marks.registration).toBe(false);
    expect(unticked.marks.bleed).toBe(true);
  });

  it("keeps the grid only in N-up mode and suffixes the filename with the mode", () => {
    const nup = buildExportRequest(state({ mode: "nup", rows: 3, cols: 2 }));
    expect(nup.rows).toBe(3);
    expect(nup.cols).toBe(2);
    expect(nup.fileName).toBe("quarterly-review-nup.pdf");

    const standard = buildExportRequest(state());
    expect(standard.rows).toBeUndefined();
    expect(standard.cols).toBeUndefined();
    expect(standard.fileName).toBe("quarterly-review.pdf");
  });

  it("rejects an impossible N-up grid and an unreadable range", () => {
    expect(() => buildExportRequest(state({ mode: "nup", rows: 0 }))).toThrow(/whole number/);
    expect(() => buildExportRequest(state({ pageRange: "abc" }))).toThrow(ExportRequestError);
  });

  it("carries the image quality, defaulting to press quality (M9.2)", () => {
    expect(buildExportRequest(state()).imageQuality).toBe("print");
    expect(buildExportRequest(state({ imageQuality: "compact" })).imageQuality).toBe("compact");
    expect(imageOptimizationFor("print")).toEqual({ maxDpi: 300, jpegQuality: 90 });
    expect(imageOptimizationFor("compact")).toEqual({ maxDpi: 150, jpegQuality: 80 });
  });
});

describe("expectedPageCount", () => {
  const request = (mode: ExportMode, pages: number, rows?: number, cols?: number) =>
    ({
      mode,
      pageRangeText: "all",
      pageIndices: Array.from({ length: pages }, (_unused, index) => index),
      marks: { bleed: false, crop: false, registration: false },
      bleedPt: 9,
      rows,
      cols,
      imageQuality: "print",
      fileName: "x.pdf",
    }) satisfies ExportRequest;

  it("counts one sheet per page for standard", () => {
    expect(expectedPageCount(request("standard", 3))).toBe(3);
  });

  it("pads a booklet to multiples of four pages on two sides", () => {
    expect(expectedPageCount(request("booklet", 5))).toBe(4);
    expect(expectedPageCount(request("booklet", 8))).toBe(4);
    expect(expectedPageCount(request("booklet", 1))).toBe(2);
  });

  it("packs N-up pages into rows × cols tiles per sheet", () => {
    expect(expectedPageCount(request("nup", 3, 2, 2))).toBe(1);
    expect(expectedPageCount(request("nup", 5, 2, 2))).toBe(2);
    expect(expectedPageCount(request("nup", 3))).toBe(1);
  });
});

describe("exportFileName", () => {
  it("slugs the title and never produces an empty stem", () => {
    expect(exportFileName("  Hello, World!  ", "booklet")).toBe("hello-world-booklet.pdf");
    expect(exportFileName("", "standard")).toBe("document.pdf");
    expect(exportFileName("***", "nup")).toBe("document-nup.pdf");
  });
});

describe("selectPages", () => {
  it("returns the memoised inputs untouched when every page is selected", () => {
    const { document, layout } = fixture(3);
    const selected = selectPages(document, layout, [0, 1, 2]);

    expect(selected.document).toBe(document);
    expect(selected.layout).toBe(layout);
  });

  it("slices the pages and remaps the layout's page indices without re-measuring", () => {
    const { document, layout } = fixture(4);
    const selected = selectPages(document, layout, [1, 3]);

    expect(selected.document.pages.map((page) => page.id)).toEqual([
      document.pages[1]?.id,
      document.pages[3]?.id,
    ]);
    expect(new Set(selected.layout.frames.map((frame) => frame.pageIndex))).toEqual(
      new Set([0, 1]),
    );

    // Geometry is carried over verbatim: no line was re-measured for the subset.
    const originalOnPage1 = layout.frames.filter((frame) => frame.pageIndex === 1);
    const subsetOnPage0 = selected.layout.frames.filter((frame) => frame.pageIndex === 0);
    expect(subsetOnPage0.map((frame) => frame.lines.length)).toEqual(
      originalOnPage1.map((frame) => frame.lines.length),
    );
  });

  it("rejects an out-of-range page index", () => {
    const { document, layout } = fixture(2);
    expect(() => selectPages(document, layout, [2])).toThrow(/outside this document/);
  });
});

describe("runExport", () => {
  it("produces a parseable PDF with the requested page count and title", async () => {
    const { document, layout } = fixture(3);
    const stages: string[] = [];
    const result = await runExport(document, layout, {
      request: buildExportRequest(state({ pageCount: 3 })),
      loadFont: readFontBinary,
      onProgress: (progress) => stages.push(progress.stage),
    });

    const geometry = await pageGeometries(result.bytes);
    expect(geometry.count).toBe(3);
    expect(result.pageCount).toBe(3);
    expect(result.expectedPageCount).toBe(3);
    expect(result.fileName).toBe("quarterly-review.pdf");
    expect(geometry.title).toBe(document.title);
    expect(String.fromCharCode(...result.bytes.subarray(0, 5))).toBe("%PDF-");
    expect(geometry.sizes).toEqual([
      { width: 612, height: 792 },
      { width: 612, height: 792 },
      { width: 612, height: 792 },
    ]);
    expect(stages).toEqual(["preparing", "rendering", "validating", "done"]);
  });

  it("exports only the selected pages when the range is a subset", async () => {
    const { document, layout } = fixture(4);
    const result = await runExport(document, layout, {
      request: buildExportRequest(state({ pageCount: 4, pageRange: "2-3" })),
      loadFont: readFontBinary,
    });

    expect((await pageGeometries(result.bytes)).count).toBe(2);
  });

  it("expands the MediaBox and sets a TrimBox when bleed and crop marks are on", async () => {
    const { document, layout } = fixture(1);
    const result = await runExport(document, layout, {
      request: buildExportRequest(state({ pageCount: 1, bleed: true, crop: true })),
      loadFont: readFontBinary,
    });

    const geometry = await pageGeometries(result.bytes);
    expect(geometry.sizes[0]).toEqual({ width: 630, height: 810 });
    expect(geometry.trimBoxes[0]).toEqual({ x: 9, y: 9, width: 612, height: 792 });
  });

  it("produces valid PDF bytes when registration marks are enabled", async () => {
    const { document, layout } = fixture(1);
    // Exactly what the dialog's ticked box becomes: registration on, bleed implied by the builder.
    const request = buildExportRequest(state({ pageCount: 1, registration: true }));
    const result = await runExport(document, layout, { request, loadFont: readFontBinary });

    expect(String.fromCharCode(...result.bytes.subarray(0, 5))).toBe("%PDF-");
    const geometry = await pageGeometries(result.bytes);
    expect(geometry.count).toBe(1);
    // The bleed band the crosshairs sit in is real: trim size inside an expanded MediaBox.
    expect(geometry.sizes[0]).toEqual({ width: 630, height: 810 });
    expect(geometry.trimBoxes[0]).toEqual({ x: 9, y: 9, width: 612, height: 792 });
    expect(result.pageCount).toBe(1);
    expect(result.expectedPageCount).toBe(1);
  });

  it("imposes a booklet onto landscape sheet sides", async () => {
    const { document, layout } = fixture(5);
    const result = await runExport(document, layout, {
      request: buildExportRequest(state({ mode: "booklet", pageCount: 5 })),
      loadFont: readFontBinary,
    });

    const geometry = await pageGeometries(result.bytes);
    expect(geometry.count).toBe(4);
    expect(geometry.sizes[0]).toEqual({ width: 792, height: 612 });
  });

  it("tiles pages N-up onto one sheet", async () => {
    const { document, layout } = fixture(3);
    const result = await runExport(document, layout, {
      request: buildExportRequest(state({ mode: "nup", pageCount: 3, rows: 2, cols: 2 })),
      loadFont: readFontBinary,
    });

    const geometry = await pageGeometries(result.bytes);
    expect(geometry.count).toBe(1);
    expect(geometry.sizes[0]).toEqual({ width: 612, height: 792 });
  });

  it("is byte-for-byte deterministic for the same document, layout and options", async () => {
    const { document, layout } = fixture(2);
    const options = {
      request: buildExportRequest(state({ pageCount: 2 })),
      loadFont: readFontBinary,
    };
    const first = await runExport(document, layout, options);
    const second = await runExport(document, layout, options);

    expect(Buffer.from(second.bytes).equals(Buffer.from(first.bytes))).toBe(true);
  });

  it("refuses a request that names a page the document does not have", async () => {
    const { document, layout } = fixture(2);
    const request: ExportRequest = {
      ...buildExportRequest(state({ pageCount: 2 })),
      pageIndices: [0, 5],
    };

    await expect(
      runExport(document, layout, { request, loadFont: readFontBinary }),
    ).rejects.toThrow(/outside this document/);
  });
});

describe("runExport image bytes", () => {
  // 1x1 transparent PNG: the smallest thing the exporter will accept as an image asset.
  const PNG = Uint8Array.from(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ),
  );

  function documentWithImage(): Document {
    const document = createStarterDocument({ pageCount: 1 });
    const sha256 = createHash("sha256").update(PNG).digest("hex");
    const withImage = parseDocument({
      ...document,
      assets: {
        "img-1": {
          id: "img-1",
          filename: "dot.png",
          mimeType: "image/png",
          widthPx: 1,
          heightPx: 1,
          sha256,
        },
      },
      pages: [
        {
          ...document.pages[0]!,
          objects: [
            ...document.pages[0]!.objects,
            {
              id: "img-frame",
              type: "image",
              x: 100,
              y: 100,
              width: 120,
              height: 80,
              assetId: "img-1",
              fit: "contain",
            },
          ],
        },
      ],
    });
    return withImage;
  }

  it("exports a document with an image when the asset bytes are passed", async () => {
    const document = documentWithImage();
    const layout = layoutDocument(document, registry);

    const result = await runExport(document, layout, {
      request: buildExportRequest(state({ pageCount: 1 })),
      loadFont: readFontBinary,
      images: { "img-1": PNG },
    });

    expect((await pageGeometries(result.bytes)).count).toBe(1);
  });

  it("fails loudly when a visible image has no bytes", async () => {
    const document = documentWithImage();
    const layout = layoutDocument(document, registry);

    await expect(
      runExport(document, layout, {
        request: buildExportRequest(state({ pageCount: 1 })),
        loadFont: readFontBinary,
      }),
    ).rejects.toThrow(/image bytes/);
  });
});
