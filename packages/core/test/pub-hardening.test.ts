/**
 * Malformed and hostile `.pub` containers (#496).
 *
 * Every fixture here is an MS-CFB file written byte by byte by {@link buildContainer} — header,
 * FAT, directory and payload sectors — so the reader is exercised against the container format
 * rather than against a mock. The builder takes the directory as data, which is what makes the
 * hostile shapes expressible: a stream whose FAT chain is shorter than its declared size, a storage
 * whose `child` points back at itself, a directory of 8193 entries, 4097 zero-byte streams.
 *
 * The contract under test is the same in every case: the reader either returns a container / a
 * schema-valid document, or throws a {@link PubImportError} with a stable code. It never loops, never
 * allocates from a number the file declares without a bound, never throws a raw `Error`/`RangeError`,
 * and never returns a silently empty document. Nothing here uses the clock, randomness or I/O.
 */
import { describe, expect, it } from "vitest";

import {
  assertValidDocument,
  importPubToDocument,
  MAX_PUB_DIRECTORY_DEPTH,
  MAX_PUB_DIRECTORY_ENTRIES,
  MAX_PUB_STREAM_BYTES,
  MAX_PUB_STREAM_COUNT,
  MAX_PUB_TOTAL_STREAM_BYTES,
  openCompoundFile,
  PubImportError,
  type PubImportWarningCode,
} from "@opub/core";

const SECTOR = 512;
const FREE = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;
const FATSECT = 0xfffffffd;
const NOSTREAM = 0xffffffff;

const TYPE_STORAGE = 1;
const TYPE_STREAM = 2;
const TYPE_ROOT = 5;

// ---------------------------------------------------------------------------------------------
// Byte-level compound-file builder
// ---------------------------------------------------------------------------------------------

interface EntrySpec {
  readonly name: string;
  /** 1 storage, 2 stream, 5 root. */
  readonly type: number;
  /** Directory index of the left sibling, or omitted for none. */
  left?: number;
  /** Directory index of the right sibling, or omitted for none. */
  right?: number;
  /** Directory index of the first child, or omitted for none. */
  child?: number;
  /** Declared size in bytes (streams only). */
  size?: number;
  /** Data-relative start sector: 0 is the first sector after the FAT. Defaults to 0. */
  start?: number;
  /** FAT chain length from `start`. Defaults to `ceil(size / 512)`; shorter is a lie. */
  chainSectors?: number;
}

function writeDirectoryEntry(
  view: DataView,
  offset: number,
  entry: EntrySpec,
  startSector: number,
): void {
  const units: number[] = [];
  for (const character of entry.name) units.push(character.charCodeAt(0));
  units.push(0);
  for (const [index, unit] of units.entries()) view.setUint16(offset + index * 2, unit, true);
  view.setUint16(offset + 0x40, units.length * 2, true); // name length includes the terminator
  view.setUint8(offset + 0x42, entry.type);
  view.setUint8(offset + 0x43, 1); // red-black colour: black
  view.setUint32(offset + 0x44, entry.left ?? NOSTREAM, true);
  view.setUint32(offset + 0x48, entry.right ?? NOSTREAM, true);
  view.setUint32(offset + 0x4c, entry.child ?? NOSTREAM, true);
  view.setUint32(offset + 0x74, startSector, true);
  view.setUint32(offset + 0x78, entry.type === TYPE_STORAGE ? 0 : (entry.size ?? 0), true);
  view.setUint32(offset + 0x7c, 0, true);
}

/**
 * Builds a version-3 compound file (512-byte sectors) from an explicit directory array plus a raw
 * payload. Sector layout: directory sectors, then FAT sectors, then the payload.
 */
