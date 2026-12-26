/**
 * Unit tests for the execution half of the export wiring (`apps/web/src/export/runPlan.ts`).
 *
 * `buildExportPlan` says *which* job the dialog's form describes; this module runs it, and is the
 * only place that knows a PDF plan goes to the save port while an image plan goes to
 * `runRasterExport`. Both are tested with fakes — a `producePdf` that records the request it was
 * asked for, a raster engine that returns recognisable pages, and save ports that record calls —
 * so the branch, the argument plumbing and the "nothing saved on a mismatch" rule are exercised in
 * Node with no canvas, no pdf-lib and no download.
 */
import { describe, expect, it } from "vitest";

import type { RasterPage, RasteriseOptions } from "@opub/pdf/raster-browser";

import {
  buildExportPlan,
  type ExportPlan,
  type ExportPlanInput,
} from "../apps/web/src/export/plan.js";
import {
  runPlannedExport,
  type PlannedProgress,
  type SaveImageFile,
} from "../apps/web/src/export/runPlan.js";
import type { ExportRequest } from "../apps/web/src/export/request.js";

const LETTER = { pageWidthPt: 612, pageHeightPt: 792 };

function input(partial: Partial<ExportPlanInput>): ExportPlanInput {
  return {
    options: { output: "png", dpi: 300 },
    form: {
      mode: "standard",
      pageRange: "all",
      bleed: false,
      crop: false,
      pageCount: 2,
      title: "Quarterly Review",
    },
    ...LETTER,
    ...partial,
  };
}

function pdfPlan() {
  return buildExportPlan(input({ options: { output: "pdf", dpi: 300 } }));
}

function imagePlan() {
  return buildExportPlan(input({ options: { output: "jpeg", dpi: 150 }, quality: 70 }));
}

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

/** A `producePdf` port that records the request it was handed. */
function recordingProducer(bytes = PDF_BYTES) {
  const requests: ExportRequest[] = [];
  return {
    requests,
    produce: async (request: ExportRequest): Promise<Uint8Array> => {
      requests.push(request);
      return bytes;
    },
  };
}

/** An engine that returns one page per requested index, carrying the options it was called with. */
function recordingEngine() {
  const calls: RasteriseOptions[] = [];
  return {
    calls,
    rasterise: async (
      _pdfBytes: Uint8Array,
      options: RasteriseOptions,
    ): Promise<readonly RasterPage[]> => {
      calls.push(options);
      return (options.pages ?? []).map((pageIndex) => ({
        pageIndex,
        bytes: new Uint8Array([pageIndex]),
        widthPx: 10,
        heightPx: 20,
      }));
    },
  };
}

describe("runPlannedExport — PDF branch", () => {
  it("renders the plan's own request and hands the bytes to the PDF save port", async () => {
    const plan = pdfPlan();
    if (plan.kind !== "pdf") throw new Error("expected a PDF plan");
    const producer = recordingProducer();
    const saved: { bytes: Uint8Array; fileName: string }[] = [];

    const result = await runPlannedExport({
      plan,
      producePdf: producer.produce,
      savePdf: (bytes, fileName) => {
        saved.push({ bytes, fileName });
      },
    });

    expect(producer.requests).toEqual([plan.request]);
    expect(saved).toEqual([{ bytes: PDF_BYTES, fileName: "quarterly-review.pdf" }]);
    expect(result).toEqual({
      kind: "pdf",
      fileName: "quarterly-review.pdf",
      pageCount: 2,
      saved: true,
    });
  });

  it("never rasterises or downloads an image for a PDF plan", async () => {
    const engine = recordingEngine();
    let imageSaves = 0;
    await runPlannedExport({
      plan: pdfPlan(),
      producePdf: recordingProducer().produce,
      savePdf: () => undefined,
      rasterise: engine.rasterise,
      save: () => {
        imageSaves += 1;
      },
    });
    expect(engine.calls).toEqual([]);
    expect(imageSaves).toBe(0);
  });
});

describe("runPlannedExport — image branch", () => {
  it("rasterises the plan's source PDF with the plan's options", async () => {
    const plan = imagePlan();
    if (plan.kind !== "image") throw new Error("expected an image plan");
    const producer = recordingProducer();
    const engine = recordingEngine();
    const saved: SaveImageFile[] = [];

    const result = await runPlannedExport({
      plan,
      producePdf: producer.produce,
      savePdf: () => {
        throw new Error("an image plan must not save a PDF");
      },
      rasterise: engine.rasterise,
      save: (file) => {
        saved.push(file);
      },
    });

    // The source (whole document, no marks) is what gets rendered…
    expect(producer.requests).toEqual([plan.source]);
    expect(producer.requests[0]).not.toEqual(plan.request);
    // …and the raster request is what the engine sees.
    expect(engine.calls).toEqual([{ dpi: 150, format: "jpeg", quality: 70, pages: [0, 1] }]);
    expect(saved.map((file) => file.fileName)).toEqual([
      "quarterly-review-p1-150dpi.jpg",
      "quarterly-review-p2-150dpi.jpg",
    ]);
    expect(saved.map((file) => file.mimeType)).toEqual(["image/jpeg", "image/jpeg"]);
    expect(result).toMatchObject({ kind: "image", format: "jpeg", dpi: 150 });
    if (result.kind !== "image") throw new Error("expected an image result");
    expect(result.files).toHaveLength(2);
  });

  it("reports every stage in order and nothing after the last one", async () => {
    const stages: PlannedProgress["stage"][] = [];
    await runPlannedExport({
      plan: imagePlan(),
      producePdf: recordingProducer().produce,
      savePdf: () => undefined,
      rasterise: recordingEngine().rasterise,
      save: () => undefined,
      onProgress: (progress) => stages.push(progress.stage),
    });
    expect(stages).toEqual(["rendering", "rasterising", "saving", "done"]);
  });

  it("saves nothing when the engine returns the wrong number of pages", async () => {
    const saved: SaveImageFile[] = [];
    await expect(
      runPlannedExport({
        plan: imagePlan(),
        producePdf: recordingProducer().produce,
        savePdf: () => undefined,
        rasterise: async () => [],
        save: (file) => {
          saved.push(file);
        },
      }),
    ).rejects.toThrow(/returned 0 image\(s\) for 2 requested page\(s\)/);
    expect(saved).toEqual([]);
  });

  it("never writes a PDF file for an image plan", async () => {
    const plan: ExportPlan = imagePlan();
    let pdfSaves = 0;
    await runPlannedExport({
      plan,
      producePdf: recordingProducer().produce,
      savePdf: () => {
        pdfSaves += 1;
      },
      rasterise: recordingEngine().rasterise,
      save: () => undefined,
    });
    expect(pdfSaves).toBe(0);
  });
});
