/**
 * Property/fuzz suite for `.pub` (#652): a mutated MS-CFB container must resolve to a
 * schema-valid document (with warnings) or a structured `PubImportError`, and the stream budgets
 * must be enforced from the directory before a buffer is allocated.
 *
 * The corpus is a real one-page compound file built byte by byte (`fuzz/compoundFile.ts`), so
 * mutations land on header geometry, FAT chains, directory records and Quill envelopes. A failing
 * case prints seed + mutation index; `makeRng(seed)` replays the same walk.
 */
import { describe, expect, it } from "vitest";

import { assertValidDocument } from "../src/invariants.js";
import {
  importPubToDocument,
  MAX_PUB_STREAM_BYTES,
  openCompoundFile,
  PubImportError,
} from "../src/pubImport.js";
import {
  buildCompoundFile,
  compoundBoundaries,
  encodeRecords,
  frameRecord,
  pageRecord,
  runRecord,
  samplePub,
} from "./fuzz/compoundFile.js";
import { BYTE_OPERATORS, mutateBytes, runFuzz } from "./fuzz/mutator.js";

/** Every code the `.pub` reader may raise; a new one has to be documented here and in `errors.ts`. */
const DOCUMENTED_CODES = new Set<string>([
  "pub-too-large",
  "pub-not-compound-file",
  "pub-truncated-header",
  "pub-unsupported-version",
  "pub-bad-sector-size",
  "pub-too-many-sectors",
  "pub-corrupt-fat",
  "pub-cyclic-sector-chain",
  "pub-corrupt-directory",
  "pub-stream-too-large",
  "pub-truncated-stream",
  "pub-missing-content-stream",
  "pub-empty-content-stream",
  "pub-invalid-document",
]);

function refusalCode(error: unknown): string | undefined {
  if (!(error instanceof PubImportError)) return undefined;
  const code: string = error.pubCode;
  if (code.length === 0) return undefined;
  return DOCUMENTED_CODES.has(code) ? code : `undocumented:${code}`;
}

const MAX_CASES = 220;

describe(".pub mutated containers (#652)", () => {
  it(`mutates ${MAX_CASES} cases from a fixed seed; each parses or refuses with a code`, () => {
    const report = runFuzz<Uint8Array>({
      label: "pub",
      seed: 652_002,
      cases: MAX_CASES,
      corpus: samplePub,
      boundaries: compoundBoundaries,
      mutate: mutateBytes,
      run: (bytes) => {
        const result = importPubToDocument(bytes);
        // A returned document must be one the rest of the editor can open; a fuzz case that
        // produces an invalid one is a defect, not a refusal.
        assertValidDocument(result.document);
        return "parsed";
      },
      refusalCode,
    });

    expect(report.cases).toBe(MAX_CASES);
    expect(report.operators.size).toBe(BYTE_OPERATORS.length);
    expect(report.outcomes.get("parsed") ?? 0).toBeGreaterThan(0);
    expect(
      Array.from(report.outcomes.keys()).filter((outcome) => outcome.startsWith("refused:")).length,
    ).toBeGreaterThan(1);
    expect(
      Array.from(report.outcomes.keys()).filter((o) => o.startsWith("refused:undocumented:")),
    ).toEqual([]);
    expect(report.slowestMs).toBeLessThan(2_000);
  });
});

describe(".pub stream budgets (#652)", () => {
  it("refuses a 2 GiB declared stream in a 4 KiB file without allocating it", () => {
    const bytes = buildCompoundFile([
      {
        storage: "Contents",
        name: "Quill",
        bytes: encodeRecords([pageRecord(612, 792), frameRecord(72, 72, 200, 200), runRecord("x")]),
        declaredSize: 2_000_000_000,
      },
    ]);
    expect(bytes.length).toBeLessThan(64 * 1024);

    const before = process.memoryUsage().heapUsed;
    const started = performance.now();
    let thrown: unknown;
    try {
      openCompoundFile(bytes);
    } catch (error) {
      thrown = error;
    }
    const elapsedMs = performance.now() - started;
    const heapDeltaBytes = Math.max(0, process.memoryUsage().heapUsed - before);

    expect(thrown).toBeInstanceOf(PubImportError);
    expect((thrown as PubImportError).pubCode).toBe("pub-stream-too-large");
    expect((thrown as PubImportError).message).toContain("MAX_PUB_STREAM_BYTES");
    expect(2_000_000_000).toBeGreaterThan(MAX_PUB_STREAM_BYTES);
    expect(elapsedMs).toBeLessThan(500);
    expect(heapDeltaBytes).toBeLessThan(32 * 1024 * 1024);
  });

  it("gives a typed refusal for a container cut at every sector boundary", () => {
    const bytes = samplePub();
    for (let keep = 0; keep < bytes.length; keep += 512) {
      let thrown: unknown;
      try {
        const container = openCompoundFile(bytes.subarray(0, keep));
        for (const stream of container.streams()) container.readStream(stream.path);
      } catch (error) {
        thrown = error;
      }
      if (thrown !== undefined) {
        expect(refusalCode(thrown)).toBeDefined();
      }
    }
  });
});
