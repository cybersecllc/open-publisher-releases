import { createHash } from "node:crypto";
import { zipSync, type ZipOptions } from "fflate";
import type * as Fflate from "fflate";
import { describe, expect, it, vi } from "vitest";

// Counts the fflate calls the reader makes, so "inflate exactly once" is a measured fact, not a
// claim (#234). The wrapper delegates every call to the real implementation.
const fflateCalls = vi.hoisted(() => ({ inflate: 0, unzip: 0 }));

vi.mock("fflate", async (importOriginal) => {
  const actual = await importOriginal<typeof Fflate>();
  return {
    ...actual,
    inflateSync: (...args: Parameters<typeof actual.inflateSync>) => {
      fflateCalls.inflate++;
      return actual.inflateSync(...args);
    },
    unzipSync: (...args: Parameters<typeof actual.unzipSync>) => {
      fflateCalls.unzip++;
      return actual.unzipSync(...args);
    },
  };
});
import type { Document, ImageFrameObject, TextFrameObject } from "./schema.js";
import {
  MAX_ASSET_UNCOMPRESSED_BYTES,
  MAX_DOCUMENT_UNCOMPRESSED_BYTES,
  MAX_ENTRIES,
  MAX_MANIFEST_UNCOMPRESSED_BYTES,
  MAX_TOTAL_UNCOMPRESSED_BYTES,
  PREVIEW_ASSET_ID,
  OpubError,
  deserializeOpub,
  serializeOpub,
  sha256Hex,
  withPreviewAsset,
} from "./opub.js";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** 1×1 transparent PNG (the bytes themselves are only required to be stable, not valid). */
const PNG_BYTES = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  ),
);

/** 1 000 bytes of deterministic pattern — long enough to exercise multi-block SHA-256. */
const FONT_BYTES = Uint8Array.from(Array.from({ length: 1000 }, (_, i) => (i * 7 + 13) % 251));

const PREVIEW_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const FIXED_NOW = () => new Date(Date.UTC(2026, 11, 21, 10, 30, 0));
const FIXED_ISO = "2026-12-21T10:30:00.000Z";

/** node:crypto reference digest (allowed in tests; src stays browser-safe). */
function sha256HexOf(bytes: Uint8Array): string {
  return createHash("sha256").update(Buffer.from(bytes)).digest("hex");
}

const PNG_SHA = sha256HexOf(PNG_BYTES);
const FONT_SHA = sha256HexOf(FONT_BYTES);

/** Builds a raw ZIP the way the module does (store, fixed mtime) for hand-crafted archives. */
function buildZip(files: Record<string, Uint8Array>, level: ZipOptions["level"] = 0): Uint8Array {
  // Local midnight, not UTC: see the note in serializeOpub — fflate uses local-time getters.
  return zipSync(files, { level, mtime: new Date(1980, 0, 1, 0, 0, 0) });
}

/**
 * Locates each central-directory file header by hand so tests can rewrite the sizes a hostile
 * archive would declare. Deliberately independent of the reader under test.
 */