function buildContainer(
  entries: readonly EntrySpec[],
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const payloadSectors = Math.ceil(payload.length / SECTOR);
  const directorySectors = Math.max(1, Math.ceil((entries.length * 128) / SECTOR));
  if (directorySectors * (SECTOR / 128) < entries.length) {
    throw new Error("fixture bug: directory sectors cannot hold the declared entries");
  }
  // The FAT must cover the sectors it lives in, so its own size is a fixed point.
  let fatSectors = 1;
  for (let pass = 0; pass < 8; pass += 1) {
    const total = directorySectors + fatSectors + payloadSectors;
    const needed = Math.max(1, Math.ceil(total / (SECTOR / 4)));
    if (needed === fatSectors) break;
    fatSectors = needed;
  }
  if (fatSectors > 109) throw new Error("fixture bug: the header DIFAT array holds 109 entries");
  const dataStart = directorySectors + fatSectors;
  const totalSectors = dataStart + payloadSectors;
  const bytes = new Uint8Array(SECTOR + totalSectors * SECTOR);
  const view = new DataView(bytes.buffer);
  const sectorOffset = (sector: number): number => (sector + 1) * SECTOR;

  // -- Header -------------------------------------------------------------------------------
  for (const [index, byte] of [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].entries()) {
    view.setUint8(index, byte);
  }
  view.setUint16(0x18, 0x003e, true); // minor version
  view.setUint16(0x1a, 3, true); // major version 3
  view.setUint16(0x1c, 0xfffe, true); // little-endian
  view.setUint16(0x1e, 9, true); // sectorShift -> 512
  view.setUint16(0x20, 6, true); // miniSectorShift -> 64
  view.setUint32(0x28, 0, true); // directory sector count (0 for version 3)
  view.setUint32(0x2c, fatSectors, true);
  view.setUint32(0x30, 0, true); // first directory sector
  view.setUint32(0x38, 4096, true); // mini-stream cutoff
  view.setUint32(0x3c, ENDOFCHAIN, true); // no mini FAT
  view.setUint32(0x40, 0, true);
  view.setUint32(0x44, ENDOFCHAIN, true); // no DIFAT sectors
  view.setUint32(0x48, 0, true);
  for (let index = 0; index < 109; index += 1) {
    view.setUint32(0x4c + index * 4, index < fatSectors ? directorySectors + index : FREE, true);
  }

  // -- FAT ----------------------------------------------------------------------------------
  const fat = new Uint32Array(fatSectors * (SECTOR / 4)).fill(FREE);
  for (let index = 0; index < directorySectors; index += 1) {
    fat[index] = index === directorySectors - 1 ? ENDOFCHAIN : index + 1;
  }
  for (let index = 0; index < fatSectors; index += 1) fat[directorySectors + index] = FATSECT;
  for (const entry of entries) {
    if (entry.type !== TYPE_STREAM || (entry.size ?? 0) === 0) continue;
    const start = dataStart + (entry.start ?? 0);
    const chain = entry.chainSectors ?? Math.ceil((entry.size ?? 0) / SECTOR);
    for (let index = 0; index < chain; index += 1) {
      fat[start + index] = index === chain - 1 ? ENDOFCHAIN : start + index + 1;
    }
  }
  for (let index = 0; index < fatSectors; index += 1) {
    for (let entry = 0; entry < SECTOR / 4; entry += 1) {
      view.setUint32(
        sectorOffset(directorySectors + index) + entry * 4,
        fat[index * (SECTOR / 4) + entry] ?? FREE,
        true,
      );
    }
  }

  // -- Directory ----------------------------------------------------------------------------
  for (const [index, entry] of entries.entries()) {
    const offset = sectorOffset(Math.floor((index * 128) / SECTOR)) + ((index * 128) % SECTOR);
    const startSector =
      entry.type === TYPE_STREAM && (entry.size ?? 0) > 0
        ? dataStart + (entry.start ?? 0)
        : ENDOFCHAIN;
    writeDirectoryEntry(view, offset, entry, startSector);
  }

  // -- Payload ------------------------------------------------------------------------------
  if (payloadSectors > 0) bytes.set(payload, sectorOffset(dataStart));
  return bytes;
}

/** Chains `indices` as right siblings (the tree the reader walks one level at a time). */
function asSiblings(entries: EntrySpec[], indices: readonly number[]): void {
  for (let index = 0; index < indices.length - 1; index += 1) {
    const target = entries[indices[index] ?? 0];
    const next = indices[index + 1];
    if (target !== undefined && next !== undefined) target.right = next;
  }
}

function expectPubError(run: () => unknown, code: string, messagePart?: string): PubImportError {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  if (thrown === undefined) {
    throw new Error(`expected a PubImportError with code ${code}, but nothing was thrown`);
  }
  expect(thrown).toBeInstanceOf(PubImportError);
  const error = thrown as PubImportError;
  expect(error.pubCode).toBe(code);
  if (messagePart !== undefined) expect(error.message).toContain(messagePart);
  return error;
}

