/**
 * "Package for print shop (.zip)" — the web half of M10.2 (#495).
 *
 * The container itself is `@opub/core`'s `packPrintPackage`: one deterministic ZIP with
 * `manifest.json`, `document.json`, `README.txt` and every declared asset under `assets/`, refusing
 * missing, undeclared or digest-mismatched bytes. This module does not write a second ZIP and does
 * not invent a second manifest — it *collects the four things a shop needs beside the document* and
 * hands them to that one writer as `extras`:
 *
 *   1. **`<title>-print.pdf`** — the print-ready PDF, rendered by the export dialog's own
 *      `runExport` path through `producePdf`, with bleed and crop marks always on (0.125 in).
 *      Imposition is whatever the existing exporter does; nothing here re-implements it.
 *   2. **`<title>.opub`** — the editable source archive from `serializeOpub`, same bytes the Save
 *      button writes, so the shop or the user can re-open and re-export.
 *   3. **`fonts/<file>.ttf` + `licences/OFL-<Family>.txt`** — the bundled faces *actually used by
 *      the laid-out document*, derived from `LayoutResult` runs (never re-measured), plus each
 *      family's SIL Open Font License notice. Faces the document embeds are already carried by
 *      `assets/`, so they are reported in the instructions but not duplicated.
 *   4. **`PRINT-INSTRUCTIONS.txt`** — page dimensions in inches *and* points, bleed, page count,
 *      fonts used and the preflight status, in plain English.
 *
 * The preflight gate is the export gate: a blocking finding refuses packaging with the same
 * `canExport === false` the PDF button is disabled on, so the two actions cannot disagree.
 *
 * Determinism: fonts are read in face order, `packPrintPackage` sorts its extras by path and pins
 * the archive mtime, and this module takes the clock (`now`) from the caller. Same document, same
 * assets, same clock → same ZIP bytes.
 */
import type { Document, PrintPackageExtra } from "@opub/core";
import { packPrintPackage, serializeOpub } from "@opub/core";
import type { LayoutResult, LayoutRun } from "@opub/layout";
import { BUNDLED_FAMILIES } from "@opub/templates";

import type { PreflightReport } from "../preflight/index.js";

import {
  buildExportRequest,
  DEFAULT_IMAGE_QUALITY,
  type ExportRequest,
  type ImageQuality,
} from "./request.js";

/** The instructions entry's path inside the package. The core README refers to it by name. */
export const PRINT_INSTRUCTIONS_ENTRY = "PRINT-INSTRUCTIONS.txt";

/** Bleed the print package always applies: 0.125 in, the commercial-print default. */
export const PRINT_PACKAGE_BLEED_PT = 9;

/** Directory the bundled font binaries are stored under inside the package. */
export const PRINT_PACKAGE_FONT_PREFIX = "fonts/";

/** Directory the OFL notices are stored under inside the package. */
export const PRINT_PACKAGE_LICENCE_PREFIX = "licences/";

/** One face the laid-out document used, as the package must ship it. */
export interface PrintPackageFace {
  /** The face file the layout resolved, e.g. `Inter-Regular.ttf` or an `asset_…` id. */
  readonly file: string;
  readonly family: string;
  /** 400 or 700; the registry only registers those two weights. */
  readonly weight: number;
  readonly style: "normal" | "italic";
  /** True when the document carries the bytes itself (declared in `document.assets`). */
  readonly embedded: boolean;
}

/** The preflight answer the package and the dialog button share. */
export interface PrintPackageGate {
  readonly canExport: boolean;
  readonly blocking: number;
  readonly warnings: number;
  /** One plain sentence for `PRINT-INSTRUCTIONS.txt` and the dialog's status line. */
  readonly summary: string;
}

/** Raised when a blocking preflight finding stops packaging; carries the same gate the button uses. */
export class PrintPackageBlockedError extends Error {
  override readonly name = "PrintPackageBlockedError";
  readonly gate: PrintPackageGate;

  constructor(gate: PrintPackageGate) {
    super(`Preflight blocks the print package: ${gate.summary}`);
    this.gate = gate;
  }
}

/** `8.5` for 612 pt — inches as a human writes them, at most three decimals. */
function formatInches(pt: number): string {
  return String(Number((pt / 72).toFixed(3)));
}

