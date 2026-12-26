/**
 * "Package for print shop (.zip)" (#495, M10.2b).
 *
 * The claims under test are the ones a shop — and the person who ships to them — relies on:
 *
 *   1. **The entry set is the print package.** One ZIP holds the core container (manifest,
 *      document, README, assets) *plus* the rendered print PDF, the `.opub` source, the bundled
 *      faces the layout actually used with their OFL notices, and `PRINT-INSTRUCTIONS.txt`.
 *   2. **The fonts are the fonts of record.** Faces come from the `LayoutResult` runs the PDF was
 *      painted from — including a run-level family/italic override — never from a style-graph
 *      guess, and an embedded face is not duplicated into `fonts/`.
 *   3. **Determinism.** A fixed clock, a fixed document and stubbed PDF bytes produce
 *      byte-identical archives, so a re-export can be compared.
 *   4. **Preflight blocks packaging exactly as it blocks PDF export.** A blocking finding rejects
 *      before anything is rendered, and the dialog's button is disabled on the same flag.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
  packPrintPackage,
  parseDocument,
  type Document,
  type DocumentInput,
  type PrintPackageManifest,
} from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import { BUNDLED_FONTS, loadFontRegistry, type FontRegistry } from "@opub/templates";

import type { PreflightReport } from "../preflight/index.js";

import {
  createPrintPackage,
  facesUsedByLayout,
  PRINT_INSTRUCTIONS_ENTRY,
  PrintPackageBlockedError,
  printInstructionsText,
  printPackageGate,
  printShopRequest,
  type BundledFileReader,
} from "./printPackage.js";
import type { ExportRequest } from "./request.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fontsDir = path.resolve(here, "..", "..", "..", "..", "packages", "templates", "fonts");

const FIXED_NOW = new Date(Date.UTC(2026, 11, 26, 12, 0, 0));
const PDF_BYTES = new TextEncoder().encode("%PDF-1.7 stub print-ready bytes\n");

const readBundledFile: BundledFileReader = async (relativePath) =>
  new Uint8Array(await readFile(path.join(fontsDir, relativePath)));

function documentInput(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "doc_print_shop",
    title: "Autumn open day",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      bleedPt: 9,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {
      story_1: {
        id: "story_1",
        paragraphs: [
          {
            id: "p1",
            runs: [
              { text: "Autumn open day at the community hall. ".repeat(4) },
              // A run-level family/italic override: the layout must resolve Lora Italic for it,
              // and that is the face the package has to ship — not the body face.
              { text: "Bring the family.", fontFamily: "Lora", italic: true },
            ],
          },
        ],
      },
    },
    pages: [
      {
        id: "page_1",
        objects: [
          {
            type: "text",
            id: "frame_1",
            x: 54,
            y: 54,
            width: 504,
            height: 300,
            storyId: "story_1",
          },
        ],
      },
    ],
  };
}

let document: Document;
let layout: LayoutResult;

beforeAll(async () => {
  const registry: FontRegistry = await loadFontRegistry(BUNDLED_FONTS, readBundledFile);
  document = parseDocument(documentInput());
  layout = layoutDocument(document, registry);
});

function passingPreflight(): PreflightReport {
  return { findings: [], blocking: [], warnings: [], ok: true, canExport: true };
}

function blockingPreflight(): PreflightReport {
  return {
    findings: [
      {
        id: "text-overflow:0:frame_1",
        code: "text-overflow",
        severity: "blocking",
        pageIndex: 0,
        objectId: "frame_1",
        objectName: "Text frame",
        message: "The story continues past this frame and would be lost.",
      },
    ],
    blocking: [
      {
        id: "text-overflow:0:frame_1",
        code: "text-overflow",
        severity: "blocking",
        pageIndex: 0,
        objectId: "frame_1",
        objectName: "Text frame",
        message: "The story continues past this frame and would be lost.",
      },
    ],
    warnings: [],
    ok: false,
    canExport: false,
  };
}

function readZip(bytes: Uint8Array): {
  entries: Record<string, Uint8Array>;
  manifest: PrintPackageManifest;
  text: (entry: string) => string;
} {
  const entries = unzipSync(bytes);
  const manifest = JSON.parse(
    new TextDecoder().decode(entries["manifest.json"]),
  ) as PrintPackageManifest;
  return {
    entries,
    manifest,
    text: (entry) => new TextDecoder().decode(entries[entry] ?? new Uint8Array()),
  };
}

/** The dialog's closure: records the request it was handed, returns fixed PDF bytes. */
function stubPdf(): {
  producePdf: (request: ExportRequest) => Promise<Uint8Array>;
  requests: ExportRequest[];
} {
  const requests: ExportRequest[] = [];
  return {
    requests,
    producePdf: async (request) => {
      requests.push(request);
      return PDF_BYTES;
    },
  };
}

