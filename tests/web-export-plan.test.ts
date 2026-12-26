/**
 * Unit tests for the bridge between the export option model and the raster engine
 * (`apps/web/src/export/plan.ts`).
 *
 * `imageOptions.ts` decides *what the dialog offers* (PDF | PNG | JPEG at 72 / 150 / 300 dpi) and
 * `raster.ts` decides *how one image job is built*, but until this module existed nothing turned
 * one into the other: the dialog had a PDF request builder and an image request builder sitting
 * side by side with no code that picked between them. These tests pin the three things that makes
 * true: the output name maps onto the rasteriser's format, a page range is parsed by the *same*
 * parser on both branches, and an image plan's pixels are the issue's numbers at every offered
 * resolution.
 *
 * No canvas, no pdf-lib, no download: `buildExportPlan` is a pure function of form state.
 */
import { describe, expect, it } from "vitest";

import {
  buildExportPlan,
  describeExportPlan,
  rasterFormatFor,
  type ExportPlanInput,
} from "../apps/web/src/export/plan.js";
import {
  EXPORT_OUTPUTS,
  IMAGE_DPIS,
  ImageOptionError,
  type ImageOptions,
} from "../apps/web/src/export/imageOptions.js";
import { ExportRequestError, type ExportDialogState } from "../apps/web/src/export/request.js";

const LETTER = { pageWidthPt: 612, pageHeightPt: 792 };

function form(overrides: Partial<ExportDialogState> = {}): ExportDialogState {
  return {
    mode: "standard",
    pageRange: "all",
    bleed: false,
    crop: false,
    pageCount: 3,
    title: "Quarterly Review",
    ...overrides,
  };
}

function input(overrides: Partial<ExportPlanInput> = {}): ExportPlanInput {
  return {
    options: { output: "png", dpi: 300 },
    form: form(),
    ...LETTER,
    ...overrides,
  };
}

function image(options: ImageOptions, rest: Partial<ExportPlanInput> = {}) {
  const plan = buildExportPlan(input({ options, ...rest }));
  if (plan.kind !== "image") throw new Error(`expected an image plan, got ${plan.kind}`);
  return plan;
}

describe("rasterFormatFor", () => {
  it("maps the image outputs onto the rasteriser's formats and PDF onto nothing", () => {
    expect(rasterFormatFor("png")).toBe("png");
    expect(rasterFormatFor("jpeg")).toBe("jpeg");
    expect(rasterFormatFor("pdf")).toBeNull();
  });
});

describe("buildExportPlan — PDF branch", () => {
  it("keeps the PDF request exactly as the PDF-only dialog built it", () => {
    const plan = buildExportPlan(input({ options: { output: "pdf", dpi: 300 } }));
    expect(plan.kind).toBe("pdf");
    if (plan.kind !== "pdf") return;
    expect(plan.output).toBe("pdf");
    expect(plan.request.mode).toBe("standard");
    expect(plan.request.pageIndices).toEqual([0, 1, 2]);
    expect(plan.request.fileName).toBe("quarterly-review.pdf");
  });

  it("ignores the image dpi and quality on the PDF branch", () => {
    const plan = buildExportPlan(
      input({ options: { output: "pdf", dpi: 72 }, quality: 40, form: form({ mode: "booklet" }) }),
    );
    if (plan.kind !== "pdf") throw new Error("expected a PDF plan");
    expect(plan.request.mode).toBe("booklet");
    expect("dpi" in plan.request).toBe(false);
  });
});

