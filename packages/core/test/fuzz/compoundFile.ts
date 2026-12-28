/**
 * Minimal MS-CFB (compound file) writer for the `.pub` fuzz suite (#652).
 *
 * Layout: directory sector(s) at 0, one FAT sector, then one contiguous run of stream sectors. Every
 * stream is padded past the 4096-byte mini-stream cutoff so it lives in the regular FAT, which is
 * the only chain this builder writes. `declaredSize` overrides the directory's size field without
 * changing the payload — that is how the budget cases ask for 2 GiB out of a 4 KiB file.
 *
 * The builder exists so mutations land on a container the reader really accepts: the fuzz loop needs
 * a seed that parses, not a hand-waved one.
 */

export const SECTOR = 512;
const FREE = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;
const FATSECT = 0xfffffffd;
const NOSTREAM = 0xffffffff;

/** Quill record tags the reader's envelope decoder understands. */
export const TAG_PAGE = 0x0001;
export const TAG_TEXT_FRAME = 0x0002;
export const TAG_RUN = 0x0003;

export interface CompoundStreamSpec {
  /** Storage to nest the stream in, e.g. `Contents`. Omitted means the root. */
  readonly storage?: string;
  readonly name: string;
  readonly bytes: Uint8Array;
  /** Directory size field when it must differ from the payload (the budget cases). */
  readonly declaredSize?: number;
}

interface DirectorySpec {
  readonly name: string;
  readonly type: number;
  readonly left?: number;
  readonly right?: number;
  readonly child?: number;
  readonly start?: number;
  readonly size?: number;
}

function utf16Units(name: string): number[] {
  const units: number[] = [];
  for (const character of name) units.push(character.charCodeAt(0));
  units.push(0);
  return units;
}

function writeDirectoryEntry(view: DataView, offset: number, entry: DirectorySpec): void {
  const units = utf16Units(entry.name);
  for (const [index, unit] of units.entries()) view.setUint16(offset + index * 2, unit, true);
  // Name length is the UTF-16 byte count including the terminator.
  view.setUint16(offset + 0x40, units.length * 2, true);
  view.setUint8(offset + 0x42, entry.type);
  view.setUint8(offset + 0x43, 1); // red-black colour: black
  view.setUint32(offset + 0x44, entry.left ?? NOSTREAM, true);
  view.setUint32(offset + 0x48, entry.right ?? NOSTREAM, true);
  view.setUint32(offset + 0x4c, entry.child ?? NOSTREAM, true);
  view.setUint32(offset + 0x74, entry.start ?? ENDOFCHAIN, true);
  view.setUint32(offset + 0x78, entry.size ?? 0, true);
  view.setUint32(offset + 0x7c, 0, true);
}

/** Builds a version-3 compound file whose streams are grouped under their storage. */
export function buildCompoundFile(streams: readonly CompoundStreamSpec[]): Uint8Array {
  const entries: DirectorySpec[] = [{ name: "Root Entry", type: 5 }];
  const storageNames = [...new Set(streams.map((stream) => stream.storage ?? ""))].filter(
    (name) => name !== "",
  );
  const directorySectors = Math.max(
    1,
    Math.ceil(((streams.length + storageNames.length + 1) * 128) / SECTOR),
  );
  if (directorySectors > 1) {
    throw new Error("test fixture: one directory sector holds every entry this builder writes");
  }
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
    entries.push({
      name: stream.name,
      type: 2,
      start: startSector,
      size: stream.declaredSize ?? payload.length,
    });
    const key = stream.storage ?? "";
    if (!firstChild.has(key)) firstChild.set(key, index);
    const previous = lastChild.get(key);
    if (previous !== undefined) entries[previous] = { ...entries[previous]!, right: index };
    lastChild.set(key, index);
  }
  for (const key of firstChild.keys()) {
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

  // -- Header --------------------------------------------------------------------------------
  for (const [index, byte] of [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].entries()) {
    view.setUint8(index, byte);
  }
  view.setUint16(0x18, 0x003e, true); // minor version
  view.setUint16(0x1a, 3, true); // major version 3 (512-byte sectors)
  view.setUint16(0x1c, 0xfffe, true); // little-endian
  view.setUint16(0x1e, 9, true); // sectorShift: 2^9 = 512
  view.setUint16(0x20, 6, true); // miniSectorShift: 64
  view.setUint32(0x28, 0, true); // directory sector count (0 for version 3)
  view.setUint32(0x2c, 1, true); // FAT sector count
  view.setUint32(0x30, 0, true); // first directory sector
  view.setUint32(0x38, 4096, true); // mini-stream cutoff
  view.setUint32(0x3c, ENDOFCHAIN, true); // first mini FAT sector (none)
  view.setUint32(0x40, 0, true); // mini FAT sector count
  view.setUint32(0x44, ENDOFCHAIN, true); // first DIFAT sector (none)
  view.setUint32(0x48, 0, true); // DIFAT sector count
  for (let entry = 0; entry < 109; entry += 1) {
    view.setUint32(0x4c + entry * 4, entry === 0 ? fatSector : FREE, true);
  }

  // -- FAT -----------------------------------------------------------------------------------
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

  // -- Directory -----------------------------------------------------------------------------
  for (const [index, entry] of entries.entries()) {
    writeDirectoryEntry(
      view,
      sectorOffset(Math.floor((index * 128) / SECTOR)) + ((index * 128) % SECTOR),
      entry,
    );
  }

  // -- Stream sectors ------------------------------------------------------------------------
  let sector = dataStart;
  for (const payload of payloads) {
    bytes.set(payload, sectorOffset(sector));
    sector += Math.ceil(payload.length / SECTOR);
  }
  return bytes;
}

