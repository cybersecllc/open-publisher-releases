/**
 * A real legacy Microsoft Publisher (MS-CFB) file, written byte by byte, for the editor-side import
 * tests (issue #497).
 *
 * The UI tests need a `.pub` the *importer* accepts, not a mock of the importer: this builder writes
 * the compound-file header, FAT, one directory sector and the stream sectors, so the bytes that
 * reach `importPubToDocument` through a real `<input type=\"file\">` are the same shape a real
 * Publisher file has. It is shared by the Vitest suite (no DOM) and the Playwright spec (real
 * browser upload) so both cover exactly one fixture.
 *
 * Deliberately small: one page, one text frame, one bold run, plus the two constructs that produce
 * warnings (a WordArt record and a stream that is not page content) when asked for.
 */

const SECTOR = 512;
const FREE = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;
const FATSECT = 0xfffffffd;
const NOSTREAM = 0xffffffff;

const TAG_PAGE = 0x0001;
const TAG_TEXT_FRAME = 0x0002;
const TAG_RUN = 0x0003;
const TAG_WORDART = 0x0005;

export interface LegacyPubOptions {
  /** Text carried by the single text frame. */
  readonly text?: string;
  /** Adds a WordArt record, which the importer reports as `wordart-unsupported` and drops. */
  readonly wordArt?: boolean;
  /**
   * Adds a stream that holds no page content, under its own `Pictures` storage. The importer reports
   * it as `stream-ignored`, which is the second warning the report dialog has to list.
   */
  readonly extraStream?: string;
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

interface StreamSpec {
  readonly storage?: string;
  readonly name: string;
  readonly bytes: Uint8Array;
}

function utf16Name(name: string): number[] {
  const units: number[] = [];
  for (const character of name) units.push(character.charCodeAt(0));
  units.push(0);
  return units;
}

function writeDirectoryEntry(view: DataView, offset: number, entry: DirectorySpec): void {
  const units = utf16Name(entry.name);
  for (const [index, unit] of units.entries()) {
    view.setUint16(offset + index * 2, unit, true);
  }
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

/** A version-3 compound file; every stream is padded past 4096 bytes so it lives in the FAT. */
function buildCompoundFile(streams: readonly StreamSpec[]): Uint8Array {
  const entries: DirectorySpec[] = [{ name: "Root Entry", type: 5 }];
  const storageNames = [...new Set(streams.map((stream) => stream.storage ?? ""))].filter(
    (name) => name !== "",
  );
  const directorySectors = Math.max(
    1,
    Math.ceil(((streams.length + storageNames.length + 1) * 128) / SECTOR),
  );
  const fatSector = directorySectors;
  const dataStart = fatSector + 1;
  const storageIndex = new Map<string, number>();
  const firstChild = new Map<string, number>();
  const lastChild = new Map<string, number>();
  const payloads: Uint8Array[] = [];
  let dataSectors = 0;

  for (const stream of streams) {
    const payload = new Uint8Array(
      Math.max(4096, Math.ceil(stream.bytes.length / SECTOR) * SECTOR),
    );
    payload.set(stream.bytes);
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
  const firstStorage = storageIndex.values().next();
  const rootChild = firstStorage.done === true ? firstChild.get("") : firstStorage.value;
  entries[0] = { ...entries[0]!, child: rootChild };
  const storages = [...storageIndex.values()];
  for (let index = 1; index < storages.length; index += 1) {
    const previous = storages[index - 1]!;
    entries[previous] = { ...entries[previous]!, right: storages[index]! };
  }

  const totalSectors = dataStart + dataSectors;
  const bytes = new Uint8Array(SECTOR + totalSectors * SECTOR);
  const view = new DataView(bytes.buffer);
  const sectorOffset = (sector: number): number => (sector + 1) * SECTOR;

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
    view.setUint32(0x4c + entry * 4, entry === 0 ? fatSector : FREE, true);
  }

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

  for (const [index, entry] of entries.entries()) {
    const sector = Math.floor((index * 128) / SECTOR);
    const withinSector = (index * 128) % SECTOR;
    if (sector >= directorySectors) break;
    writeDirectoryEntry(view, sectorOffset(sector) + withinSector, entry);
  }

  let sector = dataStart;
  for (const payload of payloads) {
    bytes.set(payload, sectorOffset(sector));
    sector += Math.ceil(payload.length / SECTOR);
  }
  return bytes;
}

interface QuillRecord {
  readonly tag: number;
  readonly payload: Uint8Array;
}

function encodeRecords(records: readonly QuillRecord[]): Uint8Array {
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

function pageRecord(widthPt: number, heightPt: number): QuillRecord {
  const payload = new Uint8Array(8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, Math.round(widthPt * 100), true);
  view.setUint32(4, Math.round(heightPt * 100), true);
  return { tag: TAG_PAGE, payload };
}

function frameRecord(x: number, y: number, width: number, height: number): QuillRecord {
  const payload = new Uint8Array(16);
  const view = new DataView(payload.buffer);
  view.setInt32(0, Math.round(x * 100), true);
  view.setInt32(4, Math.round(y * 100), true);
  view.setInt32(8, Math.round(width * 100), true);
  view.setInt32(12, Math.round(height * 100), true);
  return { tag: TAG_TEXT_FRAME, payload };
}

function runRecord(text: string, sizePt = 18): QuillRecord {
  const encoded = new TextEncoder().encode(text);
  const utf16 = new Uint8Array(encoded.length * 2);
  for (let index = 0; index < encoded.length; index += 1) {
    utf16[index * 2] = encoded[index] ?? 0;
    utf16[index * 2 + 1] = 0;
  }
  const payload = new Uint8Array(6 + utf16.length);
  const view = new DataView(payload.buffer);
  view.setUint8(0, 0x01); // bold
  view.setUint16(1, Math.round(sizePt * 4), true);
  view.setUint8(3, 17);
  view.setUint8(4, 17);
  view.setUint8(5, 17);
  payload.set(utf16, 6);
  return { tag: TAG_RUN, payload };
}

/** A one-page `.pub` holding one text frame; optionally with a WordArt record and a stray stream. */
export function legacyPubBytes(options: LegacyPubOptions = {}): Uint8Array {
  const records: QuillRecord[] = [
    pageRecord(612, 792),
    frameRecord(72, 72, 468, 180),
    runRecord(options.text ?? "Hello Publisher"),
  ];
  if (options.wordArt === true) {
    records.push({ tag: TAG_WORDART, payload: new Uint8Array(12) });
  }
  const streams: StreamSpec[] = [
    { storage: "Contents", name: "Quill", bytes: encodeRecords(records) },
  ];
  if (options.extraStream !== undefined) {
    streams.push({ storage: "Pictures", name: options.extraStream, bytes: new Uint8Array(8) });
  }
  return buildCompoundFile(streams);
}

/**
 * Bytes the importer must refuse: shorter than the 512-byte compound-file header, which is the
 * `pub-truncated-header` case — what a user sees when a `.pub` was cut off by a failed copy.
 */
export function corruptLegacyPubBytes(): Uint8Array {
  return new Uint8Array(100).fill(0x41);
}
