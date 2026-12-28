/**
 * Property/fuzz suite for `.docx` import (#652): a mutated Word archive must resolve to imported
 * paragraphs or a structured `OpubError` (`docx-unreadable` / `docx-too-large`), and the ZIP
 * decompression budgets shared with `.opub` must fire before a single byte is inflated.
 *
 * The corpus is a real archive built by the test fixture (`articleDocx`), so mutations land on the
 * same bytes a file picker would hand `importDocxToParagraphs`. A failing case prints its seed and
 * mutation index; `makeRng(seed)` replays the same walk.
 *
 * The crafted cases after the loop cover what random mutation reaches only by luck: a 10 MB docx
 * that declares 2 GB uncompressed (refused by size arithmetic), an archive whose entries together
 * declare more than `MAX_TOTAL_UNCOMPRESSED_BYTES`, a 1000:1 DEFLATE bomb whose header lies about
 * its size, and XML carrying a DOCTYPE entity expansion.
 */
import { zipSync, type ZipOptions } from "fflate";
import type * as Fflate from "fflate";
import { describe, expect, it, vi } from "vitest";

// Counts inflations so "refused before decompression" is a measured fact (#652), not a heuristic.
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

import { articleDocx, buildDocx } from "./fixtures/importText.js";
import {
  MAX_ASSET_UNCOMPRESSED_BYTES,
  MAX_TOTAL_UNCOMPRESSED_BYTES,
  OpubError,
} from "../src/opub.js";
import { importDocxToParagraphs } from "../src/importText.js";
import { BYTE_OPERATORS, mutateBytes, runFuzz } from "./fuzz/mutator.js";

// ---------------------------------------------------------------------------------------------
// Outcome vocabulary
// ---------------------------------------------------------------------------------------------

/** Every code `importDocxToParagraphs` is allowed to raise; a new one must be documented here. */
const DOCUMENTED_CODES = new Set<string>(["docx-unreadable", "docx-too-large"]);

function refusalCode(error: unknown): string | undefined {
  if (!(error instanceof OpubError)) return undefined;
  const code: string = error.code;
  if (code.length === 0) return undefined;
  return DOCUMENTED_CODES.has(code) ? code : `undocumented:${code}`;
}

const MAX_CASES = 220;

// ---------------------------------------------------------------------------------------------
// ZIP structure helpers (the offsets the mutator aims at, and the budget fixtures patch)
// ---------------------------------------------------------------------------------------------

/** Offsets of every ZIP record signature: local headers, central-directory entries, EOCD. */
function docxBoundaries(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offsets: number[] = [];
  for (let offset = 0; offset + 4 <= bytes.length; offset += 1) {
    const signature = view.getUint32(offset, true);
    if (
      signature === 0x04034b50 ||
      signature === 0x02014b50 ||
      signature === 0x06054b50 ||
      signature === 0x08074b50
    ) {
      offsets.push(offset);
    }
  }
  return offsets;
}

interface CentralEntry {
  readonly name: string;
  readonly centralOffset: number;
}