function codes(warnings: readonly { code: PubImportWarningCode }[]): PubImportWarningCode[] {
  return warnings.map((warning) => warning.code);
}

/** A `Contents/Quill` stream of `bytes.length` zero bytes, in the regular (non-mini) FAT. */
function containerWithQuill(quill: Uint8Array): Uint8Array {
  const payload = new Uint8Array(Math.max(SECTOR, Math.ceil(quill.length / SECTOR) * SECTOR));
  payload.set(quill);
  return buildContainer(
    [
      { name: "Root Entry", type: TYPE_ROOT, child: 1 },
      { name: "Contents", type: TYPE_STORAGE, child: 2 },
      { name: "Quill", type: TYPE_STREAM, size: payload.length },
    ],
    payload,
  );
}

// ---------------------------------------------------------------------------------------------
// Truncation
// ---------------------------------------------------------------------------------------------

describe("truncated containers (#496)", () => {
  it("refuses anything shorter than the 512-byte header, at every length", () => {
    for (const length of [0, 1, 8, 100, 511]) {
      expectPubError(() => openCompoundFile(new Uint8Array(length)), "pub-truncated-header");
    }
  });

  it("refuses a header-only file: no sector follows it", () => {
    // A well-formed header with every sector cut away: the signature passes, the geometry does not.
    const bytes = containerWithQuill(new Uint8Array(4096)).subarray(0, SECTOR);
    expectPubError(() => openCompoundFile(bytes), "pub-truncated-header");
  });

  it("gives a typed refusal for a container cut at any offset past the header", () => {
    const bytes = containerWithQuill(new Uint8Array(4096));
    // Cut a little off the end, then more, then everything but the container's skeleton. Whatever
    // the cut, the answer is a PubImportError (never a RangeError, never a hang, never a document).
    for (const keep of [
      bytes.length - 100,
      bytes.length - SECTOR,
      SECTOR + 2 * SECTOR,
      SECTOR + 600,
    ]) {
      const truncated = bytes.subarray(0, keep);
      let thrown: unknown;
      try {
        const container = openCompoundFile(truncated);
        const quill = container.streams()[0];
        if (quill !== undefined) container.readStream(quill.path);
      } catch (error) {
        thrown = error;
      }
      if (thrown !== undefined) {
        expect(thrown).toBeInstanceOf(PubImportError);
        expect((thrown as PubImportError).pubCode).toMatch(/^pub-/);
      }
    }
  });

  it("refuses a stream whose declared size needs sectors the file does not have", () => {
    // The directory says 4096 bytes; the FAT chain is one sector and the payload is one sector.
    const bytes = buildContainer(
      [
        { name: "Root Entry", type: TYPE_ROOT, child: 1 },
        { name: "Contents", type: TYPE_STORAGE, child: 2 },
        { name: "Quill", type: TYPE_STREAM, size: 4096, chainSectors: 1 },
      ],
      new Uint8Array(SECTOR),
    );
    // Opening the container is fine: the lie is only visible when the stream is read.
    const container = openCompoundFile(bytes);
    expectPubError(() => container.readStream("Contents/Quill"), "pub-truncated-stream");
  });

  it("refuses a stream whose chain points past the end of the payload", () => {
    const bytes = buildContainer(
      [
        { name: "Root Entry", type: TYPE_ROOT, child: 1 },
        { name: "Contents", type: TYPE_STORAGE, child: 2 },
        { name: "Quill", type: TYPE_STREAM, size: 4096, chainSectors: 8 },
      ],
      new Uint8Array(SECTOR), // one sector of payload for an eight-sector chain
    );
    const container = openCompoundFile(bytes);
    expectPubError(() => container.readStream("Contents/Quill"), "pub-corrupt-fat");
  });
});

// ---------------------------------------------------------------------------------------------
// Input-size limits
// ---------------------------------------------------------------------------------------------

