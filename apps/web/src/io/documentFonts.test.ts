/**
 * The document's embedded faces on the editor's single registry (issue #477, M8.1).
 *
 * This is the seam that makes an import *real*: `useFontRegistry` composes the bundled registry
 * with the open document's `font/ttf` assets, and that one instance is what the layout engine
 * measures with, what the font dropdowns list and what the PDF exporter embeds. The cases below are
 * about the guarantees that seam owes:
 *
 *   - a declared face is registered from the document's own bytes (file name = asset id), so the
 *     canvas and the export cannot pick different bytes than the ones the file carried;
 *   - removal, undo and a document switch drop the face again, because every composition is a fork
 *     of the bundled base rather than a mutation of it;
 *   - a missing or unparseable declaration is a warning, never a throw and never a half-registered
 *     registry;
 *   - re-parsing a font per keystroke does not happen: the memo is keyed on the declaration set.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { parseDocument, sha256Hex, type AssetEntry, type Document } from "@opub/core";
import {
  loadFontRegistry,
  type FontBinaryLoader,
  type FontFaceRef,
  type FontRegistry,
} from "@opub/templates";

import {
  documentFontRegistry,
  fontAssetKey,
  resetDocumentFontRegistryCacheForTests,
} from "./documentFonts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fontsDir = path.resolve(here, "..", "..", "..", "..", "packages", "templates", "fonts");

const readFont: FontBinaryLoader = async (file) =>
  new Uint8Array(await readFile(path.join(fontsDir, file)));

/** The same loader, narrowed: tests want the concrete bytes, not the `ArrayBuffer | Uint8Array` union. */
async function readBytes(file: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(path.join(fontsDir, file)));
}

const CAVEAT_REGULAR: FontFaceRef = { family: "Caveat", weight: 400, style: "normal" };
const INTER_REGULAR: FontFaceRef = { family: "Inter", weight: 400, style: "normal" };

let caveatBytes: Uint8Array;
let interBytes: Uint8Array;
/** A bundled registry that carries Inter only, so a newly embedded family is unambiguous. */
let base: FontRegistry;

beforeAll(async () => {
  caveatBytes = await readBytes("Caveat-Regular.ttf");
  interBytes = await readBytes("Inter-Regular.ttf");
  base = await loadFontRegistry([{ ...INTER_REGULAR, file: "Inter-Regular.ttf" }], readFont);
});

beforeEach(() => {
  resetDocumentFontRegistryCacheForTests();
});

function assetOf(
  bytes: Uint8Array,
  filename: string,
  mimeType: "font/ttf" | "font/otf" = "font/ttf",
) {
  const sha256 = sha256Hex(bytes);
  return {
    id: `asset_${sha256.slice(0, 16)}`,
    filename,
    mimeType,
    sha256,
  } satisfies AssetEntry;
}

function documentWith(assets: Record<string, AssetEntry> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-embedded-fonts",
    title: "Embedded fonts",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [{ id: "page-1", objects: [] }],
    assets,
  });
}

describe("fontAssetKey", () => {
  it("is empty for a document with no font assets, so the bundled registry is used as-is", () => {
    expect(fontAssetKey(null)).toBe("");
    expect(fontAssetKey(documentWith())).toBe("");
    const image = { ...assetOf(interBytes, "photo.png"), mimeType: "image/png" as const };
    expect(fontAssetKey(documentWith({ [image.id]: image }))).toBe("");
  });

  it("fingerprints the declaration set in id order, with the digest and byte availability", () => {
    const first = assetOf(caveatBytes, "Caveat-Regular.ttf");
    const second = assetOf(interBytes, "Inter-Regular.ttf");
    const document = documentWith({ [second.id]: second, [first.id]: first });
    const assets = { [first.id]: caveatBytes, [second.id]: interBytes };

    expect(fontAssetKey(document, assets)).toBe(
      [first, second]
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((asset) => `${asset.id}:${asset.sha256}:1`)
        .join("|"),
    );
    // Before the side-car holds the bytes the fingerprint says so — otherwise the "no bytes"
    // composition would be memoised forever.
    expect(fontAssetKey(document, {})).not.toBe(fontAssetKey(document, assets));
  });
});

