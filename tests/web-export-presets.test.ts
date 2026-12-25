/**
 * Plain-English export presets (#221).
 *
 * A preset is only a named set of the dialog's existing options, so it is tested twice over: the
 * values it writes must be values the dialog already offers (no fourth output, no second layout
 * mode), and the form those values produce must still go through `buildExportPlan` /
 * `buildExportRequest` and yield a real PDF. The reverse mapping — {@link presetFor} — is tested
 * too, because the selector reads the form back and must say "Custom" the moment a preset no
 * longer describes what the options will do.
 *
 * Vitest runs in Node with no DOM, so this proves the state transition and the export it produces;
 * the rendered selector is covered by the Playwright export spec.
 */
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { layoutDocument } from "@opub/layout";

import { EXPORT_OUTPUTS, IMAGE_DPIS } from "../apps/web/src/export/imageOptions.js";
import { buildExportPlan } from "../apps/web/src/export/plan.js";
import {
  EXPORT_PRESETS,
  EXPORT_PRESET_LABELS,
  presetFor,
  presetSettings,
  type ExportPreset,
  type ExportPresetSettings,
} from "../apps/web/src/export/presets.js";
import {
  buildExportRequest,
  expectedPageCount,
  EXPORT_MODES,
  ExportRequestError,
  type ExportDialogState,
} from "../apps/web/src/export/request.js";
import { runExport } from "../apps/web/src/export/runExport.js";
import { createStarterDocument } from "../apps/web/src/state/starterDocument.js";
import { loadTestRegistry } from "../packages/layout/test/helpers.js";
import { readFontBinary } from "../packages/pdf/test/helpers.js";

const registry = await loadTestRegistry();

/** The dialog's form as the preset would leave it, on a 5-page document. */
function formFor(
  settings: ExportPresetSettings,
  overrides: Partial<ExportDialogState> = {},
): ExportDialogState {
  return {
    mode: settings.mode,
    pageRange: "all",
    bleed: settings.bleed,
    crop: settings.crop,
    rows: settings.rows,
    cols: settings.cols,
    pageCount: 5,
    title: "Preset Proof",
    ...overrides,
  };
}

function fixture(pageCount = 5) {
  const document = createStarterDocument({ pageCount });
  return { document, layout: layoutDocument(document, registry) };
}

describe("export presets: what the selector offers", () => {
  it("lists the plain-English choices in order", () => {
    expect(EXPORT_PRESETS).toEqual(["home", "print-shop", "booklet", "cards", "web-image"]);
    expect(EXPORT_PRESET_LABELS["home"]).toBe("Print at home / Email (PDF)");
    expect(EXPORT_PRESET_LABELS["print-shop"]).toBe(
      "Send to print shop (PDF + bleed & crop marks)",
    );
    expect(EXPORT_PRESET_LABELS["booklet"]).toBe("Folded booklet (double-sided)");
    expect(EXPORT_PRESET_LABELS["cards"]).toBe("Multiple per sheet (cards / postcards)");
    expect(EXPORT_PRESET_LABELS["web-image"]).toBe("Web / social image (PNG)");
  });

  it("only writes options the dialog already offers", () => {
    for (const preset of EXPORT_PRESETS) {
      const settings = presetSettings(preset);
      expect(EXPORT_OUTPUTS).toContain(settings.output);
      expect(IMAGE_DPIS).toContain(settings.dpi);
      expect(EXPORT_MODES).toContain(settings.mode);
      expect(settings.rows).toBeGreaterThanOrEqual(1);
      expect(settings.cols).toBeGreaterThanOrEqual(1);
      // A preset read back is that same preset: the selector shows what the form will produce.
      expect(presetFor(settings)).toBe(preset);
    }
  });
});

