/**
 * Property/fuzz suite for `.opub` (#652): every mutated container must resolve to a parsed document
 * or a structured `OpubError`, and the decompression budgets must be enforced before anything is
 * inflated.
 *
 * The corpus is a real archive written by `serializeOpub`, so mutations land on the same bytes a
 * file picker would hand the reader. Structure-aware mutations aim at the ZIP records (EOCD, each
 * central-directory entry, each local header); the rest explore unclaimed bytes. Every failing case
 * prints its seed and mutation index, so `makeRng(seed)` replays it exactly.
 *
 * The crafted cases after the loop cover what random mutation cannot reach cheaply: a 10 MB archive
 * that declares 2 GB (refused by size arithmetic), a 1000:1 DEFLATE bomb whose header lies about
 * its size, duplicate central-directory entries, an absent central directory, a valid ZIP with an
 * invalid schema, a digest mismatch, 10 000 pages and duplicated ids.
 */
import { zipSync, type ZipOptions } from "fflate";
import type * as Fflate from "fflate";
import { describe, expect, it, vi } from "vitest";

// Counts inflations so "refused before decompression" is a measured fact (#652): every budget case
// below asserts zero `inflateSync` calls, which no memory heuristic can show.
const inflateCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("fflate", async (importOriginal) => {
  const actual = await importOriginal<typeof Fflate>();
  return {
    ...actual,
    inflateSync: (...args: Parameters<typeof actual.inflateSync>) => {
      inflateCalls.count += 1;
      return actual.inflateSync(...args);
    },
  };
});

import type { Document, ImageFrameObject, TextFrameObject } from "../src/schema.js";
import {
  MAX_ASSET_UNCOMPRESSED_BYTES,
  MAX_TOTAL_UNCOMPRESSED_BYTES,
  OpubError,
  deserializeOpub,
  serializeOpub,
  sha256Hex,
} from "../src/opub.js";
import { BYTE_OPERATORS, mutateBytes, patternBytes, runFuzz } from "./fuzz/mutator.js";

// ---------------------------------------------------------------------------------------------
// Corpus: a valid `.opub` written by the module itself
// ---------------------------------------------------------------------------------------------

/** 1×1 PNG header plus filler — only the digest matters to the reader. */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const FONT_BYTES = patternBytes(600, 652);

const FIXED_NOW = (): Date => new Date(Date.UTC(2026, 11, 27, 9, 0, 0));

const BASE_OBJECT = {
  rotationDeg: 0,
  opacity: 1,
  locked: false,
  visible: true,
  wrap: { mode: "none", marginPt: 6 },
  shadow: null,
} as const;

function textFrame(id: string, storyId: string): TextFrameObject {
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

function imageFrame(id: string, assetId: string): ImageFrameObject {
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
    maskShape: "none",
    ...BASE_OBJECT,
  };
}

function makeDocument(): Document {
  return {
    schemaVersion: 1,
    id: "doc-fuzz",
    title: "Opub fuzz",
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
        objects: [textFrame("f1", "story-1"), imageFrame("img-1", "png-1")],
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
        sha256: sha256Hex(PNG_BYTES),
      },
      "font-1": {
        id: "font-1",
        filename: "Inter.ttf",
        mimeType: "font/ttf",
        sha256: sha256Hex(FONT_BYTES),
      },
    },
  };
}

const validArchive = (): Uint8Array =>
  serializeOpub({
    document: makeDocument(),
    assets: { "png-1": PNG_BYTES, "font-1": FONT_BYTES },
    appVersion: "9.9.9-fuzz",
    now: FIXED_NOW,
  });

const jsonBytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

const MANIFEST = {
  formatVersion: 1,
  appVersion: "9.9.9-fuzz",
  createdIso: "2026-12-27T09:00:00.000Z",
  modifiedIso: "2026-12-27T09:00:00.000Z",
};

const buildZip = (files: Record<string, Uint8Array>, level: ZipOptions["level"] = 0): Uint8Array =>
  zipSync(files, { level, mtime: new Date(1980, 0, 1, 0, 0, 0) });

// ---------------------------------------------------------------------------------------------
// ZIP structure helpers (offsets the mutator aims at)
// ---------------------------------------------------------------------------------------------

interface CentralLocation {
  readonly name: string;
  readonly centralOffset: number;
  readonly localOffset: number;
  readonly bytes: number;
}

