/**
 * Browser font ingestion (issue #477, M8.1 custom local font import).
 *
 * `apps/web/src/io/fontAsset.ts` is the trust boundary between a picked file and the document, and
 * the only place that decides which bytes the layout engine, the canvas and the exporter all see.
 * These cases are deliberately end-to-end at that seam: real bundled `.ttf` bytes, the real
 * `FontRegistry`, and the real asset side-car, so a change in fontkit's tolerance, the SFNT sniff or
 * the family cascade fails here instead of in front of a user.
 *
 * The negative cases carry most of the weight — a font is untrusted input, and the promise is that
 * a refused file leaves `document.assets` and the side-car exactly as they were.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseDocument, sha256Hex, type Document } from "@opub/core";
import {
  BUNDLED_FONTS,
  FontRegistry,
  loadFontRegistry,
  type FontBinaryLoader,
} from "@opub/templates";

import { useAssetStore } from "./assetStore";
import {
  MAX_FONT_BYTES,
  createDocumentFontLoader,
  documentFontAssets,
  embeddedFonts,
  fontAssetId,
  fontFamilyInUse,
  isFontCollection,
  readFontAsset,
  registerFontAsset,
  sniffFontType,
} from "./fontAsset";

const here = path.dirname(fileURLToPath(import.meta.url));
/** `apps/web/src/io` → repo root → the bundled catalogue the app ships with. */
const fontsDir = path.resolve(here, "..", "..", "..", "..", "packages", "templates", "fonts");

const readFont: FontBinaryLoader = async (file) =>
  new Uint8Array(await readFile(path.join(fontsDir, file)));

// Read once: fontkit parses these bytes in most of the cases below, and re-reading a 700 KiB file
// per test is noise, not coverage.
let cachedInter: Uint8Array | undefined;
async function interBytes(): Promise<Uint8Array> {
  cachedInter ??= new Uint8Array(await readFile(path.join(fontsDir, "Inter-Regular.ttf")));
  return cachedInter;
}

/** A real `File`, as the picker hands one over. */
function fileOf(bytes: Uint8Array, name: string): File {
  return new File([bytes as unknown as BlobPart], name);
}

/**
 * A `Blob` whose `size` lies. Browsers can under-report it (and a hand-rolled `File` can disagree
 * with its own bytes), which is why `readFontAsset` checks the real length after reading too.
 */
function fileReporting(bytes: Uint8Array, name: string, reportedSize: number): File {
  return {
    name,
    size: reportedSize,
    arrayBuffer: async () => bytes.slice().buffer,
  } as unknown as File;
}

/** The four bytes a single-face font starts with, big-endian. */
function magic(bytes: number[]): Uint8Array {
  return new Uint8Array(bytes);
}

const OTTO = [0x4f, 0x54, 0x54, 0x4f];
const TTCF = [0x74, 0x74, 0x63, 0x66];
const TRUE = [0x74, 0x72, 0x75, 0x65];
const TYP1 = [0x74, 0x79, 0x70, 0x31];
const VERSION_1 = [0x00, 0x01, 0x00, 0x00];
const PNG = [0x89, 0x50, 0x4e, 0x47];

function documentWith(source: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-fonts",
    title: "Fonts",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [{ id: "page-1", objects: [] }],
    ...source,
  });
}

function story(paragraphs: unknown[]): Record<string, unknown> {
  return { "story-1": { id: "story-1", paragraphs } };
}

function paragraph(id: string, runs: unknown[], extra: Record<string, unknown> = {}) {
  return { id, runs, ...extra };
}

beforeEach(() => {
  useAssetStore.getState().clear();
});

// ---------------------------------------------------------------------------------------------
// SFNT sniffing — the trust boundary
// ---------------------------------------------------------------------------------------------