/** One envelope record: `u16 tag, u32 payload length, payload` (see `pubImport.ts`). */
export function encodeRecords(
  records: readonly { readonly tag: number; readonly payload: Uint8Array }[],
): Uint8Array {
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

export function pageRecord(
  widthPt: number,
  heightPt: number,
): { tag: number; payload: Uint8Array } {
  const payload = new Uint8Array(8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, Math.round(widthPt * 100), true);
  view.setUint32(4, Math.round(heightPt * 100), true);
  return { tag: TAG_PAGE, payload };
}

export function frameRecord(
  x: number,
  y: number,
  width: number,
  height: number,
): { tag: number; payload: Uint8Array } {
  const payload = new Uint8Array(16);
  const view = new DataView(payload.buffer);
  view.setInt32(0, Math.round(x * 100), true);
  view.setInt32(4, Math.round(y * 100), true);
  view.setInt32(8, Math.round(width * 100), true);
  view.setInt32(12, Math.round(height * 100), true);
  return { tag: TAG_TEXT_FRAME, payload };
}

export function runRecord(text: string): { tag: number; payload: Uint8Array } {
  const encoded = new TextEncoder().encode(text);
  const payload = new Uint8Array(6 + encoded.length * 2);
  const view = new DataView(payload.buffer);
  view.setUint8(0, 0x01); // bold, so the reader has a formatting branch to take
  view.setUint16(1, 48, true); // 12 pt in quarter-points
  view.setUint8(3, 17);
  view.setUint8(4, 17);
  view.setUint8(5, 17);
  for (let index = 0; index < encoded.length; index += 1) {
    payload[6 + index * 2] = encoded[index]!;
    payload[6 + index * 2 + 1] = 0;
  }
  return { tag: TAG_RUN, payload };
}

/** A one-page sample `.pub` a real Publisher write would resemble closely enough to mutate. */
export function samplePub(): Uint8Array {
  return buildCompoundFile([
    {
      storage: "Contents",
      name: "Quill",
      bytes: encodeRecords([
        pageRecord(612, 792),
        frameRecord(72, 72, 468, 180),
        runRecord("Hello Publisher"),
      ]),
    },
  ]);
}

/**
 * Offsets the reader parses as fields: the header's magic and geometry, each sector start, and each
 * 128-byte directory record with its type/child/start/size fields.
 */
export function compoundBoundaries(bytes: Uint8Array): number[] {
  const offsets = [
    0, 2, 4, 6, 8, 0x18, 0x1a, 0x1c, 0x1e, 0x20, 0x28, 0x2c, 0x30, 0x38, 0x3c, 0x40, 0x44, 0x48,
  ];
  for (let sector = 0; (sector + 1) * SECTOR < bytes.length; sector += 1) {
    offsets.push(sector * SECTOR + SECTOR);
  }
  const directoryBytes = Math.min(bytes.length, SECTOR);
  for (let offset = 0; offset + 128 <= directoryBytes; offset += 128) {
    offsets.push(offset, offset + 0x40, offset + 0x42, offset + 0x44, offset + 0x48, offset + 0x4c);
    offsets.push(offset + 0x74, offset + 0x78, offset + 0x7c);
  }
  return offsets;
}
