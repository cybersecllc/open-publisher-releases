/**
 * Legacy `.pub` -> `.opub` conversion (#496, M10.3a).
 *
 * The fixture is a real MS-CFB container written byte by byte in this file — header, FAT, one
 * directory sector and the stream sectors — so the reader is exercised against the format it
 * claims to read rather than against a mock. No new dependency, and every corrupt-input case is
 * produced by mutating one field of that builder, which is the only way to know the refusal comes
 * from the check under test and not from a fixture that was already malformed.
 */
import { describe, expect, it } from "vitest";

import { assertValidDocument } from "@opub/core";

import {
  importPubToDocument,
  MAX_PUB_FILE_BYTES,
  openCompoundFile,
  PubImportError,
  type PubImportWarningCode,
} from "@opub/core";

const SECTOR = 512;
const FREE = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;
const FATSECT = 0xfffffffd;
const NOSTREAM = 0xffffffff;

/** The Quill record tags the reader's envelope decoder understands. */
const TAG_PAGE = 0x0001;
const TAG_TEXT_FRAME = 0x0002;
const TAG_RUN = 0x0003;
const TAG_WORDART = 0x0005;

function utf16Name(name: string): number[] {
  const units: number[] = [];
  for (const character of name) units.push(character.charCodeAt(0));
  units.push(0);
  return units;
}

interface DirectorySpec {
  readonly name: string;
  /** 1 storage, 2 stream, 5 root. */
  readonly type: number;
  readonly left?: number;
  readonly right?: number;
  readonly child?: number;
  readonly start?: number;
  readonly size?: number;
}

function writeDirectoryEntry(view: DataView, offset: number, entry: DirectorySpec): void {
  const units = utf16Name(entry.name);
  for (const [index, unit] of units.entries()) {
    view.setUint16(offset + index * 2, unit, true);
  }
  // Name length is the UTF-16 byte count *including* the terminator.
  view.setUint16(offset + 0x40, units.length * 2, true);
  view.setUint8(offset + 0x42, entry.type);
  view.setUint8(offset + 0x43, 1); // black
  view.setUint32(offset + 0x44, entry.left ?? NOSTREAM, true);
  view.setUint32(offset + 0x48, entry.right ?? NOSTREAM, true);
  view.setUint32(offset + 0x4c, entry.child ?? NOSTREAM, true);
  view.setUint32(offset + 0x74, entry.start ?? ENDOFCHAIN, true);
  view.setUint32(offset + 0x78, entry.size ?? 0, true);
  view.setUint32(offset + 0x7c, 0, true);
}

/**
 * A version-3 compound file whose directory holds one optional storage level, each stream padded
 * past 4096 bytes so it lives in the regular FAT rather than the mini stream.
 */