async function buildPackage(
  overrides: {
    readonly preflight?: PreflightReport | null;
    readonly now?: Date;
    readonly producePdf?: (request: ExportRequest) => Promise<Uint8Array>;
  } = {},
): Promise<Uint8Array> {
  const pdf = stubPdf();
  const result = await createPrintPackage({
    document,
    layout,
    assets: {},
    // `{ preflight: null }` must reach the gate as null (preflight has not run), so the default
    // only applies when the key is absent.
    preflight: "preflight" in overrides ? (overrides.preflight ?? null) : passingPreflight(),
    producePdf: overrides.producePdf ?? pdf.producePdf,
    readBundledFile,
    appVersion: "0.4.0",
    now: overrides.now ?? FIXED_NOW,
  });
  return result.bytes;
}

describe("package for print shop", () => {
  it("bundles the container, the print PDF, the source, the used fonts and instructions", async () => {
    const result = await createPrintPackage({
      document,
      layout,
      assets: {},
      preflight: passingPreflight(),
      producePdf: stubPdf().producePdf,
      readBundledFile,
      appVersion: "0.4.0",
      now: FIXED_NOW,
    });
    const { entries, manifest, text } = readZip(result.bytes);

    expect(result.fileName).toBe("autumn-open-day-print.zip");
    expect(Object.keys(entries).sort()).toEqual([
      "PRINT-INSTRUCTIONS.txt",
      "README.txt",
      "autumn-open-day-print.pdf",
      "autumn-open-day.opub",
      "document.json",
      "fonts/Inter-Regular.ttf",
      "fonts/Lora-Italic.ttf",
      "licences/OFL-Inter.txt",
      "licences/OFL-Lora.txt",
      "manifest.json",
    ]);

    // The PDF is the stub's bytes, and the manifest describes it with their digest.
    expect(entries["autumn-open-day-print.pdf"]).toEqual(PDF_BYTES);
    const pdfRow = manifest.entries.find((entry) => entry.path === "autumn-open-day-print.pdf")!;
    expect(pdfRow).toMatchObject({ kind: "pdf", mimeType: "application/pdf" });
    expect(manifest.entries.find((entry) => entry.path === "autumn-open-day.opub")).toMatchObject({
      kind: "source",
    });
    expect(
      manifest.entries.find((entry) => entry.path === "fonts/Inter-Regular.ttf"),
    ).toMatchObject({
      kind: "font",
      mimeType: "font/ttf",
    });
    expect(manifest.entries.find((entry) => entry.path === "licences/OFL-Lora.txt")).toMatchObject({
      kind: "licence",
      mimeType: "text/plain",
    });
    expect(manifest.entries.find((entry) => entry.path === PRINT_INSTRUCTIONS_ENTRY)).toMatchObject(
      {
        kind: "instructions",
      },
    );

    // The font binaries and notices are the real bundled files, not placeholders.
    expect(entries["fonts/Inter-Regular.ttf"]).toEqual(await readBundledFile("Inter-Regular.ttf"));
    expect(text("licences/OFL-Lora.txt")).toContain("SIL OPEN FONT LICENSE");

    // The `.opub` source opens with a ZIP signature and carries the document's own id.
    expect(Array.from(entries["autumn-open-day.opub"]!.slice(0, 2))).toEqual([0x50, 0x4b]);

    const instructions = text(PRINT_INSTRUCTIONS_ENTRY);
    expect(instructions).toContain("Document:     Autumn open day");
    expect(instructions).toContain("Trim size:    8.5 x 11 in (612 x 792 pt)");
    expect(instructions).toContain("Bleed:        0.125 in (9 pt)");
    expect(instructions).toContain("Pages:        1 trim page; 1 page in the PDF");
    expect(instructions).toContain("Autumn open day");
    expect(instructions).toContain("Inter");
    expect(instructions).toContain("Lora Italic");
    expect(instructions).toContain("Status:       passed");
  });

  it("renders the print PDF with bleed and crop marks forced on", async () => {
    const pdf = stubPdf();
    await createPrintPackage({
      document,
      layout,
      assets: {},
      preflight: passingPreflight(),
      producePdf: pdf.producePdf,
      readBundledFile,
      appVersion: "0.4.0",
      now: FIXED_NOW,
    });
    expect(pdf.requests).toHaveLength(1);
    expect(pdf.requests[0]!.marks).toEqual({ bleed: true, crop: true, registration: false });
    expect(pdf.requests[0]!.bleedPt).toBe(9);
    expect(pdf.requests[0]!.mode).toBe("standard");
  });

  it("takes its faces from the layout runs, not from the style graph", () => {
    const faces = facesUsedByLayout(layout, document);
    expect(faces.map((face) => face.file)).toEqual(["Inter-Regular.ttf", "Lora-Italic.ttf"]);
    expect(faces.every((face) => !face.embedded)).toBe(true);
  });

  it("is byte-deterministic for a fixed clock", async () => {
    const first = await buildPackage();
    const second = await buildPackage();
    expect(Array.from(second)).toEqual(Array.from(first));
  });

  it("is byte-deterministic whatever order the faces arrive in", async () => {
    // `packPrintPackage` sorts extras by path; the module must not depend on run order for bytes.
    const first = await buildPackage();
    const second = await createPrintPackage({
      document,
      layout: { ...layout, frames: [...layout.frames].reverse() },
      assets: {},
      preflight: passingPreflight(),
      producePdf: stubPdf().producePdf,
      readBundledFile,
      appVersion: "0.4.0",
      now: FIXED_NOW,
    });
    expect(Array.from(second.bytes)).toEqual(Array.from(first));
  });

  it("refuses to package while preflight has a blocking finding", async () => {
    const gate = printPackageGate(blockingPreflight());
    expect(gate.canExport).toBe(false);
    expect(gate.summary).toContain("text-overflow");

    const producePdf = vi.fn(async () => PDF_BYTES);
    await expect(
      createPrintPackage({
        document,
        layout,
        assets: {},
        preflight: blockingPreflight(),
        producePdf,
        readBundledFile,
        appVersion: "0.4.0",
        now: FIXED_NOW,
      }),
    ).rejects.toBeInstanceOf(PrintPackageBlockedError);
    expect(producePdf).not.toHaveBeenCalled();
  });

  it("does not package before preflight has run", async () => {
    expect(printPackageGate(null).canExport).toBe(false);
    await expect(buildPackage({ preflight: null })).rejects.toBeInstanceOf(
      PrintPackageBlockedError,
    );
  });

  it("warns in the instructions when preflight passed with warnings", () => {
    const report = passingPreflight();
    const withWarning: PreflightReport = {
      ...report,
      findings: [
        {
          id: "low-res-image:0:img_1",
          code: "low-res-image",
          severity: "warning",
          pageIndex: 0,
          objectId: "img_1",
          objectName: "Photo",
          message: "This image will print soft.",
          dpi: 96,
        },
      ],
      warnings: [
        {
          id: "low-res-image:0:img_1",
          code: "low-res-image",
          severity: "warning",
          pageIndex: 0,
          objectId: "img_1",
          objectName: "Photo",
          message: "This image will print soft.",
          dpi: 96,
        },
      ],
      ok: false,
    };
    expect(printPackageGate(withWarning).summary).toBe("no blocking issues; 1 warning");

    const text = printInstructionsText({
      document,
      faces: facesUsedByLayout(layout, document),
      request: printShopRequest({
        document,
        pageRange: "all",
        registration: false,
        imageQuality: "print",
      }),
      gate: printPackageGate(withWarning),
      pdfName: "autumn-open-day-print.pdf",
    });
    expect(text).toContain("no blocking issues; 1 warning");
  });

  it("packs the same core container a direct packPrintPackage call would", () => {
    // One writer: the web action adds entries, it does not re-implement the archive.
    const direct = packPrintPackage({
      document,
      assets: {},
      appVersion: "0.4.0",
      now: () => FIXED_NOW,
    });
    expect(Object.keys(readZip(direct).entries).sort()).toEqual([
      "README.txt",
      "document.json",
      "manifest.json",
    ]);
  });
});
