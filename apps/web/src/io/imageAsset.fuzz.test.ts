/**
 * Fuzz suite for a placed external PDF artwork asset (#652): mutated PDF files must either be
 * accepted or refused with a message, never escape as an unstructured throw or stall the reader.
 *
 * Two consumers are exercised on the same seeded corpus:
 * - the container gate (`deserializeOpub` via a stored placed-PDF asset), which enforces the
 *   `%PDF-` header and `MAX_PDF_ASSET_BYTES` cap and refuses with a coded `OpubError`;
 * - the web importer (`readImageAsset`), which sniffs the bytes, hashes them and asks `pdf-lib`
 *   for the page count.
 *
 * Scope note: the core container has no PDF xref/object parser — it only checks the signature,
 * size and sha256. `pdf-lib` is the only full parser on the placed-PDF path, so the direct
 * `PDFDocument.load` loop below is what proves malformed xref/object data rejects cleanly instead
 * of hanging or throwing a non-Error.
 */
import { zipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";

import {
  MAX_PDF_ASSET_BYTES,
  OpubError,
  deserializeOpub,
  sha256Hex,
  type Document,
  type ImageFrameObject,
} from "@opub/core";

import {
  BYTE_OPERATORS,
  makeRng,
  mutateBytes,
  runFuzz,
} from "../../../../packages/core/test/fuzz/mutator.js";
import { readImageAsset } from "./imageAsset.js";

const SEED = 652_006;
const MAX_CASES = 240;
const decode = new TextDecoder("latin1");
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Minimal but valid single-page PDF with a real xref table, built deterministically. */
function validPdf(): Uint8Array {
  const content = "BT /F1 24 Tf 72 720 Td (Fuzz 652) Tj ET\n";
  const bodies = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n%fuzz\n";
  const offsets: number[] = [];
  bodies.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = out.length;
  out += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return encode(out);
}

/** Offsets `pdf-lib` parses as structure: header, xref/trailer keywords, objects, lengths. */
function pdfBoundaries(bytes: Uint8Array): number[] {
  const text = decode.decode(bytes);
  const needles = [
    "%PDF-",
    "xref",
    "trailer",
    "startxref",
    "endobj",
    "stream",
    "endstream",
    "obj",
    "/Root",
    "/Length",
    "%%EOF",
  ];
  const offsets = new Set<number>([0, 1, 4]);
  for (const needle of needles) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(needle, from);
      if (at < 0) break;
      offsets.add(at);
      offsets.add(at + needle.length);
      from = at + needle.length;
    }
  }
  return Array.from(offsets).filter((offset) => offset >= 0 && offset < bytes.length);
}

const MANIFEST = {
  formatVersion: 1,
  appVersion: "9.9.9-fuzz",
  createdIso: "2026-12-27T09:00:00.000Z",
  modifiedIso: "2026-12-27T09:00:00.000Z",
};

function placedPdfDocument(sha256: string): Document {
  const frame: ImageFrameObject = {
    id: "pdf-frame-1",
    type: "image",
    x: 72,
    y: 72,
    width: 200,
    height: 200,
    assetId: "pdf-1",
    fit: "contain",
    cropOffsetX: 0,
    cropOffsetY: 0,
    scale: 1,
    cornerRadiusPt: 0,
    strokeWidthPt: 0,
    maskShape: "none",
    rotationDeg: 0,
    opacity: 1,
    locked: false,
    visible: true,
    wrap: { mode: "none", marginPt: 6 },
    shadow: null,
  };
  return {
    schemaVersion: 1,
    id: "doc-pdf-fuzz",
    title: "Placed PDF fuzz",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 72, bottom: 72, inside: 72, outside: 72 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {},
    masterPages: {},
    pages: [{ id: "page-1", masterPageId: null, objects: [frame], guides: [], panelLabels: [] }],
    assets: {
      "pdf-1": {
        id: "pdf-1",
        filename: "ad.pdf",
        mimeType: "application/pdf",
        sha256,
      },
    },
  };
}