function buildCompoundFile(
  streams: readonly {
    readonly storage?: string;
    readonly name: string;
    readonly bytes: Uint8Array;
    /** Keep the declared size exact (used for the zero-length stream case). */
    readonly exactSize?: boolean;
  }[],
): Uint8Array {
  // -- Directory model: root -> storages -> their streams (siblings chained by `right`) ------
  const entries: DirectorySpec[] = [{ name: "Root Entry", type: 5 }];
  const storageNames = [...new Set(streams.map((stream) => stream.storage ?? ""))].filter(
    (name) => name !== "",
  );
  const directorySectors = Math.max(
    1,
    Math.ceil(((streams.length + storageNames.length + 1) * 128) / SECTOR),
  );
  // The directory occupies sectors 0..directorySectors-1, the FAT the next, streams after that.
  const fatSector = directorySectors;
  const dataStart = fatSector + 1;
  const storageIndex = new Map<string, number>();
  const firstChild = new Map<string, number>();
  const lastChild = new Map<string, number>();
  const payloads: Uint8Array[] = [];
  let dataSectors = 0;

  for (const stream of streams) {
    const payload =
      stream.exactSize === true
        ? stream.bytes
        : new Uint8Array(Math.max(4096, Math.ceil(stream.bytes.length / SECTOR) * SECTOR));
    if (stream.exactSize !== true) payload.set(stream.bytes);
    payloads.push(payload);
    const startSector = dataStart + dataSectors;
    dataSectors += Math.ceil(payload.length / SECTOR);
    const index = entries.length;
    entries.push({ name: stream.name, type: 2, start: startSector, size: payload.length });
    const key = stream.storage ?? "";
    if (!firstChild.has(key)) firstChild.set(key, index);
    const previous = lastChild.get(key);
    if (previous !== undefined) entries[previous] = { ...entries[previous]!, right: index };
    lastChild.set(key, index);
  }
  for (const [key] of firstChild) {
    if (key === "") continue;
    const index = entries.length;
    storageIndex.set(key, index);
    entries.push({ name: key, type: 1, child: firstChild.get(key) });
  }
  // Root's child: the first storage if there is one, otherwise the first root-level stream.
  const firstStorage = storageIndex.values().next();
  const rootChild = firstStorage.done === true ? firstChild.get("") : firstStorage.value;
  entries[0] = { ...entries[0]!, child: rootChild };
  // Storages are siblings under the root, so chain them the same way.
  const storages = [...storageIndex.values()];
  for (let index = 1; index < storages.length; index += 1) {
    const previous = storages[index - 1]!;
    entries[previous] = { ...entries[previous]!, right: storages[index]! };
  }

  const totalSectors = dataStart + dataSectors;
  const bytes = new Uint8Array(SECTOR + totalSectors * SECTOR);
  const view = new DataView(bytes.buffer);
  const sectorOffset = (sector: number): number => (sector + 1) * SECTOR;

  // -- Header ------------------------------------------------------------------------------
  for (const [index, byte] of [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].entries()) {
    view.setUint8(index, byte);
  }
  view.setUint16(0x18, 0x003e, true); // minor version
  view.setUint16(0x1a, 3, true); // major version 3 (512-byte sectors)
  view.setUint16(0x1c, 0xfffe, true); // little-endian byte-order mark
  view.setUint16(0x1e, 9, true); // sectorShift: 2^9 = 512
  view.setUint16(0x20, 6, true); // miniSectorShift: 64
  view.setUint32(0x28, 0, true); // directory sector count (0 for version 3)
  view.setUint32(0x2c, 1, true); // FAT sector count
  view.setUint32(0x30, 0, true); // first directory sector
  view.setUint32(0x34, 0, true); // transaction signature
  view.setUint32(0x38, 4096, true); // mini-stream cutoff
  view.setUint32(0x3c, ENDOFCHAIN, true); // first mini FAT sector (none)
  view.setUint32(0x40, 0, true); // mini FAT sector count
  view.setUint32(0x44, ENDOFCHAIN, true); // first DIFAT sector (none)
  view.setUint32(0x48, 0, true); // DIFAT sector count
  for (let entry = 0; entry < 109; entry += 1) {
    // This minimal fixture keeps the FAT at sector 1 so sector 0 can hold the directory. Real
    // Microsoft Publisher files put their first FAT sector at sector 0 and the directory at 1 —
    // `test/pub-real-fixtures.test.ts` covers that layout against genuine files.
    view.setUint32(0x4c + entry * 4, entry === 0 ? fatSector : FREE, true);
  }

  // -- FAT (sector 1) ----------------------------------------------------------------------
  const fat = new Uint32Array(SECTOR / 4).fill(FREE);
  for (let index = 0; index < directorySectors; index += 1) {
    fat[index] = index === directorySectors - 1 ? ENDOFCHAIN : index + 1;
  }
  fat[fatSector] = FATSECT;
  for (let index = 0; index < dataSectors; index += 1) {
    const sector = dataStart + index;
    fat[sector] = index === dataSectors - 1 ? ENDOFCHAIN : sector + 1;
  }
  for (const [index, value] of fat.entries()) {
    view.setUint32(sectorOffset(fatSector) + index * 4, value, true);
  }

  // -- Directory (sector 0) ----------------------------------------------------------------
  for (const [index, entry] of entries.entries()) {
    const sector = Math.floor((index * 128) / SECTOR);
    const withinSector = (index * 128) % SECTOR;
    if (sector >= directorySectors) break;
    writeDirectoryEntry(view, sectorOffset(sector) + withinSector, entry);
  }

  // -- Stream sectors ---------------------------------------------------------------------
  let sector = dataStart;
  for (const payload of payloads) {
    bytes.set(payload, sectorOffset(sector));
    sector += Math.ceil(payload.length / SECTOR);
  }
  return bytes;
}

interface Record {
  readonly tag: number;
  readonly payload: Uint8Array;
}

function encodeRecords(records: readonly Record[]): Uint8Array {
  const total = records.reduce((sum, record) => sum + 6 + record.payload.length, 0);
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  let offset = 0;
  for (const record of records) {
    view.setUint16(offset, record.tag, true);
    view.setUint32(offset + 2, record.payload.length, true);
    bytes.set(record.payload, offset + 6);
    offset += 6 + record.payload.length;
  }
  return bytes;
}

function pageRecord(widthPt: number, heightPt: number): Record {
  const payload = new Uint8Array(8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, Math.round(widthPt * 100), true);
  view.setUint32(4, Math.round(heightPt * 100), true);
  return { tag: TAG_PAGE, payload };
}