describe("buildExportPlan — image branch", () => {
  it("names the output and hands the rasteriser its format, dpi and pages", () => {
    const plan = image({ output: "png", dpi: 150 });
    expect(plan.kind).toBe("image");
    expect(plan.output).toBe("png");
    expect(plan.request.format).toBe("png");
    expect(plan.request.dpi).toBe(150);
    expect(plan.request.options).toEqual({ dpi: 150, format: "png", pages: [0, 1, 2] });
  });

  it("computes the issue's pixel sizes at every offered resolution", () => {
    expect(image({ output: "png", dpi: 72 }).request).toMatchObject({
      widthPx: 612,
      heightPx: 792,
    });
    expect(image({ output: "png", dpi: 96 }).request).toMatchObject({
      widthPx: 816,
      heightPx: 1056,
    });
    expect(image({ output: "png", dpi: 150 }).request).toMatchObject({
      widthPx: 1275,
      heightPx: 1650,
    });
    expect(image({ output: "jpeg", dpi: 300 }).request).toMatchObject({
      widthPx: 2550,
      heightPx: 3300,
    });
    // Every resolution the option model offers is accepted, none is invented here.
    expect(IMAGE_DPIS.map((dpi) => image({ output: "png", dpi }).request.widthPx)).toEqual([
      612, 816, 1275, 2550,
    ]);
  });

  it("writes one file per selected page, named from the title and the dpi", () => {
    const plan = image({ output: "png", dpi: 150 }, { form: form({ pageRange: "3,1" }) });
    expect(plan.request.files.map((file) => file.fileName)).toEqual([
      "quarterly-review-p1-150dpi.png",
      "quarterly-review-p3-150dpi.png",
    ]);
    expect(plan.request.files.map((file) => file.mimeType)).toEqual(["image/png", "image/png"]);
  });

  it("parses the page range with the PDF export's parser, not a second one", () => {
    const plan = image({ output: "png", dpi: 300 }, { form: form({ pageRange: "2" }) });
    expect(plan.request.options.pages).toEqual([1]);
    // Same rejection, same message, both branches.
    let pdfMessage = "";
    let imageMessage = "";
    try {
      buildExportPlan(
        input({ options: { output: "pdf", dpi: 300 }, form: form({ pageRange: "9" }) }),
      );
    } catch (error) {
      expect(error).toBeInstanceOf(ExportRequestError);
      pdfMessage = (error as Error).message;
    }
    try {
      image({ output: "png", dpi: 300 }, { form: form({ pageRange: "9" }) });
    } catch (error) {
      expect(error).toBeInstanceOf(ExportRequestError);
      imageMessage = (error as Error).message;
    }
    expect(imageMessage).toBe(pdfMessage);
    expect(imageMessage).not.toBe("");
  });

  it("renders the whole document, unarranged and unmarked, as the PDF to rasterise", () => {
    const plan = image(
      { output: "jpeg", dpi: 72 },
      {
        form: form({
          mode: "nup",
          rows: 2,
          cols: 2,
          pageRange: "2",
          bleed: true,
          crop: true,
          registration: true,
        }),
      },
    );
    // Marks are painted onto a sheet, and there is no sheet here: the source is plain pages in
    // document order, so the engine's page indices mean the pages the request names.
    expect(plan.source.mode).toBe("standard");
    expect(plan.source.pageIndices).toEqual([0, 1, 2]);
    expect(plan.source.marks).toEqual({ bleed: false, crop: false, registration: false });
    expect(plan.source.fileName).toBe("quarterly-review.pdf");
    // …while the raster request keeps the user's selection.
    expect(plan.request.options.pages).toEqual([1]);
  });

  it("forwards JPEG quality and drops it for PNG", () => {
    const jpeg = image({ output: "jpeg", dpi: 300 }, { quality: 60 });
    expect(jpeg.request.options.quality).toBe(60);
    const png = image({ output: "png", dpi: 300 }, { quality: 60 });
    expect(png.request.options.quality).toBeUndefined();
  });

  it("still refuses a resolution the option model cannot produce", () => {
    const hostile = { output: "png", dpi: 75 } as unknown as ImageOptions;
    expect(() => image(hostile)).toThrow(ImageOptionError);
  });

  it("keeps the dpi the user picked even when the title is empty", () => {
    const plan = image({ output: "png", dpi: 72 }, { form: form({ title: "", pageRange: "2" }) });
    expect(plan.request.files[0]?.fileName).toBe("document-72dpi.png");
  });
});

describe("describeExportPlan", () => {
  it("describes a PDF plan as sheets and a file name", () => {
    const summary = describeExportPlan(
      buildExportPlan(input({ options: { output: "pdf", dpi: 300 } })),
    );
    expect(summary).toBe("3 pages → 3 PDF sheets · quarterly-review.pdf");
  });

  it("describes an image plan as count, format, resolution and pixels", () => {
    const summary = describeExportPlan(
      image({ output: "png", dpi: 150 }, { form: form({ pageRange: "1" }) }),
    );
    expect(summary).toBe("1 PNG image · 150 dpi · 1275 × 1650 px");
  });
});

describe("the barrel the dialog imports", () => {
  it("re-exports the option model, the plan builder and the router", async () => {
    const barrel = await import("../apps/web/src/export/index.js");
    for (const name of [
      "buildExportPlan",
      "describeExportPlan",
      "runPlannedExport",
      "controlsFor",
      "parseImageDpi",
      "loadImageOptions",
      "saveImageOptions",
      "EXPORT_OUTPUTS",
      "EXPORT_OUTPUT_LABELS",
      "IMAGE_DPI_LABELS",
      "IMAGE_DPIS",
    ]) {
      expect(barrel).toHaveProperty(name);
    }
  });

  it("has exactly one label set and one format list, shared with the raster builder", async () => {
    const { RASTER_FORMATS } = await import("../apps/web/src/export/raster.js");
    const { EXPORT_OUTPUT_LABELS, IMAGE_DPI_LABELS, IMAGE_OUTPUTS } =
      await import("../apps/web/src/export/imageOptions.js");
    expect(Object.keys(EXPORT_OUTPUT_LABELS)).toEqual([...EXPORT_OUTPUTS]);
    expect(Object.keys(IMAGE_DPI_LABELS).map(Number)).toEqual([...IMAGE_DPIS]);
    expect([...IMAGE_OUTPUTS]).toEqual([...RASTER_FORMATS]);
  });
});