/** An `.opub` whose sole asset is the given PDF bytes, with the digest matching those bytes. */
function archiveWithPlacedPdf(bytes: Uint8Array): Uint8Array {
  const document = placedPdfDocument(sha256Hex(bytes));
  return zipSync(
    {
      "manifest.json": encode(JSON.stringify(MANIFEST)),
      "document.json": encode(JSON.stringify(document)),
      "assets/pdf-1.pdf": bytes,
    },
    { level: 0, mtime: new Date(1980, 0, 1, 0, 0, 0) },
  );
}

const DOCUMENTED_PDF_CODES = new Set(["pdf-asset-invalid", "pdf-asset-too-large"]);

function pdfRefusalCode(error: unknown): string | undefined {
  if (!(error instanceof OpubError)) return undefined;
  if (error.message.trim().length === 0) return undefined;
  return DOCUMENTED_PDF_CODES.has(error.code) ? error.code : `undocumented:${error.code}`;
}

describe("placed external PDF under mutation (#652)", () => {
  it(`mutates ${MAX_CASES} placed PDFs from a fixed seed; each parses or refuses with a code`, () => {
    const report = runFuzz<Uint8Array>({
      label: "placed-pdf-container",
      seed: SEED,
      cases: MAX_CASES,
      corpus: validPdf,
      boundaries: pdfBoundaries,
      mutate: mutateBytes,
      run: (bytes) => {
        const result = deserializeOpub(archiveWithPlacedPdf(bytes));
        expect(result.assets["pdf-1"]).toEqual(bytes);
        return "parsed";
      },
      refusalCode: pdfRefusalCode,
    });

    expect(report.cases).toBe(MAX_CASES);
    expect(report.operators.size).toBe(BYTE_OPERATORS.length);
    expect(report.outcomes.get("parsed") ?? 0).toBeGreaterThan(0);
    expect(
      Array.from(report.outcomes.keys()).filter((outcome) => outcome.startsWith("refused:")).length,
    ).toBeGreaterThan(0);
    expect(
      Array.from(report.outcomes.keys()).filter((outcome) =>
        outcome.startsWith("refused:undocumented:"),
      ),
    ).toEqual([]);
    expect(report.slowestMs).toBeLessThan(2_000);
  });

  it(`mutates ${MAX_CASES} PDFs through the web importer; each resolves or refuses cleanly`, async () => {
    const corpus = validPdf();
    const boundaries = pdfBoundaries(corpus);
    const rng = makeRng(SEED);
    const outcomes = new Map<string, number>();
    const operators = new Set<string>();
    const record = (key: string): void => {
      outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
    };

    for (let index = 0; index < MAX_CASES; index += 1) {
      const { value, kind } = mutateBytes(corpus, rng, boundaries);
      operators.add(kind);
      const started = performance.now();
      try {
        const file = new File([value as BlobPart], "ad.pdf", { type: "application/pdf" });
        const { asset, bytes } = await readImageAsset(file);
        expect(asset.mimeType).toBe("application/pdf");
        expect(asset.sha256).toBe(sha256Hex(value));
        expect(bytes).toEqual(value);
        if (asset.pdfPageCount !== undefined) {
          expect(Number.isInteger(asset.pdfPageCount)).toBe(true);
          expect(asset.pdfPageCount).toBeGreaterThan(0);
        }
        record("parsed");
      } catch (error) {
        if (!(error instanceof Error) || error.message.trim().length === 0) {
          throw new Error(
            `[fuzz placed-pdf-web] unclassified throw — seed=${SEED} case=${index} mutation=${kind}: ${String(error)}`,
            { cause: error },
          );
        }
        record("refused:image-asset");
      }
      const elapsed = performance.now() - started;
      if (elapsed > 2_000) {
        throw new Error(
          `[fuzz placed-pdf-web] case took ${elapsed.toFixed(0)} ms — seed=${SEED} case=${index} mutation=${kind}`,
        );
      }
    }

    expect(operators.size).toBe(BYTE_OPERATORS.length);
    expect(outcomes.get("parsed") ?? 0).toBeGreaterThan(0);
    expect(outcomes.get("refused:image-asset") ?? 0).toBeGreaterThan(0);
  });

  it(`lets pdf-lib reject or load ${MAX_CASES} malformed PDFs without an unstructured throw`, async () => {
    const corpus = validPdf();
    const boundaries = pdfBoundaries(corpus);
    const rng = makeRng(SEED);
    let parsed = 0;
    let refused = 0;

    for (let index = 0; index < MAX_CASES; index += 1) {
      const { value, kind } = mutateBytes(corpus, rng, boundaries);
      const started = performance.now();
      try {
        const doc = await PDFDocument.load(value, { updateMetadata: false });
        // pdf-lib parsed the file: it must yield a plausible page count, not undefined/garbage.
        expect(doc.getPageCount()).toBeGreaterThanOrEqual(1);
        parsed += 1;
      } catch (error) {
        if (!(error instanceof Error) || error.message.trim().length === 0) {
          throw new Error(
            `[fuzz placed-pdf-lib] non-Error rejection — seed=${SEED} case=${index} mutation=${kind}: ${String(error)}`,
            { cause: error },
          );
        }
        refused += 1;
      }
      const elapsed = performance.now() - started;
      if (elapsed > 2_000) {
        throw new Error(
          `[fuzz placed-pdf-lib] case took ${elapsed.toFixed(0)} ms — seed=${SEED} case=${index} mutation=${kind}`,
        );
      }
    }

    expect(parsed).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
  });

  it("refuses a PDF whose declared file size is enormous without reading its bytes", async () => {
    let reads = 0;
    const huge = {
      name: "huge.pdf",
      type: "application/pdf",
      size: MAX_PDF_ASSET_BYTES + 1,
      arrayBuffer: async () => {
        reads += 1;
        return new ArrayBuffer(0);
      },
    } as unknown as File;

    const started = performance.now();
    let thrown: unknown;
    try {
      await readImageAsset(huge);
    } catch (error) {
      thrown = error;
    }
    const elapsedMs = performance.now() - started;

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("too large");
    expect(reads).toBe(0);
    expect(elapsedMs).toBeLessThan(500);
  });

  it("handles a PDF declaring an absurd stream /Length in bounded time", async () => {
    const base = validPdf();
    const text = decode.decode(base);
    const absurd = encode(text.replace(/\/Length \d+/, "/Length 4294967295"));
    expect(decode.decode(absurd)).toContain("/Length 4294967295");

    const started = performance.now();
    let thrown: unknown;
    try {
      const file = new File([absurd as BlobPart], "absurd-length.pdf", { type: "application/pdf" });
      await readImageAsset(file);
    } catch (error) {
      thrown = error;
    }
    const elapsedMs = performance.now() - started;

    if (thrown !== undefined) {
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message.trim().length).toBeGreaterThan(0);
    }
    expect(elapsedMs).toBeLessThan(2_000);

    // The full parser must also settle on the absurd /Length without hanging or allocating it.
    const loadStarted = performance.now();
    let loadError: unknown;
    try {
      const doc = await PDFDocument.load(absurd, { updateMetadata: false });
      expect(doc.getPageCount()).toBeGreaterThanOrEqual(1);
    } catch (error) {
      loadError = error;
    }
    const loadElapsed = performance.now() - loadStarted;
    if (loadError !== undefined) {
      expect(loadError).toBeInstanceOf(Error);
      expect((loadError as Error).message.trim().length).toBeGreaterThan(0);
    }
    expect(loadElapsed).toBeLessThan(2_000);
  });
});