describe("sniffFontType", () => {
  it("recognises every single-face version tag a TrueType-flavoured font may use", () => {
    expect(sniffFontType(magic(VERSION_1))).toBe("font/ttf");
    expect(sniffFontType(magic(TRUE))).toBe("font/ttf");
    expect(sniffFontType(magic(TYP1))).toBe("font/ttf");
  });

  it("recognises OpenType/CFF", () => {
    expect(sniffFontType(magic(OTTO))).toBe("font/otf");
  });

  it("refuses collections, foreign formats and short input", () => {
    expect(sniffFontType(magic(TTCF))).toBeNull();
    expect(sniffFontType(magic(PNG))).toBeNull();
    expect(sniffFontType(magic([0x25, 0x50, 0x44, 0x46]))).toBeNull(); // %PDF
    expect(sniffFontType(new Uint8Array(0))).toBeNull();
    expect(sniffFontType(magic([0x00, 0x01, 0x00]))).toBeNull();
  });

  it("ignores what the bytes happen to be followed by", () => {
    // The tag is the first four bytes only; trailing garbage is fontkit's problem, not the sniff's.
    const bytes = new Uint8Array([...VERSION_1, 9, 9, 9, 9]);
    expect(sniffFontType(bytes)).toBe("font/ttf");
  });
});

describe("isFontCollection", () => {
  it("distinguishes `.ttc`/`.otc` from single faces", () => {
    expect(isFontCollection(magic(TTCF))).toBe(true);
    expect(isFontCollection(magic(VERSION_1))).toBe(false);
    expect(isFontCollection(magic(OTTO))).toBe(false);
    expect(isFontCollection(magic([0x74]))).toBe(false);
  });
});

describe("fontAssetId", () => {
  it("uses the first 16 hex digits, so the same bytes always get the same id", () => {
    const sha256 = sha256Hex(magic([0x00, 0x01, 0x00, 0x00]));
    expect(fontAssetId(sha256)).toBe(`asset_${sha256.slice(0, 16)}`);
    expect(fontAssetId(sha256)).toBe(fontAssetId(sha256));
    expect(fontAssetId(sha256)).toMatch(/^asset_[0-9a-f]{16}$/);
  });
});

// ---------------------------------------------------------------------------------------------
// readFontAsset
// ---------------------------------------------------------------------------------------------