function centralDirectoryLocations(
  zip: Uint8Array,
): { name: string; headerOffset: number; localHeaderOffset: number }[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = zip.length - 22;
  while (view.getUint32(eocd, true) !== 0x06054b50) eocd--;
  const count = view.getUint16(eocd + 10, true);
  let cursor = view.getUint32(eocd + 16, true);
  const locations: { name: string; headerOffset: number; localHeaderOffset: number }[] = [];
  for (let index = 0; index < count; index++) {
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    locations.push({
      name: new TextDecoder().decode(zip.subarray(cursor + 46, cursor + 46 + nameLength)),
      headerOffset: cursor,
      localHeaderOffset: view.getUint32(cursor + 42, true),
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return locations;
}

/** Rewrites an entry's declared uncompressed size (central directory + local header), in place. */
function declareUncompressedBytes(zip: Uint8Array, entryName: string, declared: number): void {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const location = centralDirectoryLocations(zip).find((entry) => entry.name === entryName);
  expect(location, `entry ${entryName} must exist in the archive`).toBeDefined();
  view.setUint32(location!.headerOffset + 24, declared, true);
  view.setUint32(location!.localHeaderOffset + 22, declared, true);
}

const jsonBytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

// ---------------------------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------------------------

const BASE_OBJECT = {
  rotationDeg: 0,
  opacity: 1,
  locked: false,
  visible: true,
  wrap: { mode: "none", marginPt: 6 },
  shadow: null,
} as const;

function makeTextFrame(id: string, storyId: string): TextFrameObject {
  return {
    id,
    type: "text",
    x: 72,
    y: 72,
    width: 100,
    height: 100,
    storyId,
    prevFrameId: null,
    nextFrameId: null,
    paddingPt: { top: 0, right: 0, bottom: 0, left: 0 },
    columns: 1,
    columnGutterPt: 12,
    verticalAlign: "top",
    strokeWidthPt: 0,
    ...BASE_OBJECT,
  };
}

function makeImageFrame(id: string, assetId: string): ImageFrameObject {
  return {
    id,
    type: "image",
    x: 200,
    y: 200,
    width: 100,
    height: 80,
    assetId,
    fit: "contain",
    cropOffsetX: 0,
    cropOffsetY: 0,
    scale: 1,
    cornerRadiusPt: 0,
    strokeWidthPt: 0,
    // Defaulted by the #211 schema; a typed fixture must carry it.
    maskShape: "none",
    ...BASE_OBJECT,
  };
}

/** A schema- and invariant-valid document with a PNG asset and a font asset. */
function makeDocument(): Document {
  return {
    schemaVersion: 1,
    id: "doc-opub",
    title: "Opub test",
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
    stories: {
      "story-1": { id: "story-1", paragraphs: [{ id: "p1", runs: [{ text: "Hello, .opub" }] }] },
    },
    masterPages: {},
    pages: [
      {
        id: "page-1",
        masterPageId: null,
        objects: [makeTextFrame("f1", "story-1"), makeImageFrame("img-1", "png-1")],
        guides: [],
        panelLabels: [],
      },
    ],
    assets: {
      "png-1": {
        id: "png-1",
        filename: "photo.png",
        mimeType: "image/png",
        widthPx: 1,
        heightPx: 1,
        sha256: PNG_SHA,
      },
      "font-1": {
        id: "font-1",
        filename: "Inter.ttf",
        mimeType: "font/ttf",
        sha256: FONT_SHA,
      },
    },
  };
}

const manifestJson = (overrides: Record<string, unknown> = {}) => ({
  formatVersion: 1,
  appVersion: "9.9.9-test",
  createdIso: FIXED_ISO,
  modifiedIso: FIXED_ISO,
  ...overrides,
});

/** The full raw file set of a valid archive; individual tests delete or mangle entries. */
function validFiles(document: Document = makeDocument()): Record<string, Uint8Array> {
  return {
    "manifest.json": jsonBytes(manifestJson()),
    "document.json": jsonBytes(document),
    "assets/png-1.png": PNG_BYTES,
    "assets/font-1.ttf": FONT_BYTES,
  };
}

const assetsMap = () => ({ "png-1": PNG_BYTES, "font-1": FONT_BYTES });

/** The same document, plus `PREVIEW_BYTES` declared as its page-1 thumbnail (issue #472). */
const documentWithPreview = () => withPreviewAsset(makeDocument(), Uint8Array.from(PREVIEW_BYTES));

/** `assetsMap` plus the bytes the declared thumbnail names — the writer needs both. */
const assetsMapWithPreview = () => ({
  ...assetsMap(),
  [PREVIEW_ASSET_ID]: Uint8Array.from(PREVIEW_BYTES),
});

// ---------------------------------------------------------------------------------------------
// serializeOpub
// ---------------------------------------------------------------------------------------------

describe("serializeOpub", () => {
  it("round-trips a document with a PNG and a font asset: document deep-equal, bytes identical", () => {
    const document = documentWithPreview();
    const archive = serializeOpub({
      document,
      assets: assetsMapWithPreview(),
      appVersion: "1.2.3",
      now: FIXED_NOW,
    });

    const result = deserializeOpub(archive);

    expect(result.document).toEqual(document);
    expect(Buffer.from(result.assets["png-1"]!)).toEqual(Buffer.from(PNG_BYTES));
    expect(Buffer.from(result.assets["font-1"]!)).toEqual(Buffer.from(FONT_BYTES));
    // The thumbnail is one of the declared assets, so it comes back in the same map under its id.
    expect(Object.keys(result.assets).sort()).toEqual(["font-1", "png-1", PREVIEW_ASSET_ID]);
    expect(result.document.assets[PREVIEW_ASSET_ID]?.role).toBe("preview");
    expect(Buffer.from(result.preview!)).toEqual(Buffer.from(PREVIEW_BYTES));
    expect(result.manifest).toEqual({
      formatVersion: 1,
      appVersion: "1.2.3",
      createdIso: FIXED_ISO,
      modifiedIso: FIXED_ISO,
    });
  });

  it("returns no preview and the default appVersion when neither is provided", () => {
    const archive = serializeOpub({
      document: makeDocument(),
      assets: assetsMap(),
      now: FIXED_NOW,
    });
    const result = deserializeOpub(archive);
    expect(result.preview).toBeUndefined();
    expect(result.manifest.appVersion).toBe("0.0.0");
  });

  it("produces byte-identical archives for the same input and injected clock", () => {
    const input = {
      document: documentWithPreview(),
      assets: assetsMapWithPreview(),
      appVersion: "1.2.3",
      now: FIXED_NOW,
    };
    expect(serializeOpub(input)).toEqual(serializeOpub(input));
  });

  it("rejects a document that declares an asset with no bytes provided", () => {
    expect(() =>
      serializeOpub({ document: makeDocument(), assets: { "png-1": PNG_BYTES }, now: FIXED_NOW }),
    ).toThrow(
      new RegExp('asset "font-1" is declared in document\\.assets but no bytes were provided'),
    );
  });

  it("rejects bytes for an asset the document does not declare", () => {
    expect(() =>
      serializeOpub({
        document: makeDocument(),
        assets: { ...assetsMap(), ghost: new Uint8Array(1) },
        now: FIXED_NOW,
      }),
    ).toThrow(new RegExp('bytes were provided for asset "ghost"'));
  });
});

// ---------------------------------------------------------------------------------------------
// deserializeOpub — error cases
// ---------------------------------------------------------------------------------------------

describe("deserializeOpub", () => {
  it("rejects a payload that is not a readable ZIP", () => {
    const garbage = new Uint8Array(64).fill(0xab);
    expect(() => deserializeOpub(garbage)).toThrow(
      /Not a readable \.opub archive: the ZIP container could not be opened/,
    );
    expect(() => deserializeOpub(garbage)).toThrowError(OpubError);
  });

  it("rejects an archive without manifest.json", () => {
    const files = validFiles();
    delete files["manifest.json"];
    expect(() => deserializeOpub(buildZip(files))).toThrow(
      'Missing required .opub entry "manifest.json"',
    );
  });

  it("rejects an archive without document.json", () => {
    const files = validFiles();
    delete files["document.json"];
    expect(() => deserializeOpub(buildZip(files))).toThrow(
      'Missing required .opub entry "document.json"',
    );
  });

  it("rejects a manifest whose formatVersion is not 1", () => {
    const files = validFiles();
    files["manifest.json"] = jsonBytes(manifestJson({ formatVersion: 2 }));
    expect(() => deserializeOpub(buildZip(files))).toThrow(
      /manifest\.json has formatVersion 2 — expected 1 \(this build reads \.opub format version 1 only\)/,
    );
  });

  it("rejects a manifest with malformed fields", () => {
    const files = validFiles();
    files["manifest.json"] = jsonBytes(manifestJson({ appVersion: 42 }));
    expect(() => deserializeOpub(buildZip(files))).toThrow(
      /manifest\.json is malformed — appVersion:/,
    );
  });

  it("rejects a manifest that is not a JSON object", () => {
    const files = validFiles();
    files["manifest.json"] = jsonBytes(["not", "an", "object"]);
    expect(() => deserializeOpub(buildZip(files))).toThrow(/manifest\.json must be a JSON object/);
  });

  it("rejects a document.json that is not valid JSON", () => {
    const files = validFiles();
    files["document.json"] = new TextEncoder().encode("{ not json");
    expect(() => deserializeOpub(buildZip(files))).toThrow(/document\.json is not valid JSON:/);
  });

  it("rejects a schema-invalid document.json, naming the offending path", () => {
    const document = makeDocument();
    delete (document as { title?: string }).title;
    const files = validFiles(document);
    expect(() => deserializeOpub(buildZip(files))).toThrow(
      /document\.json: Invalid \.opub document — title:/,
    );
  });

  it("rejects a document that violates invariants, listing the violation", () => {
    const document = makeDocument();
    document.pages[0]!.objects = [makeTextFrame("f1", "ghost-story")];
    const files = validFiles(document);
    expect(() => deserializeOpub(buildZip(files))).toThrow(
      /document\.json: Document violates invariants \(1 found\):\n- missing-story at pages\.0\.objects\.0: Text frame "f1" references missing story "ghost-story"/,
    );
  });

  it("rejects a declared asset that is absent from assets/", () => {
    const files = validFiles();
    delete files["assets/font-1.ttf"];
    expect(() => deserializeOpub(buildZip(files))).toThrow(
      /Asset "font-1" is declared in document\.assets but the archive is missing its file "assets\/font-1\.ttf"/,
    );
  });

  it("rejects an asset stored under an unknown extension for its mime type", () => {
    const files = validFiles();
    const misplaced = files["assets/png-1.png"]!;
    delete files["assets/png-1.png"];
    files["assets/png-1.foo"] = misplaced;
    expect(() => deserializeOpub(buildZip(files))).toThrow(
      /Asset "png-1" \(mime type "image\/png"\) must be stored as "assets\/png-1\.png", but the archive holds "assets\/png-1\.foo" — unknown asset extension "\.foo" for mime type "image\/png"/,
    );
  });

  it("rejects an asset whose bytes do not match its declared sha256", () => {
    const tampered = Uint8Array.from(PNG_BYTES);
    tampered[40]! ^= 0xff;
    const tamperedSha = sha256HexOf(tampered);
    expect(tamperedSha).not.toBe(PNG_SHA); // sanity: the fixture really changed
    const files = validFiles();
    files["assets/png-1.png"] = tampered;
    expect(() => deserializeOpub(buildZip(files))).toThrow(
      new RegExp(
        `Asset "png-1" sha256 mismatch: document\\.assets declares "${PNG_SHA}" but the stored bytes in "assets/png-1\\.png" hash to "${tamperedSha}"`,
      ),
    );
  });

  it("ignores extra unknown entries instead of failing", () => {
    const files = validFiles();
    files["notes.txt"] = new TextEncoder().encode("human-readable extra data");
    files["assets/orphan.png"] = new Uint8Array([1, 2, 3]);
    files["assets/fonts/extra.bin"] = new Uint8Array([9]);

    const result = deserializeOpub(buildZip(files));

    expect(result.document).toEqual(makeDocument());
    expect(Object.keys(result.assets).sort()).toEqual(["font-1", "png-1"]);
  });
});

// ---------------------------------------------------------------------------------------------
// deserializeOpub — a declared preview asset (#472)
//
// preview.png is no longer an unchecked extra entry: the document declares it with role "preview"
// and a digest, so the reader applies the same two rules every other asset gets. Each fixture is
// built by hand because these are the archives another program could produce.
// ---------------------------------------------------------------------------------------------

/** The valid archive's file set plus `PREVIEW_BYTES` declared as the page-1 thumbnail. */
function filesWithPreview(): Record<string, Uint8Array> {
  return {
    "manifest.json": jsonBytes(manifestJson()),
    "document.json": jsonBytes(documentWithPreview()),
    "preview.png": Uint8Array.from(PREVIEW_BYTES),
    "assets/png-1.png": PNG_BYTES,
    "assets/font-1.ttf": FONT_BYTES,
  };
}

describe("deserializeOpub — a declared preview asset", () => {
  it("reads the thumbnail from the declared asset and verifies its digest", () => {
    const result = deserializeOpub(buildZip(filesWithPreview()));
    expect(result.document.assets[PREVIEW_ASSET_ID]?.sha256).toBe(sha256HexOf(PREVIEW_BYTES));
    expect(Buffer.from(result.preview!)).toEqual(Buffer.from(PREVIEW_BYTES));
  });

  it("rejects a tampered preview.png with asset-sha256-mismatch", () => {
    const tampered = Uint8Array.from(PREVIEW_BYTES);
    tampered[tampered.length - 1]! ^= 0xff;
    const files = filesWithPreview();
    files["preview.png"] = tampered;

    let caught: unknown;
    try {
      deserializeOpub(buildZip(files));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OpubError);
    expect((caught as OpubError).code).toBe("asset-sha256-mismatch");
    expect((caught as OpubError).message).toContain('"preview.png"');
  });

  it("rejects a declared preview whose entry is missing with missing-asset-entry", () => {
    const files = filesWithPreview();
    delete files["preview.png"];

    let caught: unknown;
    try {
      deserializeOpub(buildZip(files));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OpubError);
    expect((caught as OpubError).code).toBe("missing-asset-entry");
  });

  it("still returns a legacy undeclared preview.png, with no digest to check it against", () => {
    // An archive written before thumbnails were declared: the entry is there, the document is not.
    const files = validFiles();
    files["preview.png"] = Uint8Array.from(PREVIEW_BYTES);
    const result = deserializeOpub(buildZip(files));
    expect(Buffer.from(result.preview!)).toEqual(Buffer.from(PREVIEW_BYTES));
    expect(result.document.assets[PREVIEW_ASSET_ID]).toBeUndefined();
    expect(Object.keys(result.assets).sort()).toEqual(["font-1", "png-1"]);
  });
});

// ---------------------------------------------------------------------------------------------
// deserializeOpub — unsafe entry names (#53 Part A)
// ---------------------------------------------------------------------------------------------

/** Runs an archive whose entry names are hostile and asserts the named rejection. */
function expectUnsafeEntry(
  files: Record<string, Uint8Array>,
  entry: string,
  reason: RegExp,
): OpubError {
  let caught: unknown;
  try {
    deserializeOpub(buildZip(files));
  } catch (err) {
    caught = err;
  }
  expect(caught, `expected entry "${entry}" to be rejected`).toBeInstanceOf(OpubError);
  const error = caught as OpubError;
  expect(error.code).toBe("unsafe-entry-path");
  expect(error.message).toContain(`"${entry}"`);
  expect(error.message).toMatch(reason);
  return error;
}

describe("deserializeOpub — unsafe entry names", () => {
  it("rejects a parent-directory segment", () => {
    const files = validFiles();
    files["../evil.png"] = new Uint8Array([1]);
    expectUnsafeEntry(files, "../evil.png", /contains a "\.\." segment/);

    // A `..` segment nested deeper is the same class of escape.
    const nested = validFiles();
    nested["assets/../../outside.png"] = new Uint8Array([1]);
    expectUnsafeEntry(nested, "assets/../../outside.png", /contains a "\.\." segment/);
  });

  it("rejects an absolute path", () => {
    const files = validFiles();
    files["/etc/passwd"] = new Uint8Array([1]);
    expectUnsafeEntry(files, "/etc/passwd", /is an absolute path/);
  });

  it("rejects a backslash separator", () => {
    const files = validFiles();
    files["assets\\png-1.png"] = PNG_BYTES;
    expectUnsafeEntry(files, "assets\\png-1.png", /backslash separator/);
  });

  it("rejects a Windows drive letter", () => {
    const files = validFiles();
    files["C:/Windows/Temp/evil.png"] = new Uint8Array([1]);
    expectUnsafeEntry(files, "C:/Windows/Temp/evil.png", /Windows drive letter/);

    // Drive-relative form (`C:evil.png`) is just as much a path escape.
    const relative = validFiles();
    relative["D:evil.png"] = new Uint8Array([1]);
    expectUnsafeEntry(relative, "D:evil.png", /Windows drive letter/);
  });

  it.each([
    ["CON"],
    ["con.txt"],
    ["NUL"],
    ["assets/AUX.png"],
    ["COM1.json"],
    ["lpt9.png"],
    ["PRN."],
  ])("rejects the Windows reserved device name %s", (entry) => {
    const files = validFiles();
    files[entry] = new Uint8Array([1]);
    expectUnsafeEntry(files, entry, /Windows reserved device/);
  });

  it("rejects an entry name containing a NUL byte", () => {
    const files = validFiles();
    files["assets/evil\0.png"] = new Uint8Array([1]);
    expectUnsafeEntry(files, "assets/evil\0.png", /contains a NUL byte/);
  });

  it("rejects a name that collides with another after POSIX normalization", () => {
    const files = validFiles();
    files["./manifest.json"] = files["manifest.json"]!;
    // Entries are visited in sorted order, so either spelling of the pair may be the one named;
    // what matters is the code and that the collision target is reported.
    let caught: unknown;
    try {
      deserializeOpub(buildZip(files));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OpubError);
    expect((caught as OpubError).code).toBe("unsafe-entry-path");
    expect((caught as OpubError).message).toMatch(
      /collides with another entry once normalized to "manifest\.json"/,
    );
  });

  it("resolves entry names through their normalized POSIX form", () => {
    const files: Record<string, Uint8Array> = {};
    for (const [name, bytes] of Object.entries(validFiles())) {
      files[`./${name}`] = bytes;
    }

    const result = deserializeOpub(buildZip(files));

    expect(result.document).toEqual(makeDocument());
    expect(Object.keys(result.assets).sort()).toEqual(["font-1", "png-1"]);
  });

  it("collapses an interior /./ segment when normalizing", () => {
    const files = validFiles();
    files["assets/./logo.png"] = files["assets/logo.png"]!;
    delete files["assets/logo.png"];

    const result = deserializeOpub(buildZip(files));

    expect(Object.keys(result.assets).sort()).toEqual(["font-1", "png-1"]);
  });
});

// ---------------------------------------------------------------------------------------------
// deserializeOpub — CRLF line endings (#53 Part A)
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// deserializeOpub — prototype-safe entry lookups (#234)
// ---------------------------------------------------------------------------------------------

describe("deserializeOpub — prototype-safe entry lookups", () => {
  it("reads an archive whose extra entries are named after Object.prototype keys", () => {
    // A plain `{}` entry map makes `"toString" in entries` true for an entry nobody stored, so
    // the normalizer reports a false collision (or a lookup resolves the prototype method).
    const files = validFiles();
    files["toString"] = new TextEncoder().encode("not an opub entry");
    files["constructor"] = new TextEncoder().encode("nor this one");
    files["hasOwnProperty"] = new TextEncoder().encode("nor this one either");
    files["valueOf"] = new TextEncoder().encode("ignored too");

    const result = deserializeOpub(buildZip(files));

    expect(result.document).toEqual(makeDocument());
    expect(Object.keys(result.assets).sort()).toEqual(["font-1", "png-1"]);
  });

  it("still rejects a real duplicate whose normalized name is a prototype key", () => {
    const files = validFiles();
    files["toString"] = new TextEncoder().encode("first");
    files["./toString"] = new TextEncoder().encode("second");

    const error = captureOpubError(() => deserializeOpub(buildZip(files)));

    expect(error.code).toBe("unsafe-entry-path");
    expect(error.message).toContain('collides with another entry once normalized to "toString"');
  });

  it("does not mistake a prototype method for a stored preview.png", () => {
    const files = validFiles();
    // `"preview.png" in entries` is false either way; this guards the fix keeps it so while the
    // entry map has no prototype.
    const result = deserializeOpub(buildZip(files));
    expect(result.preview).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// deserializeOpub — JSON entry size caps (#234)
// ---------------------------------------------------------------------------------------------

describe("deserializeOpub — JSON entry size caps", () => {
  it("rejects a manifest.json that declares more than MAX_MANIFEST_UNCOMPRESSED_BYTES", () => {
    // Deflated, and the declaration alone is over the cap: nothing may be inflated.
    const zip = buildZip(validFiles(), 6);
    declareUncompressedBytes(zip, "manifest.json", MAX_MANIFEST_UNCOMPRESSED_BYTES + 1);

    const error = captureOpubError(() => deserializeOpub(zip));

    expect(error.code).toBe("asset-too-large");
    expect(error.message).toContain('"manifest.json"');
    expect(error.message).toContain("1 MiB");
    expect(error.message).toContain("MAX_MANIFEST_UNCOMPRESSED_BYTES");
  });

  it("rejects a document.json that declares more than MAX_DOCUMENT_UNCOMPRESSED_BYTES", () => {
    const zip = buildZip(validFiles(), 6);
    declareUncompressedBytes(zip, "document.json", MAX_DOCUMENT_UNCOMPRESSED_BYTES + 1);

    const error = captureOpubError(() => deserializeOpub(zip));

    expect(error.code).toBe("asset-too-large");
    expect(error.message).toContain('"document.json"');
    expect(error.message).toContain("32 MiB");
    expect(error.message).toContain("MAX_DOCUMENT_UNCOMPRESSED_BYTES");
  });

  it("keeps the two caps independent: a document.json over the manifest cap still loads", () => {
    const padding = "x".repeat(2 * 1024 * 1024);
    const document: Document = makeDocument();
    document.stories["story-1"] = {
      id: "story-1",
      paragraphs: [{ id: "p1", runs: [{ text: padding }] }],
    };
    const files = validFiles(document);
    const zip = buildZip(files, 6);
    expect(files["document.json"]!.length).toBeGreaterThan(MAX_MANIFEST_UNCOMPRESSED_BYTES);

    const result = deserializeOpub(zip);

    expect(result.document.stories["story-1"]!.paragraphs[0]!.runs[0]!.text.length).toBe(
      padding.length,
    );
  });

  it("rejects an oversized JSON entry even when it is stored uncompressed", () => {
    const files = validFiles();
    files["manifest.json"] = new Uint8Array(MAX_MANIFEST_UNCOMPRESSED_BYTES + 1).fill(0x20);
    const error = captureOpubError(() => deserializeOpub(buildZip(files)));

    expect(error.code).toBe("asset-too-large");
    expect(error.message).toContain("MAX_MANIFEST_UNCOMPRESSED_BYTES");
  });
});

// ---------------------------------------------------------------------------------------------
// deserializeOpub — one inflation pass (#234)
// ---------------------------------------------------------------------------------------------

describe("deserializeOpub — one inflation pass", () => {
  it("inflates each DEFLATE entry exactly once and never calls unzipSync", () => {
    fflateCalls.inflate = 0;
    fflateCalls.unzip = 0;
    const files = validFiles();
    const deflatedEntries = Object.keys(files).length;

    const result = deserializeOpub(buildZip(files, 6));

    expect(result.document).toEqual(makeDocument());
    expect(fflateCalls.inflate).toBe(deflatedEntries);
    // A second full unzip pass re-inflated every entry: on a crafted archive that doubled peak
    // memory (up to 2 GiB), so the reader must not use it at all.
    expect(fflateCalls.unzip).toBe(0);
  });

  it("does not inflate store-only archives at all", () => {
    fflateCalls.inflate = 0;
    fflateCalls.unzip = 0;

    const result = deserializeOpub(buildZip(validFiles()));

    expect(result.document).toEqual(makeDocument());
    expect(fflateCalls.inflate).toBe(0);
    expect(fflateCalls.unzip).toBe(0);
  });

  it("still rejects an entry whose real inflated bytes exceed its declared size", () => {
    const files = validFiles();
    files["assets/font-1.ttf"] = new Uint8Array(5000).fill(7);
    const zip = buildZip(files, 6);
    declareUncompressedBytes(zip, "assets/font-1.ttf", 100);

    const error = captureOpubError(() => deserializeOpub(zip));

    expect(error.code).toBe("zip-entry-size-mismatch");
  });

  it("rejects an entry that uses an unsupported compression method", () => {
    const zip = buildZip(validFiles());
    // Rewrite one central-directory entry (and its local header) to method 12 (bzip2).
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const location = centralDirectoryLocations(zip).find(
      (entry) => entry.name === "document.json",
    )!;
    view.setUint16(location.headerOffset + 10, 12, true);
    view.setUint16(location.localHeaderOffset + 8, 12, true);

    const error = captureOpubError(() => deserializeOpub(zip));

    expect(error.code).toBe("unreadable-zip");
    expect(error.message).toContain('"document.json"');
    expect(error.message).toContain("compression method 12");
  });
});

describe("deserializeOpub — CRLF vs LF", () => {
  const crlf = (text: string): Uint8Array =>
    new TextEncoder().encode(text.replace(/\r?\n/g, "\r\n"));

  it("parses JSON entries with CRLF line endings identically to LF", () => {
    const document = makeDocument();
    const documentLf = JSON.stringify(document, null, 2);
    const manifestLf = JSON.stringify(manifestJson(), null, 2);

    const lfFiles = validFiles();
    lfFiles["document.json"] = new TextEncoder().encode(documentLf);
    lfFiles["manifest.json"] = new TextEncoder().encode(manifestLf);

    const crlfFiles = validFiles();
    crlfFiles["document.json"] = crlf(documentLf);
    crlfFiles["manifest.json"] = crlf(manifestLf);

    const fromLf = deserializeOpub(buildZip(lfFiles));
    const fromCrlf = deserializeOpub(buildZip(crlfFiles));

    expect(fromCrlf.document).toEqual(fromLf.document);
    expect(fromCrlf.document).toEqual(document);
    expect(fromCrlf.manifest).toEqual(fromLf.manifest);
  });
});

// ---------------------------------------------------------------------------------------------
// deserializeOpub — input safety limits (#48)
// ---------------------------------------------------------------------------------------------

/** Runs `run` and returns the `OpubError` it threw (fails the test if it threw anything else). */
function captureOpubError(run: () => unknown): OpubError {
  let caught: unknown;
  try {
    run();
  } catch (err) {
    caught = err;
  }
  expect(caught, "expected the archive to be rejected").toBeInstanceOf(OpubError);
  return caught as OpubError;
}

describe("deserializeOpub — input safety limits", () => {
  it("rejects an archive that declares more entries than MAX_ENTRIES", () => {
    const files: Record<string, Uint8Array> = {};
    for (let index = 0; index <= MAX_ENTRIES; index++) files[`f${index}.bin`] = new Uint8Array(1);

    const error = captureOpubError(() => deserializeOpub(buildZip(files)));

    expect(error.code).toBe("zip-too-many-entries");
    expect(error.message).toContain(`${MAX_ENTRIES}-entry limit`);
    expect(error.message).toContain("MAX_ENTRIES");
  });

  it("rejects an entry that declares more than MAX_ASSET_UNCOMPRESSED_BYTES", () => {
    // Deflated, so the declared size is the only thing that would have bounded the allocation.
    const zip = buildZip(validFiles(), 6);
    declareUncompressedBytes(zip, "assets/font-1.ttf", MAX_ASSET_UNCOMPRESSED_BYTES + 1);

    const error = captureOpubError(() => deserializeOpub(zip));

    expect(error.code).toBe("asset-too-large");
    expect(error.message).toContain('"assets/font-1.ttf"');
    expect(error.message).toContain("250 MiB");
    expect(error.message).toContain("MAX_ASSET_UNCOMPRESSED_BYTES");
  });

  it("rejects a declared total over MAX_TOTAL_UNCOMPRESSED_BYTES without allocating it", () => {
    // Five non-JSON entries each declaring exactly the per-entry limit: each passes its own check,
    // the 1.25 GiB total does not. The archive itself stays a few KiB — a reader that trusted the
    // headers would try to allocate 1.25 GiB here. (The JSON entries keep their own tighter caps,
    // so only assets and unrecognized entries are widened.)
    const files = validFiles();
    files["notes.txt"] = new TextEncoder().encode("extra");
    files["notes-2.txt"] = new TextEncoder().encode("extra");
    files["notes-3.txt"] = new TextEncoder().encode("extra");
    const zip = buildZip(files, 6);
    for (const entry of centralDirectoryLocations(zip)) {
      if (entry.name === "manifest.json" || entry.name === "document.json") continue;
      declareUncompressedBytes(zip, entry.name, MAX_ASSET_UNCOMPRESSED_BYTES);
    }
    expect(zip.length).toBeLessThan(64 * 1024);
    expect(MAX_ASSET_UNCOMPRESSED_BYTES * 5).toBeGreaterThan(MAX_TOTAL_UNCOMPRESSED_BYTES);

    const error = captureOpubError(() => deserializeOpub(zip));

    expect(error.code).toBe("zip-too-large");
    expect(error.message).toContain("1 GiB");
    expect(error.message).toContain("MAX_TOTAL_UNCOMPRESSED_BYTES");
  });

  it("rejects an entry whose real inflated bytes exceed its declared size", () => {
    // 5 000 bytes of DEFLATE data whose header claims 100 bytes: fflate would silently truncate
    // to 100, so the reader inflate-probes one byte past the declaration and refuses the lie.
    const files = validFiles();
    files["assets/font-1.ttf"] = new Uint8Array(5000).fill(7);
    const zip = buildZip(files, 6);
    declareUncompressedBytes(zip, "assets/font-1.ttf", 100);

    const error = captureOpubError(() => deserializeOpub(zip));

    expect(error.code).toBe("zip-entry-size-mismatch");
    expect(error.message).toContain('"assets/font-1.ttf"');
    expect(error.message).toContain("declares 100 uncompressed bytes");
    expect(error.message).toContain("inflates past that");
  });

  it("opens a valid deflated archive: the limit checks do not reject DEFLATE itself", () => {
    const result = deserializeOpub(buildZip(validFiles(), 6));

    expect(result.document).toEqual(makeDocument());
    expect(Object.keys(result.assets).sort()).toEqual(["font-1", "png-1"]);
  });

  it("still reports malformed ZIPs and malformed JSON with their existing codes", () => {
    const garbage = new Uint8Array(64).fill(0xab);
    expect(captureOpubError(() => deserializeOpub(garbage)).code).toBe("unreadable-zip");

    const files = validFiles();
    files["document.json"] = new TextEncoder().encode("{ not json");
    expect(captureOpubError(() => deserializeOpub(buildZip(files))).code).toBe("invalid-json");
  });
});

// ---------------------------------------------------------------------------------------------
// sha256Hex (the pure-TS digest used to verify assets on read)
// ---------------------------------------------------------------------------------------------

describe("sha256Hex", () => {
  it("matches node:crypto for empty, short and multi-block inputs", () => {
    const empty = new Uint8Array(0);
    const abc = new TextEncoder().encode("abc");
    const multiBlock = Uint8Array.from(Array.from({ length: 1000 }, (_, i) => (i * 31 + 5) % 256));
    expect(sha256Hex(empty)).toBe(sha256HexOf(empty));
    expect(sha256Hex(abc)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex(multiBlock)).toBe(sha256HexOf(multiBlock));
  });
});
