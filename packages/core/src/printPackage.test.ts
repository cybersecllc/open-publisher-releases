/**
 * Print-shop package / "Collect for Output" (#495).
 *
 * The claims under test are the ones a print shop relies on:
 *
 *   1. **The folder is complete and self-describing.** One ZIP holds `document.json`, every
 *      declared asset under `assets/`, a `README.txt` and a `manifest.json` whose rows cover every
 *      other entry with the sha256, byte size and mime type of the bytes actually stored.
 *   2. **Bad input is refused, never skipped.** A declared asset with no bytes and bytes whose
 *      digest does not match the declaration both fail loudly, so a package can never silently ship
 *      an asset the document does not describe.
 *   3. **The bytes are deterministic.** Serialising the same document twice with a fixed clock
 *      gives two identical arrays, which is what makes a re-export comparable and diffable.
 */
import { createHash } from "node:crypto";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import { OpubError } from "./opub.js";
import {
  PRINT_PACKAGE_DOCUMENT_ENTRY,
  PRINT_PACKAGE_FORMAT_VERSION,
  PRINT_PACKAGE_KIND,
  PRINT_PACKAGE_MANIFEST_ENTRY,
  PRINT_PACKAGE_README_ENTRY,
  packPrintPackage,
  type PrintPackageManifest,
} from "./printPackage.js";
import { parseDocument, type DocumentInput } from "./schema.js";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** 1×1 transparent PNG. Bytes only need to be stable — nothing here decodes an image. */
const PNG_BYTES = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  ),
);

/** 1 000 bytes of deterministic pattern, standing in for an embedded font binary. */
const FONT_BYTES = Uint8Array.from(Array.from({ length: 1000 }, (_, i) => (i * 7 + 13) % 251));

const FIXED_NOW = () => new Date(Date.UTC(2026, 11, 26, 12, 0, 0));
const FIXED_ISO = "2026-12-26T12:00:00.000Z";

/** node:crypto reference digest (allowed in tests; src stays browser-safe). */
function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(Buffer.from(bytes)).digest("hex");
}

const PNG_BYTES_SHA = sha256Of(PNG_BYTES);
const FONT_BYTES_SHA = sha256Of(FONT_BYTES);

/** A one-page document that declares both an image asset and a font asset. */
function documentInput(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "doc_print",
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
        paragraphs: [{ id: "p1", runs: [{ text: "Hello print shop" }] }],
      },
    },
    pages: [
      {
        id: "page_1",
        objects: [
          {
            type: "image",
            id: "img_1",
            x: 54,
            y: 72,
            width: 100,
            height: 100,
            assetId: "logo",
          },
        ],
      },
    ],
    assets: {
      logo: {
        id: "logo",
        filename: "logo.png",
        mimeType: "image/png",
        widthPx: 1,
        heightPx: 1,
        sha256: PNG_BYTES_SHA,
      },
      body_font: {
        id: "body_font",
        filename: "Body.ttf",
        mimeType: "font/ttf",
        sha256: FONT_BYTES_SHA,
      },
    },
  };
}

const ASSET_BYTES = { logo: PNG_BYTES, body_font: FONT_BYTES };

function readPackage(bytes: Uint8Array): {
  entries: Record<string, Uint8Array>;
  manifest: PrintPackageManifest;
  readme: string;
} {
  const entries = unzipSync(bytes);
  const manifest = JSON.parse(
    new TextDecoder().decode(entries[PRINT_PACKAGE_MANIFEST_ENTRY]),
  ) as PrintPackageManifest;
  return {
    entries,
    manifest,
    readme: new TextDecoder().decode(entries[PRINT_PACKAGE_README_ENTRY]),
  };
}

async function rejection(promise: () => unknown): Promise<OpubError> {
  try {
    promise();
  } catch (err) {
    expect(err).toBeInstanceOf(OpubError);
    return err as OpubError;
  }
  throw new Error("expected a rejection, but the call returned normally");
}

// ---------------------------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------------------------