/** Rounds a point value to at most three decimals and drops trailing zeros: `612`, `8.25`. */
function formatPt(value: number): string {
  return String(Number(value.toFixed(3)));
}

/** `Autumn open day` → `autumn-open-day`, capped at 64 chars (the export filename rule). */
export function packageFileStem(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "document"
  );
}

/** The download name: `autumn-open-day-print.zip`. */
export function printPackageFileName(title: string): string {
  return `${packageFileStem(title)}-print.zip`;
}

/** `Inter`, `400`, `normal` → `Inter`, `Inter Bold`, `Inter Italic`, `Inter Bold Italic`. */
export function faceLabel(face: PrintPackageFace): string {
  const weight = face.weight >= 700 ? " Bold" : "";
  const style = face.style === "italic" ? " Italic" : "";
  return `${face.family}${weight}${style}`.trim();
}

/** The bundle path of a face file: `fonts/Inter-Regular.ttf`. */
export function fontEntryPath(file: string): string {
  return `${PRINT_PACKAGE_FONT_PREFIX}${file}`;
}

/** `Playfair Display` → `licences/OFL-PlayfairDisplay.txt`, the names inside `packages/templates/fonts`. */
export function licenceEntryPath(family: string): string {
  return `${PRINT_PACKAGE_LICENCE_PREFIX}OFL-${family.replace(/[^A-Za-z0-9]/g, "")}.txt`;
}

/** The `OFL-*.txt` file name beside the binaries in `packages/templates/fonts`. */
function licenceFile(family: string): string {
  return `OFL-${family.replace(/[^A-Za-z0-9]/g, "")}.txt`;
}

function faceOf(run: LayoutRun): {
  file: string;
  family: string;
  weight: number;
  style: "normal" | "italic";
} {
  const face = run.resolvedFace;
  return { file: face.file, family: face.family, weight: face.weight, style: face.style };
}

/**
 * The faces a laid-out document actually uses, in first-encounter order.
 *
 * Read from `LayoutResult` — the frames' lines and the tables' cells, which are exactly the runs
 * the PDF exporter embeds — so this can never disagree with the PDF. Nothing is re-measured and no
 * font list is guessed from the document's style graph, which could name a face a substitution
 * replaced. A face is `embedded` when the document declares its bytes under the same id the layout
 * resolved (`asset_…`), because that is the branch `createDocumentFontLoader` takes too.
 */
export function facesUsedByLayout(layout: LayoutResult, document: Document): PrintPackageFace[] {
  const runs: LayoutRun[] = [];
  for (const frame of layout.frames) {
    for (const line of frame.lines) runs.push(...line.runs);
  }
  for (const table of layout.tables) {
    for (const cell of table.cells) runs.push(...cell.runs);
  }

  const seen = new Map<string, PrintPackageFace>();
  for (const run of runs) {
    const face = faceOf(run);
    if (seen.has(face.file)) continue;
    seen.set(face.file, {
      ...face,
      embedded: Object.hasOwn(document.assets, face.file),
    });
  }
  return [...seen.values()];
}

/** The eight bundled families, for a face whose licence must exist in `packages/templates/fonts`. */
function isBundledFamily(family: string): boolean {
  return (BUNDLED_FAMILIES as readonly string[]).includes(family);
}

/**
 * The preflight gate, from the same report the export button is disabled on.
 *
 * A missing report (`null`, fonts still loading) is *not* a pass: packaging without a preflight
 * run could ship a document whose text overflows or whose images have no bytes.
 */
export function printPackageGate(report: PreflightReport | null): PrintPackageGate {
  if (report === null) {
    return {
      canExport: false,
      blocking: 0,
      warnings: 0,
      summary: "preflight has not run yet",
    };
  }
  const blocking = report.blocking.length;
  const warnings = report.warnings.length;
  if (blocking > 0) {
    const codes = [...new Set(report.blocking.map((finding) => finding.code))].join(", ");
    return {
      canExport: false,
      blocking,
      warnings,
      summary: `${blocking} blocking issue${blocking === 1 ? "" : "s"} (${codes})`,
    };
  }
  return {
    canExport: true,
    blocking: 0,
    warnings,
    summary:
      warnings === 0
        ? "no issues found"
        : `no blocking issues; ${warnings} warning${warnings === 1 ? "" : "s"}`,
  };
}