function centralEntries(zip: Uint8Array): CentralEntry[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let offset = zip.length - 22; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error("fixture bug: no EOCD in the archive");
  const count = view.getUint16(eocd + 10, true);
  let cursor = view.getUint32(eocd + 16, true);
  const entries: CentralEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const name = new TextDecoder().decode(zip.subarray(cursor + 46, cursor + 46 + nameLength));
    entries.push({ name, centralOffset: cursor });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Rewrites the declared uncompressed size of `entryName` in the central directory. */
function declareUncompressed(zip: Uint8Array, entryName: string, declared: number): void {
  const entry = centralEntries(zip).find((candidate) => candidate.name === entryName);
  if (entry === undefined) throw new Error(`fixture bug: no entry ${entryName}`);
  new DataView(zip.buffer, zip.byteOffset, zip.byteLength).setUint32(
    entry.centralOffset + 24,
    declared,
    true,
  );
}

const buildZip = (files: Record<string, Uint8Array>, level: ZipOptions["level"] = 0): Uint8Array =>
  zipSync(files, { level, mtime: new Date(1980, 0, 1, 0, 0, 0) });

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const VALID_DOCUMENT_XML =
  '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  "<w:body><w:p><w:r><w:t>Hello, docx</w:t></w:r></w:p><w:sectPr/></w:body></w:document>";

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

// ---------------------------------------------------------------------------------------------
// The fuzz loop
// ---------------------------------------------------------------------------------------------

describe(".docx mutated archives (#652)", () => {
  it(`mutates ${MAX_CASES} cases from a fixed seed; each parses or refuses with a code`, () => {
    const report = runFuzz<Uint8Array>({
      label: "docx",
      seed: 652_003,
      cases: MAX_CASES,
      corpus: articleDocx,
      boundaries: docxBoundaries,
      mutate: mutateBytes,
      run: (bytes) => {
        const paragraphs = importDocxToParagraphs(bytes);
        // An accepted archive must yield usable paragraphs: a mutated case that produces an
        // empty or duplicate-id result is a defect, not a refusal.
        expect(paragraphs.length).toBeGreaterThan(0);
        const ids = paragraphs.map((paragraph) => paragraph.id);
        expect(new Set(ids).size).toBe(ids.length);
        return "parsed";
      },
      refusalCode,
    });

    expect(report.cases).toBe(MAX_CASES);
    expect(report.operators.size).toBe(BYTE_OPERATORS.length);
    expect(report.outcomes.get("parsed") ?? 0).toBeGreaterThan(0);
    expect(report.outcomes.get("refused:docx-unreadable") ?? 0).toBeGreaterThan(0);
    expect(
      Array.from(report.outcomes.keys()).filter((outcome) =>
        outcome.startsWith("refused:undocumented:"),
      ),
    ).toEqual([]);
    expect(report.slowestMs).toBeLessThan(2_000);
  });
});

// ---------------------------------------------------------------------------------------------
// Decompression budgets: enforced from the central directory, before a byte is inflated
// ---------------------------------------------------------------------------------------------

describe(".docx decompression budgets (#652)", () => {
  it("refuses a 10 MB docx that declares 2 GB, by size arithmetic and before any inflation", () => {
    // A real 10 MB file, so the refusal cannot come from the input being small: the entry's
    // declared uncompressed size is what makes it a bomb.
    const archive = buildZip({
      "word/document.xml": utf8(VALID_DOCUMENT_XML),
      "padding.bin": new Uint8Array(10 * 1024 * 1024),
    });
    declareUncompressed(archive, "word/document.xml", 2_000_000_000);
    expect(archive.length).toBeGreaterThan(10 * 1024 * 1024);

    const inflationsBefore = inflateCalls.count;
    let error: OpubError | undefined;
    const { elapsedMs, heapDeltaBytes } = measure(() => {
      error = refusalOf(() => importDocxToParagraphs(archive));
    });

    // Per-entry ceiling (250 MiB) fires before the archive-wide 1 GiB one: both are arithmetic.
    expect(error?.code).toBe("docx-too-large");
    expect(error?.message).toContain("MAX_ASSET_UNCOMPRESSED_BYTES");
    expect(2_000_000_000).toBeGreaterThan(MAX_ASSET_UNCOMPRESSED_BYTES);
    // The proof that nothing was decompressed, and that the declared 2 GB was never allocated.
    expect(inflateCalls.count).toBe(inflationsBefore);
    expect(elapsedMs).toBeLessThan(500);
    expect(heapDeltaBytes).toBeLessThan(64 * 1024 * 1024);
  });

  it("refuses an archive whose entries declare more than MAX_TOTAL_UNCOMPRESSED_BYTES in total", () => {
    const files: Record<string, Uint8Array> = {
      "word/document.xml": utf8(VALID_DOCUMENT_XML),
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
    const error = refusalOf(() => importDocxToParagraphs(archive));
    expect(error.code).toBe("docx-too-large");
    expect(error.message).toContain("MAX_TOTAL_UNCOMPRESSED_BYTES");
    expect(inflateCalls.count).toBe(inflationsBefore);
  });

  it("refuses a 1000:1 DEFLATE bomb whose header lies about its size", () => {
    // 8 MiB of zeros deflates to a few KiB: a 1000:1 ratio, stored honestly in the archive. Only
    // the declared size is rewritten, so the reader's inflate probe is what must catch it.
    const bomb = new Uint8Array(8 * 1024 * 1024);
    const archive = buildZip(
      {
        "word/document.xml": utf8(VALID_DOCUMENT_XML),
        "word/numbering.xml": bomb,
      },
      9,
    );
    expect(archive.length).toBeLessThan(bomb.length / 100);
    declareUncompressed(archive, "word/numbering.xml", 8 * 1024);

    const { elapsedMs, heapDeltaBytes } = measure(() => {
      const error = refusalOf(() => importDocxToParagraphs(archive));
      // Either the out-buffer probe overflows (`zip-entry-size-mismatch`) or fflate refuses the
      // truncated out buffer first (`unreadable-zip`); both map to `docx-unreadable`.
      expect(error.code).toBe("docx-unreadable");
      expect(error.message).toContain("word/numbering.xml");
    });
    expect(elapsedMs).toBeLessThan(2_000);
    expect(heapDeltaBytes).toBeLessThan(256 * 1024 * 1024);
  });
});

// ---------------------------------------------------------------------------------------------
// XML shapes the mutator reaches only by luck
// ---------------------------------------------------------------------------------------------

describe(".docx XML entity handling (#652)", () => {
  it("refuses a billion-laughs DOCTYPE without expanding it", () => {
    const laughs = buildDocx({
      "word/document.xml":
        '<?xml version="1.0"?>' +
        '<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">' +
        '<!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">]>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        "<w:body><w:p><w:r><w:t>&lol3;</w:t></w:r></w:p></w:body></w:document>",
    });
    const { elapsedMs } = measure(() => {
      const error = refusalOf(() => importDocxToParagraphs(laughs));
      expect(error.code).toBe("docx-unreadable");
      expect(error.message).toMatch(/entity declaration|never expanded/);
    });
    expect(elapsedMs).toBeLessThan(500);
  });

  it("refuses a named entity that is not defined in the document", () => {
    const entity = buildDocx({
      "word/document.xml":
        '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        "<w:body><w:p><w:r><w:t>&nbsp;</w:t></w:r></w:p></w:body></w:document>",
    });
    const error = refusalOf(() => importDocxToParagraphs(entity));
    expect(error.code).toBe("docx-unreadable");
    expect(error.message).toContain("nbsp");
  });
});