function frameRecord(x: number, y: number, width: number, height: number): Record {
  const payload = new Uint8Array(16);
  const view = new DataView(payload.buffer);
  view.setInt32(0, Math.round(x * 100), true);
  view.setInt32(4, Math.round(y * 100), true);
  view.setInt32(8, Math.round(width * 100), true);
  view.setInt32(12, Math.round(height * 100), true);
  return { tag: TAG_TEXT_FRAME, payload };
}

function runRecord(
  text: string,
  options: {
    readonly bold?: boolean;
    readonly sizePt?: number;
    readonly color?: [number, number, number];
  } = {},
): Record {
  const encoded = new TextEncoder().encode(text);
  const utf16 = new Uint8Array(encoded.length * 2);
  for (let index = 0; index < encoded.length; index += 1) {
    utf16[index * 2] = encoded[index] ?? 0;
    utf16[index * 2 + 1] = 0;
  }
  const payload = new Uint8Array(6 + utf16.length);
  const view = new DataView(payload.buffer);
  view.setUint8(0, options.bold === true ? 0x01 : 0x00);
  view.setUint16(1, Math.round((options.sizePt ?? 12) * 4), true);
  const color = options.color ?? [17, 17, 17];
  view.setUint8(3, color[0]);
  view.setUint8(4, color[1]);
  view.setUint8(5, color[2]);
  payload.set(utf16, 6);
  return { tag: TAG_RUN, payload };
}

/** A one-page document with one text frame holding one bold run. */
function samplePub(options: { readonly wordart?: boolean } = {}): Uint8Array {
  const records: Record[] = [
    pageRecord(612, 792),
    frameRecord(72, 72, 468, 180),
    runRecord("Hello Publisher", { bold: true, sizePt: 18 }),
  ];
  if (options.wordart === true) {
    records.push({ tag: TAG_WORDART, payload: new Uint8Array(12) });
  }
  return buildCompoundFile([{ storage: "Contents", name: "Quill", bytes: encodeRecords(records) }]);
}

function codes(warnings: readonly { code: PubImportWarningCode }[]): PubImportWarningCode[] {
  return warnings.map((warning) => warning.code);
}

function expectPubError(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PubImportError);
    expect((error as PubImportError).pubCode).toBe(code);
    return;
  }
  throw new Error(`expected a PubImportError with code ${code}, but nothing was thrown`);
}

describe("compound-file reader (#496)", () => {
  it("reads the Contents/Quill stream out of a well-formed container", () => {
    const bytes = samplePub();
    const container = openCompoundFile(bytes);
    expect(container.readStream("Contents/Quill")).toBeDefined();
    expect(container.readStream("contents/quill")?.length).toBeGreaterThanOrEqual(4096);
    // Case-insensitive lookup, like the container itself.
    expect(container.streams().map((stream) => stream.path)).toEqual(["Contents/Quill"]);
  });

  it("refuses a file shorter than the 512-byte header", () => {
    expectPubError(() => openCompoundFile(new Uint8Array(100)), "pub-truncated-header");
  });

  it("refuses a file without the compound-file signature", () => {
    const bytes = new Uint8Array(2048);
    expectPubError(() => openCompoundFile(bytes), "pub-not-compound-file");
  });

  it("refuses an impossible sector size", () => {
    const bytes = samplePub();
    // sectorShift 8 = 256-byte sectors, which no version defines.
    new DataView(bytes.buffer).setUint16(0x1e, 8, true);
    expectPubError(() => openCompoundFile(bytes), "pub-bad-sector-size");
  });

  it("refuses an undefined major version", () => {
    const bytes = samplePub();
    new DataView(bytes.buffer).setUint16(0x1a, 7, true);
    expectPubError(() => openCompoundFile(bytes), "pub-unsupported-version");
  });

  it("refuses a FAT chain that loops instead of ending", () => {
    const bytes = samplePub();
    // Point the first data sector back at itself: the chain never reaches ENDOFCHAIN.
    // Directory is one sector, the FAT the next, so the first stream sector is 2; point it at itself.
    new DataView(bytes.buffer).setUint32(2 * SECTOR + 2 * 4, 2, true);
    // The stream chain is followed when the stream is read, not when the header is parsed.
    expectPubError(() => importPubToDocument(bytes), "pub-cyclic-sector-chain");
  });

  it("refuses a FAT sector number past the end of the file", () => {
    const bytes = samplePub();
    new DataView(bytes.buffer).setUint32(0x4c, 4000, true);
    expectPubError(() => openCompoundFile(bytes), "pub-corrupt-fat");
  });

  it("never allocates from a declared size: input over the cap is refused unread", () => {
    const bytes = new Uint8Array(MAX_PUB_FILE_BYTES + 1);
    expectPubError(() => importPubToDocument(bytes), "pub-too-large");
    // The per-call ceiling can only lower the cap, never raise it.
    expectPubError(() => importPubToDocument(samplePub(), { maxBytes: 1024 }), "pub-too-large");
  });
});