function readCentralDirectory(zip: Uint8Array): {
  eocd: number;
  directoryOffset: number;
  directorySize: number;
  count: number;
  entries: CentralLocation[];
} {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let offset = zip.length - 22; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error("fixture bug: no EOCD in the serialized archive");
  const count = view.getUint16(eocd + 10, true);
  const directorySize = view.getUint32(eocd + 12, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  const entries: CentralLocation[] = [];
  let cursor = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const name = new TextDecoder().decode(zip.subarray(cursor + 46, cursor + 46 + nameLength));
    entries.push({
      name,
      centralOffset: cursor,
      localOffset: view.getUint32(cursor + 42, true),
      bytes: 46 + nameLength + extraLength + commentLength,
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return { eocd, directoryOffset, directorySize, count, entries };
}

/** Every offset the reader parses as a field, so most mutations hit structure rather than noise. */
function zipBoundaries(zip: Uint8Array): number[] {
  let directory: ReturnType<typeof readCentralDirectory>;
  try {
    directory = readCentralDirectory(zip);
  } catch {
    return [];
  }
  const offsets = [
    directory.eocd,
    directory.directoryOffset,
    directory.eocd + 10,
    directory.eocd + 12,
  ];
  for (const entry of directory.entries) {
    offsets.push(
      entry.centralOffset,
      entry.centralOffset + 8,
      entry.centralOffset + 20,
      entry.centralOffset + 24,
      entry.centralOffset + 28,
      entry.localOffset,
      entry.localOffset + 26,
    );
  }
  return offsets;
}

/** Rewrites the declared uncompressed size of `entryName` in the central directory. */
function declareUncompressed(zip: Uint8Array, entryName: string, declared: number): void {
  const { entries } = readCentralDirectory(zip);
  const entry = entries.find((candidate) => candidate.name === entryName);
  if (entry === undefined) throw new Error(`fixture bug: no entry ${entryName}`);
  new DataView(zip.buffer, zip.byteOffset, zip.byteLength).setUint32(
    entry.centralOffset + 24,
    declared,
    true,
  );
}

/** Appends a copy of `entryName`'s central-directory record and counts it in the EOCD. */
function duplicateCentralEntry(zip: Uint8Array, entryName: string): Uint8Array {
  const directory = readCentralDirectory(zip);
  const entry = directory.entries.find((candidate) => candidate.name === entryName);
  if (entry === undefined) throw new Error(`fixture bug: no entry ${entryName}`);
  const record = zip.subarray(entry.centralOffset, entry.centralOffset + entry.bytes);
  const insertAt = directory.eocd;
  const out = new Uint8Array(zip.length + record.length);
  out.set(zip.subarray(0, insertAt));
  out.set(record, insertAt);
  out.set(zip.subarray(insertAt), insertAt + record.length);
  const view = new DataView(out.buffer);
  const eocd = insertAt + record.length;
  view.setUint16(eocd + 8, directory.count + 1, true);
  view.setUint16(eocd + 10, directory.count + 1, true);
  view.setUint32(eocd + 12, directory.directorySize + record.length, true);
  return out;
}

/** Removes the central-directory block and leaves the EOCD claiming it is still there. */
function dropCentralDirectory(zip: Uint8Array): Uint8Array {
  const directory = readCentralDirectory(zip);
  const out = new Uint8Array(zip.length - directory.directorySize);
  out.set(zip.subarray(0, directory.directoryOffset));
  out.set(zip.subarray(directory.eocd), directory.directoryOffset);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Outcome vocabulary
// ---------------------------------------------------------------------------------------------

/** Every code the `.opub` reader is allowed to raise. A new one must be documented here first. */
const DOCUMENTED_CODES = new Set<string>([
  "unreadable-zip",
  "missing-manifest",
  "invalid-json",
  "malformed-manifest",
  "unsupported-format-version",
  "missing-document",
  "invalid-document",
  "invariant-violation",
  "missing-asset-entry",
  "unknown-asset-extension",
  "asset-sha256-mismatch",
  "pdf-asset-invalid",
  "pdf-asset-too-large",
  "unsafe-entry-path",
  "zip-too-many-entries",
  "zip-too-large",
  "asset-too-large",
  "zip-entry-size-mismatch",
  "not-an-opub-document",
]);

function refusalCode(error: unknown): string | undefined {
  if (!(error instanceof OpubError)) return undefined;
  const code: string = error.code;
  if (code.length === 0) return undefined;
  if (!DOCUMENTED_CODES.has(code)) return `undocumented:${code}`;
  return code;
}

const MAX_CASES = 250;

// ---------------------------------------------------------------------------------------------
// The fuzz loop
// ---------------------------------------------------------------------------------------------

describe(".opub mutated containers (#652)", () => {
  it(`mutates ${MAX_CASES} cases from a fixed seed without escaping as an exception`, () => {
    const report = runFuzz<Uint8Array>({
      label: "opub",
      seed: 652_001,
      cases: MAX_CASES,
      corpus: validArchive,
      boundaries: zipBoundaries,
      mutate: mutateBytes,
      run: (bytes) => {
        deserializeOpub(bytes);
        return "parsed";
      },
      refusalCode,
    });

    // Anti-vacuity: the loop must have exercised every operator and produced both verdicts.
    expect(report.cases).toBe(MAX_CASES);
    expect(report.operators.size).toBe(BYTE_OPERATORS.length);
    expect(report.outcomes.get("parsed") ?? 0).toBeGreaterThan(0);
    expect(
      Array.from(report.outcomes.keys()).filter((outcome) => outcome.startsWith("refused:")).length,
    ).toBeGreaterThan(1);
    expect(report.slowestMs).toBeLessThan(2_000);
    expect(
      Array.from(report.outcomes.keys()).filter((outcome) =>
        outcome.startsWith("refused:undocumented:"),
      ),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Decompression budgets: enforced from the central directory, before a byte is inflated
// ---------------------------------------------------------------------------------------------

function refusalOf(run: () => unknown): OpubError {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  if (thrown === undefined) throw new Error("expected an OpubError, but the call returned");
  expect(thrown).toBeInstanceOf(OpubError);
  return thrown as OpubError;
}

/** `heapUsed` before/after `run`, in bytes; negative deltas (GC) are reported as 0. */
function measure(run: () => void): { elapsedMs: number; heapDeltaBytes: number } {
  const before = process.memoryUsage().heapUsed;
  const started = performance.now();
  run();
  const elapsedMs = performance.now() - started;
  const after = process.memoryUsage().heapUsed;
  return { elapsedMs, heapDeltaBytes: Math.max(0, after - before) };
}

describe(".opub decompression budgets (#652)", () => {
  it("refuses a 10 MB archive that declares 2 GB, by size arithmetic and before any inflation", () => {
    // A real 10 MB file, so the refusal cannot come from the input being small: the entry's
    // declared uncompressed size is what makes it a bomb.
    const archive = buildZip({
      "manifest.json": jsonBytes(MANIFEST),
      "document.json": jsonBytes(makeDocument()),
      "assets/png-1.png": PNG_BYTES,
      "assets/font-1.ttf": FONT_BYTES,
      "padding.bin": patternBytes(10 * 1024 * 1024, 9),
    });
    declareUncompressed(archive, "assets/png-1.png", 2_000_000_000);
    expect(archive.length).toBeGreaterThan(10 * 1024 * 1024);

    const inflationsBefore = inflateCalls.count;
    let error: OpubError | undefined;
    const { elapsedMs, heapDeltaBytes } = measure(() => {
      error = refusalOf(() => deserializeOpub(archive));
    });

    // Per-entry ceiling (250 MiB) fires before the archive-wide 1 GiB one: both are arithmetic.
    expect(error?.code).toBe("asset-too-large");
    expect(error?.message).toContain("MAX_ASSET_UNCOMPRESSED_BYTES");
    expect(2_000_000_000).toBeGreaterThan(MAX_ASSET_UNCOMPRESSED_BYTES);
    // The proof that nothing was decompressed, and that the declared 2 GB was never allocated.
    expect(inflateCalls.count).toBe(inflationsBefore);
    expect(elapsedMs).toBeLessThan(500);
    expect(heapDeltaBytes).toBeLessThan(64 * 1024 * 1024);
  });

  it("refuses an archive whose entries declare more than MAX_TOTAL_UNCOMPRESSED_BYTES in total", () => {
    const files: Record<string, Uint8Array> = {
      "manifest.json": jsonBytes(MANIFEST),
      "document.json": jsonBytes(makeDocument()),
      "assets/png-1.png": PNG_BYTES,
      "assets/font-1.ttf": FONT_BYTES,
    };
    // Five entries at exactly the per-entry ceiling: each is legal on its own, and together they
    // declare more than the archive-wide budget. Only the total check can refuse this.
    for (let index = 0; index < 5; index += 1) files[`padding-${index}.bin`] = new Uint8Array(0);
    const archive = buildZip(files);
    for (let index = 0; index < 5; index += 1) {
      declareUncompressed(archive, `padding-${index}.bin`, MAX_ASSET_UNCOMPRESSED_BYTES);
    }
    expect(5 * MAX_ASSET_UNCOMPRESSED_BYTES).toBeGreaterThan(MAX_TOTAL_UNCOMPRESSED_BYTES);

    const inflationsBefore = inflateCalls.count;
    const error = refusalOf(() => deserializeOpub(archive));
    expect(error.code).toBe("zip-too-large");
    expect(error.message).toContain("MAX_TOTAL_UNCOMPRESSED_BYTES");
    expect(inflateCalls.count).toBe(inflationsBefore);
  });

  it("refuses a 1000:1 DEFLATE bomb whose header lies about its size", () => {
    // 8 MiB of zeros deflates to a few KiB: a 1000:1 ratio, stored honestly in the archive. Only
    // the declared size is rewritten, so the reader's inflate probe is what must catch it.
    const bomb = new Uint8Array(8 * 1024 * 1024);
    const archive = buildZip(
      {
        "manifest.json": jsonBytes(MANIFEST),
        "document.json": jsonBytes(makeDocument()),
        "assets/png-1.png": PNG_BYTES,
        "assets/font-1.ttf": bomb,
      },
      9,
    );
    expect(archive.length).toBeLessThan(bomb.length / 100);
    declareUncompressed(archive, "assets/font-1.ttf", 8 * 1024);

    const { elapsedMs, heapDeltaBytes } = measure(() => {
      const error = refusalOf(() => deserializeOpub(archive));
      // Either the out-buffer probe overflows (`zip-entry-size-mismatch`) or fflate refuses the
      // truncated out buffer first (wrapped as `unreadable-zip`); both are typed refusals.
      expect(["zip-entry-size-mismatch", "unreadable-zip"]).toContain(error.code);
      expect(error.message).toContain("assets/font-1.ttf");
    });
    expect(elapsedMs).toBeLessThan(2_000);
    expect(heapDeltaBytes).toBeLessThan(256 * 1024 * 1024);
  });

  it("accepts an archived entry at exactly its declared size: the probe is not always on", () => {
    // The control case for the two above: same bomb, honest header, so it inflates and then fails
    // the digest check. A budget that refused every DEFLATE stream would assert nothing.
    const archive = buildZip(
      {
        "manifest.json": jsonBytes(MANIFEST),
        "document.json": jsonBytes(makeDocument()),
        "assets/png-1.png": PNG_BYTES,
        "assets/font-1.ttf": new Uint8Array(64 * 1024),
      },
      9,
    );
    const error = refusalOf(() => deserializeOpub(archive));
    expect(error.code).toBe("asset-sha256-mismatch");
  });
});

// ---------------------------------------------------------------------------------------------
// Container shapes random mutation reaches only by luck
// ---------------------------------------------------------------------------------------------

describe(".opub structural edge cases (#652)", () => {
  it("refuses duplicate central-directory entries instead of letting the last one win", () => {
    const archive = duplicateCentralEntry(validArchive(), "document.json");
    const error = refusalOf(() => deserializeOpub(archive));
    expect(error.code).toBe("unsafe-entry-path");
    expect(error.message).toContain("document.json");
  });

  it("refuses an archive whose central directory is absent but counted", () => {
    const archive = dropCentralDirectory(validArchive());
    const error = refusalOf(() => deserializeOpub(archive));
    expect(error.code).toBe("unreadable-zip");
  });

  it("refuses a valid ZIP whose document.json is not schema-valid", () => {
    const archive = buildZip({
      "manifest.json": jsonBytes(MANIFEST),
      "document.json": jsonBytes({ schemaVersion: 1, pages: "not an array" }),
    });
    expect(refusalOf(() => deserializeOpub(archive)).code).toBe("invalid-document");
  });

  it("refuses an asset whose stored bytes do not hash to the declared digest", () => {
    const archive = buildZip({
      "manifest.json": jsonBytes(MANIFEST),
      "document.json": jsonBytes(makeDocument()),
      "assets/png-1.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]),
      "assets/font-1.ttf": FONT_BYTES,
    });
    expect(refusalOf(() => deserializeOpub(archive)).code).toBe("asset-sha256-mismatch");
  });

  it("refuses a document with duplicated page ids", () => {
    const document = makeDocument();
    const page = document.pages[0]!;
    const duplicated: Document = { ...document, pages: [page, { ...page }] };
    const archive = buildZip({
      "manifest.json": jsonBytes(MANIFEST),
      "document.json": jsonBytes(duplicated),
      "assets/png-1.png": PNG_BYTES,
      "assets/font-1.ttf": FONT_BYTES,
    });
    const error = refusalOf(() => deserializeOpub(archive));
    expect(error.code).toBe("invariant-violation");
    expect(error.message).toContain("page-1");
  });

  it("opens a 10 000-page document within the same time budget as any other", () => {
    const base = makeDocument();
    const pages = Array.from({ length: 10_000 }, (_, index) => ({
      id: `page-${index}`,
      masterPageId: null,
      objects: [],
      guides: [],
      panelLabels: [],
    }));
    const archive = serializeOpub({
      document: { ...base, pages },
      assets: { "png-1": PNG_BYTES, "font-1": FONT_BYTES },
      now: FIXED_NOW,
    });
    const started = performance.now();
    const result = deserializeOpub(archive);
    const elapsedMs = performance.now() - started;
    expect(result.document.pages).toHaveLength(10_000);
    expect(elapsedMs).toBeLessThan(2_000);
  });
});