describe("readFontAsset", () => {
  it("returns the declaration, the bytes and the face the binary really provides", async () => {
    const bytes = await interBytes();
    const imported = await readFontAsset(fileOf(bytes, "Inter-Regular.ttf"));

    expect(imported.face).toEqual({ family: "Inter", weight: 400, style: "normal" });
    expect(imported.asset).toEqual({
      id: fontAssetId(sha256Hex(bytes)),
      filename: "Inter-Regular.ttf",
      mimeType: "font/ttf",
      sha256: sha256Hex(bytes),
    });
    // The bytes travel with the declaration so the caller can register and store the same array.
    expect(imported.bytes).toEqual(bytes);
  });

  it("is stable: the same file twice produces the same id and digest", async () => {
    const bytes = await interBytes();
    const first = await readFontAsset(fileOf(bytes, "Inter-Regular.ttf"));
    const second = await readFontAsset(fileOf(bytes, "a-copy-of-it.ttf"));
    expect(second.asset.id).toBe(first.asset.id);
    expect(second.asset.sha256).toBe(first.asset.sha256);
    // The file name is user-facing metadata, not part of the identity.
    expect(second.asset.filename).toBe("a-copy-of-it.ttf");
  });

  it("accepts an upper-case extension", async () => {
    const imported = await readFontAsset(fileOf(await interBytes(), "INTER.TTF"));
    expect(imported.asset.mimeType).toBe("font/ttf");
  });

  it("refuses anything that is not a .ttf or .otf by name, before reading it", async () => {
    // `arrayBuffer` is never reached: the extension check comes first.
    const file = {
      name: "logo.png",
      size: 16,
      arrayBuffer: async () => {
        throw new Error("must not be read");
      },
    } as unknown as File;

    await expect(readFontAsset(file)).rejects.toThrow(/not a font file/);
    await expect(readFontAsset(file)).rejects.toThrow(
      /only TrueType \(\.ttf\) and OpenType \(\.otf\)/,
    );
  });

  it("refuses a file with no extension and falls back to a neutral name", async () => {
    await expect(
      readFontAsset({
        name: "",
        size: 16,
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as File),
    ).rejects.toThrow(/^the font is not a font file/);
  });

  it("refuses a file the Blob reports as too large without reading it", async () => {
    const file = {
      name: "Huge.ttf",
      size: MAX_FONT_BYTES + 1,
      arrayBuffer: async () => {
        throw new Error("must not be read");
      },
    } as unknown as File;

    await expect(readFontAsset(file)).rejects.toThrow(/Huge\.ttf is too large/);
    await expect(readFontAsset(file)).rejects.toThrow(/the limit for an embedded font is 8 MiB/);
  });

  it("refuses bytes that exceed the cap even when the Blob under-reported its size", async () => {
    const oversized = new Uint8Array(MAX_FONT_BYTES + 1);
    oversized.set(VERSION_1, 0);
    const file = fileReporting(oversized, "Sneaky.ttf", 1024);

    // 8 MiB + 1 byte rounds to 8.0 MiB in the message; the cap is the unrounded 8 MiB.
    await expect(readFontAsset(file)).rejects.toThrow(/Sneaky\.ttf is too large \(8\.0 MiB\)/);
    await expect(readFontAsset(file)).rejects.toThrow(/the limit for an embedded font is 8 MiB/);
  });

  it("refuses a font collection with a message that names the fix", async () => {
    const file = fileOf(magic([...TTCF, 0, 0, 0, 0]), "Family.ttc.ttf");
    await expect(readFontAsset(file)).rejects.toThrow(/is a font collection \(\.ttc\/\.otc\)/);
    await expect(readFontAsset(file)).rejects.toThrow(/Import one \.ttf or \.otf file per face/);
  });

  it("refuses bytes whose magic number is not a font, whatever the name says", async () => {
    const renamed = fileOf(magic([...PNG, 0x0d, 0x0a, 0x1a, 0x0a]), "Disguised.ttf");
    await expect(readFontAsset(renamed)).rejects.toThrow(
      /does not start like a TrueType or OpenType font/,
    );
  });

  it("refuses a damaged face that passes the magic check", async () => {
    // Right version tag, then nothing fontkit can parse a single face out of.
    const truncated = (await interBytes()).slice(0, 40);
    const file = fileOf(truncated, "Broken.ttf");
    await expect(readFontAsset(file)).rejects.toThrow(/could not be read as a font/);
  });
});

// ---------------------------------------------------------------------------------------------
// registerFontAsset — the one measurement path
// ---------------------------------------------------------------------------------------------

describe("registerFontAsset", () => {
  it("registers the bytes under the face's own family/weight/style and reports no warning", async () => {
    const bytes = await interBytes();
    const imported = await readFontAsset(fileOf(bytes, "Inter-Regular.ttf"));
    const registry = new FontRegistry();

    expect(registerFontAsset(registry, imported.asset, imported.bytes)).toBeNull();

    const resolution = registry.resolveFace({ family: "Inter", weight: 400, style: "normal" });
    expect(resolution.exact).toBe(true);
    expect(resolution.info.file).toBe(imported.asset.id);
  });

  it("lets the imported face replace the bundled face of the same family", async () => {
    const bytes = await interBytes();
    const imported = await readFontAsset(fileOf(bytes, "Inter-Regular.ttf"));
    const registry = await loadFontRegistry(BUNDLED_FONTS, readFont);

    expect(registerFontAsset(registry, imported.asset, imported.bytes)).toBeNull();
    const face = registry
      .listFaces()
      .find(
        (entry) => entry.family === "Inter" && entry.weight === 400 && entry.style === "normal",
      );
    expect(face?.file).toBe(imported.asset.id);
    // Replacement, not addition: the catalogue does not grow.
    expect(registry.size).toBe(BUNDLED_FONTS.length);
  });

  it("returns the warning message for bytes that cannot be registered instead of throwing", async () => {
    const registry = new FontRegistry();
    const message = registerFontAsset(
      registry,
      { id: "asset_bad", filename: "Bad.ttf", mimeType: "font/ttf", sha256: "a".repeat(64) },
      magic([...VERSION_1, 1, 2, 3, 4]),
    );

    expect(message).toEqual(expect.any(String));
    expect(message).toMatch(/asset_bad/);
    expect(registry.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// fontFamilyInUse — "remove only when unused"
// ---------------------------------------------------------------------------------------------

describe("fontFamilyInUse", () => {
  it("sees a family named directly on a run", () => {
    const document = documentWith({
      stories: story([paragraph("p1", [{ text: "Hi", fontFamily: "Inter" }])]),
    });
    expect(fontFamilyInUse(document, "Inter")).toBe(true);
    expect(fontFamilyInUse(document, "Playfair Display")).toBe(false);
  });

  it("compares family names case- and punctuation-insensitively, like the registry", () => {
    const document = documentWith({
      stories: story([paragraph("p1", [{ text: "Hi", fontFamily: "Inter Tight" }])]),
    });
    expect(fontFamilyInUse(document, "inter-tight")).toBe(true);
    expect(fontFamilyInUse(document, "INTER TIGHT")).toBe(true);
    expect(fontFamilyInUse(document, "Inter")).toBe(false);
  });

  it("follows a paragraph style's own fontFamily", () => {
    const document = documentWith({
      styles: {
        paragraph: { "style-body": { id: "style-body", name: "Body", fontFamily: "Lora" } },
      },
      stories: story([paragraph("p1", [{ text: "Hi" }], { styleId: "style-body" })]),
    });
    expect(fontFamilyInUse(document, "Lora")).toBe(true);
  });

  it("ignores a paragraph style nothing references — an unreferenced style is not a dead end", () => {
    const document = documentWith({
      styles: {
        paragraph: { "style-unused": { id: "style-unused", name: "Unused", fontFamily: "Oswald" } },
      },
      stories: story([paragraph("p1", [{ text: "Hi" }])]),
    });
    expect(fontFamilyInUse(document, "Oswald")).toBe(false);
  });

  it("follows a character style named by a run", () => {
    const document = documentWith({
      styles: {
        character: {
          "char-serif": { id: "char-serif", name: "Serif", fontFamily: "Merriweather" },
        },
      },
      stories: story([paragraph("p1", [{ text: "Hi", styleId: "char-serif" }])]),
    });
    expect(fontFamilyInUse(document, "Merriweather")).toBe(true);
  });

  it("follows a character style named by a referenced paragraph style", () => {
    const document = documentWith({
      styles: {
        paragraph: {
          "style-quote": {
            id: "style-quote",
            name: "Quote",
            characterStyleId: "char-script",
          },
        },
        character: { "char-script": { id: "char-script", name: "Script", fontFamily: "Caveat" } },
      },
      stories: story([paragraph("p1", [{ text: "Hi" }], { styleId: "style-quote" })]),
    });
    expect(fontFamilyInUse(document, "Caveat")).toBe(true);
  });

  it("drops a character style once its only paragraph style stops being referenced", () => {
    const document = documentWith({
      styles: {
        paragraph: {
          "style-quote": { id: "style-quote", name: "Quote", characterStyleId: "char-script" },
        },
        character: { "char-script": { id: "char-script", name: "Script", fontFamily: "Caveat" } },
      },
      stories: story([paragraph("p1", [{ text: "Hi" }])]),
    });
    expect(fontFamilyInUse(document, "Caveat")).toBe(false);
  });

  it("does not throw on dangling style ids in a hand-edited document", () => {
    const document = documentWith({
      stories: story([
        paragraph("p1", [{ text: "Hi", styleId: "missing-char" }], { styleId: "missing-para" }),
      ]),
    });
    expect(fontFamilyInUse(document, "Inter")).toBe(false);
  });

  it("is false for a document with no stories", () => {
    expect(fontFamilyInUse(documentWith(), "Inter")).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Panel listings
// ---------------------------------------------------------------------------------------------

describe("embeddedFonts", () => {
  it("lists only font assets, with the face each binary provides", async () => {
    const bytes = await interBytes();
    const document = documentWith({
      assets: {
        asset_font: {
          id: "asset_font",
          filename: "Inter-Regular.ttf",
          mimeType: "font/ttf",
          sha256: sha256Hex(bytes),
        },
        asset_image: {
          id: "asset_image",
          filename: "logo.png",
          mimeType: "image/png",
          sha256: "c".repeat(64),
          widthPx: 10,
          heightPx: 10,
        },
      },
    });

    const listed = embeddedFonts(document, { asset_font: bytes });
    expect(listed).toEqual([
      {
        assetId: "asset_font",
        filename: "Inter-Regular.ttf",
        mimeType: "font/ttf",
        face: { family: "Inter", weight: 400, style: "normal" },
      },
    ]);
  });

  it("still lists a declared font whose bytes are missing or unreadable, with face null", () => {
    const document = documentWith({
      assets: {
        asset_gone: {
          id: "asset_gone",
          filename: "Gone.ttf",
          mimeType: "font/ttf",
          sha256: "a".repeat(64),
        },
        asset_broken: {
          id: "asset_broken",
          filename: "Broken.otf",
          mimeType: "font/otf",
          sha256: "b".repeat(64),
        },
      },
    });

    const listed = embeddedFonts(document, { asset_broken: magic([...OTTO, 0, 0, 0, 0]) });
    expect(listed).toEqual([
      { assetId: "asset_gone", filename: "Gone.ttf", mimeType: "font/ttf", face: null },
      { assetId: "asset_broken", filename: "Broken.otf", mimeType: "font/otf", face: null },
    ]);
  });

  it("returns nothing for a document without font assets", () => {
    expect(embeddedFonts(documentWith(), {})).toEqual([]);
  });
});

describe("documentFontAssets", () => {
  it("hands the registry only font bytes it actually has", async () => {
    const bytes = await interBytes();
    const document = documentWith({
      assets: {
        asset_font: {
          id: "asset_font",
          filename: "Inter-Regular.ttf",
          mimeType: "font/ttf",
          sha256: sha256Hex(bytes),
        },
        asset_missing: {
          id: "asset_missing",
          filename: "Missing.ttf",
          mimeType: "font/ttf",
          sha256: "a".repeat(64),
        },
        asset_image: {
          id: "asset_image",
          filename: "logo.png",
          mimeType: "image/png",
          sha256: "c".repeat(64),
        },
      },
    });

    expect(documentFontAssets(document, { asset_font: bytes, asset_image: magic(PNG) })).toEqual([
      { assetId: "asset_font", mimeType: "font/ttf", data: bytes },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// Exporter loader
// ---------------------------------------------------------------------------------------------

describe("createDocumentFontLoader", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("serves an embedded face from the document's own bytes, over the network", async () => {
    const bytes = await interBytes();
    useAssetStore.getState().setAsset("asset_embedded", bytes);
    // A bundled lookup would hit the network and fail: the embedded branch must come first.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("must not fetch"))),
    );

    const loader = createDocumentFontLoader();
    await expect(Promise.resolve(loader("asset_embedded"))).resolves.toEqual(bytes);
  });

  it("falls back to the app's /fonts directory for a bundled face", async () => {
    const bytes = await interBytes();
    const fetchMock = vi.fn(async (_url: string) => new Response(bytes as unknown as BodyInit));
    vi.stubGlobal("fetch", fetchMock);

    const loader = createDocumentFontLoader();
    const loaded = await Promise.resolve(loader("Inter-Regular.ttf"));

    expect(new Uint8Array(loaded as Uint8Array)).toEqual(bytes);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/fonts/Inter-Regular.ttf");
  });
});
