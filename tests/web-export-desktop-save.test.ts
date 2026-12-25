/**
 * Desktop PDF export (#183): the save port routes through the native Save PDF dialog.
 *
 * `download.ts` produces no bytes of its own — it only puts the bytes `@opub/pdf` already made
 * wherever the current build can write them. These tests drive that decision with a mocked
 * `OpubDesktopBridge` (the injectable global `apps/desktop/frontend/bridge.js` defines), so the
 * three outcomes the issue names are proved without a Tauri window:
 *
 *   - success: the dialog returns a path and the bytes are written there;
 *   - cancel:  the dialog returns `null`, nothing is written and the outcome is `cancelled`;
 *   - error:   the write rejects and the caller can surface the shell's message.
 *
 * Plus the router itself (`savePdfForExport`) and the run's `saved` flag, which is what keeps a
 * cancelled dialog from announcing a file that does not exist.
 */
import { afterEach, describe, expect, it } from "vitest";

import { setDesktopBridgeForTests, type OpubDesktopBridge } from "../apps/web/src/io/desktop.js";
import {
  savePdfForExport,
  savePdfWithBridge,
  type PdfSaveOutcome,
} from "../apps/web/src/export/download.js";
import { buildExportPlan } from "../apps/web/src/export/plan.js";
import { runPlannedExport } from "../apps/web/src/export/runPlan.js";

const PDF_BYTES = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d]);
const FILE_NAME = "quarterly-review.pdf";
const CHOSEN_PATH = "/docs/quarterly-review.pdf";

/** A bridge with the shape `desktopBridge()` hands back, recording what crosses it. */
function mockedBridge(overrides: Partial<OpubDesktopBridge> = {}) {
  const written: { path: string; bytes: Uint8Array }[] = [];
  const suggested: (string | undefined)[] = [];

  const bridge = {
    isDesktop: true,
    currentPath: null,
    open: async () => null,
    saveAs: async () => null,
    readDocument: async () => new Uint8Array(),
    savePdfAs: async (name?: string) => {
      suggested.push(name);
      return CHOSEN_PATH;
    },
    writeDocument: async (path: string, bytes: Uint8Array) => {
      written.push({ path, bytes });
    },
    ...overrides,
  } as OpubDesktopBridge & { savePdfAs: (name?: string) => Promise<string | null> };

  return { bridge, written, suggested };
}

afterEach(() => {
  setDesktopBridgeForTests(null);
});

describe("savePdfWithBridge — the native half", () => {
  it("writes the validated bytes to the path the dialog returned", async () => {
    const mock = mockedBridge();

    const outcome = await savePdfWithBridge(mock.bridge, PDF_BYTES, FILE_NAME);

    expect(outcome).toBe<PdfSaveOutcome>("saved");
    // The dialog was pre-filled with the export's own name, and the bytes crossed unchanged.
    expect(mock.suggested).toEqual([FILE_NAME]);
    expect(mock.written).toHaveLength(1);
    expect(mock.written[0]?.path).toBe(CHOSEN_PATH);
    expect(mock.written[0]?.bytes).toEqual(PDF_BYTES);
  });

  it("writes nothing and reports 'cancelled' when the dialog is dismissed", async () => {
    const mock = mockedBridge({ savePdfAs: async () => null });

    const outcome = await savePdfWithBridge(mock.bridge, PDF_BYTES, FILE_NAME);

    // A cancelled dialog is not a failure: it resolves, it does not throw, and no write happens.
    expect(outcome).toBe<PdfSaveOutcome>("cancelled");
    expect(mock.written).toEqual([]);
  });

  it("rejects when the shell cannot write the file, leaving the error for the dialog", async () => {
    const mock = mockedBridge({
      writeDocument: async () => {
        throw new Error("could not write /docs/quarterly-review.pdf: permission denied");
      },
    });

    await expect(savePdfWithBridge(mock.bridge, PDF_BYTES, FILE_NAME)).rejects.toThrow(
      /permission denied/,
    );
    // The path was chosen, so the attempt happened — but nothing was recorded as saved.
    expect(mock.suggested).toEqual([FILE_NAME]);
  });
});

describe("savePdfForExport — choosing the native path", () => {
  it("uses the bridge when the page is the desktop app", async () => {
    const mock = mockedBridge();
    setDesktopBridgeForTests(mock.bridge);

    // If this fell through to `saveBlob` it would touch `document` and throw in Node, so a clean
    // "saved" outcome with a recorded write proves the native path was taken.
    await expect(savePdfForExport(PDF_BYTES, FILE_NAME)).resolves.toBe<PdfSaveOutcome>("saved");
    expect(mock.written.map((entry) => entry.path)).toEqual([CHOSEN_PATH]);
  });

  it("reports a cancelled native dialog without writing", async () => {
    const mock = mockedBridge({ savePdfAs: async () => null });
    setDesktopBridgeForTests(mock.bridge);

    await expect(savePdfForExport(PDF_BYTES, FILE_NAME)).resolves.toBe<PdfSaveOutcome>("cancelled");
    expect(mock.written).toEqual([]);
  });
});

describe("runPlannedExport — a cancelled save is not 'Saved'", () => {
  function pdfPlan() {
    return buildExportPlan({
      options: { output: "pdf", dpi: 300 },
      form: {
        mode: "standard",
        pageRange: "all",
        bleed: false,
        crop: false,
        pageCount: 2,
        title: "Quarterly Review",
      },
      pageWidthPt: 612,
      pageHeightPt: 792,
    });
  }

  it("reports saved:false and raises no 'done' progress when the port declines", async () => {
    const stages: string[] = [];
    const result = await runPlannedExport({
      plan: pdfPlan(),
      producePdf: async () => PDF_BYTES,
      savePdf: () => false,
      onProgress: (progress) => stages.push(progress.stage),
    });

    expect(result).toMatchObject({ kind: "pdf", fileName: "quarterly-review.pdf", saved: false });
    // Rendering and saving were attempted; the final "done" line (which says "Saved …") was not.
    expect(stages).toEqual(["rendering", "saving"]);
  });

  it("reports saved:true when the port writes", async () => {
    const result = await runPlannedExport({
      plan: pdfPlan(),
      producePdf: async () => PDF_BYTES,
      savePdf: () => undefined,
    });

    expect(result).toMatchObject({ kind: "pdf", saved: true });
  });
});
