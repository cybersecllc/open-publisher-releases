/**
 * Legacy Microsoft Publisher (`.pub`) import — best-effort `.pub` → `.opub` document conversion
 * (M10.3a, issue #496; `docs/SPEC.md` §6.3).
 *
 * A `.pub` is an OLE **Compound File Binary** container (MS-CFB): a 512-byte header, a FAT that
 * chains fixed-size sectors, one directory of storages and streams, and a second, smaller FAT for
 * streams under 4 KiB. The layout the container carries is Microsoft's Quill format, which is
 * undocumented and differs between Publisher releases. This module is therefore two clearly
 * separated layers, and the split is the point:
 *
 * 1. **The container reader** ({@link CompoundFile}) is complete and defensive. It validates the
 *    header (signature, byte order, version, sector and mini-sector sizes, the mini-stream cutoff),
 *    walks the FAT, the DIFAT and the directory, and extracts a stream by path. Everything a hostile
 *    or corrupt file can do — truncate, lie about a sector size, point a chain at itself, declare a
 *    sector that is not in the file — becomes a {@link PubImportError} with a stable kebab-case
 *    code. Nothing here allocates from a number the file declares before that number is bounded by
 *    {@link MAX_PUB_FILE_BYTES}, nothing throws a raw `Error`, and there is no filesystem or network
 *    access: the reader takes bytes and returns bytes.
 *
 * 2. **The Quill decode + conversion** ({@link importPubToDocument}) is explicitly best-effort.
 *    Publisher's object records are not a published format, so the importer understands a small,
 *    documented record envelope (a 2-byte tag, a 4-byte little-endian payload length, then the
 *    payload) for the constructs it can map — pages, text frames, styled runs and raster images —
 *    and reports everything else as a {@link PubImportWarning}: WordArt, real OLE objects,
 *    gradient/pattern fills, unembeddable image formats, and any record tag it does not know. When
 *    a stream does not follow that envelope at all it falls back to scanning printable UTF-16LE
 *    text, warns `page-structure-unknown`, and still produces a valid document.
 *
 *    **That envelope is provisional.** There is no real-world `.pub` in this repository yet (an
 *    operator-supplied sample is the follow-up on #496), so the record tags below are the shape the
 *    pipeline was written against, verified against a synthesized container, and expected to be
 *    corrected the first time a genuine file is available. The container reader does not depend on
 *    them, and neither does the promise below.
 *
 * The promise the public entry point keeps: it either returns a document that `parseDocument`
 * accepts **and** `assertValidDocument` clears (plus the asset bytes it declares, each hashed with
 * the in-package `sha256Hex`), or it throws a {@link PubImportError}. A partially valid document is
 * never returned, so a caller can hand the result straight to `serializeOpub`.
 *
 * Pure and browser-safe: no `node:` imports, no DOM, no I/O, nothing measured or laid out here —
 * positions come out of the file and are in points (1 in = 72 pt), the canonical unit.
 */
import { OpubError, sha256Hex, type OpubErrorCode } from "./opub.js";
import type { AssetEntry, Document, DocumentInput } from "./schema.js";
import { parseDocument } from "./schema.js";
import { assertValidDocument } from "./invariants.js";

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/**
 * Stable codes for every way a legacy `.pub` file can be refused.
 *
 * They are kept in their own union rather than added to `OpubErrorCode`: that union is closed over
 * the `.opub` container and `apps/web`'s dialog copy table is `satisfies Record<OpubErrorCode, …>`,
 * so a new member there is a type error in a package this slice does not own. A
 * {@link PubImportError} is still an `OpubError` and still carries the code in `code`.
 */
export type PubImportErrorCode =
  // input safety
  | "pub-too-large"
  | "pub-not-compound-file"
  | "pub-truncated-header"
  | "pub-unsupported-version"
  | "pub-bad-sector-size"
  | "pub-too-many-sectors"
  | "pub-corrupt-fat"
  | "pub-cyclic-sector-chain"
  | "pub-corrupt-directory"
  | "pub-stream-too-large"
  | "pub-truncated-stream"
  // conversion
  | "pub-missing-content-stream"
  | "pub-empty-content-stream"
  | "pub-invalid-document";

/**
 * Thrown for every rejected `.pub` file (and for a conversion that could not produce a valid
 * document). Shaped like `OpubError` — the same `code` field, the same human-readable `message` —
 * because callers already handle one error class for "this file cannot be opened".
 */
export class PubImportError extends OpubError {
  constructor(code: PubImportErrorCode, message: string) {
    // `OpubError.code` is typed with the closed `.opub`-container union (see `PubImportErrorCode`);
    // the value written is the pub-import code, which is what a caller reads at runtime. The two
    // casts below are the only place the split shows.
    super(code as unknown as OpubErrorCode, message);
    this.name = "PubImportError";
  }

