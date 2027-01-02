/**
 * Unit tests for the export dialog's output/resolution model (`apps/web/src/export/imageOptions.ts`).
 *
 * The model exists so the dialog can offer **PDF | PNG | JPEG** and **72 / 96 / 150 / 300 dpi** without
 * re-deciding validation, defaults or control visibility at every call site. These tests pin the
 * four things that would otherwise drift: the option set equals the rasteriser's, an unsupported
 * resolution is refused by name, the control groups follow from the output, and a stored preference
 * round-trips while a corrupt one degrades to the defaults instead of breaking the dialog.
 *
 * Nothing here renders pixels — the PNG signature / JPEG SOI and `round(pt × dpi/72)` geometry are
 * asserted against the real rasteriser in `packages/pdf/test/raster.test.ts` and the development repository's gate-m6 test.
 */
import { describe, expect, it } from "vitest";

import { RASTER_DPIS } from "@opub/pdf/raster";

import {
  controlsFor,
  DEFAULT_EXPORT_OUTPUT,
  DEFAULT_IMAGE_DPI,
  defaultImageOptions,
  EXPORT_OUTPUTS,
  ImageOptionError,
  IMAGE_DPIS,
  IMAGE_OPTIONS_STORAGE_KEY,
  isImageOutput,
  loadImageOptions,
  parseExportOutput,
  parseImageDpi,
  parseStoredImageOptions,
  saveImageOptions,
  serialiseImageOptions,
  type ExportOutput,
  type StorageLike,
} from "../apps/web/src/export/imageOptions.js";

describe("export output options", () => {
  it("offers exactly PDF, PNG and JPEG, in that order", () => {
    expect(EXPORT_OUTPUTS).toEqual(["pdf", "png", "jpeg"]);
  });

  it("treats PNG and JPEG as image output and PDF as paginated", () => {
    expect(EXPORT_OUTPUTS.filter(isImageOutput)).toEqual(["png", "jpeg"]);
    expect(isImageOutput("pdf")).toBe(false);
  });

  it("defaults to PDF when the dialog has no stored preference", () => {
    expect(DEFAULT_EXPORT_OUTPUT).toBe("pdf");
    expect(defaultImageOptions()).toEqual({ output: "pdf", dpi: DEFAULT_IMAGE_DPI });
  });

  it("returns a fresh defaults object each call", () => {
    const first = defaultImageOptions();
    const second = defaultImageOptions();
    expect(first).not.toBe(second);
    expect(first).toEqual(second);
  });

  it("parses the select's values and rejects an unknown output by name", () => {
    expect(parseExportOutput("png")).toBe("png");
    expect(parseExportOutput("jpeg")).toBe("jpeg");
    expect(() => parseExportOutput("tiff")).toThrow(ImageOptionError);
    expect(() => parseExportOutput("tiff")).toThrow(/pdf, png, jpeg/);
  });
});

describe("image resolution options", () => {
  it("offers exactly 72, 96, 150 and 300 dpi — the rasteriser's list, not a copy", () => {
    expect(IMAGE_DPIS).toEqual([72, 96, 150, 300]);
    expect(IMAGE_DPIS).toBe(RASTER_DPIS);
  });

  it("accepts each offered resolution as the number and as the select's string", () => {
    expect(IMAGE_DPIS.map((dpi) => parseImageDpi(dpi))).toEqual([72, 96, 150, 300]);
    expect(IMAGE_DPIS.map((dpi) => parseImageDpi(String(dpi)))).toEqual([72, 96, 150, 300]);
    expect(parseImageDpi(" 150 ")).toBe(150);
    // 96 dpi is the CSS pixel canvas the social presets are authored against — accepted by name.
    expect(parseImageDpi(96)).toBe(96);
    expect(parseImageDpi("96")).toBe(96);
  });

  it("refuses any resolution outside the rasteriser's set, and names the set", () => {
    expect(() => parseImageDpi(75)).toThrow(ImageOptionError);
    expect(() => parseImageDpi(75)).toThrow(/72, 96, 150, 300/);
    for (const dpi of [0, 71, 75, 73, 299, 301, 600, -72]) {
      expect(() => parseImageDpi(dpi)).toThrow(ImageOptionError);
    }
  });

  it("refuses an empty, non-numeric or partly numeric select value", () => {
    for (const raw of ["", "   ", "dpi", "150dpi", "NaN"]) {
      expect(() => parseImageDpi(raw)).toThrow(ImageOptionError);
    }
  });
});