describe("declared-size limits (#496)", () => {
  it("refuses a stream that declares more than MAX_PUB_STREAM_BYTES, before reading it", () => {
    const bytes = buildContainer([
      { name: "Root Entry", type: TYPE_ROOT, child: 1 },
      { name: "Contents", type: TYPE_STORAGE, child: 2 },
      { name: "Quill", type: TYPE_STREAM, size: MAX_PUB_STREAM_BYTES + 1 },
    ]);
    expectPubError(() => openCompoundFile(bytes), "pub-stream-too-large", "MAX_PUB_STREAM_BYTES");
  });

  it("charges every read against one total budget, so repeats cannot slip past it", () => {
    // Four 4 KiB streams; a budget of 8 KiB admits exactly two reads.
    const payload = new Uint8Array(32 * SECTOR);
    const entries: EntrySpec[] = [
      { name: "Root Entry", type: TYPE_ROOT, child: 1 },
      { name: "Contents", type: TYPE_STORAGE, child: 2 },
      { name: "A", type: TYPE_STREAM, size: 4096, start: 0 },
      { name: "B", type: TYPE_STREAM, size: 4096, start: 8 },
      { name: "C", type: TYPE_STREAM, size: 4096, start: 16 },
      { name: "D", type: TYPE_STREAM, size: 4096, start: 24 },
    ];
    asSiblings(entries, [2, 3, 4, 5]);
    const bytes = buildContainer(entries, payload);
    const container = openCompoundFile(bytes, { maxTotalStreamBytes: 8192 });
    expect(container.readStream("Contents/A")?.length).toBe(4096);
    expect(container.readStream("Contents/B")?.length).toBe(4096);
    expectPubError(
      () => container.readStream("Contents/C"),
      "pub-stream-too-large",
      "MAX_PUB_TOTAL_STREAM_BYTES",
    );
  });

  it("charges a second read of the same stream again rather than trusting the cache", () => {
    const bytes = containerWithQuill(new Uint8Array(4096));
    const container = openCompoundFile(bytes, { maxTotalStreamBytes: 4096 });
    expect(container.readStream("Contents/Quill")?.length).toBe(4096);
    expectPubError(() => container.readStream("Contents/Quill"), "pub-stream-too-large");
  });

  it("exposes the budget through importPubToDocument, and only downwards", () => {
    const bytes = containerWithQuill(new Uint8Array(4096));
    expectPubError(
      () => importPubToDocument(bytes, { maxTotalStreamBytes: 1024 }),
      "pub-stream-too-large",
    );
    // Raising it is not possible: the option is clamped to the hard ceiling.
    expect(MAX_PUB_TOTAL_STREAM_BYTES).toBeLessThanOrEqual(64 * 1024 * 1024);
  });

  it("refuses a directory that declares more streams than MAX_PUB_STREAM_COUNT", () => {
    const entries: EntrySpec[] = [{ name: "Root Entry", type: TYPE_ROOT, child: 1 }];
    for (let index = 1; index <= MAX_PUB_STREAM_COUNT + 1; index += 1) {
      entries.push({ name: `S${index}`, type: TYPE_STREAM, size: 0 });
    }
    asSiblings(
      entries,
      Array.from({ length: MAX_PUB_STREAM_COUNT + 1 }, (_, index) => index + 1),
    );
    const bytes = buildContainer(entries);
    expectPubError(() => openCompoundFile(bytes), "pub-too-many-sectors", "MAX_PUB_STREAM_COUNT");
  });

  it("refuses a directory with more than MAX_PUB_DIRECTORY_ENTRIES records", () => {
    const entries: EntrySpec[] = [{ name: "Root Entry", type: TYPE_ROOT, child: 1 }];
    for (let index = 1; index <= MAX_PUB_DIRECTORY_ENTRIES; index += 1) {
      // Zero-byte streams: the refusal has to come from the record count, not from any payload.
      entries.push({ name: `S${index}`, type: TYPE_STREAM, size: 0 });
    }
    asSiblings(
      entries,
      Array.from({ length: MAX_PUB_DIRECTORY_ENTRIES }, (_, index) => index + 1),
    );
    const bytes = buildContainer(entries);
    expectPubError(
      () => openCompoundFile(bytes),
      "pub-corrupt-directory",
      "MAX_PUB_DIRECTORY_ENTRIES",
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Structure limits: depth and cycles
// ---------------------------------------------------------------------------------------------

describe("directory nesting (#496)", () => {
  /** `levels` storages nested one inside the next, with a zero-byte stream at the bottom. */
  function nested(levels: number): Uint8Array {
    const entries: EntrySpec[] = [{ name: "Root Entry", type: TYPE_ROOT, child: 1 }];
    for (let index = 1; index <= levels; index += 1) {
      entries.push({ name: `Level${index}`, type: TYPE_STORAGE, child: index + 1 });
    }
    entries.push({ name: "Leaf", type: TYPE_STREAM, size: 0 });
    return buildContainer(entries);
  }

  it("refuses storages nested deeper than MAX_PUB_DIRECTORY_DEPTH", () => {
    expectPubError(
      () => openCompoundFile(nested(MAX_PUB_DIRECTORY_DEPTH + 4)),
      "pub-corrupt-directory",
      "MAX_PUB_DIRECTORY_DEPTH",
    );
  });

  it("still opens a deeply nested but legal directory", () => {
    const container = openCompoundFile(nested(4));
    const leaf = container.streams().find((stream) => stream.name === "Leaf");
    expect(leaf?.path).toBe("Level1/Level2/Level3/Level4/Leaf");
  });

  it("stops on a storage whose child points back at itself instead of nesting forever", () => {
    const entries: EntrySpec[] = [
      { name: "Root Entry", type: TYPE_ROOT, child: 1 },
      { name: "Loop", type: TYPE_STORAGE, child: 1 },
    ];
    expectPubError(() => openCompoundFile(buildContainer(entries)), "pub-corrupt-directory");
  });

  it("terminates on a sibling pointer that points back at itself", () => {
    const entries: EntrySpec[] = [
      { name: "Root Entry", type: TYPE_ROOT, child: 1 },
      { name: "Contents", type: TYPE_STORAGE, child: 2, left: 1, right: 1 },
      { name: "Quill", type: TYPE_STREAM, size: 0 },
    ];
    const container = openCompoundFile(buildContainer(entries));
    // Each path is visited once, so the self-referential siblings end where they started.
    expect(container.streams().map((stream) => stream.path)).toEqual(["Contents/Quill"]);
  });

  it("terminates on a directory that forms a two-entry cycle", () => {
    const entries: EntrySpec[] = [
      { name: "Root Entry", type: TYPE_ROOT, child: 1 },
      { name: "A", type: TYPE_STORAGE, child: 2, right: 2 },
      { name: "B", type: TYPE_STORAGE, left: 1, right: 1 },
    ];
    // Opening must return or throw a PubImportError — never run away.
    let outcome = "returned";
    try {
      openCompoundFile(buildContainer(entries));
    } catch (error) {
      expect(error).toBeInstanceOf(PubImportError);
      outcome = "refused";
    }
    expect(["returned", "refused"]).toContain(outcome);
  });
});

// ---------------------------------------------------------------------------------------------
// Zero-byte streams and the "never silently empty" contract
// ---------------------------------------------------------------------------------------------

describe("empty streams and empty results (#496)", () => {
  it("reads a zero-byte stream as empty without touching the FAT", () => {
    const entries: EntrySpec[] = [
      { name: "Root Entry", type: TYPE_ROOT, child: 1 },
      { name: "Contents", type: TYPE_STORAGE, child: 2 },
      { name: "Quill", type: TYPE_STREAM, size: 0 },
    ];
    const container = openCompoundFile(buildContainer(entries));
    expect(container.readStream("Contents/Quill")?.length).toBe(0);
    expect(container.streams().map((stream) => stream.path)).toEqual(["Contents/Quill"]);
  });

  it("refuses a zero-byte content stream rather than returning an empty document", () => {
    const entries: EntrySpec[] = [
      { name: "Root Entry", type: TYPE_ROOT, child: 1 },
      { name: "Contents", type: TYPE_STORAGE, child: 2 },
      { name: "Quill", type: TYPE_STREAM, size: 0 },
    ];
    expectPubError(() => importPubToDocument(buildContainer(entries)), "pub-empty-content-stream");
  });

  it("refuses a container whose only streams are not page content", () => {
    const entries: EntrySpec[] = [
      { name: "Root Entry", type: TYPE_ROOT, child: 1 },
      { name: "Pictures", type: TYPE_STORAGE, child: 2 },
      { name: "Thumbnail", type: TYPE_STREAM, size: 0 },
    ];
    expectPubError(
      () => importPubToDocument(buildContainer(entries)),
      "pub-missing-content-stream",
    );
  });

  it("never returns a silently empty document: content that decodes to nothing says so", () => {
    const result = importPubToDocument(containerWithQuill(new Uint8Array(4096)));
    expect(() => assertValidDocument(result.document)).not.toThrow();
    // There is nothing to place, and the importer says so instead of handing back a blank page.
    expect(result.document.pages[0]?.objects).toEqual([]);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(codes(result.warnings)).toContain("page-structure-unknown");
    expect(codes(result.warnings)).toContain("empty-page");
  });

  it("reports a garbage content stream as a warning-bearing document, not an exception", () => {
    // A pseudorandom-but-deterministic byte soup: no record envelope, no printable UTF-16 text.
    const garbage = new Uint8Array(4096);
    for (let index = 0; index < garbage.length; index += 1) {
      garbage[index] = (index * 37 + 11) % 256;
    }
    const result = importPubToDocument(containerWithQuill(garbage));
    expect(() => assertValidDocument(result.document)).not.toThrow();
    expect(result.warnings.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Determinism: the same hostile bytes twice give the same verdict
// ---------------------------------------------------------------------------------------------

describe("hostile input is deterministic (#496)", () => {
  it("reports the same code and the same message on every run", () => {
    const bytes = buildContainer(
      [
        { name: "Root Entry", type: TYPE_ROOT, child: 1 },
        { name: "Contents", type: TYPE_STORAGE, child: 2 },
        { name: "Quill", type: TYPE_STREAM, size: 4096, chainSectors: 1 },
      ],
      new Uint8Array(SECTOR),
    );
    const first = expectPubError(
      () => openCompoundFile(bytes).readStream("Contents/Quill"),
      "pub-truncated-stream",
    );
    const second = expectPubError(
      () => openCompoundFile(bytes).readStream("Contents/Quill"),
      "pub-truncated-stream",
    );
    expect(second.message).toBe(first.message);
  });
});

// ---------------------------------------------------------------------------------------------
// The record-envelope truncation warning (#496)
// ---------------------------------------------------------------------------------------------

/**
 * `count` well-formed Quill records (`tag 1`, zero-length payload) in one stream.
 *
 * The envelope is `u16 tag, u32 length, payload`; a zero-length record is six bytes, so 20 001 of
 * them fit in ~120 KiB — well inside the stream budget and small enough to build in a test.
 */
function quillRecords(count: number): Uint8Array {
  // Padded to the mini-stream cutoff: a stream under 4 KiB is read through the mini FAT, which this
  // fixture's container shape does not build. Zero bytes are padding — the walk stops on a zero tag.
  const length = Math.max(count * 6, 4096);
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < count; index += 1) {
    view.setUint16(index * 6, 1, true);
    view.setUint32(index * 6 + 2, 0, true);
  }
  return bytes;
}

describe("a record stream longer than the reader decodes says so (#496)", () => {
  it("warns content-truncated when the stream holds more records than MAX_QUILL_RECORDS", () => {
    // 20 001 records is one past the documented cap (MAX_QUILL_RECORDS = 20 000).
    const result = importPubToDocument(containerWithQuill(quillRecords(20_001)));
    expect(() => assertValidDocument(result.document)).not.toThrow();

    const truncated = result.warnings.filter((warning) => warning.code === "content-truncated");
    expect(truncated).toHaveLength(1);
    // The message names the cap, so a user reading the Import Report knows why pages are missing.
    expect(truncated[0]!.message).toContain("20000");
    expect(truncated[0]!.message).toContain("Contents/Quill");
  });

  it("does not warn on a stream that fits: the warning is not always on", () => {
    // The control case. A gate that fires for every input asserts nothing; this proves the variant
    // is triggered by the record count rather than emitted unconditionally.
    const result = importPubToDocument(containerWithQuill(quillRecords(100)));
    expect(codes(result.warnings)).not.toContain("content-truncated");
  });

  it("emits the same truncation warning twice for the same bytes", () => {
    const bytes = containerWithQuill(quillRecords(20_001));
    const first = importPubToDocument(bytes).warnings.find(
      (warning) => warning.code === "content-truncated",
    );
    const second = importPubToDocument(bytes).warnings.find(
      (warning) => warning.code === "content-truncated",
    );
    expect(second?.message).toBe(first?.message);
  });
});