  /** The pub-import code, narrowed back from the container union. */
  get pubCode(): PubImportErrorCode {
    return this.code as unknown as PubImportErrorCode;
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Human-readable byte size for limit messages, e.g. `50 MiB (52428800 bytes)`. */
function sizeLabel(bytes: number): string {
  const mib = 1024 * 1024;
  if (bytes >= mib) return `${Math.round((bytes / mib) * 10) / 10} MiB (${bytes} bytes)`;
  return `${bytes} bytes`;
}

// ---------------------------------------------------------------------------------------------
// Input safety limits
// ---------------------------------------------------------------------------------------------

/**
 * Hard ceiling for the whole input file (50 MiB). A `.pub` of a real newsletter is a few megabytes;
 * a file past this is refused before the header is parsed, so the reader never allocates from an
 * attacker's byte count.
 */
export const MAX_PUB_FILE_BYTES = 50 * 1024 * 1024;

/**
 * Hard ceiling for sectors the reader will follow. 50 MiB of 512-byte sectors is 102 400 sectors;
 * the extra headroom covers the FAT itself, and the cap is what stops a header that declares
 * `0xFFFFFFFE` FAT sectors from allocating a table of that size.
 */
export const MAX_PUB_SECTOR_COUNT = 300_000;

/** Hard ceiling for directory entries (one 128-byte record each) the reader will decode. */
export const MAX_PUB_DIRECTORY_ENTRIES = 8_192;

/** Hard ceiling for one extracted stream (32 MiB), checked before the buffer is allocated. */
export const MAX_PUB_STREAM_BYTES = 32 * 1024 * 1024;

/** Hard ceiling for DIFAT sectors walked (each holds `sectorSize / 4 - 1` FAT sector numbers). */
export const MAX_PUB_DIFAT_SECTORS = 1_024;

/** Hard ceiling for FAT entries held in memory. */
export const MAX_PUB_FAT_ENTRIES = 1_048_576;

// ---------------------------------------------------------------------------------------------
// MS-CFB constants (MS-CFB §2.2)
// ---------------------------------------------------------------------------------------------

/** `D0 CF 11 E0 A1 B1 1A E1` — the compound-file signature at offset 0. */
const CFB_SIGNATURE: readonly number[] = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/** The header is the first 512 bytes of the file, whatever the sector size. */
const CFB_HEADER_BYTES = 512;

/** `sectorShift` for 512-byte sectors (version 3 files). */
const CFB_SECTOR_SHIFT_512 = 9;
/** `sectorShift` for 4096-byte sectors (version 4 files). */
const CFB_SECTOR_SHIFT_4096 = 12;

/** `miniSectorShift` — mini sectors are 64 bytes in every version. */
const CFB_MINI_SECTOR_BYTES = 64;

/** Streams smaller than this live in the mini stream (offset 0x38, always 4096). */
const CFB_MINI_STREAM_CUTOFF = 4096;

/** Directory entry record size (MS-CFB §2.6.1). */
const CFB_DIRECTORY_ENTRY_BYTES = 128;

/** Special FAT values (MS-CFB §2.2). */
const CFB_MAXREGSECT = 0xfffffffa;
const CFB_FREESECT = 0xffffffff;
const CFB_ENDOFCHAIN = 0xfffffffe;
const CFB_FATSECT = 0xfffffffd;
const CFB_DIFSECT = 0xfffffffc;

/** Directory entry object types (MS-CFB §2.6.1). */
const CFB_TYPE_STORAGE = 1;
const CFB_TYPE_STREAM = 2;
const CFB_TYPE_ROOT = 5;

/** Header field offsets (MS-CFB §2.2). */
const CFB_OFFSET_BYTE_ORDER = 0x1c;
const CFB_OFFSET_MAJOR_VERSION = 0x1a;
const CFB_OFFSET_SECTOR_SHIFT = 0x1e;
const CFB_OFFSET_MINI_SECTOR_SHIFT = 0x20;
const CFB_OFFSET_FAT_SECTOR_COUNT = 0x2c;
const CFB_OFFSET_FIRST_DIRECTORY_SECTOR = 0x30;
const CFB_OFFSET_MINI_STREAM_CUTOFF = 0x38;
const CFB_OFFSET_FIRST_MINI_FAT_SECTOR = 0x3c;
const CFB_OFFSET_MINI_FAT_SECTOR_COUNT = 0x40;
const CFB_OFFSET_FIRST_DIFAT_SECTOR = 0x44;
const CFB_OFFSET_DIFAT_SECTOR_COUNT = 0x48;
const CFB_OFFSET_DIFAT = 0x4c;
/** The header's own DIFAT array holds 109 entries (`(512 - 0x4c) / 4`). */
const CFB_HEADER_DIFAT_ENTRIES = 109;

/** Directory entry field offsets (MS-CFB §2.6.1). */
const CFB_ENTRY_OFFSET_NAME = 0;
const CFB_ENTRY_OFFSET_NAME_LENGTH = 0x40;
const CFB_ENTRY_OFFSET_TYPE = 0x42;
const CFB_ENTRY_OFFSET_LEFT = 0x44;
const CFB_ENTRY_OFFSET_RIGHT = 0x48;
const CFB_ENTRY_OFFSET_CHILD = 0x4c;
const CFB_ENTRY_OFFSET_START_SECTOR = 0x74;
const CFB_ENTRY_OFFSET_STREAM_SIZE = 0x78;
const CFB_ENTRY_NAME_BYTES = 64;

/** Deepest storage nesting the directory walk will follow. */
const MAX_DIRECTORY_DEPTH = 32;

// ---------------------------------------------------------------------------------------------
// Compound-file reader
// ---------------------------------------------------------------------------------------------

/**
 * Follows a FAT chain from `start` and returns its sectors. A sector repeated in one chain is a
 * cycle (`pub-cyclic-sector-chain`); a sector outside the file or a reserved value is a corrupt
 * FAT. `maxSectors` bounds the walk even when the chain is long and valid, so a lying header can
 * never make the reader loop or allocate without limit.
 */
function followChain(
  totalSectors: number,
  start: number,
  fat: Uint32Array,
  maxSectors: number,
  what: string,
): number[] {
  const sectors: number[] = [];
  const seen = new Set<number>();
  let current = start >>> 0;
  while (current !== CFB_ENDOFCHAIN) {
    if (
      current === CFB_FREESECT ||
      current === CFB_FATSECT ||
      current === CFB_DIFSECT ||
      current > CFB_MAXREGSECT
    ) {
      throw new PubImportError(
        "pub-corrupt-fat",
        `This .pub file is corrupt: ${what} reaches the reserved sector number 0x${current.toString(16)} instead of a data sector.`,
      );
    }
    if (current >= totalSectors) {
      throw new PubImportError(
        "pub-corrupt-fat",
        `This .pub file is corrupt: ${what} points at sector ${current}, but the file holds only ${totalSectors} sectors.`,
      );
    }
    if (seen.has(current)) {
      throw new PubImportError(
        "pub-cyclic-sector-chain",
        `This .pub file is corrupt: ${what} loops — sector ${current} appears twice in the same chain, so it never ends.`,
      );
    }
    if (sectors.length >= maxSectors) {
      throw new PubImportError(
        "pub-too-many-sectors",
        `This .pub file is corrupt: ${what} chains more than ${maxSectors} sectors, far more than its declared size needs.`,
      );
    }
    seen.add(current);
    sectors.push(current);
    const next = fat[current];
    if (next === undefined) {
      throw new PubImportError(
        "pub-corrupt-fat",
        `This .pub file is corrupt: ${what} leaves the FAT at sector ${current} (the FAT holds ${fat.length} entries).`,
      );
    }
    current = next;
  }
  return sectors;
}

/** One directory record, after parsing. Paths are built by the tree walk, not stored by MS-CFB. */
export interface CompoundStream {
  /** Slash-separated path inside the file, e.g. `Contents/Quill`. Empty for the root entry. */
  readonly path: string;
  /** Leaf name as stored in the directory (`Quill`). */
  readonly name: string;
  /** Object type: 1 storage, 2 stream, 5 root. */
  readonly type: number;
  /** Declared size in bytes (0 for storages). */
  readonly size: number;
}

interface DirectoryEntry extends CompoundStream {
  readonly left: number;
  readonly right: number;
  readonly child: number;
  readonly startSector: number;
}

/** Truncation refusal with the detail of what ran past the end of the file. */
function truncated(detail: string): PubImportError {
  return new PubImportError(
    "pub-truncated-header",
    `This .pub file is truncated: ${detail}. The file is shorter than its own header says it is, so nothing was imported.`,
  );
}

/**
 * A defensive reader for one OLE Compound File Binary container.
 *
 * Construct it with {@link openCompoundFile}; every parse failure is a {@link PubImportError}, and
 * the instance keeps only bounded structures (the FAT, the mini FAT and the directory), never a
 * copy of the file beyond the streams the caller asks for.
 */
export class CompoundFile {
  private readonly bytes: Uint8Array;
  private readonly sectorBytes: number;
  /** Number of sectors the file actually holds (the header sector is not one of them). */
  private readonly totalSectors: number;
  private readonly fat: Uint32Array;
  private readonly miniFat: Uint32Array;
  /** Entries by lower-cased path, so a lookup is case-insensitive like the container is. */
  private readonly byPath: Map<string, DirectoryEntry>;
  /** Every entry in directory order, root first. */
  readonly entries: readonly CompoundStream[];

  /**
   * Internal: built by {@link openCompoundFile}, which is the only caller. Not part of the public
   * surface even though TypeScript sees it.
   */
  constructor(parts: {
    bytes: Uint8Array;
    sectorBytes: number;
    totalSectors: number;
    fat: Uint32Array;
    miniFat: Uint32Array;
    byPath: Map<string, DirectoryEntry>;
    entries: DirectoryEntry[];
  }) {
    this.bytes = parts.bytes;
    this.sectorBytes = parts.sectorBytes;
    this.totalSectors = parts.totalSectors;
    this.fat = parts.fat;
    this.miniFat = parts.miniFat;
    this.byPath = parts.byPath;
    this.entries = parts.entries;
  }

  /** True when the container carries a stream (or storage) with this path, case-insensitively. */
  has(path: string): boolean {
    return this.byPath.has(path.toLowerCase());
  }

  /** The entry at `path`, or `undefined` when the container has none. */
  entry(path: string): CompoundStream | undefined {
    return this.byPath.get(path.toLowerCase());
  }

  /** Every stream in the container, directories excluded, in directory order. */
  streams(): CompoundStream[] {
    return this.entries.filter((entry) => entry.type === CFB_TYPE_STREAM);
  }

  /**
   * Reads one stream's bytes by path. A zero-length stream returns an empty array (a file may
   * legitimately carry one); a missing stream or a storage returns `undefined`, so the caller
   * decides whether that is fatal.
   */
  readStream(path: string): Uint8Array | undefined {
    const entry = this.byPath.get(path.toLowerCase());
    if (entry === undefined || entry.type !== CFB_TYPE_STREAM) return undefined;
    return this.readEntryBytes(entry);
  }

  /** Reads a stream's bytes, or throws when the container has no such stream. */
  requireStream(path: string): Uint8Array {
    const bytes = this.readStream(path);
    if (bytes === undefined) {
      throw new PubImportError(
        "pub-corrupt-directory",
        `This .pub file is missing the stream "${path}" that its directory structure promised.`,
      );
    }
    return bytes;
  }

  /** Byte offset of sector `sector` — the header occupies the first (sector-sized) slot. */
  private sectorOffset(sector: number, what: string): number {
    if (sector < 0 || sector > CFB_MAXREGSECT) {
      throw new PubImportError(
        "pub-corrupt-fat",
        `This .pub file is corrupt: ${what} names the reserved sector number 0x${(sector >>> 0).toString(16)}.`,
      );
    }
    if (sector >= this.totalSectors) {
      throw new PubImportError(
        "pub-corrupt-fat",
        `This .pub file is corrupt: ${what} points at sector ${sector}, but the file holds only ${this.totalSectors} sectors.`,
      );
    }
    const offset = (sector + 1) * this.sectorBytes;
    if (offset + this.sectorBytes > this.bytes.length) {
      throw truncated(`${what} points at sector ${sector}, which runs past the end of the file`);
    }
    return offset;
  }

  /** One sector's bytes as a view on the file (no copy). */
  private sector(sector: number, what: string): Uint8Array {
    const offset = this.sectorOffset(sector, what);
    return this.bytes.subarray(offset, offset + this.sectorBytes);
  }

  /**
   * Follows a FAT chain from `start` and returns its sectors. A sector repeated in one chain is a
   * cycle (`pub-cyclic-sector-chain`); a sector outside the file or a reserved value is a corrupt
   * FAT. `maxSectors` bounds the walk even when the chain is long and valid.
   */
  private chain(start: number, fat: Uint32Array, maxSectors: number, what: string): number[] {
    return followChain(this.totalSectors, start, fat, maxSectors, what);
  }

  /** Reads `size` bytes of a regular (non-mini) stream starting at `start`. */
  private readRegular(start: number, size: number, what: string): Uint8Array {
    if (size === 0) return new Uint8Array(0);
    if (size > MAX_PUB_STREAM_BYTES) {
      throw new PubImportError(
        "pub-stream-too-large",
        `This .pub file declares a ${sizeLabel(size)} stream for "${what}", over the ${sizeLabel(MAX_PUB_STREAM_BYTES)} limit (MAX_PUB_STREAM_BYTES).`,
      );
    }
    const needed = Math.ceil(size / this.sectorBytes);
    // Slack for a chain padded past the declared size (writers round streams up to sectors).
    const sectors = this.chain(start, this.fat, needed + 64, `the chain for "${what}"`);
    if (sectors.length < needed) {
      throw new PubImportError(
        "pub-truncated-stream",
        `This .pub file is truncated: "${what}" declares ${size} bytes (${needed} sectors) but its chain holds only ${sectors.length}.`,
      );
    }
    const out = new Uint8Array(size);
    let written = 0;
    for (const sector of sectors) {
      if (written >= size) break;
      const chunk = this.sector(sector, `the data of "${what}"`);
      const take = Math.min(chunk.length, size - written);
      out.set(chunk.subarray(0, take), written);
      written += take;
    }
    return out;
  }

  /** Reads `size` bytes of a mini stream (an offset into the root entry's stream). */
  private readMini(miniStream: Uint8Array, start: number, size: number, what: string): Uint8Array {
    if (size === 0) return new Uint8Array(0);
    const needed = Math.ceil(size / CFB_MINI_SECTOR_BYTES);
    const sectors = this.chain(start, this.miniFat, needed + 64, `the mini chain for "${what}"`);
    if (sectors.length < needed) {
      throw new PubImportError(
        "pub-truncated-stream",
        `This .pub file is truncated: "${what}" declares ${size} bytes but its mini chain holds only ${sectors.length} sectors.`,
      );
    }
    const out = new Uint8Array(size);
    let written = 0;
    for (const sector of sectors) {
      if (written >= size) break;
      const offset = sector * CFB_MINI_SECTOR_BYTES;
      if (offset + CFB_MINI_SECTOR_BYTES > miniStream.length) {
        throw new PubImportError(
          "pub-truncated-stream",
          `This .pub file is truncated: the mini stream ends before the ${size}-byte stream "${what}" does.`,
        );
      }
      const take = Math.min(CFB_MINI_SECTOR_BYTES, size - written);
      out.set(miniStream.subarray(offset, offset + take), written);
      written += take;
    }
    return out;
  }

  /** Reads one directory entry's payload, choosing the mini stream when the size requires it. */
  private readEntryBytes(entry: DirectoryEntry): Uint8Array {
    if (entry.size === 0) return new Uint8Array(0);
    if (entry.size > MAX_PUB_STREAM_BYTES) {
      throw new PubImportError(
        "pub-stream-too-large",
        `This .pub file declares a ${sizeLabel(entry.size)} stream for "${entry.path}", over the ${sizeLabel(MAX_PUB_STREAM_BYTES)} limit (MAX_PUB_STREAM_BYTES).`,
      );
    }
    if (entry.size < CFB_MINI_STREAM_CUTOFF) {
      const root = this.byPath.get("");
      if (root === undefined || root.size === 0) {
        throw new PubImportError(
          "pub-corrupt-directory",
          `This .pub file is corrupt: "${entry.path}" is a small stream but the container has no mini stream to hold it.`,
        );
      }
      const miniStream = this.readRegular(
        root.startSector,
        root.size,
        "the mini stream (root entry)",
      );
      return this.readMini(miniStream, entry.startSector, entry.size, entry.path);
    }
    return this.readRegular(entry.startSector, entry.size, entry.path);
  }
}

/**
 * Opens a compound-file container, validating its header before anything else is read.
 *
 * Every refusal is a {@link PubImportError}: oversize input (`pub-too-large`), short input
 * (`pub-truncated-header`), a foreign signature (`pub-not-compound-file`), an unexpected version
 * (`pub-unsupported-version`), impossible sector geometry (`pub-bad-sector-size`), absurd counts
 * (`pub-too-many-sectors`), a broken FAT/DIFAT chain (`pub-corrupt-fat`, `pub-cyclic-sector-chain`)
 * and a directory that does not describe the file (`pub-corrupt-directory`).
 */
export function openCompoundFile(bytes: Uint8Array): CompoundFile {
  if (!(bytes instanceof Uint8Array)) {
    throw new PubImportError(
      "pub-not-compound-file",
      "Expected the raw bytes of a legacy Publisher file, but was given something else.",
    );
  }
  if (bytes.length > MAX_PUB_FILE_BYTES) {
    throw new PubImportError(
      "pub-too-large",
      `This .pub file is ${sizeLabel(bytes.length)}, over the ${sizeLabel(MAX_PUB_FILE_BYTES)} import limit (MAX_PUB_FILE_BYTES). Nothing was imported.`,
    );
  }
  if (bytes.length < CFB_HEADER_BYTES) {
    throw new PubImportError(
      "pub-truncated-header",
      `This .pub file is only ${bytes.length} bytes — too short to hold the 512-byte compound-file header.`,
    );
  }
  for (let index = 0; index < CFB_SIGNATURE.length; index += 1) {
    if (bytes[index] !== CFB_SIGNATURE[index]) {
      throw new PubImportError(
        "pub-not-compound-file",
        "This file does not start with the OLE compound-file signature (D0 CF 11 E0 A1 B1 1A E1), so it is not a legacy Publisher .pub.",
      );
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const uint16 = (offset: number, what: string): number => {
    if (offset + 2 > bytes.length) throw truncated(`${what} is past the end of the file`);
    return view.getUint16(offset, true);
  };
  const uint32 = (offset: number, what: string): number => {
    if (offset + 4 > bytes.length) throw truncated(`${what} is past the end of the file`);
    return view.getUint32(offset, true);
  };

  if (uint16(CFB_OFFSET_BYTE_ORDER, "the byte-order mark") !== 0xfffe) {
    throw new PubImportError(
      "pub-bad-sector-size",
      "This .pub file is corrupt: its byte-order mark is not 0xFFFE (little-endian), so its sector values cannot be read.",
    );
  }

  const majorVersion = uint16(CFB_OFFSET_MAJOR_VERSION, "the major version");
  if (majorVersion !== 3 && majorVersion !== 4) {
    throw new PubImportError(
      "pub-unsupported-version",
      `This .pub file declares compound-file major version ${majorVersion}; only versions 3 and 4 are defined, so it was not read.`,
    );
  }

  const sectorShift = uint16(CFB_OFFSET_SECTOR_SHIFT, "the sector size");
  const expectedShift = majorVersion === 3 ? CFB_SECTOR_SHIFT_512 : CFB_SECTOR_SHIFT_4096;
  if (sectorShift !== expectedShift) {
    throw new PubImportError(
      "pub-bad-sector-size",
      `This .pub file is corrupt: a version ${majorVersion} container must use a sector shift of ${expectedShift} (${1 << expectedShift}-byte sectors), but it declares ${sectorShift}.`,
    );
  }
  const sectorBytes = 1 << sectorShift;

  if (uint16(CFB_OFFSET_MINI_SECTOR_SHIFT, "the mini sector size") !== 6) {
    throw new PubImportError(
      "pub-bad-sector-size",
      "This .pub file is corrupt: mini sectors must be 64 bytes (mini sector shift 6), and the header says otherwise.",
    );
  }
  if (uint32(CFB_OFFSET_MINI_STREAM_CUTOFF, "the mini stream cutoff") !== CFB_MINI_STREAM_CUTOFF) {
    throw new PubImportError(
      "pub-bad-sector-size",
      `This .pub file is corrupt: the mini stream cutoff must be ${CFB_MINI_STREAM_CUTOFF}, and the header says otherwise.`,
    );
  }

  const totalSectors = Math.floor(bytes.length / sectorBytes) - 1;
  if (totalSectors < 1) {
    throw new PubImportError(
      "pub-truncated-header",
      `This .pub file is ${bytes.length} bytes, which holds no sector beyond the header.`,
    );
  }
  if (totalSectors > MAX_PUB_SECTOR_COUNT) {
    throw new PubImportError(
      "pub-too-many-sectors",
      `This .pub file holds ${totalSectors} sectors, over the ${MAX_PUB_SECTOR_COUNT}-sector limit (MAX_PUB_SECTOR_COUNT).`,
    );
  }

  // -- FAT/DIFAT: collect the FAT sector numbers, then the FAT itself -------------------------
  const fatSectorNumbers: number[] = [];
  const pushFatSector = (sector: number, what: string): void => {
    // `0` and `FREESECT` both mean "unused" here: MS-CFB only ever writes FREESECT, but
    // zero-filled DIFAT arrays are common and sector 0 is never a FAT sector in a real file.
    if (sector === CFB_FREESECT || sector === 0) return;
    if (sector >= totalSectors) {
      throw new PubImportError(
        "pub-corrupt-fat",
        `This .pub file is corrupt: ${what} names FAT sector ${sector}, but the file holds only ${totalSectors} sectors.`,
      );
    }
    if (!fatSectorNumbers.includes(sector)) fatSectorNumbers.push(sector);
  };

  for (let index = 0; index < CFB_HEADER_DIFAT_ENTRIES; index += 1) {
    pushFatSector(
      uint32(CFB_OFFSET_DIFAT + index * 4, `DIFAT entry ${index + 1}`),
      `DIFAT entry ${index + 1}`,
    );
  }

  const fatSectorCount = uint32(CFB_OFFSET_FAT_SECTOR_COUNT, "the FAT sector count");
  if (fatSectorCount === 0) {
    throw new PubImportError(
      "pub-corrupt-fat",
      "This .pub file is corrupt: it declares no FAT sectors, so no stream can be located.",
    );
  }
  if (fatSectorCount > MAX_PUB_SECTOR_COUNT) {
    throw new PubImportError(
      "pub-too-many-sectors",
      `This .pub file declares ${fatSectorCount} FAT sectors, over the ${MAX_PUB_SECTOR_COUNT}-sector limit (MAX_PUB_SECTOR_COUNT).`,
    );
  }

  const difatSectorCount = uint32(CFB_OFFSET_DIFAT_SECTOR_COUNT, "the DIFAT sector count");
  if (difatSectorCount > MAX_PUB_DIFAT_SECTORS) {
    throw new PubImportError(
      "pub-too-many-sectors",
      `This .pub file declares ${difatSectorCount} DIFAT sectors, over the ${MAX_PUB_DIFAT_SECTORS}-sector limit (MAX_PUB_DIFAT_SECTORS).`,
    );
  }
  if (difatSectorCount > 0) {
    let current = uint32(CFB_OFFSET_FIRST_DIFAT_SECTOR, "the first DIFAT sector");
    const seen = new Set<number>();
    for (let index = 0; index < difatSectorCount; index += 1) {
      if (current === CFB_ENDOFCHAIN) break;
      if (current >= totalSectors) {
        throw new PubImportError(
          "pub-corrupt-fat",
          `This .pub file is corrupt: DIFAT sector ${index + 1} is sector ${current}, past the end of the file.`,
        );
      }
      if (seen.has(current)) {
        throw new PubImportError(
          "pub-cyclic-sector-chain",
          `This .pub file is corrupt: the DIFAT chain loops at sector ${current}.`,
        );
      }
      seen.add(current);
      const offset = (current + 1) * sectorBytes;
      if (offset + sectorBytes > bytes.length) throw truncated("a DIFAT sector runs past the end");
      const entriesPerSector = sectorBytes / 4 - 1;
      for (let entry = 0; entry < entriesPerSector; entry += 1) {
        pushFatSector(
          view.getUint32(offset + entry * 4, true),
          `DIFAT sector ${index + 1}, entry ${entry + 1}`,
        );
      }
      current = view.getUint32(offset + entriesPerSector * 4, true);
    }
  }

  if (fatSectorNumbers.length < fatSectorCount) {
    throw new PubImportError(
      "pub-corrupt-fat",
      `This .pub file is corrupt: it declares ${fatSectorCount} FAT sectors but the DIFAT names only ${fatSectorNumbers.length}.`,
    );
  }
  const fatSectors = fatSectorNumbers.slice(0, fatSectorCount);
  const entriesPerFatSector = sectorBytes / 4;
  if (fatSectors.length * entriesPerFatSector > MAX_PUB_FAT_ENTRIES) {
    throw new PubImportError(
      "pub-too-many-sectors",
      `This .pub file's FAT would hold ${fatSectors.length * entriesPerFatSector} entries, over the ${MAX_PUB_FAT_ENTRIES}-entry limit (MAX_PUB_FAT_ENTRIES).`,
    );
  }

  const fat = new Uint32Array(fatSectors.length * entriesPerFatSector);
  for (const [index, sector] of fatSectors.entries()) {
    const offset = (sector + 1) * sectorBytes;
    if (offset + sectorBytes > bytes.length) throw truncated("a FAT sector runs past the end");
    for (let entry = 0; entry < entriesPerFatSector; entry += 1) {
      fat[index * entriesPerFatSector + entry] = view.getUint32(offset + entry * 4, true);
    }
  }
  if (fat.length < totalSectors) {
    throw new PubImportError(
      "pub-corrupt-fat",
      `This .pub file is corrupt: its FAT covers ${fat.length} sectors but the file holds ${totalSectors}.`,
    );
  }

  // -- Directory: every entry record, in directory order ------------------------------------
  const firstDirectorySector = uint32(
    CFB_OFFSET_FIRST_DIRECTORY_SECTOR,
    "the first directory sector",
  );
  if (firstDirectorySector >= totalSectors) {
    throw new PubImportError(
      "pub-corrupt-directory",
      `This .pub file is corrupt: its first directory sector (${firstDirectorySector}) is past the end of the file.`,
    );
  }
  const directorySectorCap = Math.ceil(
    (MAX_PUB_DIRECTORY_ENTRIES * CFB_DIRECTORY_ENTRY_BYTES) / sectorBytes,
  );
  const directorySectors = followChain(
    totalSectors,
    firstDirectorySector,
    fat,
    directorySectorCap,
    "the directory chain",
  );

  const rawEntries: DirectoryEntry[] = [];
  for (const sector of directorySectors) {
    const offset = (sector + 1) * sectorBytes;
    for (
      let cursor = offset;
      cursor + CFB_DIRECTORY_ENTRY_BYTES <= offset + sectorBytes;
      cursor += CFB_DIRECTORY_ENTRY_BYTES
    ) {
      if (rawEntries.length >= MAX_PUB_DIRECTORY_ENTRIES) break;
      const type = view.getUint8(cursor + CFB_ENTRY_OFFSET_TYPE);
      if (type !== CFB_TYPE_STORAGE && type !== CFB_TYPE_STREAM && type !== CFB_TYPE_ROOT) continue;
      const nameLength = view.getUint16(cursor + CFB_ENTRY_OFFSET_NAME_LENGTH, true);
      if (nameLength < 2 || nameLength > CFB_ENTRY_NAME_BYTES || nameLength % 2 !== 0) {
        throw new PubImportError(
          "pub-corrupt-directory",
          `This .pub file is corrupt: a directory entry declares a ${nameLength}-byte name, which is not a valid NTFS name length.`,
        );
      }
      let name = "";
      for (let index = 0; index < nameLength - 2; index += 2) {
        name += String.fromCharCode(view.getUint16(cursor + CFB_ENTRY_OFFSET_NAME + index, true));
      }
      const startSector = view.getUint32(cursor + CFB_ENTRY_OFFSET_START_SECTOR, true);
      // Version 3 writers leave the high 32 bits unset; a 4 GiB stream is refused below anyway.
      const size =
        majorVersion === 3
          ? view.getUint32(cursor + CFB_ENTRY_OFFSET_STREAM_SIZE, true)
          : Number(view.getBigUint64(cursor + CFB_ENTRY_OFFSET_STREAM_SIZE, true));
      if (type !== CFB_TYPE_STORAGE && size > MAX_PUB_STREAM_BYTES) {
        throw new PubImportError(
          "pub-stream-too-large",
          `This .pub file declares a ${sizeLabel(size)} stream ("${name}"), over the ${sizeLabel(MAX_PUB_STREAM_BYTES)} limit (MAX_PUB_STREAM_BYTES).`,
        );
      }
      rawEntries.push({
        path: "",
        name,
        type,
        size: type === CFB_TYPE_STORAGE ? 0 : size,
        left: view.getUint32(cursor + CFB_ENTRY_OFFSET_LEFT, true),
        right: view.getUint32(cursor + CFB_ENTRY_OFFSET_RIGHT, true),
        child: view.getUint32(cursor + CFB_ENTRY_OFFSET_CHILD, true),
        startSector,
      });
    }
  }

  if (rawEntries.length === 0 || rawEntries[0]?.type !== CFB_TYPE_ROOT) {
    throw new PubImportError(
      "pub-corrupt-directory",
      "This .pub file is corrupt: its directory does not start with the root entry.",
    );
  }

  // -- Paths: walk the red-black tree the directory describes --------------------------------
  const byPath = new Map<string, DirectoryEntry>();
  const ordered: DirectoryEntry[] = [];
  const visit = (index: number, parentPath: string, depth: number): void => {
    if (index === 0 || index >= rawEntries.length) return;
    const entry = rawEntries[index];
    if (entry === undefined) return;
    if (depth > MAX_DIRECTORY_DEPTH) {
      throw new PubImportError(
        "pub-corrupt-directory",
        `This .pub file is corrupt: its directory nests storages more than ${MAX_DIRECTORY_DEPTH} levels deep.`,
      );
    }
    if (byPath.has(`${parentPath}/${entry.name}`.toLowerCase())) return; // already visited
    const path = parentPath === "" ? entry.name : `${parentPath}/${entry.name}`;
    const key = path.toLowerCase();
    if (byPath.has(key)) return;
    const resolved: DirectoryEntry = { ...entry, path };
    byPath.set(key, resolved);
    ordered.push(resolved);
    if (entry.left !== CFB_FREESECT && entry.left < rawEntries.length) {
      visit(entry.left >>> 0, parentPath, depth);
    }
    if (entry.right !== CFB_FREESECT && entry.right < rawEntries.length) {
      visit(entry.right >>> 0, parentPath, depth);
    }
    if (entry.type === CFB_TYPE_STORAGE || entry.type === CFB_TYPE_ROOT) {
      if (entry.child !== CFB_FREESECT && entry.child < rawEntries.length) {
        visit(entry.child >>> 0, path, depth + 1);
      }
    }
  };
  const rootEntry = rawEntries[0];
  if (rootEntry === undefined) {
    throw new PubImportError(
      "pub-corrupt-directory",
      "This .pub file has no root directory entry.",
    );
  }
  const rootResolved: DirectoryEntry = { ...rootEntry, path: "" };
  byPath.set("", rootResolved);
  ordered.push(rootResolved);
  if (rootEntry.child !== CFB_FREESECT && rootEntry.child < rawEntries.length) {
    visit(rootEntry.child >>> 0, "", 1);
  }

  // -- Mini FAT: the second table, used by streams under the cutoff -------------------------
  const miniFatSectorCount = uint32(CFB_OFFSET_MINI_FAT_SECTOR_COUNT, "the mini FAT sector count");
  let miniFat = new Uint32Array(0);
  if (miniFatSectorCount > 0) {
    if (miniFatSectorCount > MAX_PUB_SECTOR_COUNT) {
      throw new PubImportError(
        "pub-too-many-sectors",
        `This .pub file declares ${miniFatSectorCount} mini FAT sectors, over the ${MAX_PUB_SECTOR_COUNT}-sector limit (MAX_PUB_SECTOR_COUNT).`,
      );
    }
    const firstMiniFatSector = uint32(
      CFB_OFFSET_FIRST_MINI_FAT_SECTOR,
      "the first mini FAT sector",
    );
    const miniFatSectors = followChain(
      totalSectors,
      firstMiniFatSector,
      fat,
      miniFatSectorCount + 1,
      "the mini FAT chain",
    );
    miniFat = new Uint32Array(miniFatSectors.length * (sectorBytes / 4));
    for (const [index, sector] of miniFatSectors.entries()) {
      const offset = (sector + 1) * sectorBytes;
      for (let entry = 0; entry < sectorBytes / 4; entry += 1) {
        miniFat[index * (sectorBytes / 4) + entry] = view.getUint32(offset + entry * 4, true);
      }
    }
  }

  return new CompoundFile({
    bytes,
    sectorBytes,
    totalSectors,
    fat,
    miniFat,
    byPath,
    entries: ordered,
  });
}

// ---------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------

/** Everything the `.pub` conversion could not carry across, addressed to a person. */
export type PubImportWarningCode =
  | "wordart-unsupported"
  | "ole-object-unsupported"
  | "unsupported-object"
  | "unsupported-fill"
  | "unsupported-image-format"
  | "page-structure-unknown"
  | "page-size-defaulted"
  | "page-size-unified"
  | "margins-defaulted"
  | "empty-page"
  | "stream-ignored"
  | "content-truncated"
  | "import-truncated";

/** One construct the `.pub` held that the `.opub` model (or this slice of it) cannot carry. */
export interface PubImportWarning {
  /** Stable kebab-case code — the machine-readable half of the warning. */
  readonly code: PubImportWarningCode;
  /** Plain-English detail naming what was dropped and where. */
  readonly message: string;
  /** Zero-based page the construct was found on, when the importer knows which page it was. */
  readonly pageIndex?: number;
}

export interface PubImportOptions {
  /**
   * Title for the converted document when the file itself does not carry one (a `.pub` rarely
   * does). Defaults to `"Imported Publisher document"`; the caller normally passes the file name.
   */
  readonly title?: string;
  /**
   * Input byte ceiling for this call, clamped to {@link MAX_PUB_FILE_BYTES}. Exposed so a caller
   * with a tighter budget (an editor holding several files) can lower it, never raise it.
   */
  readonly maxBytes?: number;
}

export interface PubImportResult {
  /** A document that `parseDocument` accepted and `assertValidDocument` cleared. */
  readonly document: Document;
  /** Stored bytes for every asset the document declares, keyed by asset id. */
  readonly assets: Record<string, Uint8Array>;
  /** Everything dropped on the way across, in the order it was encountered. */
  readonly warnings: PubImportWarning[];
}

// ---------------------------------------------------------------------------------------------
// Quill record envelope (provisional — see the module header)
// ---------------------------------------------------------------------------------------------

/** Each record starts with a 2-byte tag and a 4-byte little-endian payload length. */
const QUILL_RECORD_HEADER_BYTES = 6;
const QUILL_TAG_PAGE = 0x0001;
const QUILL_TAG_TEXT_FRAME = 0x0002;
const QUILL_TAG_RUN = 0x0003;
const QUILL_TAG_IMAGE = 0x0004;
const QUILL_TAG_WORDART = 0x0005;
const QUILL_TAG_OLE_OBJECT = 0x0006;
const QUILL_TAG_UNSUPPORTED_FILL = 0x0007;
/** Frame geometry: four signed 32-bit hundredths of a point. */
const QUILL_FRAME_BYTES = 16;
/** Run header: flags byte, font size (1/4 pt) uint16, then three RGB bytes. */
const QUILL_RUN_HEADER_BYTES = 6;
const QUILL_RUN_BOLD = 0x01;
const QUILL_RUN_ITALIC = 0x02;
const QUILL_RUN_UNDERLINE = 0x04;
/** Cap on records decoded from one stream — a corrupt length cannot make the walk unbounded. */
const MAX_QUILL_RECORDS = 20_000;
/** Cap on pages one file may convert to. */
const MAX_IMPORTED_PAGES = 500;
/** Cap on warnings one conversion may collect; past it a single `import-truncated` is added. */
const MAX_IMPORT_WARNINGS = 500;
/** Cap on the text a fallback scan will carry across. */
const MAX_FALLBACK_CHARS = 200_000;
/** Longest single text block the fallback scan treats as one frame. */
const MAX_FALLBACK_BLOCK_CHARS = 2_000;

interface QuillRecord {
  readonly tag: number;
  readonly payloadOffset: number;
  readonly payloadLength: number;
}

/**
 * Walks the record envelope. Returns `undefined` when the stream is not in that shape (the first
 * record's tag or length does not fit), which is the caller's signal to fall back to text scanning.
 */
function walkQuillRecords(stream: Uint8Array): QuillRecord[] | undefined {
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const records: QuillRecord[] = [];
  let offset = 0;
  while (offset + QUILL_RECORD_HEADER_BYTES <= stream.length) {
    const tag = view.getUint16(offset, true);
    const length = view.getUint32(offset + 2, true);
    // A zero tag is zero padding at the end of a sector-aligned stream.
    if (tag === 0) break;
    // The envelope's tags live in one byte's range; anything else means this is not our shape.
    if (tag > 0xff) return undefined;
    if (length > stream.length - offset - QUILL_RECORD_HEADER_BYTES) return undefined;
    records.push({
      tag,
      payloadOffset: offset + QUILL_RECORD_HEADER_BYTES,
      payloadLength: length,
    });
    if (records.length > MAX_QUILL_RECORDS) break;
    offset += QUILL_RECORD_HEADER_BYTES + length;
  }
  return records.length > 0 ? records : undefined;
}

/** Signed hundredths of a point at `offset`, or `undefined` when the payload is too short. */
function readHundredths(view: DataView, offset: number, end: number): number | undefined {
  if (offset + 4 > end) return undefined;
  return view.getInt32(offset, true) / 100;
}

// ---------------------------------------------------------------------------------------------
// Draft model the decode fills, before it becomes a DocumentInput
// ---------------------------------------------------------------------------------------------

interface DraftRun {
  text: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  fontSizePt?: number;
  color?: string;
}

interface DraftFrame {
  xPt: number;
  yPt: number;
  widthPt: number;
  heightPt: number;
  runs: DraftRun[];
}

interface DraftImage {
  xPt: number;
  yPt: number;
  widthPt: number;
  heightPt: number;
  assetId: string;
  mimeType: "image/png" | "image/jpeg";
  bytes: Uint8Array;
}

interface DraftPage {
  widthPt: number;
  heightPt: number;
  frames: DraftFrame[];
  images: DraftImage[];
}

// ---------------------------------------------------------------------------------------------
// Raster image dimensions
// ---------------------------------------------------------------------------------------------

/**
 * Pixel size from a PNG's IHDR chunk, or `undefined` when the bytes are not a readable PNG. Only
 * the header is read; the bytes themselves are stored untouched.
 */
function pngPixelSize(bytes: Uint8Array): { widthPx: number; heightPx: number } | undefined {
  if (bytes.length < 24) return undefined;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (const [index, byte] of signature.entries()) {
    if (bytes[index] !== byte) return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(12, false) !== 0x49484452) return undefined;
  const widthPx = view.getUint32(16, false);
  const heightPx = view.getUint32(20, false);
  if (widthPx === 0 || heightPx === 0) return undefined;
  return { widthPx, heightPx };
}

/**
 * Pixel size from a JPEG's first start-of-frame marker, or `undefined` for anything that is not a
 * readable JPEG. Scanned segment by segment; every step is bounds-checked.
 */
function jpegPixelSize(bytes: Uint8Array): { widthPx: number; heightPx: number } | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const startOfFrame = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb]);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return undefined; // image data reached first
    const segmentLength = view.getUint16(offset + 2, false);
    if (segmentLength < 2) return undefined;
    if (startOfFrame.has(marker)) {
      if (offset + 9 > bytes.length) return undefined;
      const heightPx = view.getUint16(offset + 5, false);
      const widthPx = view.getUint16(offset + 7, false);
      if (widthPx === 0 || heightPx === 0) return undefined;
      return { widthPx, heightPx };
    }
    offset += 2 + segmentLength;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Conversion
// ---------------------------------------------------------------------------------------------

/** `widthPx`/`heightPx` for an asset entry, spread empty when the header is unreadable. */
function pxSizeOf(
  bytes: Uint8Array,
): { widthPx: number; heightPx: number } | Record<string, never> {
  const size = pngPixelSize(bytes) ?? jpegPixelSize(bytes);
  return size === undefined ? {} : { widthPx: size.widthPx, heightPx: size.heightPx };
}

/** Case-insensitive test for the streams that can carry page content. */
function isContentStreamPath(path: string): boolean {
  return path
    .toLowerCase()
    .split("/")
    .some(
      (segment) => segment === "quill" || segment.startsWith("quill") || segment === "contents",
    );
}

/** `#rrggbb` from three bytes. */
function hexColor(red: number, green: number, blue: number): string {
  const hex = (value: number): string => value.toString(16).padStart(2, "0");
  return `#${hex(red)}${hex(green)}${hex(blue)}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Adds a warning unless the collection is already full, replacing it with one truncation notice. */
function pushWarning(
  warnings: PubImportWarning[],
  warning: PubImportWarning,
  full: { reported: boolean },
): void {
  if (warnings.length >= MAX_IMPORT_WARNINGS) {
    if (!full.reported) {
      full.reported = true;
      warnings.push({
        code: "import-truncated",
        message: `More than ${MAX_IMPORT_WARNINGS} import warnings were collected; the rest are not listed.`,
      });
    }
    return;
  }
  warnings.push(warning);
}

/**
 * Decodes one record-envelope content stream into draft pages.
 *
 * Constructs the model cannot carry become warnings and are skipped: the page around them is still
 * imported, which is what "best effort" means here — one unsupported WordArt header never costs
 * the paragraph under it.
 */
function decodeQuillStream(
  stream: Uint8Array,
  records: QuillRecord[],
  warnings: PubImportWarning[],
  warningBudget: { reported: boolean },
): DraftPage[] {
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const pages: DraftPage[] = [];
  let page: DraftPage | undefined;
  let frame: DraftFrame | undefined;

  const lastPageIndex = (): number => Math.max(0, pages.length - 1);

  for (const record of records) {
    const start = record.payloadOffset;
    const end = record.payloadOffset + record.payloadLength;

    if (record.tag === QUILL_TAG_PAGE) {
      if (pages.length >= MAX_IMPORTED_PAGES) {
        pushWarning(
          warnings,
          {
            code: "import-truncated",
            message: `The file holds more pages than the ${MAX_IMPORTED_PAGES}-page import limit; the rest were dropped.`,
            pageIndex: lastPageIndex(),
          },
          warningBudget,
        );
        break;
      }
      const widthPt = start + 4 <= end ? view.getUint32(start, true) / 100 : 0;
      const heightPt = start + 8 <= end ? view.getUint32(start + 4, true) / 100 : 0;
      page =
        widthPt >= 1 && heightPt >= 1
          ? { widthPt, heightPt, frames: [], images: [] }
          : { widthPt: 612, heightPt: 792, frames: [], images: [] };
      if (widthPt < 1 || heightPt < 1) {
        pushWarning(
          warnings,
          {
            code: "page-size-defaulted",
            message: `Page ${pages.length + 1} declares no usable size; it was imported as US Letter (612 × 792 pt).`,
            pageIndex: pages.length,
          },
          warningBudget,
        );
      }
      pages.push(page);
      frame = undefined;
      continue;
    }

    if (page === undefined) {
      // Content before any page record: give it an implicit page so it is not silently lost.
      page = { widthPt: 612, heightPt: 792, frames: [], images: [] };
      pages.push(page);
      pushWarning(
        warnings,
        {
          code: "page-structure-unknown",
          message:
            "The content stream has no page record, so the whole stream was imported as one US Letter page.",
          pageIndex: 0,
        },
        warningBudget,
      );
      frame = undefined;
    }
    const currentPageIndex = pages.length - 1;

    if (record.tag === QUILL_TAG_TEXT_FRAME) {
      if (start + QUILL_FRAME_BYTES > end) continue;
      const x = readHundredths(view, start, end) ?? 0;
      const y = readHundredths(view, start + 4, end) ?? 0;
      const width = readHundredths(view, start + 8, end) ?? 0;
      const height = readHundredths(view, start + 12, end) ?? 0;
      frame = {
        xPt: x,
        yPt: y,
        widthPt: Math.max(1, width),
        heightPt: Math.max(1, height),
        runs: [],
      };
      page.frames.push(frame);
      continue;
    }

    if (record.tag === QUILL_TAG_RUN) {
      if (start + QUILL_RUN_HEADER_BYTES > end) continue;
      const flags = view.getUint8(start);
      const fontSizePt = view.getUint16(start + 1, true) / 4;
      const color = hexColor(
        view.getUint8(start + 3),
        view.getUint8(start + 4),
        view.getUint8(start + 5),
      );
      const text = new TextDecoder("utf-16le").decode(
        stream.subarray(start + QUILL_RUN_HEADER_BYTES, end),
      );
      if (text.length === 0) continue;
      if (frame === undefined) {
        frame = {
          xPt: 72,
          yPt: 72 + page.frames.length * 18,
          widthPt: Math.max(1, page.widthPt - 144),
          heightPt: Math.max(1, 18 * (Math.ceil(text.length / 80) + 1)),
          runs: [],
        };
        page.frames.push(frame);
      }
      frame.runs.push({
        text,
        bold: (flags & QUILL_RUN_BOLD) !== 0,
        italic: (flags & QUILL_RUN_ITALIC) !== 0,
        underline: (flags & QUILL_RUN_UNDERLINE) !== 0,
        ...(fontSizePt >= 0.1 ? { fontSizePt } : {}),
        color,
      });
      continue;
    }

    if (record.tag === QUILL_TAG_IMAGE) {
      if (start + QUILL_FRAME_BYTES > end) continue;
      const x = readHundredths(view, start, end) ?? 0;
      const y = readHundredths(view, start + 4, end) ?? 0;
      const width = readHundredths(view, start + 8, end) ?? 0;
      const height = readHundredths(view, start + 12, end) ?? 0;
      const bytes = stream.subarray(start + QUILL_FRAME_BYTES, end);
      const isPng = pngPixelSize(bytes) !== undefined;
      if (!isPng && jpegPixelSize(bytes) === undefined) {
        pushWarning(
          warnings,
          {
            code: "unsupported-image-format",
            message: `An image on page ${currentPageIndex + 1} is not a PNG or JPEG raster, so it was not embedded (Publisher metafiles and WMF/EMF artwork cannot be placed in an .opub).`,
            pageIndex: currentPageIndex,
          },
          warningBudget,
        );
        continue;
      }
      page.images.push({
        xPt: x,
        yPt: y,
        widthPt: Math.max(1, width),
        heightPt: Math.max(1, height),
        assetId: `pub-image-${pages.length}-${page.images.length + 1}`,
        mimeType: isPng ? "image/png" : "image/jpeg",
        bytes,
      });
      continue;
    }

    if (record.tag === QUILL_TAG_WORDART) {
      pushWarning(
        warnings,
        {
          code: "wordart-unsupported",
          message: `WordArt on page ${currentPageIndex + 1} is unsupported — WordArt is a text-art object with no .opub equivalent, so it was dropped.`,
          pageIndex: currentPageIndex,
        },
        warningBudget,
      );
      continue;
    }

    if (record.tag === QUILL_TAG_OLE_OBJECT) {
      pushWarning(
        warnings,
        {
          code: "ole-object-unsupported",
          message: `An embedded OLE object on page ${currentPageIndex + 1} is unsupported — the object's own data cannot be converted, so the frame was dropped.`,
          pageIndex: currentPageIndex,
        },
        warningBudget,
      );
      continue;
    }

    if (record.tag === QUILL_TAG_UNSUPPORTED_FILL) {
      pushWarning(
        warnings,
        {
          code: "unsupported-fill",
          message: `A gradient, pattern or textured fill on page ${currentPageIndex + 1} was flattened to no fill — the .opub model carries solid colours and one linear gradient.`,
          pageIndex: currentPageIndex,
        },
        warningBudget,
      );
      continue;
    }

    pushWarning(
      warnings,
      {
        code: "unsupported-object",
        message: `A record of type 0x${record.tag.toString(16)} on page ${currentPageIndex + 1} is not an object this importer knows, so it was dropped.`,
        pageIndex: currentPageIndex,
      },
      warningBudget,
    );
  }

  return pages;
}