describe("which controls the dialog shows", () => {
  it("shows the arrangement controls for PDF only", () => {
    expect(controlsFor("pdf").arrangement).toBe(true);
    expect(controlsFor("png").arrangement).toBe(false);
    expect(controlsFor("jpeg").arrangement).toBe(false);
  });

  it("shows the dpi select for images only", () => {
    expect(controlsFor("pdf").dpi).toBe(false);
    expect(controlsFor("png").dpi).toBe(true);
    expect(controlsFor("jpeg").dpi).toBe(true);
  });

  it("shows the quality control for JPEG alone", () => {
    expect(controlsFor("png").quality).toBe(false);
    expect(controlsFor("jpeg").quality).toBe(true);
    expect(controlsFor("pdf").quality).toBe(false);
  });

  it("keeps the page range for every output, images included", () => {
    for (const output of EXPORT_OUTPUTS) {
      expect(controlsFor(output).pages).toBe(true);
    }
  });
});

describe("remembering the choice", () => {
  it("uses a namespaced storage key", () => {
    expect(IMAGE_OPTIONS_STORAGE_KEY).toBe("opub.export.image-options");
  });

  it("round-trips every offered resolution", () => {
    for (const dpi of IMAGE_DPIS) {
      const stored = serialiseImageOptions({ output: "png", dpi });
      expect(JSON.parse(stored)).toEqual({ output: "png", dpi });
      expect(parseStoredImageOptions(stored)).toEqual({ output: "png", dpi });
    }
  });

  it("keeps the chosen dpi while the output is switched back to PDF", () => {
    const stored = serialiseImageOptions({ output: "pdf", dpi: 150 });
    expect(parseStoredImageOptions(stored)).toEqual({ output: "pdf", dpi: 150 });
  });

  it("falls back to the defaults when nothing is stored", () => {
    for (const raw of [null, undefined, "", "   "]) {
      expect(parseStoredImageOptions(raw)).toEqual({ output: "pdf", dpi: 300 });
    }
  });

  it("falls back to the defaults for unparsable or non-object text", () => {
    for (const raw of ["{", "null", "42", '"png"', "[]"]) {
      expect(parseStoredImageOptions(raw)).toEqual({ output: "pdf", dpi: 300 });
    }
  });

  it("resets the output but keeps a recognisable dpi", () => {
    const raw = JSON.stringify({ output: "tiff", dpi: 150 });
    expect(parseStoredImageOptions(raw)).toEqual({ output: "pdf", dpi: 300 });
  });

  it("keeps a recognisable output and repairs an unrecognisable dpi", () => {
    const raw = JSON.stringify({ output: "jpeg", dpi: 75 });
    expect(parseStoredImageOptions(raw)).toEqual({ output: "jpeg", dpi: 300 });
    // 96 is now a real offer, so a preference stored at 96 dpi survives the round trip.
    expect(parseStoredImageOptions(JSON.stringify({ output: "png", dpi: 96 }))).toEqual({
      output: "png",
      dpi: 96,
    });
  });

  it("never throws, whatever is in storage", () => {
    const hostile: readonly string[] = [
      "{",
      "undefined",
      "1e999",
      JSON.stringify({ output: { nested: true }, dpi: [72] }),
      JSON.stringify({ output: "png" }),
      "\u0000",
    ];
    for (const raw of hostile) {
      expect(() => parseStoredImageOptions(raw)).not.toThrow();
      const parsed: ExportOutput = parseStoredImageOptions(raw).output;
      expect(EXPORT_OUTPUTS).toContain(parsed);
    }
  });
});

describe("the storage port the dialog calls", () => {
  /** A `Storage`-shaped object with the one behaviour that matters: it remembers strings. */
  function memoryStorage(): StorageLike & { readonly entries: Map<string, string> } {
    const entries = new Map<string, string>();
    return {
      entries,
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, value) => {
        entries.set(key, value);
      },
    };
  }

  it("reads back what it wrote, under the namespaced key", () => {
    const storage = memoryStorage();
    saveImageOptions(storage, { output: "jpeg", dpi: 150 });
    expect([...storage.entries.keys()]).toEqual([IMAGE_OPTIONS_STORAGE_KEY]);
    expect(loadImageOptions(storage)).toEqual({ output: "jpeg", dpi: 150 });
  });

  it("opens on the defaults when there is no storage at all", () => {
    expect(loadImageOptions(null)).toEqual({ output: "pdf", dpi: 300 });
    expect(loadImageOptions(undefined)).toEqual({ output: "pdf", dpi: 300 });
    expect(() => saveImageOptions(null, { output: "png", dpi: 72 })).not.toThrow();
  });

  it("survives a storage that throws — a blocked or full localStorage is not an export error", () => {
    const hostile: StorageLike = {
      getItem: () => {
        throw new Error("SecurityError: access denied");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(loadImageOptions(hostile)).toEqual({ output: "pdf", dpi: 300 });
    expect(() => saveImageOptions(hostile, { output: "png", dpi: 150 })).not.toThrow();
  });
});