describe("packPrintPackage", () => {
  it("bundles the document, every asset, a manifest and a README", () => {
    const zip = packPrintPackage({
      document: parseDocument(documentInput()),
      assets: ASSET_BYTES,
      appVersion: "0.4.0",
      now: FIXED_NOW,
    });
    const { entries, manifest, readme } = readPackage(zip);

    expect(Object.keys(entries).sort()).toEqual([
      "README.txt",
      "assets/body_font.ttf",
      "assets/logo.png",
      "document.json",
      "manifest.json",
    ]);
    expect(entries["document.json"]).toEqual(
      new TextEncoder().encode(JSON.stringify(parseDocument(documentInput()))),
    );
    expect(entries["assets/logo.png"]).toEqual(PNG_BYTES);
    expect(entries["assets/body_font.ttf"]).toEqual(FONT_BYTES);

    // The manifest describes every entry it can describe, with the digest of the stored bytes.
    expect(manifest.kind).toBe(PRINT_PACKAGE_KIND);
    expect(manifest.formatVersion).toBe(PRINT_PACKAGE_FORMAT_VERSION);
    expect(manifest.appVersion).toBe("0.4.0");
    expect(manifest.createdIso).toBe(FIXED_ISO);
    expect(manifest.document).toEqual({
      id: "doc_print",
      title: "Autumn open day",
      pageCount: 1,
    });
    expect(manifest.entries.map((entry) => entry.path)).toEqual([
      PRINT_PACKAGE_DOCUMENT_ENTRY,
      PRINT_PACKAGE_README_ENTRY,
      "assets/body_font.ttf",
      "assets/logo.png",
    ]);
    expect(manifest.entries.some((entry) => entry.path === PRINT_PACKAGE_MANIFEST_ENTRY)).toBe(
      false,
    );

    for (const row of manifest.entries) {
      const stored = entries[row.path]!;
      expect(row.bytes).toBe(stored.length);
      expect(row.sha256).toBe(sha256Of(stored));
    }
    const logoRow = manifest.entries.find((entry) => entry.assetId === "logo")!;
    expect(logoRow).toMatchObject({
      kind: "asset",
      mimeType: "image/png",
      bytes: PNG_BYTES.length,
      sha256: PNG_BYTES_SHA,
    });

    // The README tells a prepress operator what the folder holds, in the document's own numbers.
    expect(readme).toContain("Open Publisher print package");
    expect(readme).toContain("Document:  Autumn open day");
    expect(readme).toContain("Page size: 8.5 x 11 in (612 x 792 pt)");
    expect(readme).toContain("Bleed:     0.125 in (9 pt)");
    expect(readme).toContain("2 files: 1 font, 1 image");
  });

  it("refuses a declared asset that has no bytes", async () => {
    const error = await rejection(() =>
      packPrintPackage({
        document: parseDocument(documentInput()),
        assets: { logo: PNG_BYTES },
        now: FIXED_NOW,
      }),
    );
    expect(error.code).toBe("missing-asset-bytes");
    expect(error.message).toContain('"body_font"');
  });

  it("refuses bytes whose digest does not match the declared sha256", async () => {
    const tampered = new Uint8Array(FONT_BYTES);
    tampered[0] = (tampered[0]! + 1) % 256;
    const error = await rejection(() =>
      packPrintPackage({
        document: parseDocument(documentInput()),
        assets: { logo: PNG_BYTES, body_font: tampered },
        now: FIXED_NOW,
      }),
    );
    expect(error.code).toBe("asset-sha256-mismatch");
    expect(error.message).toContain('"body_font"');
    expect(error.message).toContain(FONT_BYTES_SHA);
  });

  it("refuses bytes for an asset the document does not declare", async () => {
    const error = await rejection(() =>
      packPrintPackage({
        document: parseDocument(documentInput()),
        assets: { ...ASSET_BYTES, stray: new Uint8Array([1, 2, 3]) },
        now: FIXED_NOW,
      }),
    );
    expect(error.code).toBe("undeclared-asset-bytes");
    expect(error.message).toContain('"stray"');
  });

  it("is byte-deterministic for the same document and clock", () => {
    const pack = (): Uint8Array =>
      packPrintPackage({
        document: parseDocument(documentInput()),
        assets: ASSET_BYTES,
        appVersion: "0.4.0",
        now: FIXED_NOW,
      });
    const first = pack();
    const second = pack();
    expect(Array.from(second)).toEqual(Array.from(first));
  });

  it("stores caller extras, lists them in the manifest and orders them by path", () => {
    const pdf = new TextEncoder().encode("%PDF-1.7 pretend print file");
    const source = new TextEncoder().encode("PK pretend .opub");
    const font = new TextEncoder().encode("pretend font binary");
    const licence = new TextEncoder().encode("SIL Open Font License");
    const instructions = new TextEncoder().encode("Print these pages headed north.");
    // Deliberately not in archive order: the package sorts, so the bytes do not depend on it.
    const extras = [
      {
        path: "PRINT-INSTRUCTIONS.txt",
        kind: "instructions" as const,
        mimeType: "text/plain",
        bytes: instructions,
      },
      {
        path: "licences/OFL-Inter.txt",
        kind: "licence" as const,
        mimeType: "text/plain",
        bytes: licence,
      },
      {
        path: "autumn-open-day-print.pdf",
        kind: "pdf" as const,
        mimeType: "application/pdf",
        bytes: pdf,
      },
      { path: "fonts/Inter-Regular.ttf", kind: "font" as const, mimeType: "font/ttf", bytes: font },
      {
        path: "autumn-open-day.opub",
        kind: "source" as const,
        mimeType: "application/zip",
        bytes: source,
      },
    ];

    const { entries, manifest, readme } = readPackage(
      packPrintPackage({
        document: parseDocument(documentInput()),
        assets: ASSET_BYTES,
        appVersion: "0.4.0",
        now: FIXED_NOW,
        extras,
      }),
    );

    expect(manifest.entries.map((entry) => entry.path)).toEqual([
      "document.json",
      "README.txt",
      "assets/body_font.ttf",
      "assets/logo.png",
      "PRINT-INSTRUCTIONS.txt",
      "autumn-open-day-print.pdf",
      "autumn-open-day.opub",
      "fonts/Inter-Regular.ttf",
      "licences/OFL-Inter.txt",
    ]);
    const byPath = new Map(manifest.entries.map((entry) => [entry.path, entry]));
    expect(byPath.get("autumn-open-day-print.pdf")).toMatchObject({
      kind: "pdf",
      mimeType: "application/pdf",
      bytes: pdf.length,
      sha256: sha256Of(pdf),
    });
    expect(byPath.get("fonts/Inter-Regular.ttf")).toMatchObject({
      kind: "font",
      mimeType: "font/ttf",
    });
    expect(byPath.get("licences/OFL-Inter.txt")).toMatchObject({
      kind: "licence",
      mimeType: "text/plain",
    });
    expect(byPath.get("PRINT-INSTRUCTIONS.txt")).toMatchObject({ kind: "instructions" });
    for (const extra of extras) expect(entries[extra.path]).toEqual(extra.bytes);
    expect(readme).toContain("Print and source files");
    expect(readme).toContain("autumn-open-day-print.pdf");
  });

  it("produces the same bytes whatever order the extras arrive in", () => {
    const extras = [
      {
        path: "b.pdf",
        kind: "pdf" as const,
        mimeType: "application/pdf",
        bytes: new Uint8Array([1]),
      },
      {
        path: "a.opub",
        kind: "source" as const,
        mimeType: "application/zip",
        bytes: new Uint8Array([2]),
      },
    ];
    const pack = (list: typeof extras): Uint8Array =>
      packPrintPackage({
        document: parseDocument(documentInput()),
        assets: ASSET_BYTES,
        appVersion: "0.4.0",
        now: FIXED_NOW,
        extras: list,
      });
    expect(Array.from(pack([...extras].reverse()))).toEqual(Array.from(pack(extras)));
  });

  it("refuses an extra that claims a package-owned path", async () => {
    const error = await rejection(() =>
      packPrintPackage({
        document: parseDocument(documentInput()),
        assets: ASSET_BYTES,
        now: FIXED_NOW,
        extras: [
          {
            path: "manifest.json",
            kind: "pdf",
            mimeType: "application/pdf",
            bytes: new Uint8Array([1]),
          },
        ],
      }),
    );
    expect(error.code).toBe("invalid-extra-path");
    expect(error.message).toContain('"manifest.json"');
  });

  it("refuses the same extra path twice", async () => {
    const error = await rejection(() =>
      packPrintPackage({
        document: parseDocument(documentInput()),
        assets: ASSET_BYTES,
        now: FIXED_NOW,
        extras: [
          { path: "a.pdf", kind: "pdf", mimeType: "application/pdf", bytes: new Uint8Array([1]) },
          { path: "a.pdf", kind: "pdf", mimeType: "application/pdf", bytes: new Uint8Array([2]) },
        ],
      }),
    );
    expect(error.code).toBe("invalid-extra-path");
    expect(error.message).toContain('"a.pdf"');
  });
});