describe("export presets: the options each one sets", () => {
  it("print shop is a standard PDF with bleed and crop marks", () => {
    const request = buildExportRequest(formFor(presetSettings("print-shop")));
    expect(request.mode).toBe("standard");
    expect(request.marks).toEqual({ bleed: true, crop: true, registration: false });
  });

  it("booklet selects the booklet imposition", () => {
    const request = buildExportRequest(formFor(presetSettings("booklet")));
    expect(request.mode).toBe("booklet");
    expect(request.marks.bleed).toBe(false);
    expect(expectedPageCount(request)).toBe(4); // 5 pages padded to 4 sides of 2 sheets
  });

  it("cards repeats the pages 2 × 2 on a sheet", () => {
    const settings = presetSettings("cards");
    expect(settings.mode).toBe("nup");
    expect(settings.rows).toBe(2);
    expect(settings.cols).toBe(2);
    expect(expectedPageCount(buildExportRequest(formFor(settings)))).toBe(2);
  });

  it("web/social is a PNG plan at 150 dpi", () => {
    const settings = presetSettings("web-image");
    const plan = buildExportPlan({
      options: { output: settings.output, dpi: settings.dpi },
      form: formFor(settings),
      pageWidthPt: 612,
      pageHeightPt: 792,
    });

    expect(plan.kind).toBe("image");
    if (plan.kind !== "image") throw new Error("web/social must plan an image export");
    expect(plan.output).toBe("png");
    expect(plan.request).not.toBeNull();
    // The raster source is the whole document, unarranged and unmarked, so page N is page N.
    expect(plan.source.mode).toBe("standard");
    expect(plan.source.marks).toEqual({ bleed: false, crop: false, registration: false });
  });

  it("editing a detailed control moves the selector to Custom", () => {
    expect(presetFor({ ...presetSettings("booklet"), crop: true })).toBeNull();
    expect(presetFor({ ...presetSettings("cards"), cols: 3 })).toBeNull();
    expect(presetFor({ ...presetSettings("web-image"), dpi: 300 })).toBeNull();
    expect(presetFor({ ...presetSettings("home"), output: "jpeg" })).toBeNull();
  });

  it("does not bypass validation: a preset with a bad range still throws", () => {
    expect(() =>
      buildExportPlan({
        options: { output: "pdf", dpi: 300 },
        form: formFor(presetSettings("print-shop"), { pageRange: "99" }),
        pageWidthPt: 612,
        pageHeightPt: 792,
      }),
    ).toThrow(ExportRequestError);
  });
});

describe("export presets: still a valid export", () => {
  async function geometries(bytes: Uint8Array) {
    const parsed = await PDFDocument.load(bytes, { updateMetadata: false });
    return {
      count: parsed.getPageCount(),
      sizes: parsed.getPages().map((page) => page.getSize()),
      trimBoxes: parsed.getPages().map((page) => page.getTrimBox()),
    };
  }

  it("every PDF preset exports the sheet count its options imply", async () => {
    const pdfPresets: ExportPreset[] = ["home", "print-shop", "booklet", "cards"];

    for (const preset of pdfPresets) {
      const settings = presetSettings(preset);
      const { document, layout } = fixture(5);
      const request = buildExportRequest(formFor(settings));
      const result = await runExport(document, layout, { request, loadFont: readFontBinary });
      const geometry = await geometries(result.bytes);

      expect(geometry.count).toBe(expectedPageCount(request));
      expect(result.fileName).toBe(
        preset === "booklet" || preset === "cards"
          ? `preset-proof-${settings.mode}.pdf`
          : "preset-proof.pdf",
      );
    }
  });

  it("print shop really expands the MediaBox and sets a TrimBox", async () => {
    const settings = presetSettings("print-shop");
    const { document, layout } = fixture(1);
    const result = await runExport(document, layout, {
      request: buildExportRequest(formFor(settings, { pageCount: 1 })),
      loadFont: readFontBinary,
    });
    const geometry = await geometries(result.bytes);

    expect(geometry.sizes[0]).toEqual({ width: 630, height: 810 });
    expect(geometry.trimBoxes[0]).toEqual({ x: 9, y: 9, width: 612, height: 792 });
  });

  it("booklet and cards impose onto sheets rather than one page per sheet", async () => {
    const { document, layout } = fixture(5);

    const booklet = await runExport(document, layout, {
      request: buildExportRequest(formFor(presetSettings("booklet"))),
      loadFont: readFontBinary,
    });
    const bookletGeometry = await geometries(booklet.bytes);
    expect(bookletGeometry.count).toBe(4);
    expect(bookletGeometry.sizes[0]).toEqual({ width: 792, height: 612 });

    const cards = await runExport(document, layout, {
      request: buildExportRequest(formFor(presetSettings("cards"))),
      loadFont: readFontBinary,
    });
    const cardsGeometry = await geometries(cards.bytes);
    expect(cardsGeometry.count).toBe(2);
    expect(cardsGeometry.sizes[0]).toEqual({ width: 612, height: 792 });
  });

  it("the web/social preset's source document rasterises from a valid PDF", async () => {
    const settings = presetSettings("web-image");
    const plan = buildExportPlan({
      options: { output: settings.output, dpi: settings.dpi },
      form: formFor(settings),
      pageWidthPt: 612,
      pageHeightPt: 792,
    });
    expect(plan.kind).toBe("image");
    if (plan.kind !== "image") throw new Error("web/social must plan an image export");

    const { document, layout } = fixture(5);
    const result = await runExport(document, layout, {
      request: plan.source,
      loadFont: readFontBinary,
    });
    expect((await geometries(result.bytes)).count).toBe(5);
  });
});