/**
 * The request the package's PDF is rendered from: one page per sheet, bleed and crop marks always
 * on, the dialog's page range and image quality.
 *
 * Forcing bleed/crop here (rather than trusting a toggle) is what makes the PDF in the package
 * actually print-ready; `registration` is the dialog's opt-in and stays as the user set it.
 */
export function printShopRequest(input: {
  readonly document: Document;
  readonly pageRange: string;
  readonly registration: boolean;
  readonly imageQuality: ImageQuality;
}): ExportRequest {
  return buildExportRequest({
    mode: "standard",
    pageRange: input.pageRange,
    bleed: true,
    crop: true,
    registration: input.registration,
    bleedPt: PRINT_PACKAGE_BLEED_PT,
    imageQuality: input.imageQuality,
    pageCount: input.document.pages.length,
    title: input.document.title,
  });
}

export interface PrintInstructionsInput {
  readonly document: Document;
  readonly faces: readonly PrintPackageFace[];
  readonly request: ExportRequest;
  readonly gate: PrintPackageGate;
  readonly pdfName: string;
}

/**
 * `PRINT-INSTRUCTIONS.txt` — the page a shop reads before placing the job.
 *
 * Dimensions are stated in inches *and* points from the same `pageSetup` the export used; the
 * trim-plus-bleed size is the MediaBox of the PDF, so the two cannot drift. ASCII and
 * line-oriented, like the core README, and free of timestamps so a re-export diff stays stable.
 */
export function printInstructionsText(input: PrintInstructionsInput): string {
  const { document, faces, request, gate, pdfName } = input;
  const setup = document.pageSetup;
  const bleed = request.marks.bleed ? request.bleedPt : 0;
  const pageCount = document.pages.length;
  const pdfPages = request.pageIndices.length;
  const fontLines =
    faces.length === 0
      ? ["  (none — no text was laid out)"]
      : faces.map((face) => {
          const label = faceLabel(face).padEnd(22);
          return face.embedded
            ? `  ${label} embedded in the document (assets/${face.file})`
            : `  ${label} ${fontEntryPath(face.file)}  licence ${licenceEntryPath(face.family)}`;
        });

  const lines = [
    "Open Publisher — print-shop instructions",
    "========================================",
    "",
    `Document:     ${document.title}`,
    `Pages:        ${pageCount} trim page${pageCount === 1 ? "" : "s"}; ${pdfPages} page${pdfPages === 1 ? "" : "s"} in the PDF`,
    `Trim size:    ${formatInches(setup.widthPt)} x ${formatInches(setup.heightPt)} in (${formatPt(setup.widthPt)} x ${formatPt(setup.heightPt)} pt)`,
    `Bleed:        ${bleed === 0 ? "none (trim at the page edge)" : `${formatInches(bleed)} in (${formatPt(bleed)} pt) on all four sides`}`,
    `PDF page:     ${formatInches(setup.widthPt + bleed * 2)} x ${formatInches(setup.heightPt + bleed * 2)} in (${formatPt(setup.widthPt + bleed * 2)} x ${formatPt(setup.heightPt + bleed * 2)} pt)`,
    `Marks:        crop marks ${request.marks.crop ? "on" : "off"}; registration marks ${request.marks.registration ? "on" : "off"}`,
    `Print PDF:    ${pdfName}`,
    `Source:       ${packageFileStem(document.title)}.opub (editable — keep for re-exports)`,
    "",
    `Fonts used (${faces.length})`,
    "------------------",
    ...fontLines,
    "",
    "Preflight",
    "---------",
    `Status:       ${gate.canExport ? "passed" : "BLOCKED"} — ${gate.summary}`,
    "",
    "How to print",
    "------------",
    `1. Place ${pdfName} at the PDF page size above, at 100% — do not scale to fit.`,
    `2. Trim to ${formatInches(setup.widthPt)} x ${formatInches(setup.heightPt)} in along the crop marks.`,
    `3. The fonts in fonts/ are the exact binaries the PDF embeds; they ship with their OFL`,
    "   notices under licences/. They are not needed once the PDF is placed.",
    "4. document.json and assets/ are the editable source; they are not needed for printing.",
    "",
  ];
  return lines.join("\n");
}