describe("documentFontRegistry", () => {
  it("returns the bundled registry itself when the document embeds nothing", () => {
    const result = documentFontRegistry(base, documentWith(), {});
    expect(result.registry).toBe(base);
    expect(result.warnings).toEqual([]);
  });

  it("registers a declared face from the document's own bytes, adding a new family", () => {
    const asset = assetOf(caveatBytes, "Caveat-Regular.ttf");
    const document = documentWith({ [asset.id]: asset });

    const { registry, warnings } = documentFontRegistry(base, document, {
      [asset.id]: caveatBytes,
    });

    expect(warnings).toEqual([]);
    expect(registry).not.toBe(base);
    // The bundled registry is untouched: layout's per-call fork stays the only writer.
    expect(base.has(CAVEAT_REGULAR)).toBe(false);

    const face = registry.listFaces().find((candidate) => candidate.family === "Caveat");
    expect(face).toBeDefined();
    expect(face?.file).toBe(asset.id);
    expect(registry.measure(CAVEAT_REGULAR, "Hello", 12).advanceWidthPt).toBeGreaterThan(0);
  });

  it("lets a document's own face win over the bundled face with the same family/weight/style", () => {
    const asset = assetOf(interBytes, "Inter-Regular.ttf");
    const document = documentWith({ [asset.id]: asset });

    const { registry } = documentFontRegistry(base, document, { [asset.id]: interBytes });
    const resolved = registry.resolveFace(INTER_REGULAR);

    expect(resolved.exact).toBe(true);
    // `file` is the asset id, which is what tells the PDF loader to read the side-car, not `/fonts`.
    expect(resolved.info.file).toBe(asset.id);
  });

  it("reports a declared font whose bytes are missing instead of throwing", () => {
    const asset = assetOf(caveatBytes, "Caveat-Regular.ttf");
    const document = documentWith({ [asset.id]: asset });

    const { registry, warnings } = documentFontRegistry(base, document, {});

    expect(warnings.map((warning) => warning.code)).toEqual(["font-invalid"]);
    expect(registry.has(CAVEAT_REGULAR)).toBe(false);
  });

  it("reports unparseable bytes as a warning and keeps the rest of the registry intact", () => {
    const asset: AssetEntry = {
      id: "asset_0123456789abcdef",
      filename: "broken.ttf",
      mimeType: "font/ttf",
      sha256: sha256Hex(new Uint8Array([0, 1, 0, 0, 9])),
    };
    const document = documentWith({ [asset.id]: asset });

    const { registry, warnings } = documentFontRegistry(base, document, {
      [asset.id]: new Uint8Array([0x00, 0x01, 0x00, 0x00, 9]),
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.assetId).toBe(asset.id);
    expect(warnings[0]?.message).toContain(asset.id);
    expect(registry.has(INTER_REGULAR)).toBe(true);
  });

  it("drops the face again when the declaration is gone (removal, undo, another document)", () => {
    const asset = assetOf(caveatBytes, "Caveat-Regular.ttf");
    const embedded = documentFontRegistry(base, documentWith({ [asset.id]: asset }), {
      [asset.id]: caveatBytes,
    });
    expect(embedded.registry.has(CAVEAT_REGULAR)).toBe(true);

    const undone = documentFontRegistry(base, documentWith(), { [asset.id]: caveatBytes });
    expect(undone.registry).toBe(base);
    expect(undone.registry.has(CAVEAT_REGULAR)).toBe(false);
  });

  it("memoises one fork per declaration set, not per document object", () => {
    const asset = assetOf(caveatBytes, "Caveat-Regular.ttf");
    const assets = { [asset.id]: caveatBytes };

    const first = documentFontRegistry(base, documentWith({ [asset.id]: asset }), assets);
    // A keystroke elsewhere replaces the document object; the fonts did not change.
    const second = documentFontRegistry(base, documentWith({ [asset.id]: asset }), assets);

    expect(second.registry).toBe(first.registry);
  });

  it("rebuilds once the side-car receives bytes for an already-declared font", () => {
    const asset = assetOf(caveatBytes, "Caveat-Regular.ttf");
    const document = documentWith({ [asset.id]: asset });

    const before = documentFontRegistry(base, document, {});
    const after = documentFontRegistry(base, document, { [asset.id]: caveatBytes });

    expect(before.warnings).not.toEqual([]);
    expect(after.registry).not.toBe(before.registry);
    expect(after.registry.has(CAVEAT_REGULAR)).toBe(true);
  });
});
