/**
 * A minimal ZIP writer (store method, no compression) for the per-record PDF bundle.
 *
 * fflate is only a root dev dependency, so the web app cannot import it (pnpm's workspace layout
 * would not resolve it from `apps/web`). This writer produces a standards-compliant archive that
 * every unzip tool, `fflate.unzipSync` and Playwright's download reader can open. PDFs are already
 * compressed, so storing them costs nothing.
 *
 * The DOS timestamp is fixed at 1980-01-01 so the same input always produces the same bytes — the
 * bundle is reproducible and its test can compare sizes/CRCs without mocking the clock.
 */

/** One file to add to the archive. */
export interface ZipEntry {
  readonly name: string;
  readonly bytes: Uint8Array;
}

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL = 0x06054b50;
const VERSION = 20;
/** Bit 11: file names are UTF-8. */
const UTF8_FLAG = 0x0800;
const STORE_METHOD = 0;
/** 1980-01-01 00:00 in DOS date/time format. */
const DOS_TIME = 0;
const DOS_DATE = 0x0021;

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** CRC-32 of `bytes`, as the ZIP format defines it. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface WrittenEntry {
  readonly name: Uint8Array;
  readonly bytes: Uint8Array;
  readonly crc: number;
  readonly offset: number;
}

/**
 * Builds a ZIP archive from `entries`, in order.
 *
 * Entry names must be unique and non-empty; duplicates are rejected because an extractor would
 * silently overwrite one record's PDF with another's.
 */
export function zipStore(entries: readonly ZipEntry[]): Uint8Array {
  if (entries.length === 0) throw new Error("A ZIP needs at least one file.");
  const encoder = new TextEncoder();
  const seen = new Set<string>();
  const written: WrittenEntry[] = [];
  let offset = 0;

  for (const entry of entries) {
    if (entry.name === "") throw new Error("ZIP entry names cannot be empty.");
    if (seen.has(entry.name)) throw new Error(`Duplicate ZIP entry “${entry.name}”.`);
    seen.add(entry.name);

    const name = encoder.encode(entry.name);
    const crc = crc32(entry.bytes);
    written.push({ name, bytes: entry.bytes, crc, offset });
    offset += 30 + name.length + entry.bytes.length;
  }

  const centralSize = written.reduce((sum, entry) => sum + 46 + entry.name.length, 0);
  const total = offset + centralSize + 22;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let cursor = 0;

  for (const entry of written) {
    view.setUint32(cursor, LOCAL_HEADER, true);
    view.setUint16(cursor + 4, VERSION, true);
    view.setUint16(cursor + 6, UTF8_FLAG, true);
    view.setUint16(cursor + 8, STORE_METHOD, true);
    view.setUint16(cursor + 10, DOS_TIME, true);
    view.setUint16(cursor + 12, DOS_DATE, true);
    view.setUint32(cursor + 14, entry.crc, true);
    view.setUint32(cursor + 18, entry.bytes.length, true);
    view.setUint32(cursor + 22, entry.bytes.length, true);
    view.setUint16(cursor + 26, entry.name.length, true);
    view.setUint16(cursor + 28, 0, true);
    out.set(entry.name, cursor + 30);
    cursor += 30 + entry.name.length;
    out.set(entry.bytes, cursor);
    cursor += entry.bytes.length;
  }

  const centralStart = cursor;
  for (const entry of written) {
    view.setUint32(cursor, CENTRAL_HEADER, true);
    view.setUint16(cursor + 4, VERSION, true);
    view.setUint16(cursor + 6, VERSION, true);
    view.setUint16(cursor + 8, UTF8_FLAG, true);
    view.setUint16(cursor + 10, STORE_METHOD, true);
    view.setUint16(cursor + 12, DOS_TIME, true);
    view.setUint16(cursor + 14, DOS_DATE, true);
    view.setUint32(cursor + 16, entry.crc, true);
    view.setUint32(cursor + 20, entry.bytes.length, true);
    view.setUint32(cursor + 24, entry.bytes.length, true);
    view.setUint16(cursor + 28, entry.name.length, true);
    view.setUint16(cursor + 30, 0, true);
    view.setUint16(cursor + 32, 0, true);
    view.setUint16(cursor + 34, 0, true);
    view.setUint16(cursor + 36, 0, true);
    view.setUint32(cursor + 38, 0, true);
    view.setUint32(cursor + 42, entry.offset, true);
    out.set(entry.name, cursor + 46);
    cursor += 46 + entry.name.length;
  }

  view.setUint32(cursor, END_OF_CENTRAL, true);
  view.setUint16(cursor + 4, 0, true);
  view.setUint16(cursor + 6, 0, true);
  view.setUint16(cursor + 8, written.length, true);
  view.setUint16(cursor + 10, written.length, true);
  view.setUint32(cursor + 12, centralSize, true);
  view.setUint32(cursor + 16, centralStart, true);
  view.setUint16(cursor + 20, 0, true);

  return out;
}