/** Reads one file from `packages/templates/fonts` (browser: `fetch`, tests: `fs.readFile`). */
export type BundledFileReader = (relativePath: string) => Promise<Uint8Array>;

export interface CreatePrintPackageInput {
  readonly document: Document;
  readonly layout: LayoutResult;
  /** Raw asset bytes keyed by asset id — only the ones `document.assets` declares. */
  readonly assets: Readonly<Record<string, Uint8Array>>;
  /** The dialog's `usePreflight()` report, or `null` before the fonts have loaded. */
  readonly preflight: PreflightReport | null;
  /** The dialog's page-range text; defaults to every page. */
  readonly pageRange?: string;
  readonly registration?: boolean;
  readonly imageQuality?: ImageQuality;
  /** Renders the print PDF for `request` — the dialog passes its `runExport` closure. */
  readonly producePdf: (request: ExportRequest) => Promise<Uint8Array>;
  readonly readBundledFile: BundledFileReader;
  readonly appVersion: string;
  /** Fixed clock, so a package re-export is byte-identical. */
  readonly now: Date;
}

export interface CreatedPrintPackage {
  readonly bytes: Uint8Array;
  readonly fileName: string;
  readonly request: ExportRequest;
  readonly gate: PrintPackageGate;
  readonly faces: readonly PrintPackageFace[];
}

/**
 * Builds the print-shop ZIP: renders the PDF, serializes the `.opub`, reads the fonts and licences
 * the layout used, writes the instructions, and packs all of it through `packPrintPackage`.
 *
 * Throws {@link PrintPackageBlockedError} before producing anything when the preflight is blocking
 * — the PDF is never rendered for a job the export button would refuse.
 */
export async function createPrintPackage(
  input: CreatePrintPackageInput,
): Promise<CreatedPrintPackage> {
  const gate = printPackageGate(input.preflight);
  if (!gate.canExport) throw new PrintPackageBlockedError(gate);

  const request = printShopRequest({
    document: input.document,
    pageRange: input.pageRange ?? "all",
    registration: input.registration ?? false,
    imageQuality: input.imageQuality ?? DEFAULT_IMAGE_QUALITY,
  });

  const stem = packageFileStem(input.document.title);
  const pdfName = `${stem}-print.pdf`;
  const faces = facesUsedByLayout(input.layout, input.document);

  const extras: PrintPackageExtra[] = [];

  const pdfBytes = await input.producePdf(request);
  extras.push({
    path: pdfName,
    kind: "pdf",
    mimeType: "application/pdf",
    bytes: pdfBytes,
  });

  extras.push({
    path: `${stem}.opub`,
    kind: "source",
    mimeType: "application/zip",
    bytes: serializeOpub({
      document: input.document,
      // `serializeOpub` requires exactly the declared assets; the caller's map is that set.
      assets: { ...input.assets },
      appVersion: input.appVersion,
      now: () => input.now,
    }),
  });

  const licenceFamilies = new Set<string>();
  const bundledFaces = faces.filter((face) => !face.embedded);
  for (const face of bundledFaces) {
    if (!isBundledFamily(face.family)) {
      throw new Error(
        `Cannot package ${face.file}: it is neither embedded in the document nor one of the bundled families (${BUNDLED_FAMILIES.join(", ")}).`,
      );
    }
    extras.push({
      path: fontEntryPath(face.file),
      kind: "font",
      mimeType: "font/ttf",
      bytes: await input.readBundledFile(face.file),
    });
    if (!licenceFamilies.has(face.family)) {
      licenceFamilies.add(face.family);
      extras.push({
        path: licenceEntryPath(face.family),
        kind: "licence",
        mimeType: "text/plain",
        bytes: await input.readBundledFile(licenceFile(face.family)),
      });
    }
  }

  extras.push({
    path: PRINT_INSTRUCTIONS_ENTRY,
    kind: "instructions",
    mimeType: "text/plain",
    bytes: new TextEncoder().encode(
      printInstructionsText({ document: input.document, faces, request, gate, pdfName }),
    ),
  });

  const bytes = packPrintPackage({
    document: input.document,
    assets: input.assets,
    appVersion: input.appVersion,
    now: () => input.now,
    extras,
  });

  return {
    bytes,
    fileName: printPackageFileName(input.document.title),
    request,
    gate,
    faces,
  };
}