/**
 * Fallback for a content stream that is not in the record envelope: scans printable UTF-16LE text
 * and lays the blocks out as stacked text frames on one US Letter page. Everything about the
 * original layout is lost, which is exactly what `page-structure-unknown` says.
 */
function scanTextFallback(
  stream: Uint8Array,
  warnings: PubImportWarning[],
  warningBudget: { reported: boolean },
): DraftPage[] {
  const page: DraftPage = { widthPt: 612, heightPt: 792, frames: [], images: [] };
  pushWarning(
    warnings,
    {
      code: "page-structure-unknown",
      message:
        "This content stream does not follow the publisher record layout, so its text was recovered by scanning and placed as plain stacked frames on one US Letter page.",
      pageIndex: 0,
    },
    warningBudget,
  );
  pushWarning(
    warnings,
    {
      code: "margins-defaulted",
      message: "No margin information could be read from the file, so 36 pt margins were assumed.",
      pageIndex: 0,
    },
    warningBudget,
  );

  const text = new TextDecoder("utf-16le").decode(stream);
  const blocks = text.match(/[\u0020-\u007e]{4,}/g) ?? [];
  let carried = 0;
  let y = 36;
  for (const block of blocks) {
    if (carried >= MAX_FALLBACK_CHARS) {
      pushWarning(
        warnings,
        {
          code: "content-truncated",
          message: `The recovered text passed ${MAX_FALLBACK_CHARS} characters, so the remainder was dropped.`,
          pageIndex: 0,
        },
        warningBudget,
      );
      break;
    }
    const clipped = block.slice(0, MAX_FALLBACK_BLOCK_CHARS);
    carried += clipped.length;
    const lines = Math.ceil(clipped.length / 80);
    page.frames.push({
      xPt: 36,
      yPt: y,
      widthPt: 540,
      heightPt: Math.max(1, 14 * lines + 6),
      runs: [{ text: clipped, bold: false, italic: false, underline: false }],
    });
    y += 14 * lines + 12;
    if (y > 756) break;
  }
  if (page.frames.length === 0) {
    pushWarning(
      warnings,
      {
        code: "empty-page",
        message: "No text or images could be recovered from this content stream.",
        pageIndex: 0,
      },
      warningBudget,
    );
  }
  return [page];
}