describe("importPubToDocument (#496)", () => {
  it("converts pages, frames and run styles into a schema-valid document", () => {
    const result = importPubToDocument(samplePub(), { title: "Autumn newsletter" });
    expect(() => assertValidDocument(result.document)).not.toThrow();
    expect(result.document.title).toBe("Autumn newsletter");
    expect(result.document.pageSetup.widthPt).toBe(612);
    expect(result.document.pageSetup.heightPt).toBe(792);
    expect(result.document.pages).toHaveLength(1);

    const frame = result.document.pages[0]?.objects[0];
    expect(frame?.type).toBe("text");
    expect(frame?.x).toBe(72);
    expect(frame?.y).toBe(72);
    expect(frame?.width).toBe(468);

    const storyId = frame?.type === "text" ? frame.storyId : "";
    const story = storyId === "" ? undefined : result.document.stories[storyId];
    expect(story?.paragraphs[0]?.runs[0]?.text).toBe("Hello Publisher");
    expect(story?.paragraphs[0]?.runs[0]?.fontWeight).toBe(700);
    expect(story?.paragraphs[0]?.runs[0]?.fontSizePt).toBe(18);
    expect(result.warnings).toEqual([]);
    expect(result.assets).toEqual({});
  });

  it("is a pure function of the bytes: converting twice gives identical documents", () => {
    const first = importPubToDocument(samplePub(), { title: "Same" });
    const second = importPubToDocument(samplePub(), { title: "Same" });
    expect(JSON.stringify(second.document)).toBe(JSON.stringify(first.document));
    expect(second.warnings).toEqual(first.warnings);
  });

  it("reports WordArt as a warning and keeps the rest of the page", () => {
    const result = importPubToDocument(samplePub({ wordart: true }));
    expect(codes(result.warnings)).toContain("wordart-unsupported");
    expect(result.document.pages[0]?.objects).toHaveLength(1);
  });

  it("falls back to a text scan when the stream is not in the record envelope", () => {
    const text = "Plain Publisher text without a record envelope";
    const bytes = new Uint8Array(4096);
    for (const [index, character] of [...text].entries()) {
      bytes[index * 2] = character.charCodeAt(0);
      bytes[index * 2 + 1] = 0;
    }
    const result = importPubToDocument(
      buildCompoundFile([{ storage: "Contents", name: "Quill", bytes }]),
    );
    expect(codes(result.warnings)).toContain("page-structure-unknown");
    const storyIds = Object.keys(result.document.stories);
    expect(storyIds.length).toBeGreaterThan(0);
    const texts = storyIds.flatMap((id) =>
      (result.document.stories[id]?.paragraphs ?? []).flatMap((paragraph) =>
        paragraph.runs.map((run) => run.text),
      ),
    );
    expect(texts.join(" ")).toContain("Plain Publisher text");
  });

  it("warns about streams that are not page content instead of guessing", () => {
    const bytes = buildCompoundFile([
      { storage: "Contents", name: "Quill", bytes: encodeRecords([pageRecord(612, 792)]) },
      { storage: "Data", name: "Thumbnail", bytes: new Uint8Array(64) },
    ]);
    const result = importPubToDocument(bytes);
    expect(codes(result.warnings)).toContain("stream-ignored");
    expect(result.document.pages).toHaveLength(1);
  });

  it("refuses a container with no page-content stream at all", () => {
    const bytes = buildCompoundFile([
      { storage: "Pictures", name: "Item", bytes: encodeRecords([pageRecord(612, 792)]) },
    ]);
    expectPubError(() => importPubToDocument(bytes), "pub-missing-content-stream");
  });

  it("refuses a zero-length content stream rather than returning an empty document", () => {
    const bytes = buildCompoundFile([
      { storage: "Contents", name: "Quill", bytes: new Uint8Array(0), exactSize: true },
    ]);
    expectPubError(() => importPubToDocument(bytes), "pub-empty-content-stream");
  });

  it("does not invent content for an all-zero content stream", () => {
    // Unparseable and text-free: the page comes across with no objects and says why.
    const bytes = buildCompoundFile([
      { storage: "Contents", name: "Quill", bytes: new Uint8Array(4096) },
    ]);
    const result = importPubToDocument(bytes);
    expect(result.document.pages[0]?.objects).toEqual([]);
    expect(codes(result.warnings)).toContain("page-structure-unknown");
  });
});