// ---------------------------------------------------------------------------------------------
// Document assembly
// ---------------------------------------------------------------------------------------------

/** US Letter as the page the importer falls back to. */
const DEFAULT_PAGE_WIDTH_PT = 612;
const DEFAULT_PAGE_HEIGHT_PT = 792;
/** Assumed margins when the file carries none: 0.5 in. */
const DEFAULT_MARGIN_PT = 36;

interface Assembled {
  input: DocumentInput;
  assets: Record<string, Uint8Array>;
}

/**
 * Turns draft pages into a `DocumentInput` plus the asset byte map.
 *
 * Ids are deterministic (`pub-page-1`, `pub-story-12`, `pub-para-12-3`), so converting the same
 * file twice produces the same document — which is what makes an imported file diffable and
 * testable. One story per text frame keeps the result free of linked-chain bookkeeping: the
 * importer does not know which Publisher frames were chained, and inventing a chain would re-flow
 * text the file had already placed.
 */
function assembleDocument(
  pages: readonly DraftPage[],
  warnings: PubImportWarning[],
  warningBudget: { reported: boolean },
  options: PubImportOptions,
): Assembled {
  const assets: Record<string, Uint8Array> = {};
  const documentAssets: Record<string, AssetEntry> = {};
  const documentPages: DocumentInput["pages"] = [];
  const stories: DocumentInput["stories"] = {};
  const firstPage = pages[0] ?? {
    widthPt: DEFAULT_PAGE_WIDTH_PT,
    heightPt: DEFAULT_PAGE_HEIGHT_PT,
  };
  const widthPt = clamp(firstPage.widthPt, 1, 14_400);
  const heightPt = clamp(firstPage.heightPt, 1, 14_400);

  pages.forEach((page, pageIndex) => {
    if (page.widthPt !== widthPt || page.heightPt !== heightPt) {
      pushWarning(
        warnings,
        {
          code: "page-size-unified",
          message: `Page ${pageIndex + 1} is ${Math.round(page.widthPt)} × ${Math.round(page.heightPt)} pt, but an .opub document has one page setup — it was placed on the ${Math.round(widthPt)} × ${Math.round(heightPt)} pt page size.`,
          pageIndex,
        },
        warningBudget,
      );
    }

    const objects: NonNullable<DocumentInput["pages"][number]["objects"]> = [];
    page.frames.forEach((frame, frameIndex) => {
      const storyId = `pub-story-${pageIndex + 1}-${frameIndex + 1}`;
      const paragraphs = frame.runs
        .filter((run) => run.text.length > 0)
        .map((run, runIndex) => ({
          id: `pub-para-${pageIndex + 1}-${frameIndex + 1}-${runIndex + 1}`,
          runs: [
            {
              text: run.text,
              ...(run.bold ? { fontWeight: 700 as const } : {}),
              ...(run.italic ? { italic: true } : {}),
              ...(run.underline ? { underline: true } : {}),
              ...(run.fontSizePt === undefined ? {} : { fontSizePt: run.fontSizePt }),
              ...(run.color === undefined ? {} : { color: run.color }),
            },
          ],
        }));
      stories[storyId] = {
        id: storyId,
        paragraphs:
          paragraphs.length > 0
            ? paragraphs
            : [{ id: `pub-para-${pageIndex + 1}-${frameIndex + 1}-1`, runs: [{ text: "" }] }],
      };
      objects.push({
        id: `pub-frame-${pageIndex + 1}-${frameIndex + 1}`,
        type: "text",
        x: frame.xPt,
        y: frame.yPt,
        width: Math.max(1, frame.widthPt),
        height: Math.max(1, frame.heightPt),
        storyId,
      });
    });

    page.images.forEach((image, imageIndex) => {
      assets[image.assetId] = image.bytes;
      objects.push({
        id: `pub-image-frame-${pageIndex + 1}-${imageIndex + 1}`,
        type: "image",
        x: image.xPt,
        y: image.yPt,
        width: Math.max(1, image.widthPt),
        height: Math.max(1, image.heightPt),
        assetId: image.assetId,
      });
      // `widthPx`/`heightPx` are asset metadata, not frame fields: they belong on the AssetEntry,
      // which is assembled below from the same bytes.
      documentAssets[image.assetId] = {
        id: image.assetId,
        filename: `${image.assetId}.${image.mimeType === "image/png" ? "png" : "jpg"}`,
        mimeType: image.mimeType,
        sha256: sha256Hex(image.bytes),
        ...pxSizeOf(image.bytes),
      };
    });

    documentPages.push({
      id: `pub-page-${pageIndex + 1}`,
      objects,
    });
  });

  if (documentPages.length === 0) {
    documentPages.push({ id: "pub-page-1", objects: [] });
  }

  return {
    input: {
      schemaVersion: 1,
      id: "pub-import",
      title: options.title ?? "Imported Publisher document",
      displayUnit: "pt",
      pageSetup: {
        widthPt,
        heightPt,
        facingPages: false,
        margins: {
          top: DEFAULT_MARGIN_PT,
          bottom: DEFAULT_MARGIN_PT,
          inside: DEFAULT_MARGIN_PT,
          outside: DEFAULT_MARGIN_PT,
        },
      },
      styles: { paragraph: {}, character: {} },
      stories,
      pages: documentPages,
      assets: documentAssets,
    },
    assets,
  };
}

// ---------------------------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------------------------

/**
 * Converts a legacy Publisher `.pub` into the `.opub` document model, best-effort.
 *
 * Pages, text frames, run styles (bold, italic, underline, size, colour) and PNG/JPEG rasters come
 * across; WordArt, embedded OLE objects, gradient/pattern fills, metafile images and unknown
 * objects are reported in `warnings` and dropped. The returned document has passed `parseDocument`
 * and `assertValidDocument`, and every asset it declares is present in `assets` with the `sha256`
 * the document records — so it can go straight into `serializeOpub`.
 *
 * Throws {@link PubImportError} for any file the container reader refuses, for a file with no
 * content stream at all, and for a conversion that would not validate. A partial document is never
 * returned.
 */
export function importPubToDocument(
  bytes: Uint8Array,
  options: PubImportOptions = {},
): PubImportResult {
  const limit = Math.min(options.maxBytes ?? MAX_PUB_FILE_BYTES, MAX_PUB_FILE_BYTES);
  if (bytes.length > limit) {
    throw new PubImportError(
      "pub-too-large",
      `This .pub file is ${sizeLabel(bytes.length)}, over the ${sizeLabel(limit)} import limit. Nothing was imported.`,
    );
  }

  const warnings: PubImportWarning[] = [];
  const warningBudget = { reported: false };
  const container = openCompoundFile(bytes);

  const contentStreams = container
    .streams()
    .filter((stream) => isContentStreamPath(stream.path))
    .sort((left, right) => left.path.localeCompare(right.path));
  for (const stream of container.streams()) {
    if (!isContentStreamPath(stream.path)) {
      pushWarning(
        warnings,
        {
          code: "stream-ignored",
          message: `The stream "${stream.path}" is not page content and was ignored.`,
        },
        warningBudget,
      );
    }
  }

  if (contentStreams.length === 0) {
    throw new PubImportError(
      "pub-missing-content-stream",
      `This .pub file holds no page-content stream (no Contents/Quill stream was found among ${container.streams().length} streams), so there is nothing to import.`,
    );
  }

  const pages: DraftPage[] = [];
  for (const stream of contentStreams) {
    const data = container.readStream(stream.path);
    if (data === undefined) continue;
    if (data.length === 0) {
      pushWarning(
        warnings,
        {
          code: "empty-page",
          message: `The content stream "${stream.path}" is empty; no page was created from it.`,
          pageIndex: pages.length,
        },
        warningBudget,
      );
      continue;
    }
    const records = walkQuillRecords(data);
    const decoded =
      records === undefined
        ? scanTextFallback(data, warnings, warningBudget)
        : decodeQuillStream(data, records, warnings, warningBudget);
    for (const page of decoded) {
      if (pages.length >= MAX_IMPORTED_PAGES) break;
      pages.push(page);
    }
  }

  if (pages.length === 0 && contentStreams.length > 0) {
    // Every content stream was empty: an empty document is not an answer, an error is.
    throw new PubImportError(
      "pub-empty-content-stream",
      `Every page-content stream in this .pub file is empty, so no document could be built.`,
    );
  }

  const { input, assets } = assembleDocument(pages, warnings, warningBudget, options);

  let document: Document;
  try {
    document = parseDocument(input);
    assertValidDocument(document);
  } catch (err) {
    if (err instanceof PubImportError) throw err;
    throw new PubImportError(
      "pub-invalid-document",
      `The .pub file was read, but the converted document did not validate, so it was not returned (${messageOf(err)}).`,
    );
  }

  return { document, assets, warnings };
}
