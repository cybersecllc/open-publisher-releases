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
 *    sector that is not in the file, declare more entries, streams or depth than a document can
 *    hold, or declare more bytes in total than the budget allows — becomes a {@link PubImportError}
 *    with a stable kebab-case code. Nothing here allocates from a number the file declares before
 *    that number is bounded by {@link MAX_PUB_FILE_BYTES}, {@link MAX_PUB_STREAM_BYTES},
 *    {@link MAX_PUB_TOTAL_STREAM_BYTES}, {@link MAX_PUB_STREAM_COUNT},
 *    {@link MAX_PUB_DIRECTORY_ENTRIES} or {@link MAX_PUB_DIRECTORY_DEPTH}; nothing throws a raw
 *    `Error`, and there is no filesystem or network access: the reader takes bytes and returns
 *    bytes.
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
 *
 * The same holds for this union: `apps/web/src/io/errors.ts` has
 * `satisfies Record<PubImportErrorCode, CodeCopy>`, so a new member here is a type error in a
 * package that owns its own copy. The structural limits added for #496 therefore reuse the codes
 * below and name the constant they enforce in their message — a directory past
 * {@link MAX_PUB_DIRECTORY_ENTRIES} or {@link MAX_PUB_DIRECTORY_DEPTH} is `pub-corrupt-directory`,
 * a declared count past {@link MAX_PUB_STREAM_COUNT} is `pub-too-many-sectors`, and a total
 * extracted size past {@link MAX_PUB_TOTAL_STREAM_BYTES} is `pub-stream-too-large`. Splitting them
 * into distinct codes is a follow-up that lands with the dialog copy, not before it.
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

/**
 * Hard ceiling for the bytes one container may extract **in total** (64 MiB), checked before each
 * buffer is allocated.
 *
 * Per-stream caps alone do not bound a container: nothing in MS-CFB forces two directory entries to
 * point at disjoint sectors, so 8192 entries that each declare a 32 MiB stream can ask the reader
 * for hundreds of gigabytes while the file itself stays small — the CFB equivalent of a zip bomb.
 * The budget is what makes the total work a function of the constant, not of the file's entry
 * count. It is generous (the input file is itself capped at 50 MiB) and no real `.pub` earns it.
 */
export const MAX_PUB_TOTAL_STREAM_BYTES = 64 * 1024 * 1024;

/**
 * Hard ceiling for stream entries one container may declare (4096). A newsletter carries tens of
 * streams; a photo-heavy brochure a few hundred. Past this the file is a bomb, not a document.
 */
export const MAX_PUB_STREAM_COUNT = 4_096;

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

/**
 * Deepest storage nesting the directory walk will follow (MS-CFB storages nest; a `.pub` nests two
 * or three levels). The cap bounds both the recursion and the number of synthesised paths a cyclic
 * `child` pointer can make the walk invent.
 */
export const MAX_PUB_DIRECTORY_DEPTH = 32;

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
  overflowCode: PubImportErrorCode = "pub-too-many-sectors",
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
        overflowCode,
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
  /** Total bytes this container may still extract; see {@link MAX_PUB_TOTAL_STREAM_BYTES}. */
  private readonly maxTotalStreamBytes: number;
  /** Bytes extracted so far, charged per read so repeated reads cannot slip past the budget. */
  private usedStreamBytes = 0;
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
    maxTotalStreamBytes?: number;
  }) {
    this.bytes = parts.bytes;
    this.sectorBytes = parts.sectorBytes;
    this.totalSectors = parts.totalSectors;
    this.fat = parts.fat;
    this.miniFat = parts.miniFat;
    this.byPath = parts.byPath;
    this.entries = parts.entries;
    this.maxTotalStreamBytes = parts.maxTotalStreamBytes ?? MAX_PUB_TOTAL_STREAM_BYTES;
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
  private chain(
    start: number,
    fat: Uint32Array,
    maxSectors: number,
    what: string,
    overflowCode: PubImportErrorCode = "pub-too-many-sectors",
  ): number[] {
    return followChain(this.totalSectors, start, fat, maxSectors, what, overflowCode);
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
    // Charge the budget before the buffer exists. Charging on entry rather than on success means a
    // caller that reads the same stream twice pays twice, which is the safe direction for a bomb.
    if (this.usedStreamBytes + entry.size > this.maxTotalStreamBytes) {
      throw new PubImportError(
        "pub-stream-too-large",
        `This .pub file's streams declare ${sizeLabel(this.usedStreamBytes + entry.size)} to be read in total, over the ${sizeLabel(this.maxTotalStreamBytes)} per-file limit (MAX_PUB_TOTAL_STREAM_BYTES). Nothing more was read.`,
      );
    }
    this.usedStreamBytes += entry.size;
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

/** Per-call ceiling overrides. Every field can only lower a hard limit, never raise it. */
export interface CompoundFileLimits {
  /**
   * Total bytes this container may extract across all reads, clamped to
   * {@link MAX_PUB_TOTAL_STREAM_BYTES}. An editor holding several files at once can lower it.
   */
  readonly maxTotalStreamBytes?: number;
}

/**
 * Opens a compound-file container, validating its header before anything else is read.
 *
 * Every refusal is a {@link PubImportError}: oversize input (`pub-too-large`), short input
 * (`pub-truncated-header`), a foreign signature (`pub-not-compound-file`), an unexpected version
 * (`pub-unsupported-version`), impossible sector geometry (`pub-bad-sector-size`), absurd counts
 * (`pub-too-many-sectors`), a broken FAT/DIFAT chain (`pub-corrupt-fat`, `pub-cyclic-sector-chain`)
 * and a directory that does not describe the file (`pub-corrupt-directory` — also what a directory
 * past {@link MAX_PUB_DIRECTORY_ENTRIES}, {@link MAX_PUB_DIRECTORY_DEPTH} or
 * {@link MAX_PUB_STREAM_COUNT} reports).
 */
export function openCompoundFile(bytes: Uint8Array, limits: CompoundFileLimits = {}): CompoundFile {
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
    // Only FREESECT means "unused" in MS-CFB. Sector 0 is a perfectly ordinary sector and real
    // Microsoft Publisher files put their FIRST FAT sector there (every file in the Apache POI
    // `test-data/publisher` corpus does), so treating 0 as padding refused every genuine .pub as
    // corrupt. Zero-filled DIFAT arrays are still tolerated: a trailing 0 costs nothing because the
    // FAT sector list is truncated to the declared count below.
    if (sector === CFB_FREESECT) return;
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
  // One sector of slack over the exact cap, so a directory that is one record too long is refused
  // as "too many entries" (a fact about the directory) rather than as "too many sectors".
  const directorySectors = followChain(
    totalSectors,
    firstDirectorySector,
    fat,
    directorySectorCap + 1,
    "the directory chain",
    "pub-corrupt-directory",
  );

  const rawEntries: DirectoryEntry[] = [];
  for (const sector of directorySectors) {
    const offset = (sector + 1) * sectorBytes;
    for (
      let cursor = offset;
      cursor + CFB_DIRECTORY_ENTRY_BYTES <= offset + sectorBytes;
      cursor += CFB_DIRECTORY_ENTRY_BYTES
    ) {
      const type = view.getUint8(cursor + CFB_ENTRY_OFFSET_TYPE);
      if (type !== CFB_TYPE_STORAGE && type !== CFB_TYPE_STREAM && type !== CFB_TYPE_ROOT) continue;
      // Reaching the cap with a real entry still to come is a bomb or a corrupt directory: refuse
      // it by name instead of silently decoding a partial directory (which would hide streams).
      if (rawEntries.length >= MAX_PUB_DIRECTORY_ENTRIES) {
        throw new PubImportError(
          "pub-corrupt-directory",
          `This .pub file's directory holds more than ${MAX_PUB_DIRECTORY_ENTRIES} entries (MAX_PUB_DIRECTORY_ENTRIES), far more than a document needs, so it was not read.`,
        );
      }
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

  const declaredStreams = rawEntries.filter((entry) => entry.type === CFB_TYPE_STREAM).length;
  if (declaredStreams > MAX_PUB_STREAM_COUNT) {
    throw new PubImportError(
      "pub-too-many-sectors",
      `This .pub file's directory declares ${declaredStreams} streams, over the ${MAX_PUB_STREAM_COUNT}-stream limit (MAX_PUB_STREAM_COUNT). Nothing was read.`,
    );
  }

  // -- Paths: walk the red-black tree the directory describes --------------------------------
  const byPath = new Map<string, DirectoryEntry>();
  const ordered: DirectoryEntry[] = [];
  const visit = (index: number, parentPath: string, depth: number): void => {
    if (index === 0 || index >= rawEntries.length) return;
    const entry = rawEntries[index];
    if (entry === undefined) return;
    if (depth > MAX_PUB_DIRECTORY_DEPTH) {
      throw new PubImportError(
        "pub-corrupt-directory",
        `This .pub file is corrupt: its directory nests storages more than ${MAX_PUB_DIRECTORY_DEPTH} levels deep (MAX_PUB_DIRECTORY_DEPTH).`,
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
    // A caller may tighten the budget; it may never raise it above the hard ceiling.
    maxTotalStreamBytes: Math.min(
      limits.maxTotalStreamBytes ?? MAX_PUB_TOTAL_STREAM_BYTES,
      MAX_PUB_TOTAL_STREAM_BYTES,
    ),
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
  | "page-geometry-approximated"
  | "frame-geometry-approximated"
  | "story-shape-unmapped"
  | "chunk-payload-unsupported"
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
  /**
   * Total extracted-stream ceiling for this call, clamped to {@link MAX_PUB_TOTAL_STREAM_BYTES}.
   * Same contract as `maxBytes`: a caller with a tighter budget can lower it, never raise it.
   */
  readonly maxTotalStreamBytes?: number;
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

interface QuillWalk {
  readonly records: QuillRecord[];
  /** True when the stream held more records than {@link MAX_QUILL_RECORDS}. */
  readonly truncated: boolean;
}

/**
 * Walks the record envelope. Returns `undefined` when the stream is not in that shape (the first
 * record's tag or length does not fit), which is the caller's signal to fall back to text scanning.
 *
 * `truncated` reports that the stream carried more records than the reader decodes, so the caller
 * can warn: a file that is cut short must never look like a file that ended.
 */
function walkQuillRecords(stream: Uint8Array): QuillWalk | undefined {
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const records: QuillRecord[] = [];
  let truncated = false;
  let offset = 0;
  while (offset + QUILL_RECORD_HEADER_BYTES <= stream.length) {
    const tag = view.getUint16(offset, true);
    const length = view.getUint32(offset + 2, true);
    // A zero tag is zero padding at the end of a sector-aligned stream.
    if (tag === 0) break;
    // The envelope's tags live in one byte's range; anything else means this is not our shape.
    if (tag > 0xff) return undefined;
    if (length > stream.length - offset - QUILL_RECORD_HEADER_BYTES) return undefined;
    if (records.length >= MAX_QUILL_RECORDS) {
      truncated = true;
      break;
    }
    records.push({
      tag,
      payloadOffset: offset + QUILL_RECORD_HEADER_BYTES,
      payloadLength: length,
    });
    offset += QUILL_RECORD_HEADER_BYTES + length;
  }
  return records.length > 0 ? { records, truncated } : undefined;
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
  fontFamily?: string;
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
// Quill chunk stream (Publisher 2000+; the real `Quill/QuillSub/CONTENTS` layout)
// ---------------------------------------------------------------------------------------------

/**
 * Signature every Publisher 2000-and-later content stream starts with: `CHNKINK ` as eight ASCII
 * bytes. A stream that carries it is *not* in the provisional record envelope above, so it takes
 * the chunk path below — the envelope walker is left untouched for the synthesized fixtures.
 */
const QUILL_CHUNK_MAGIC = "CHNKINK ";
const QUILL_CHUNK_MAGIC_BYTES = 8;
/** u16 directory-entry count, little-endian, at this offset. */
const QUILL_CHUNK_COUNT_OFFSET = 0x0c;
/** First directory entry; entries are a fixed 24 bytes each, zero-filled after the last one. */
const QUILL_CHUNK_DIRECTORY_OFFSET = 0x20;
const QUILL_CHUNK_ENTRY_BYTES = 24;
/** Each entry opens with this u16; a different value is the zero-filled end of the directory. */
const QUILL_CHUNK_ENTRY_SIZE = 0x18;
const QUILL_CHUNK_ENTRY_NAME_OFFSET = 0x02;
const QUILL_CHUNK_ENTRY_INDEX_OFFSET = 0x06;
const QUILL_CHUNK_ENTRY_DATA_OFFSET = 0x10;
const QUILL_CHUNK_ENTRY_LENGTH_OFFSET = 0x14;
const QUILL_CHUNK_NAME_BYTES = 4;
/** The one chunk whose payload is story text; its bytes are UTF-16LE from first byte to last. */
const QUILL_CHUNK_TEXT = "TEXT";
/** Bound on directory entries decoded from one stream. */
const MAX_QUILL_CHUNK_ENTRIES = 4_096;
/** Bound on characters carried across from the TEXT chunks of one stream. */
const MAX_CHUNK_TEXT_CHARS = 200_000;
/** Line height and characters per line used to size a recovered frame, in points / characters. */
const CHUNK_TEXT_LINE_PT = 14;
const CHUNK_TEXT_CHARS_PER_LINE = 80;

/** One directory entry of a `CHNKINK ` stream: a four-character name and a byte range. */
interface QuillChunk {
  readonly name: string;
  readonly index: number;
  readonly dataOffset: number;
  readonly dataLength: number;
}

/** True when `stream` starts with the Publisher 2000+ chunk magic. */
function isChunkStream(stream: Uint8Array): boolean {
  if (stream.length < QUILL_CHUNK_MAGIC_BYTES) return false;
  for (let index = 0; index < QUILL_CHUNK_MAGIC_BYTES; index += 1) {
    if (stream[index] !== QUILL_CHUNK_MAGIC.charCodeAt(index)) return false;
  }
  return true;
}

/**
 * Reads the chunk directory. Every field is bounds-checked against the stream before it is used:
 * the declared entry count is capped by {@link MAX_QUILL_CHUNK_ENTRIES} *and* by the bytes that
 * remain, a non-24-byte entry ends the walk (that is the zero fill after the table), a name that is
 * not four printable ASCII characters ends it, and a chunk whose range leaves the stream ends it.
 * Returns `undefined` when the header itself does not fit, so the caller can fall back.
 *
 * The layout was read off the three genuine fixtures: a u16 count at 0x0c, 24-byte entries from
 * 0x20 (u16 0x18, the name, a u16 index, a second name, then the data offset and length as u32s),
 * and payloads starting at 0x200. `TEXT` entries hold story text as plain UTF-16LE.
 */
function readChunkDirectory(stream: Uint8Array): QuillChunk[] | undefined {
  if (!isChunkStream(stream) || stream.length < QUILL_CHUNK_DIRECTORY_OFFSET) return undefined;
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const declared = view.getUint16(QUILL_CHUNK_COUNT_OFFSET, true);
  const roomFor = Math.floor(
    (stream.length - QUILL_CHUNK_DIRECTORY_OFFSET) / QUILL_CHUNK_ENTRY_BYTES,
  );
  const count = Math.min(declared, roomFor, MAX_QUILL_CHUNK_ENTRIES);
  const chunks: QuillChunk[] = [];
  for (let entry = 0; entry < count; entry += 1) {
    const base = QUILL_CHUNK_DIRECTORY_OFFSET + entry * QUILL_CHUNK_ENTRY_BYTES;
    if (view.getUint16(base, true) !== QUILL_CHUNK_ENTRY_SIZE) break;
    let name = "";
    for (let byte = 0; byte < QUILL_CHUNK_NAME_BYTES; byte += 1) {
      const code = view.getUint8(base + QUILL_CHUNK_ENTRY_NAME_OFFSET + byte);
      if (code < 0x20 || code > 0x7e) break;
      name += String.fromCharCode(code);
    }
    if (name.length !== QUILL_CHUNK_NAME_BYTES) break;
    const dataOffset = view.getUint32(base + QUILL_CHUNK_ENTRY_DATA_OFFSET, true);
    const dataLength = view.getUint32(base + QUILL_CHUNK_ENTRY_LENGTH_OFFSET, true);
    if (dataOffset < QUILL_CHUNK_DIRECTORY_OFFSET || dataOffset > stream.length) break;
    if (dataLength > stream.length - dataOffset) break;
    chunks.push({
      name,
      index: view.getUint16(base + QUILL_CHUNK_ENTRY_INDEX_OFFSET, true),
      dataOffset,
      dataLength,
    });
  }
  return chunks.length > 0 ? chunks : undefined;
}

// ---------------------------------------------------------------------------------------------
// Page geometry (the `Contents` document chunk)
// ---------------------------------------------------------------------------------------------

/**
 * Publisher stores page and shape coordinates in **EMU** (English Metric Units): 914400 to the
 * inch, so the conversion to the canonical point is `emu / 914400 * 72`.
 */
const EMU_PER_INCH = 914_400;
const POINTS_PER_INCH = 72;

/**
 * The schema's `pageSetup` bounds, applied *before* a decoded size is accepted. A width or height
 * outside 1..14400 pt is not a page this importer can represent, so it is treated as unreadable and
 * the caller falls back, exactly as though the field were absent.
 */
const MIN_PAGE_PT = 1;
const MAX_PAGE_PT = 14_400;

/** A page size read from the file, in points. */
export interface PubPageGeometry {
  readonly widthPt: number;
  readonly heightPt: number;
}

/** Publisher's `Contents` document header: `E8 AC <version> 00`. */
const PUB_CONTENTS_BYTE_0 = 0xe8;
const PUB_CONTENTS_BYTE_1 = 0xac;
/**
 * Format version at `Contents+2`: `0x22` is the 95/97/2000 "flat chunk" dialect whose DOCUMENT
 * chunk carries the page size directly, `0x2c` is the 2002+ "block" dialect whose DOCUMENT_SIZE
 * property block does. Both are read below.
 */
const PUB_CONTENTS_VERSION_CHUNKED = 0x22;
const PUB_CONTENTS_VERSION_BLOCKS = 0x2c;

/** 95/97/2000 dialect: `u32` trailer offset at `Contents+0x16`. */
const PUB_CONTENTS_TRAILER_OFFSET = 0x16;
/**
 * Trailer: `u16 count`, then `count` 10-byte block records `{u16 skip, u16 id, u16 parent,
 * u32 chunkOffset}`.
 */
const PUB_CONTENTS_TRAILER_HEADER_BYTES = 2;
const PUB_CONTENTS_BLOCK_BYTES = 10;
const PUB_CONTENTS_BLOCK_OFFSET_OFFSET = 6;
/** Bound on block records walked in one trailer; a document needs a few hundred at most. */
const MAX_PUB_DOCUMENT_BLOCKS = 4_096;
/** The DOCUMENT chunk's `u16` type marker (95/97/2000 dialect). */
const PUB_DOCUMENT_MARKER = 0x0015;
/** Page width and height inside the DOCUMENT chunk, `u32` EMU each. */
const PUB_DOCUMENT_WIDTH_OFFSET = 0x14;
const PUB_DOCUMENT_HEIGHT_OFFSET = 0x18;
const PUB_DOCUMENT_BYTES = PUB_DOCUMENT_HEIGHT_OFFSET + 4;

/** 2002+ dialect: the DOCUMENT_SIZE property block opens `u8 0x00, u8 0x88, u32 length`. */
const PUB_PROPERTY_BLOCK_PREFIX_0 = 0x00;
const PUB_PROPERTY_BLOCK_PREFIX_1 = 0x88;
/** Property record: `u16 id, u8 type 0x20 (int32), u32 value`. */
const PUB_PROPERTY_INT_TYPE = 0x20;
const PUB_PROPERTY_WIDTH_ID = 0x03;
const PUB_PROPERTY_HEIGHT_ID = 0x04;
const PUB_PROPERTY_RECORD_BYTES = 6;

/** Converts a stored EMU length to points, rounded to 1/100 pt, or `undefined` when out of bounds. */
function emuToPt(emu: number): number | undefined {
  const pt = (emu / EMU_PER_INCH) * POINTS_PER_INCH;
  if (!Number.isFinite(pt) || pt < MIN_PAGE_PT || pt > MAX_PAGE_PT) return undefined;
  return Math.round(pt * 100) / 100;
}

/** Bounds-checked little-endian `u32` at `offset`, or `undefined` when it would run past the end. */
function readU32At(stream: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 4 > stream.length) return undefined;
  return (
    (stream[offset]! |
      (stream[offset + 1]! << 8) |
      (stream[offset + 2]! << 16) |
      (stream[offset + 3]! << 24)) >>>
    0
  );
}

/** Bounds-checked little-endian `u16` at `offset`, or `undefined` when it would run past the end. */
function readU16At(stream: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 2 > stream.length) return undefined;
  return stream[offset]! | (stream[offset + 1]! << 8);
}

/**
 * Reads the page size from the 95/97/2000 `Contents` dialect.
 *
 * The stream is `E8 AC 22 00`, a header, chunks, and a trailer at the `u32` stored at `+0x16`.
 * The trailer names every block by offset; the block whose first `u16` is
 * {@link PUB_DOCUMENT_MARKER} (0x0015, Publisher's DOCUMENT chunk) holds the page width and
 * height as `u32` EMU at `+0x14`/`+0x18`. Every count and offset is bounded by the stream length
 * and by {@link MAX_PUB_DOCUMENT_BLOCKS} before it is used, so a corrupt trailer cannot make the
 * walk unbounded, and a block that names bytes past the stream is skipped rather than read.
 */
function decodeChunkedPageGeometry(stream: Uint8Array): PubPageGeometry | undefined {
  const trailer = readU32At(stream, PUB_CONTENTS_TRAILER_OFFSET);
  if (trailer === undefined || trailer < 0x1a) return undefined;
  const declared = readU16At(stream, trailer);
  if (declared === undefined) return undefined;
  const roomFor = Math.floor(
    (stream.length - trailer - PUB_CONTENTS_TRAILER_HEADER_BYTES) / PUB_CONTENTS_BLOCK_BYTES,
  );
  if (roomFor <= 0) return undefined;
  const count = Math.min(declared, roomFor, MAX_PUB_DOCUMENT_BLOCKS);
  for (let block = 0; block < count; block += 1) {
    const base = trailer + PUB_CONTENTS_TRAILER_HEADER_BYTES + block * PUB_CONTENTS_BLOCK_BYTES;
    const chunkOffset = readU32At(stream, base + PUB_CONTENTS_BLOCK_OFFSET_OFFSET);
    if (chunkOffset === undefined || chunkOffset + PUB_DOCUMENT_BYTES > stream.length) continue;
    if (readU16At(stream, chunkOffset) !== PUB_DOCUMENT_MARKER) continue;
    const widthEmu = readU32At(stream, chunkOffset + PUB_DOCUMENT_WIDTH_OFFSET);
    const heightEmu = readU32At(stream, chunkOffset + PUB_DOCUMENT_HEIGHT_OFFSET);
    if (widthEmu === undefined || heightEmu === undefined) continue;
    const widthPt = emuToPt(widthEmu);
    const heightPt = emuToPt(heightEmu);
    if (widthPt !== undefined && heightPt !== undefined) return { widthPt, heightPt };
  }
  return undefined;
}

/**
 * Reads the page size from the 2002+ `Contents` dialect (`E8 AC 2C 00`).
 *
 * That dialect replaces fixed chunks with `{u8 id, u8 type}` blocks. The DOCUMENT_SIZE block
 * (`00 88 <u32 length>`) carries its properties as `u16 id, u8 type, value` records; ids
 * {@link PUB_PROPERTY_WIDTH_ID} and {@link PUB_PROPERTY_HEIGHT_ID} with type `0x20` are the page
 * width and height as `u32` EMU. Rather than re-implement the whole block grammar, the stream is
 * scanned for that exact property pair and accepted only when it is introduced by the block
 * prefix, both values land inside the page bounds, and the points are finite. The scan is a single
 * bounded pass over bytes the caller already has, and takes the first match in stream order, so two
 * conversions of the same bytes return the same size.
 */
function decodeBlockPageGeometry(stream: Uint8Array): PubPageGeometry | undefined {
  const last = stream.length - PUB_PROPERTY_RECORD_BYTES * 2;
  for (let offset = 0; offset <= last; offset += 1) {
    if (stream[offset] !== PUB_PROPERTY_WIDTH_ID) continue;
    if (stream[offset + 1] !== PUB_PROPERTY_INT_TYPE) continue;
    if (stream[offset + PUB_PROPERTY_RECORD_BYTES] !== PUB_PROPERTY_HEIGHT_ID) continue;
    if (stream[offset + PUB_PROPERTY_RECORD_BYTES + 1] !== PUB_PROPERTY_INT_TYPE) continue;
    // The pair inside a DOCUMENT_SIZE block is introduced by `00 88 <u32 length>`; without that
    // anchor a coincidental byte pattern elsewhere in the stream could be read as a page size.
    if (offset < PUB_PROPERTY_RECORD_BYTES) continue;
    if (stream[offset - 6] !== PUB_PROPERTY_BLOCK_PREFIX_0) continue;
    if (stream[offset - 5] !== PUB_PROPERTY_BLOCK_PREFIX_1) continue;
    const widthEmu = readU32At(stream, offset + 2);
    const heightEmu = readU32At(stream, offset + 2 + PUB_PROPERTY_RECORD_BYTES);
    if (widthEmu === undefined || heightEmu === undefined) continue;
    const widthPt = emuToPt(widthEmu);
    const heightPt = emuToPt(heightEmu);
    if (widthPt !== undefined && heightPt !== undefined) return { widthPt, heightPt };
  }
  return undefined;
}

/**
 * Decodes the page size from a `Contents` stream, whichever Publisher dialect wrote it, or
 * `undefined` when the stream is not a `Contents` document or carries no readable size. This is
 * the only place page geometry is read; a stream the importer does not recognise is not guessed
 * at, and the caller falls back to US Letter with a warning.
 *
 * Empirically, all three Apache POI fixtures are A4: `Sample_2010.pub` (2002+ dialect) stores
 * 7560000 × 10692000 EMU in its DOCUMENT_SIZE block — 8.2677 × 11.6929 in — and `Sample98.pub`
 * (95/97 dialect) stores the same pair in its DOCUMENT chunk. `Simple.pub` (2007) stores it in the
 * DOCUMENT_SIZE block too. (The corpus brief expected two of them to be US Letter; the bytes do
 * not agree, so the tests assert the file's own A4 size for all three and cover Letter with a
 * synthetic 2002+ stream.)
 */
export function decodePubPageGeometry(stream: Uint8Array): PubPageGeometry | undefined {
  if (stream.length < 4) return undefined;
  if (stream[0] !== PUB_CONTENTS_BYTE_0 || stream[1] !== PUB_CONTENTS_BYTE_1) return undefined;
  if (stream[3] !== 0x00) return undefined;
  if (stream[2] === PUB_CONTENTS_VERSION_CHUNKED) return decodeChunkedPageGeometry(stream);
  if (stream[2] === PUB_CONTENTS_VERSION_BLOCKS) return decodeBlockPageGeometry(stream);
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Text colour (Contents palettes, Quill PL chunk and FDPC colour tokens; issue #691)
// ---------------------------------------------------------------------------------------------

/**
 * Published colour tokens decoded from the fixtures:
 *
 * - 95/97/2000: a `0x2e` `u32` value shaped `0xE0xx00NN`, where `NN` is the palette index.
 * - 2002+: a `0x44` container whose child (`id 0x00`, type `0x22`) is an index into the Quill
 *   `PL ` chunk; that entry's `01 22` value carries the palette index in its low byte. The sibling
 *   `0x48` container is ignored, as libmspub does.
 */
const PUB_COLOR_TOKEN_ID = 0x2e;
const PUB_COLOR_CONTAINER_ID = 0x44;
const PUB_COLOR_CONTAINER_TYPE = 0x8a;
const PUB_COLOR_CHILD_ID = 0x00;
const PUB_COLOR_VALUE_TYPE = 0x22;
const PUB_COLOR_INDEX_MASK = 0xff;
const PUB_2K_COLOR_REF_HIGH = 0xe0;

/**
 * Built-in 95/97/2000 colour table, the subset the fixtures justify: `Sample98.pub`'s Contents
 * palette stores raw index `0x1e` in slot 5 and the hyperlink runs reference slot 5, and the 2002+
 * fixture's palette resolves the same slot to `#0066ff`, so `0x1e` is that blue. The rest of the
 * table is not in the fixtures and is left unresolved rather than guessed.
 */
const PUB_2K_BUILTIN_COLORS: Readonly<Record<number, string>> = { 0x1e: "#0066ff" };

/** A palette index resolved to `#rrggbb`; `undefined` marks the default/unknown slot. */
type PubColorPalette = readonly (string | undefined)[];

/** Bound on palette entries decoded from one file. */
const MAX_PUB_PALETTE_ENTRIES = 256;
/** Bound on blocks walked in one 2002+ Contents/Quill block list. */
const MAX_PUB_BLOCKS = 8_192;

/** 95/97/2000 Contents palette record marker; entries are 8 `u32` values at `+0xA0`. */
const PUB_CONTENTS_PALETTE_MARKER = 0x47;
const PUB_CONTENTS_PALETTE_ENTRIES = 8;
const PUB_CONTENTS_PALETTE_ENTRIES_OFFSET = 0xa0;
/** 2002+ Contents trailer offset (`Contents+0x1a`), chunk type, and chunk-record child ids. */
const PUB_CONTENTS_BLOCKS_TRAILER_OFFSET = 0x1a;
const PUB_CONTENTS_PALETTE_CHUNK_TYPE = 0x5c;
const PUB_CHUNK_REF_TYPE_ID = 2;
const PUB_CHUNK_REF_OFFSET_ID = 4;
const PUB_PALETTE_BLOCK_ID = 2;
const PUB_PALETTE_ENTRY_VALUE_ID = 1;
const PUB_PALETTE_VALUE_TYPE = 0x20;

/** `#rrggbb` from a stored `0x00BBGGRR` colour value (Publisher stores colour bytes BGR). */
function colorFromBgr(value: number): string {
  return hexColor(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff);
}

/** Resolves one 95/97/2000 palette slot: a `0x20`-prefixed literal BGR value or a built-in index. */
function pub2kPaletteColor(raw: number): string | undefined {
  if ((raw & 0xff000000) === 0x20000000) return colorFromBgr(raw & 0x00ffffff);
  return PUB_2K_BUILTIN_COLORS[raw];
}

/**
 * Fixed payload widths of the 2002+ `Contents`/Quill property-block types the fixtures use.
 * Container types (`0x80`..`0xa0`) carry a `u32` length instead; a type outside these two tables
 * ends that block list rather than misreading the bytes behind it as colours.
 */
const PUB_BLOCK_WIDTHS: Readonly<Record<number, number>> = {
  0x00: 0,
  0x05: 0,
  0x07: 2,
  0x08: 0,
  0x0a: 0,
  0x10: 2,
  0x12: 2,
  0x18: 2,
  0x1a: 2,
  0x20: 4,
  0x22: 4,
  0x28: 8,
  0x38: 16,
  0x48: 24,
  0x58: 4,
  0x68: 4,
  0x70: 4,
  0x78: 0,
  0xb8: 4,
};

const PUB_BLOCK_CONTAINER_TYPES = new Set([0x80, 0x82, 0x88, 0x8a, 0x90, 0x98, 0xa0]);

interface PubBlock {
  readonly id: number;
  readonly type: number;
  /** Little-endian value of a fixed-width block; `0` for zero-width blocks and containers. */
  readonly value: number;
  readonly children?: PubBlock[];
}

/**
 * Parses a sequence of `{u8 id, u8 type, payload}` property blocks (the 2002+ `Contents` and Quill
 * property-list grammar), recursing into containers. Returns the blocks parsed so far when it
 * meets a type it does not know or a length that would leave the range, so a palette or PL record
 * followed by an unmodelled block still yields its prefix instead of being discarded.
 */
function parsePubBlocks(
  stream: Uint8Array,
  start: number,
  end: number,
  budget: { count: number },
  depth = 0,
): PubBlock[] {
  const blocks: PubBlock[] = [];
  if (depth > MAX_QUILL_STYLE_DEPTH) return blocks;
  let offset = start;
  while (offset + 2 <= end) {
    if (budget.count >= MAX_PUB_BLOCKS) break;
    const id = stream[offset]!;
    const type = stream[offset + 1]!;
    offset += 2;
    if (PUB_BLOCK_CONTAINER_TYPES.has(type)) {
      const size = readU32At(stream, offset);
      if (size === undefined || size < 4 || offset + size > end) break;
      budget.count += 1;
      const children = parsePubBlocks(stream, offset + 4, offset + size, budget, depth + 1);
      blocks.push({ id, type, value: size, children });
      offset += size;
      continue;
    }
    const width = PUB_BLOCK_WIDTHS[type];
    if (width === undefined || offset + width > end) break;
    let value = 0;
    for (let byte = 0; byte < width; byte += 1) {
      value = (value | (stream[offset + byte]! << (8 * byte))) >>> 0;
    }
    budget.count += 1;
    blocks.push({ id, type, value });
    offset += width;
  }
  return blocks;
}

interface PubChunkRef {
  readonly type: number;
  readonly offset: number;
}

/**
 * Collects the `{id 2: chunk type, id 4: chunk offset}` records of a 2002+ Contents block tree.
 * Bounded by the parse budget in `parsePubBlocks`; nesting is capped at the shared style depth.
 */
function collectPubChunkRefs(blocks: readonly PubBlock[], refs: PubChunkRef[], depth = 0): void {
  if (depth > MAX_QUILL_STYLE_DEPTH) return;
  for (const block of blocks) {
    if (block.children === undefined) continue;
    let type: number | undefined;
    let offset: number | undefined;
    for (const child of block.children) {
      if (child.id === PUB_CHUNK_REF_TYPE_ID) type = child.value;
      if (child.id === PUB_CHUNK_REF_OFFSET_ID) offset = child.value;
    }
    if (type !== undefined && offset !== undefined) refs.push({ type, offset });
    collectPubChunkRefs(block.children, refs, depth + 1);
  }
}

/**
 * Reads the 95/97/2000 Contents palette: the trailer block whose chunk opens with marker `0x47`
 * holds 8 `u32` slots at `+0xA0`. `Sample98.pub` stores slot 5 as raw `0x1e`, the blue the
 * hyperlink runs reference.
 */
function decodeChunkedPalette(stream: Uint8Array): PubColorPalette {
  const trailer = readU32At(stream, PUB_CONTENTS_TRAILER_OFFSET);
  if (trailer === undefined || trailer < 0x1a) return [];
  const declared = readU16At(stream, trailer);
  if (declared === undefined) return [];
  const roomFor = Math.floor(
    (stream.length - trailer - PUB_CONTENTS_TRAILER_HEADER_BYTES) / PUB_CONTENTS_BLOCK_BYTES,
  );
  if (roomFor <= 0) return [];
  const count = Math.min(declared, roomFor, MAX_PUB_DOCUMENT_BLOCKS);
  const entriesBytes = PUB_CONTENTS_PALETTE_ENTRIES * 4;
  for (let block = 0; block < count; block += 1) {
    const base = trailer + PUB_CONTENTS_TRAILER_HEADER_BYTES + block * PUB_CONTENTS_BLOCK_BYTES;
    const chunkOffset = readU32At(stream, base + PUB_CONTENTS_BLOCK_OFFSET_OFFSET);
    if (
      chunkOffset === undefined ||
      chunkOffset + PUB_CONTENTS_PALETTE_ENTRIES_OFFSET + entriesBytes > stream.length
    ) {
      continue;
    }
    if (readU16At(stream, chunkOffset) !== PUB_CONTENTS_PALETTE_MARKER) continue;
    const palette: (string | undefined)[] = [];
    for (let index = 0; index < PUB_CONTENTS_PALETTE_ENTRIES; index += 1) {
      const raw = readU32At(stream, chunkOffset + PUB_CONTENTS_PALETTE_ENTRIES_OFFSET + index * 4);
      if (raw === undefined) return [];
      palette.push(pub2kPaletteColor(raw));
    }
    return palette;
  }
  return [];
}

/**
 * Reads the 2002+ Contents palette: the chunk record of type `0x5c` in the trailer's block tree
 * holds a `02 a0` container whose children are the entries — a zero-width `00 78` dummy at slot 0
 * followed by `00 88` containers, each with one `01 20` `u32` stored BGR. `Sample_2010.pub` slot 5
 * is `0xff6600`, i.e. RGB `#0066ff`.
 */
function decodeBlockPalette(stream: Uint8Array): PubColorPalette {
  const trailerOffset = readU32At(stream, PUB_CONTENTS_BLOCKS_TRAILER_OFFSET);
  if (trailerOffset === undefined || trailerOffset + 4 > stream.length) return [];
  const trailerLength = readU32At(stream, trailerOffset);
  if (trailerLength === undefined || trailerLength < 4) return [];
  const trailerEnd = Math.min(stream.length, trailerOffset + trailerLength);
  if (trailerEnd <= trailerOffset + 4) return [];
  const refs: PubChunkRef[] = [];
  collectPubChunkRefs(parsePubBlocks(stream, trailerOffset + 4, trailerEnd, { count: 0 }), refs);
  const chunk = refs.find((ref) => ref.type === PUB_CONTENTS_PALETTE_CHUNK_TYPE);
  if (chunk === undefined) return [];
  const chunkLength = readU32At(stream, chunk.offset);
  if (
    chunkLength === undefined ||
    chunkLength < 4 ||
    chunk.offset + 2 > stream.length ||
    chunk.offset + chunkLength > stream.length
  ) {
    return [];
  }
  const paletteBlocks = parsePubBlocks(stream, chunk.offset + 4, chunk.offset + chunkLength, {
    count: 0,
  });
  const container = paletteBlocks.find(
    (block) => block.id === PUB_PALETTE_BLOCK_ID && block.children !== undefined,
  );
  if (container?.children === undefined) return [];
  const palette: (string | undefined)[] = [];
  for (const entry of container.children) {
    if (palette.length >= MAX_PUB_PALETTE_ENTRIES) break;
    if (entry.children === undefined) {
      palette.push(undefined);
      continue;
    }
    const value = entry.children.find(
      (child) => child.id === PUB_PALETTE_ENTRY_VALUE_ID && child.type === PUB_PALETTE_VALUE_TYPE,
    );
    palette.push(value === undefined ? undefined : colorFromBgr(value.value & 0x00ffffff));
  }
  return palette;
}

/** Decodes the document colour palette from a `Contents` stream of either dialect. */
function decodePubPalette(stream: Uint8Array): PubColorPalette {
  if (stream.length < 4) return [];
  if (stream[0] !== PUB_CONTENTS_BYTE_0 || stream[1] !== PUB_CONTENTS_BYTE_1) return [];
  if (stream[3] !== 0x00) return [];
  if (stream[2] === PUB_CONTENTS_VERSION_CHUNKED) return decodeChunkedPalette(stream);
  if (stream[2] === PUB_CONTENTS_VERSION_BLOCKS) return decodeBlockPalette(stream);
  return [];
}

/** Quill chunk carrying the 2002+ colour-entry list (`PL` padded to four bytes with spaces). */
const QUILL_CHUNK_PL = "PL  ";
const MAX_QUILL_PALETTE_LIST_ENTRIES = 256;
const PUB_COLOR_PL_ENTRY_ID = 0x01;

/**
 * Parses the Quill `PL  ` chunk: a `u32` count, then a block list. Every `01 22` block is one
 * entry; its `u32` value's low byte is the document palette index (`Sample_2010.pub` has
 * `entry[0] = 0x08000000` and `entry[1] = 0x08000005`, so the hyperlink's `0x44` child value 1
 * resolves to palette slot 5).
 */
function decodeQuillPaletteList(
  chunks: readonly QuillChunk[],
  stream: Uint8Array,
): readonly (number | undefined)[] {
  const chunk = [...chunks]
    .filter((candidate) => candidate.name === QUILL_CHUNK_PL)
    .sort((left, right) => left.index - right.index || left.dataOffset - right.dataOffset)[0];
  if (chunk === undefined) return [];
  const end = Math.min(stream.length, chunk.dataOffset + chunk.dataLength);
  const count = readU32At(stream, chunk.dataOffset);
  if (count === undefined || count === 0 || count > MAX_QUILL_PALETTE_LIST_ENTRIES) return [];
  const blocks = parsePubBlocks(stream, chunk.dataOffset + 4, end, { count: 0 });
  return blocks
    .filter((block) => block.id === PUB_COLOR_PL_ENTRY_ID && block.type === PUB_COLOR_VALUE_TYPE)
    .slice(0, count)
    .map((block) => block.value & PUB_COLOR_INDEX_MASK);
}

// ---------------------------------------------------------------------------------------------
// Frame geometry (Escher shapes, and the 95/97 `Contents` block fallback)
// ---------------------------------------------------------------------------------------------

/** Bounds-checked signed little-endian `i32` at `offset`, or `undefined` when it would run out. */
function readI32At(stream: Uint8Array, offset: number): number | undefined {
  const value = readU32At(stream, offset);
  return value === undefined ? undefined : value | 0;
}

/** One shape's bounds as stored by Publisher: signed EMU offsets from the page centre. */
interface ShapeBoundsEmu {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  /** Story/text id from the shape's ClientTextbox, when the shape carries text. */
  readonly storyId?: number;
  /** Shape id from the shape's Opt record, when present. */
  readonly shapeId?: number;
}

/** A frame rectangle converted to points and clamped inside the page. */
interface FrameRectPt {
  readonly xPt: number;
  readonly yPt: number;
  readonly widthPt: number;
  readonly heightPt: number;
  /** Story id of the shape this rectangle came from, when it declares one. */
  readonly storyId?: number;
}

/** OfficeArt record header: u16 version/instance, u16 type, u32 payload length. */
const ESCHER_HEADER_BYTES = 8;
const ESCHER_CONTAINER_VERSION = 0xf;
const ESCHER_REC_SP_CONTAINER = 0xf004;
const ESCHER_REC_OPT = 0xf00b;
const ESCHER_REC_CLIENT_TEXTBOX = 0xf00d;
const ESCHER_REC_CLIENT_ANCHOR = 0xf010;
/** ClientAnchor's four property records: `01 20 <i32>` .. `04 20 <i32>`. */
const ESCHER_ANCHOR_PROPERTY_TYPE = 0x20;
const ESCHER_ANCHOR_PROPERTY_BYTES = 6;
const ESCHER_ANCHOR_PROPERTY_COUNT = 4;
const ESCHER_ANCHOR_BYTES = ESCHER_ANCHOR_PROPERTY_BYTES * ESCHER_ANCHOR_PROPERTY_COUNT;
const ESCHER_ANCHOR_IDS = [0x01, 0x02, 0x03, 0x04] as const;
/** ClientTextbox story id property and Opt shape-id property. */
const ESCHER_TEXTBOX_STORY_ID = 0x01;
const ESCHER_OPT_SHAPE_ID = 0x80;
/** Bound on shapes decoded from one file. */
const MAX_PUB_SHAPES = 4_096;

/** 95/97 `Contents` text-shape block prefix; the four i32 EMU bounds follow it directly. */
const PUB_CONTENTS_TEXT_BLOCK_PREFIX = [0x08, 0x00, 0x7e, 0x76, 0x00, 0x00] as const;
const PUB_CONTENTS_TEXT_STORY_OFFSET = 0x58;
const PUB_CONTENTS_TEXT_BLOCK_BYTES = PUB_CONTENTS_TEXT_STORY_OFFSET + 2;

/** Reads the four bounds from a ClientAnchor payload, scanning past its 4-byte prefix. */
function decodeEscherClientAnchor(
  stream: Uint8Array,
  view: DataView,
  start: number,
  end: number,
): Omit<ShapeBoundsEmu, "storyId" | "shapeId"> | undefined {
  const last = end - ESCHER_ANCHOR_BYTES;
  for (let offset = start; offset <= last; offset += 1) {
    let matched = true;
    for (let property = 0; property < ESCHER_ANCHOR_PROPERTY_COUNT; property += 1) {
      const base = offset + property * ESCHER_ANCHOR_PROPERTY_BYTES;
      if (
        stream[base] !== ESCHER_ANCHOR_IDS[property] ||
        stream[base + 1] !== ESCHER_ANCHOR_PROPERTY_TYPE
      ) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    return {
      left: view.getInt32(offset + 2, true),
      top: view.getInt32(offset + 8, true),
      right: view.getInt32(offset + 14, true),
      bottom: view.getInt32(offset + 20, true),
    };
  }
  return undefined;
}

/** Story id from a ClientTextbox payload (`0a 00 00 00 01 20 <u32>`). */
function decodeEscherTextboxStoryId(
  stream: Uint8Array,
  start: number,
  end: number,
): number | undefined {
  for (let offset = start; offset + 6 <= end; offset += 1) {
    if (
      stream[offset] === ESCHER_TEXTBOX_STORY_ID &&
      stream[offset + 1] === ESCHER_ANCHOR_PROPERTY_TYPE
    ) {
      const storyId = readU32At(stream, offset + 2);
      if (storyId !== undefined && storyId > 0) return storyId;
    }
  }
  return undefined;
}

/** Shape id from an Opt payload's `0x0080` property. */
function decodeEscherOptShapeId(
  stream: Uint8Array,
  start: number,
  end: number,
): number | undefined {
  for (let offset = start; offset + 6 <= end; offset += 1) {
    if (stream[offset] === ESCHER_OPT_SHAPE_ID && stream[offset + 1] === 0x00) {
      const shapeId = readU32At(stream, offset + 2);
      if (shapeId !== undefined && shapeId > 0) return shapeId;
    }
  }
  return undefined;
}

/**
 * Decodes text-shape rectangles from an `Escher/EscherStm` stream.
 *
 * The stream is a sequence of OfficeArt records; text shapes are `SpContainer` (`0xF004`) records
 * whose children hold the ClientAnchor (`0xF010`) bounds and the ClientTextbox (`0xF00D`) story id.
 * Top-level records are not always contiguous, so the container scan tolerates gaps, while the
 * children inside a container must tile its payload exactly or the candidate is ignored.
 */
function decodeEscherShapes(stream: Uint8Array): ShapeBoundsEmu[] {
  if (stream.length < ESCHER_HEADER_BYTES) return [];
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const shapes: ShapeBoundsEmu[] = [];
  for (
    let offset = 0;
    offset + ESCHER_HEADER_BYTES <= stream.length && shapes.length < MAX_PUB_SHAPES;
    offset += 1
  ) {
    if (view.getUint16(offset + 2, true) !== ESCHER_REC_SP_CONTAINER) continue;
    if ((view.getUint16(offset, true) & 0xf) !== ESCHER_CONTAINER_VERSION) continue;
    const length = view.getUint32(offset + 4, true);
    const payloadStart = offset + ESCHER_HEADER_BYTES;
    const payloadEnd = payloadStart + length;
    if (payloadEnd > stream.length) continue;

    let anchor: Omit<ShapeBoundsEmu, "storyId" | "shapeId"> | undefined;
    let storyId: number | undefined;
    let shapeId: number | undefined;
    let child = payloadStart;
    let valid = true;
    while (child < payloadEnd) {
      if (child + ESCHER_HEADER_BYTES > payloadEnd) {
        valid = false;
        break;
      }
      const type = view.getUint16(child + 2, true);
      const recordLength = view.getUint32(child + 4, true);
      const dataStart = child + ESCHER_HEADER_BYTES;
      const dataEnd = dataStart + recordLength;
      if (dataEnd > payloadEnd) {
        valid = false;
        break;
      }
      if (type === ESCHER_REC_CLIENT_ANCHOR && anchor === undefined) {
        anchor = decodeEscherClientAnchor(stream, view, dataStart, dataEnd);
      } else if (type === ESCHER_REC_CLIENT_TEXTBOX && storyId === undefined) {
        storyId = decodeEscherTextboxStoryId(stream, dataStart, dataEnd);
      } else if (type === ESCHER_REC_OPT && shapeId === undefined) {
        shapeId = decodeEscherOptShapeId(stream, dataStart, dataEnd);
      }
      child = dataEnd;
    }
    if (!valid) continue;
    // A valid container is skipped whole so bytes inside it cannot be mistaken for another header.
    offset = payloadEnd - 1;
    if (anchor === undefined || storyId === undefined) continue;
    shapes.push({
      ...anchor,
      storyId,
      ...(shapeId === undefined ? {} : { shapeId }),
    });
  }
  return shapes;
}

/**
 * Decodes text-shape rectangles from the 95/97 `Contents` stream when there is no Escher stream.
 *
 * The trailer named at `Contents+0x16` lists 10-byte block records; a block whose offset points at
 * `08 00 7e 76 00 00` is a text box, followed immediately by its four signed i32 EMU bounds, with
 * the story id as a u16 at `+0x58`. Other prefixes (tables, frames) are skipped.
 */
function decodeContentsShapeBlocks(stream: Uint8Array): ShapeBoundsEmu[] {
  if (stream.length < 4) return [];
  if (stream[0] !== PUB_CONTENTS_BYTE_0 || stream[1] !== PUB_CONTENTS_BYTE_1) return [];
  if (stream[2] !== PUB_CONTENTS_VERSION_CHUNKED || stream[3] !== 0x00) return [];
  const trailer = readU32At(stream, PUB_CONTENTS_TRAILER_OFFSET);
  if (trailer === undefined || trailer < 0x1a) return [];
  const declared = readU16At(stream, trailer);
  if (declared === undefined) return [];
  const roomFor = Math.floor(
    (stream.length - trailer - PUB_CONTENTS_TRAILER_HEADER_BYTES) / PUB_CONTENTS_BLOCK_BYTES,
  );
  if (roomFor <= 0) return [];
  const count = Math.min(declared, roomFor, MAX_PUB_DOCUMENT_BLOCKS);
  const shapes: ShapeBoundsEmu[] = [];
  for (let block = 0; block < count && shapes.length < MAX_PUB_SHAPES; block += 1) {
    const base = trailer + PUB_CONTENTS_TRAILER_HEADER_BYTES + block * PUB_CONTENTS_BLOCK_BYTES;
    const chunkOffset = readU32At(stream, base + PUB_CONTENTS_BLOCK_OFFSET_OFFSET);
    if (chunkOffset === undefined || chunkOffset + PUB_CONTENTS_TEXT_BLOCK_BYTES > stream.length) {
      continue;
    }
    let matchesPrefix = true;
    for (let index = 0; index < PUB_CONTENTS_TEXT_BLOCK_PREFIX.length; index += 1) {
      if (stream[chunkOffset + index] !== PUB_CONTENTS_TEXT_BLOCK_PREFIX[index]) {
        matchesPrefix = false;
        break;
      }
    }
    if (!matchesPrefix) continue;
    const storyId = readU16At(stream, chunkOffset + PUB_CONTENTS_TEXT_STORY_OFFSET);
    if (storyId === undefined || storyId === 0) continue;
    const left = readI32At(stream, chunkOffset + 6);
    const top = readI32At(stream, chunkOffset + 10);
    const right = readI32At(stream, chunkOffset + 14);
    const bottom = readI32At(stream, chunkOffset + 18);
    if (left === undefined || top === undefined || right === undefined || bottom === undefined) {
      continue;
    }
    if (right <= left || bottom <= top) continue;
    shapes.push({ left, top, right, bottom, storyId });
  }
  return shapes;
}

/** Finds text-shape bounds in the Escher stream, else in a chunked `Contents` stream. */
function decodePubShapeBounds(
  container: CompoundFile,
  loaded: readonly { readonly path: string; readonly data: Uint8Array | undefined }[],
): ShapeBoundsEmu[] {
  const escherPath = container
    .streams()
    .find((stream) => (stream.path.split("/").pop() ?? "").toLowerCase() === "escherstm")?.path;
  if (escherPath !== undefined) {
    const data = container.readStream(escherPath);
    if (data !== undefined && data.length > 0) {
      const shapes = decodeEscherShapes(data);
      if (shapes.length > 0) return shapes;
    }
  }
  for (const stream of loaded) {
    if (stream.data === undefined) continue;
    if ((stream.path.split("/").pop() ?? "").toLowerCase() !== "contents") continue;
    const shapes = decodeContentsShapeBlocks(stream.data);
    if (shapes.length > 0) return shapes;
  }
  return [];
}

/** Converts stored EMU to points rounded to 1/100 pt. */
function emuToFramePt(emu: number): number {
  return Math.round((emu / EMU_PER_INCH) * POINTS_PER_INCH * 100) / 100;
}

/**
 * Turns page-centre-relative shape bounds into page-absolute rectangles, clamped inside the page
 * and at least 1 pt in both dimensions (the schema invariant).
 */
function shapeBoundsToFrameRects(
  shapes: readonly ShapeBoundsEmu[],
  pageWidthPt: number,
  pageHeightPt: number,
): FrameRectPt[] {
  const emuPerPt = EMU_PER_INCH / POINTS_PER_INCH;
  const halfWidthEmu = Math.round(pageWidthPt * emuPerPt) / 2;
  const halfHeightEmu = Math.round(pageHeightPt * emuPerPt) / 2;
  const rects: FrameRectPt[] = [];
  for (const shape of shapes) {
    const rawX = emuToFramePt(shape.left + halfWidthEmu);
    const rawY = emuToFramePt(shape.top + halfHeightEmu);
    const rawWidth = emuToFramePt(shape.right - shape.left);
    const rawHeight = emuToFramePt(shape.bottom - shape.top);
    if (
      !Number.isFinite(rawX) ||
      !Number.isFinite(rawY) ||
      !Number.isFinite(rawWidth) ||
      !Number.isFinite(rawHeight)
    ) {
      continue;
    }
    const xPt = clamp(rawX, 0, Math.max(0, pageWidthPt - 1));
    const yPt = clamp(rawY, 0, Math.max(0, pageHeightPt - 1));
    const widthPt = Math.min(Math.max(1, rawWidth), Math.max(1, pageWidthPt - xPt));
    const heightPt = Math.min(Math.max(1, rawHeight), Math.max(1, pageHeightPt - yPt));
    rects.push({
      xPt,
      yPt,
      widthPt,
      heightPt,
      ...(shape.storyId === undefined ? {} : { storyId: shape.storyId }),
    });
  }
  return rects;
}

/** `SYID` chunk: story ids in the same order as the `STRS` lengths. */
const QUILL_CHUNK_SYID = "SYID";
/** `STRS` chunk: per-story text lengths in UTF-16 code units. */
const QUILL_CHUNK_STRS = "STRS";
/** `SYID` payload: an opaque `u32` header (the highest story id in the fixtures), `u32 num`, then `num` × `u32` story ids. */
const QUILL_SYID_HEADER_BYTES = 8;
/** `STRS` payload prefix: `u32 num`, `u32 8`, then at +12 `num` × `u32` lengths. */
const QUILL_STRS_HEADER_BYTES = 12;
const QUILL_STRS_HEADER_WORD = 8;
/** Bound on story spans decoded from one SYID/STRS pair. */
const MAX_QUILL_STORY_SPANS = 4_096;

/** One story's id and its text length in UTF-16 code units, as the Quill chunks declare them. */
interface QuillStorySpan {
  readonly storyId: number;
  readonly length: number;
}

/**
 * Pairs the `SYID` story ids with the `STRS` per-story lengths, which Publisher stores in the same
 * order. Returns `undefined` when either chunk is absent or does not match the documented layout,
 * when their counts disagree, or when no story carries any length — in which case the caller keeps
 * the deterministic whole-text fallback rather than guessing a mapping.
 */
function decodeQuillStorySpans(
  chunks: readonly QuillChunk[],
  stream: Uint8Array,
): QuillStorySpan[] | undefined {
  const ordered = [...chunks].sort(
    (left, right) => left.index - right.index || left.dataOffset - right.dataOffset,
  );
  const syid = ordered.find((chunk) => chunk.name === QUILL_CHUNK_SYID);
  const strs = ordered.find((chunk) => chunk.name === QUILL_CHUNK_STRS);
  if (syid === undefined || strs === undefined) return undefined;
  if (syid.dataLength < QUILL_SYID_HEADER_BYTES) return undefined;
  if (strs.dataLength < QUILL_STRS_HEADER_BYTES) return undefined;

  // The first word is an opaque header value (in the fixtures it is the highest story id); the
  // count is the second word and the ids follow the 8-byte prefix.
  const syidCount = readU32At(stream, syid.dataOffset + 4);
  if (syidCount === undefined) return undefined;
  if (syidCount === 0) return undefined;
  if (syidCount > MAX_QUILL_STORY_SPANS) return undefined;
  if (syid.dataLength < QUILL_SYID_HEADER_BYTES + syidCount * 4) return undefined;

  const strsCount = readU32At(stream, strs.dataOffset);
  const strsHeaderWord = readU32At(stream, strs.dataOffset + 4);
  if (strsCount === undefined || strsHeaderWord === undefined) return undefined;
  if (strsCount !== syidCount || strsHeaderWord !== QUILL_STRS_HEADER_WORD) return undefined;
  if (strs.dataLength < QUILL_STRS_HEADER_BYTES + strsCount * 4) return undefined;

  const spans: QuillStorySpan[] = [];
  let totalLength = 0;
  for (let index = 0; index < syidCount; index += 1) {
    const storyId = readU32At(stream, syid.dataOffset + QUILL_SYID_HEADER_BYTES + index * 4);
    const length = readU32At(stream, strs.dataOffset + QUILL_STRS_HEADER_BYTES + index * 4);
    if (storyId === undefined || length === undefined || storyId === 0) return undefined;
    totalLength += length;
    spans.push({ storyId, length });
  }
  return totalLength > 0 ? spans : undefined;
}

/** One recovered story's raw UTF-16 text, the id Publisher gave it, and its offset in `TEXT`. */
interface QuillStoryText {
  readonly storyId: number;
  readonly raw: string;
  /** UTF-16 code-unit offset of this story's first character in the combined TEXT payload. */
  readonly start: number;
}

// ---------------------------------------------------------------------------------------------
// Character formatting (FONT, STSH defaults and FDPC run spans; issue #688)
// ---------------------------------------------------------------------------------------------

const QUILL_CHUNK_FONT = "FONT";
const QUILL_CHUNK_STSH = "STSH";
const QUILL_CHUNK_FDPC = "FDPC";
/** `FONT`: `u32`, `u32 numFonts`, 12-byte skip, then `numFonts` × `u32` (header is 20 + 4n bytes). */
const QUILL_FONT_HEADER_BYTES = 20;
const MAX_QUILL_FONTS = 4_096;
const MAX_QUILL_FONT_NAME_CHARS = 1_024;
/** `STSH`: `u32 len-20`, `u32 numEntries`, 12-byte skip, then `numEntries` × `u32` relative offsets. */
const QUILL_STSH_HEADER_BYTES = 20;
const MAX_QUILL_STSH_ENTRIES = 1_024;
/** A style entry: `u16`, `u32 size = entryLen - 4`, then blocks from +6 to +2+size. */
const QUILL_STYLE_ENTRY_HEADER_BYTES = 6;
/** `FDPC`/`FDPP`: `u16 count`, 6-byte skip, `count` × `u32` end offsets, `count` × `u16` block rels. */
const QUILL_FDPC_HEADER_BYTES = 8;
/** A style block: `u32 len` including this field, then property blocks. */
const QUILL_STYLE_BLOCK_HEADER_BYTES = 4;
const MAX_QUILL_STYLE_SPANS = 65_535;
const MAX_QUILL_STYLE_DEPTH = 16;
/** Publisher stores font sizes in EMU: 12700 EMU to the point. */
const EMU_PER_POINT = 12_700;
const MIN_FONT_PT = 0.1;
const MAX_FONT_PT = 2_000;

/** Character property block ids and their type bytes (decoded from the fixtures). */
const PUB_CHAR_BOLD_ID = 0x02;
const PUB_CHAR_BOLD_2_ID = 0x37;
const PUB_CHAR_ITALIC_ID = 0x03;
const PUB_CHAR_ITALIC_2_ID = 0x38;
const PUB_CHAR_UNDERLINE_ID = 0x1e;
const PUB_CHAR_SIZE_ID = 0x0c;
const PUB_CHAR_SIZE_2_ID = 0x39;
const PUB_CHAR_FONT_ID = 0x24;
const PUB_CHAR_PRESENCE_TYPE = 0x0a;
const PUB_CHAR_SIZE_TYPE = 0x22;
const PUB_CHAR_UNDERLINE_TYPE = 0x12;
const PUB_CHAR_FONT_CONTAINER_TYPE = 0x8a;
const PUB_CHAR_FONT_INDEX_TYPES = new Set([0x18, 0x19]);
const PUB_CHAR_FONT_INDEX_IDS = new Set([0x00, 0x60]);

/**
 * Fixed payload sizes for the property block types the fixtures use. Container types (`0x88`,
 * `0x8a`) carry a `u32` length instead and recurse; a type outside this table ends that block's
 * parse rather than misreading later bytes as properties.
 */
const PUB_STYLE_TOKEN_SIZES: Readonly<Record<number, number>> = {
  0x00: 0,
  0x0a: 0,
  0x02: 2,
  0x04: 4,
  0x08: 4,
  0x0c: 4,
  0x10: 2,
  0x12: 2,
  0x18: 2,
  0x19: 2,
  0x20: 4,
  0x22: 4,
};

const PUB_STYLE_CONTAINER_TYPES = new Set([0x88, 0x8a]);

interface PubStyleToken {
  readonly id: number;
  readonly type: number;
  readonly value: number;
  readonly children?: PubStyleToken[];
}

/** Character formatting of one span, with every field resolved against the STSH defaults. */
interface DecodedCharStyle {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly fontSizePt?: number;
  readonly fontFamily?: string;
  /** `#rrggbb` resolved through the Contents palette; absent when the run keeps the default. */
  readonly color?: string;
}

interface QuillCharSpan {
  readonly start: number;
  readonly end: number;
  readonly style: DecodedCharStyle;
}

/**
 * Parses a sequence of `{u8 id, u8 type, payload}` Publisher property blocks. Returns `undefined`
 * on any unrecognised type or out-of-range length, so a malformed span is skipped instead of
 * reading unrelated bytes as formatting.
 */
function parsePubStyleTokens(
  stream: Uint8Array,
  start: number,
  end: number,
  depth = 0,
): PubStyleToken[] | undefined {
  if (depth > MAX_QUILL_STYLE_DEPTH) return undefined;
  const tokens: PubStyleToken[] = [];
  let offset = start;
  while (offset < end) {
    if (offset + 2 > end) return undefined;
    const id = stream[offset]!;
    const type = stream[offset + 1]!;
    offset += 2;
    if (PUB_STYLE_CONTAINER_TYPES.has(type)) {
      const size = readU32At(stream, offset);
      if (size === undefined || size < 4 || offset + size > end) return undefined;
      const children = parsePubStyleTokens(stream, offset + 4, offset + size, depth + 1);
      if (children === undefined) return undefined;
      tokens.push({ id, type, value: size, children });
      offset += size;
      continue;
    }
    const width = PUB_STYLE_TOKEN_SIZES[type];
    if (width === undefined || offset + width > end) return undefined;
    let value = 0;
    for (let byte = 0; byte < width; byte += 1) {
      value = (value | (stream[offset + byte]! << (8 * byte))) >>> 0;
    }
    tokens.push({ id, type, value });
    offset += width;
  }
  return tokens;
}

/** Font table index named by the nested properties of a `0x24` font-face container. */
function fontIndexFromTokens(tokens: readonly PubStyleToken[]): number | undefined {
  let fallback: number | undefined;
  let preferred: number | undefined;
  const visit = (list: readonly PubStyleToken[]): void => {
    for (const token of list) {
      if (token.children !== undefined) {
        visit(token.children);
        continue;
      }
      if (!PUB_CHAR_FONT_INDEX_TYPES.has(token.type)) continue;
      fallback = token.value;
      if (PUB_CHAR_FONT_INDEX_IDS.has(token.id)) preferred = token.value;
    }
  };
  visit(tokens);
  return preferred ?? fallback;
}

/** Resolves a style block's properties over `base` (the STSH character defaults). */
function styleFromTokens(
  tokens: readonly PubStyleToken[],
  base: DecodedCharStyle,
  fonts: readonly string[],
  palette: PubColorPalette,
  paletteList: readonly (number | undefined)[],
): DecodedCharStyle {
  let bold = base.bold;
  let italic = base.italic;
  let underline = base.underline;
  let fontSizePt = base.fontSizePt;
  let fontFamily = base.fontFamily;
  let color = base.color;
  const visit = (list: readonly PubStyleToken[]): void => {
    for (const token of list) {
      if (
        token.type === PUB_CHAR_PRESENCE_TYPE &&
        (token.id === PUB_CHAR_BOLD_ID || token.id === PUB_CHAR_BOLD_2_ID)
      ) {
        bold = true;
      } else if (
        token.type === PUB_CHAR_PRESENCE_TYPE &&
        (token.id === PUB_CHAR_ITALIC_ID || token.id === PUB_CHAR_ITALIC_2_ID)
      ) {
        italic = true;
      } else if (token.type === PUB_CHAR_UNDERLINE_TYPE && token.id === PUB_CHAR_UNDERLINE_ID) {
        underline = (token.value & 1) !== 0;
      } else if (
        token.type === PUB_CHAR_SIZE_TYPE &&
        (token.id === PUB_CHAR_SIZE_ID || token.id === PUB_CHAR_SIZE_2_ID)
      ) {
        const pt = token.value / EMU_PER_POINT;
        if (Number.isFinite(pt) && pt >= MIN_FONT_PT && pt <= MAX_FONT_PT) {
          fontSizePt = Math.round(pt * 100) / 100;
        }
      } else if (token.type === PUB_CHAR_FONT_CONTAINER_TYPE && token.id === PUB_CHAR_FONT_ID) {
        if (token.children !== undefined) {
          const index = fontIndexFromTokens(token.children);
          if (index !== undefined && index < fonts.length) {
            const name = fonts[index];
            if (name !== undefined && name.length > 0) fontFamily = name;
          }
        }
      } else if (token.type === PUB_COLOR_VALUE_TYPE && token.id === PUB_COLOR_TOKEN_ID) {
        // 95/97/2000 colour reference `0xE0xx00NN`: NN indexes the Contents palette; 0 is default.
        if (token.value >>> 24 === PUB_2K_COLOR_REF_HIGH && ((token.value >>> 8) & 0xff) === 0) {
          const index = token.value & PUB_COLOR_INDEX_MASK;
          color = index === 0 ? undefined : palette[index];
        }
      } else if (token.type === PUB_COLOR_CONTAINER_TYPE && token.id === PUB_COLOR_CONTAINER_ID) {
        // 2002+ colour: the container's `id 0x00 type 0x22` child indexes the Quill PL list, whose
        // low byte is the Contents palette slot; 0 is the document default.
        const child = token.children?.find(
          (candidate) =>
            candidate.id === PUB_COLOR_CHILD_ID && candidate.type === PUB_COLOR_VALUE_TYPE,
        );
        if (child !== undefined) {
          const entry = child.value & PUB_COLOR_INDEX_MASK;
          if (entry === 0) color = undefined;
          else {
            const index = paletteList[entry];
            if (index !== undefined) color = index === 0 ? undefined : palette[index];
          }
        }
      }
      if (token.children !== undefined && token.id !== PUB_CHAR_FONT_ID) visit(token.children);
    }
  };
  visit(tokens);
  return {
    bold,
    italic,
    underline,
    ...(fontSizePt === undefined ? {} : { fontSizePt }),
    ...(fontFamily === undefined ? {} : { fontFamily }),
    ...(color === undefined ? {} : { color }),
  };
}

/** Parses the `FONT` chunk's font-name table, in index order. */
function decodeQuillFontTable(chunks: readonly QuillChunk[], stream: Uint8Array): string[] {
  const chunk = [...chunks]
    .filter((candidate) => candidate.name === QUILL_CHUNK_FONT)
    .sort((left, right) => left.index - right.index || left.dataOffset - right.dataOffset)[0];
  if (chunk === undefined) return [];
  const end = Math.min(stream.length, chunk.dataOffset + chunk.dataLength);
  const numFonts = readU32At(stream, chunk.dataOffset + 4);
  if (numFonts === undefined || numFonts === 0 || numFonts > MAX_QUILL_FONTS) return [];
  let offset = chunk.dataOffset + QUILL_FONT_HEADER_BYTES + numFonts * 4;
  if (offset > end) return [];
  const decoder = new TextDecoder("utf-16le");
  const fonts: string[] = [];
  for (let index = 0; index < numFonts; index += 1) {
    const nameLength = readU16At(stream, offset);
    if (nameLength === undefined || nameLength > MAX_QUILL_FONT_NAME_CHARS) break;
    offset += 2;
    const nameBytes = nameLength * 2;
    if (offset + nameBytes + 4 > end) break;
    fonts.push(decoder.decode(stream.subarray(offset, offset + nameBytes)));
    offset += nameBytes + 4;
  }
  return fonts;
}

/**
 * Parses entry 0 of the `STSH` style-sheet chunk (the character defaults every run inherits):
 * `0c/22` is the 10 pt default size, the `24` container names font index 0 (Times New Roman).
 */
function decodeQuillDefaultCharStyle(
  chunks: readonly QuillChunk[],
  stream: Uint8Array,
  fonts: readonly string[],
  palette: PubColorPalette,
  paletteList: readonly (number | undefined)[],
): DecodedCharStyle {
  const base: DecodedCharStyle = { bold: false, italic: false, underline: false };
  const sheets = [...chunks]
    .filter((candidate) => candidate.name === QUILL_CHUNK_STSH)
    .sort((left, right) => left.index - right.index || left.dataOffset - right.dataOffset);
  // The fixtures carry three STSH chunks; the one with index 1 is the character/paragraph default
  // sheet (entry 0 character defaults, entry 1 paragraph defaults).
  const chunk = sheets.find((candidate) => candidate.index === 1) ?? sheets[0];
  if (chunk === undefined) return base;
  const end = Math.min(stream.length, chunk.dataOffset + chunk.dataLength);
  const numEntries = readU32At(stream, chunk.dataOffset + 4);
  if (numEntries === undefined || numEntries === 0 || numEntries > MAX_QUILL_STSH_ENTRIES) {
    return base;
  }
  const stored = readU32At(stream, chunk.dataOffset + QUILL_STSH_HEADER_BYTES);
  if (stored === undefined) return base;
  const entry = chunk.dataOffset + QUILL_STSH_HEADER_BYTES + stored;
  if (entry + QUILL_STYLE_ENTRY_HEADER_BYTES > end) return base;
  const size = readU32At(stream, entry + 2);
  if (size === undefined || size < 2 || entry + 2 + size > end) return base;
  const tokens = parsePubStyleTokens(
    stream,
    entry + QUILL_STYLE_ENTRY_HEADER_BYTES,
    entry + 2 + size,
  );
  if (tokens === undefined) return base;
  return styleFromTokens(tokens, base, fonts, palette, paletteList);
}

/**
 * Parses the `FDPC` chunk's character-formatting spans. The header's `u32` end entries are
 * absolute offsets into the content stream, so character ends are `(endByte - textOffset) / 2`
 * and span `i` covers `[previousEnd, end)`. Each span's `u16` offset points at a style block
 * (`u32` length including itself, then property blocks) relative to the chunk start.
 *
 * When a file carries more than one `FDPC` chunk, index 0 is the one that describes the visible
 * story text (the extra chunk in `Sample_2010.pub` carries an unrelated default pass).
 */
function decodeQuillCharSpans(
  chunks: readonly QuillChunk[],
  stream: Uint8Array,
  textDataOffset: number,
  fonts: readonly string[],
  base: DecodedCharStyle,
  palette: PubColorPalette,
  paletteList: readonly (number | undefined)[],
): QuillCharSpan[] {
  const chunk = [...chunks]
    .filter((candidate) => candidate.name === QUILL_CHUNK_FDPC)
    .sort((left, right) => left.index - right.index || left.dataOffset - right.dataOffset)[0];
  if (chunk === undefined) return [];
  const chunkEnd = Math.min(stream.length, chunk.dataOffset + chunk.dataLength);
  const count = readU16At(stream, chunk.dataOffset);
  if (count === undefined || count === 0 || count > MAX_QUILL_STYLE_SPANS) return [];
  const offsetsStart = chunk.dataOffset + QUILL_FDPC_HEADER_BYTES;
  const relsStart = offsetsStart + count * 4;
  if (relsStart + count * 2 > chunkEnd) return [];

  const spans: QuillCharSpan[] = [];
  let previousEnd = 0;
  for (let index = 0; index < count; index += 1) {
    const endByte = readU32At(stream, offsetsStart + index * 4);
    const relative = readU16At(stream, relsStart + index * 2);
    if (endByte === undefined || relative === undefined) break;
    const end = Math.floor((endByte - textDataOffset) / 2);
    if (end <= previousEnd) continue;
    let style = base;
    const blockStart = chunk.dataOffset + relative;
    if (blockStart >= chunk.dataOffset && blockStart + QUILL_STYLE_BLOCK_HEADER_BYTES <= chunkEnd) {
      const size = readU32At(stream, blockStart);
      if (
        size !== undefined &&
        size >= QUILL_STYLE_BLOCK_HEADER_BYTES &&
        blockStart + size <= chunkEnd
      ) {
        const tokens = parsePubStyleTokens(
          stream,
          blockStart + QUILL_STYLE_BLOCK_HEADER_BYTES,
          blockStart + size,
        );
        if (tokens !== undefined)
          style = styleFromTokens(tokens, base, fonts, palette, paletteList);
      }
    }
    spans.push({ start: previousEnd, end, style });
    previousEnd = end;
  }
  return spans;
}

/** Style covering one UTF-16 code unit of the combined `TEXT` payload, defaulting to `base`. */
function charStyleAt(
  spans: readonly QuillCharSpan[],
  position: number,
  base: DecodedCharStyle,
): DecodedCharStyle {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const span = spans[middle]!;
    if (position < span.start) high = middle - 1;
    else if (position >= span.end) low = middle + 1;
    else return span.style;
  }
  return base;
}

function sameCharStyle(left: DecodedCharStyle, right: DecodedCharStyle): boolean {
  return (
    left.bold === right.bold &&
    left.italic === right.italic &&
    left.underline === right.underline &&
    left.fontSizePt === right.fontSizePt &&
    left.fontFamily === right.fontFamily &&
    left.color === right.color
  );
}

/**
 * Splits the concatenated `TEXT` payload at the cumulative UTF-16 code-unit lengths `STRS`
 * declares, so each slice holds exactly the paragraphs of one story. When the payload is longer
 * than the declared lengths the excess is appended to the last story (text is never dropped); when
 * it is shorter the later stories simply come out empty.
 */
function splitQuillTextByStory(raw: string, spans: readonly QuillStorySpan[]): QuillStoryText[] {
  const stories: QuillStoryText[] = [];
  let offset = 0;
  for (const span of spans) {
    const end = Math.min(raw.length, offset + span.length);
    stories.push({ storyId: span.storyId, raw: raw.slice(offset, end), start: offset });
    offset = end;
  }
  if (offset < raw.length && stories.length > 0) {
    const last = stories[stories.length - 1]!;
    stories[stories.length - 1] = {
      storyId: last.storyId,
      raw: last.raw + raw.slice(offset),
      start: last.start,
    };
  }
  return stories;
}

/**
 * Reduces a UTF-16 text payload to the characters an `.opub` story can carry (paragraph marks to
 * `\n`, tabs to spaces, other control characters dropped) while keeping each kept character's
 * origin index so FDPC span offsets still line up after cleaning.
 */
function cleanedTextWithOrigins(
  raw: string,
  startOffset: number,
): { text: string; origins: number[] } {
  let text = "";
  const origins: number[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code === 0x0d || code === 0x0a) {
      text += "\n";
      origins.push(startOffset + index);
    } else if (code === 0x09) {
      text += " ";
      origins.push(startOffset + index);
    } else if (code >= 0x20 && code !== 0x7f) {
      text += raw[index]!;
      origins.push(startOffset + index);
    }
  }
  return { text, origins };
}

/**
 * Decodes a `CHNKINK ` content stream into draft pages.
 *
 * The chunk directory gives exact text: the fixtures' `TEXT` payloads are continuous UTF-16LE with
 * `\r` paragraph marks, so the words come out verbatim and paragraph breaks survive. The chunk
 * stream itself carries no page size — the geometry lives in the separate `Contents` document
 * stream, which `importPubToDocument` decodes with {@link decodePubPageGeometry} and passes in as
 * `geometry`. When it is present the pages take the file's own size and the import does not claim
 * the geometry was approximated; when it is absent (an unreadable or missing document chunk) the
 * pages fall back to US Letter and `page-geometry-approximated` says so.
 *
 * Frame rectangles come from the file's Escher shapes (or the 95/97 `Contents` block fallback),
 * supplied as `shapeBounds` and converted against the page centre. Each shape carries the story id
 * of the text it owns. The recovered text is split into stories by the Quill `SYID`/`STRS` chunks
 * (story ids in the `SYID` order, lengths in UTF-16 code units in the matching `STRS` order) and
 * each story is placed at the rectangle whose story id matches it. The fallbacks are deterministic
 * and never drop text:
 *
 * - A story whose id matches no rectangle is placed as a stacked frame at the page margin (the
 *   pre-geometry placement) and `story-shape-unmapped` names the story ids.
 * - A rectangle whose story id matches no recovered text (or repeats a story id already placed, as
 *   a chained frame would) stays an empty-but-valid text frame at its own rectangle.
 * - Without a readable `SYID`/`STRS` pair there is no story-to-shape link, so the whole recovered
 *   text takes the first rectangle in stream order and the remaining rectangles stay empty.
 * - When no rectangle is available at all, every story keeps the stacked fallback and
 *   `frame-geometry-approximated` says so.
 *
 * Returns `undefined` when the stream does not carry a readable chunk directory, which hands the
 * stream back to the fallback scan (and its `page-structure-unknown`).
 */
function decodeChunkTextStream(
  stream: Uint8Array,
  warnings: PubImportWarning[],
  warningBudget: { reported: boolean },
  geometry: PubPageGeometry | undefined,
  shapeBounds: readonly ShapeBoundsEmu[],
  palette: PubColorPalette,
): DraftPage[] | undefined {
  const chunks = readChunkDirectory(stream);
  if (chunks === undefined) return undefined;
  const pageWidthPt = geometry?.widthPt ?? DEFAULT_PAGE_WIDTH_PT;
  const pageHeightPt = geometry?.heightPt ?? DEFAULT_PAGE_HEIGHT_PT;
  const frameRects =
    geometry === undefined ? [] : shapeBoundsToFrameRects(shapeBounds, pageWidthPt, pageHeightPt);

  const textChunks = chunks
    .filter((chunk) => chunk.name === QUILL_CHUNK_TEXT)
    .sort((left, right) => left.index - right.index || left.dataOffset - right.dataOffset);
  const otherNames = [
    ...new Set(chunks.filter((c) => c.name !== QUILL_CHUNK_TEXT).map((c) => c.name)),
  ]
    .sort()
    .join(", ");
  if (otherNames.length > 0) {
    const geometryDetail =
      geometry === undefined
        ? "Publisher's frame geometry and paragraph layout tables were not decoded"
        : frameRects.length > 0
          ? "the page size and frame rectangles were recovered, but paragraph formatting and the remaining layout tables were not decoded"
          : "the page size was recovered from the document chunk, but frame geometry and paragraph formatting were not decoded";
    pushWarning(
      warnings,
      {
        code: "chunk-payload-unsupported",
        message: `The Publisher content stream also holds the chunk types ${otherNames}; run character formatting (bold, italic, underline, size, font face and text colour from STSH, FDPC, FONT, the PL chunk and the Contents palette) was decoded, but paragraph formatting (FDPP) and the remaining layout tables were not: ${geometryDetail}.`,
        pageIndex: 0,
      },
      warningBudget,
    );
  }
  if (geometry === undefined) {
    pushWarning(
      warnings,
      {
        code: "page-geometry-approximated",
        message:
          "The file's text was recovered from its Quill TEXT chunks, but no readable page geometry (a Contents DOCUMENT chunk) was found: the text is placed as stacked frames on a US Letter page, so the original page size, frame positions and page count are not reproduced.",
        pageIndex: 0,
      },
      warningBudget,
    );
  }

  const decoder = new TextDecoder("utf-16le");
  const pages: DraftPage[] = [
    { widthPt: pageWidthPt, heightPt: pageHeightPt, frames: [], images: [] },
  ];
  let page = pages[0]!;
  let yPt = DEFAULT_MARGIN_PT;
  let carried = 0;
  let truncationReported = false;
  let frameGeometryApproximated = false;

  // The STRS lengths are cumulative over the whole TEXT payload, not per chunk, so decode every
  // TEXT chunk in directory order into one string before splitting it by story.
  let combinedRaw = "";
  for (const chunk of textChunks) {
    combinedRaw += decoder.decode(
      stream.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength),
    );
  }

  const spans = decodeQuillStorySpans(chunks, stream);
  const textDataOffset = textChunks[0]?.dataOffset ?? 0;
  const fonts = decodeQuillFontTable(chunks, stream);
  const paletteList = decodeQuillPaletteList(chunks, stream);
  const defaultCharStyle = decodeQuillDefaultCharStyle(chunks, stream, fonts, palette, paletteList);
  const charSpans = decodeQuillCharSpans(
    chunks,
    stream,
    textDataOffset,
    fonts,
    defaultCharStyle,
    palette,
    paletteList,
  );

  /** Splits styled text into DraftRuns whose boundaries follow the FDPC span boundaries. */
  const styledRuns = (text: string, origins: readonly number[], start: number): DraftRun[] => {
    const runs: DraftRun[] = [];
    const makeRun = (sliceStart: number, sliceEnd: number, style: DecodedCharStyle): DraftRun => ({
      text: text.slice(sliceStart, sliceEnd),
      bold: style.bold,
      italic: style.italic,
      underline: style.underline,
      ...(style.fontSizePt === undefined ? {} : { fontSizePt: style.fontSizePt }),
      ...(style.fontFamily === undefined ? {} : { fontFamily: style.fontFamily }),
      ...(style.color === undefined ? {} : { color: style.color }),
    });
    let runStart = 0;
    let currentStyle = charStyleAt(charSpans, origins[start] ?? start, defaultCharStyle);
    for (let index = 1; index < text.length; index += 1) {
      const style = charStyleAt(
        charSpans,
        origins[start + index] ?? start + index,
        defaultCharStyle,
      );
      if (!sameCharStyle(style, currentStyle)) {
        runs.push(makeRun(runStart, index, currentStyle));
        runStart = index;
        currentStyle = style;
      }
    }
    runs.push(makeRun(runStart, text.length, currentStyle));
    return runs;
  };

  /** Turns one story's raw text into trimmed paragraphs under the shared character budget. */
  const addStoryText = (
    table: Map<number, { runs: DraftRun[]; lines: number }>,
    storyId: number,
    raw: string,
    storyStart: number,
  ): void => {
    const { text: cleaned, origins } = cleanedTextWithOrigins(raw, storyStart);
    const paragraphs: { text: string; start: number }[] = [];
    let lineStart = 0;
    for (let index = 0; index <= cleaned.length; index += 1) {
      if (index === cleaned.length || cleaned[index] === "\n") {
        const trimmed = cleaned.slice(lineStart, index).trimEnd();
        paragraphs.push({ text: trimmed, start: lineStart });
        lineStart = index + 1;
      }
    }
    while (paragraphs.length > 0 && paragraphs[0]!.text === "") paragraphs.shift();
    while (paragraphs.length > 0 && paragraphs[paragraphs.length - 1]!.text === "") {
      paragraphs.pop();
    }
    if (paragraphs.length === 0) return;
    const existing = table.get(storyId);
    const runs: DraftRun[] = existing === undefined ? [] : [...existing.runs];
    let lines = existing?.lines ?? 0;
    for (const paragraph of paragraphs) {
      const remaining = MAX_CHUNK_TEXT_CHARS - carried;
      if (remaining <= 0) {
        if (!truncationReported) {
          truncationReported = true;
          pushWarning(
            warnings,
            {
              code: "content-truncated",
              message: `The recovered text passed ${MAX_CHUNK_TEXT_CHARS} characters, so the remaining TEXT was dropped.`,
              pageIndex: 0,
            },
            warningBudget,
          );
        }
        break;
      }
      const text = paragraph.text.slice(0, remaining);
      carried += text.length;
      lines += Math.max(1, Math.ceil(text.length / CHUNK_TEXT_CHARS_PER_LINE));
      // An empty paragraph is a blank line: it advances the layout but carries no run, because a
      // run with no characters would be dropped later anyway.
      if (text.length > 0) {
        runs.push(...styledRuns(text, origins, paragraph.start));
      }
    }
    if (runs.length > 0) table.set(storyId, { runs, lines });
  };

  const storyTexts = new Map<number, { runs: DraftRun[]; lines: number }>();
  const storyOrder: number[] = [];
  if (spans !== undefined) {
    for (const story of splitQuillTextByStory(combinedRaw, spans)) {
      if (!storyOrder.includes(story.storyId)) storyOrder.push(story.storyId);
      addStoryText(storyTexts, story.storyId, story.raw, story.start);
    }
  } else if (combinedRaw.length > 0) {
    // No story map: one unnamed story holding the whole payload (id 0 cannot collide with a shape,
    // whose story id is always positive).
    storyOrder.push(0);
    addStoryText(storyTexts, 0, combinedRaw, 0);
  }

  const hasText = storyTexts.size > 0;
  const usedStoryIds = new Set<number>();
  const unmatchedStoryIds: number[] = [];

  if (hasText && frameRects.length > 0) {
    // Rectangles keep the file's stream order. With a story map each rectangle takes the runs of
    // the story it declares; its story is spent after the first frame so a chained second frame
    // stays empty rather than duplicating the words. Without a story map the whole text takes the
    // first rectangle.
    for (const rect of frameRects) {
      let runs: DraftRun[] = [];
      if (spans !== undefined) {
        if (rect.storyId !== undefined && !usedStoryIds.has(rect.storyId)) {
          runs = storyTexts.get(rect.storyId)?.runs ?? [];
          if (runs.length > 0) usedStoryIds.add(rect.storyId);
        }
      } else if (usedStoryIds.size === 0) {
        runs = storyTexts.get(0)?.runs ?? [];
        usedStoryIds.add(0);
      }
      pages[0]!.frames.push({
        xPt: rect.xPt,
        yPt: rect.yPt,
        widthPt: rect.widthPt,
        heightPt: rect.heightPt,
        runs,
      });
    }
    if (spans !== undefined) {
      for (const storyId of storyOrder) {
        if (storyTexts.has(storyId) && !usedStoryIds.has(storyId)) unmatchedStoryIds.push(storyId);
      }
    }
  } else if (hasText) {
    // No rectangle came from the file: every story keeps the stacked placement and the warning
    // below says the geometry was approximated.
    for (const storyId of storyOrder) {
      if (storyTexts.has(storyId)) unmatchedStoryIds.push(storyId);
    }
    frameGeometryApproximated = true;
  }

  // Stories with no owning rectangle are placed as stacked frames at the page margin, in story
  // order, rather than dropped.
  for (const storyId of unmatchedStoryIds) {
    const text = storyTexts.get(storyId);
    if (text === undefined) continue;
    const available = page.heightPt - DEFAULT_MARGIN_PT - DEFAULT_MARGIN_PT;
    const heightPt = Math.min(available, Math.max(1, CHUNK_TEXT_LINE_PT * text.lines + 6));
    if (page.frames.length > 0 && yPt + heightPt > page.heightPt - DEFAULT_MARGIN_PT) {
      page = { widthPt: page.widthPt, heightPt: page.heightPt, frames: [], images: [] };
      pages.push(page);
      yPt = DEFAULT_MARGIN_PT;
    }
    page.frames.push({
      xPt: DEFAULT_MARGIN_PT,
      yPt,
      widthPt: Math.max(1, page.widthPt - DEFAULT_MARGIN_PT * 2),
      heightPt,
      runs: text.runs,
    });
    yPt += heightPt + 12;
  }

  // Only a story that had a rectangle available and found none is reported this way; when the
  // file had no rectangles at all the `frame-geometry-approximated` warning already covers it.
  if (frameRects.length > 0 && unmatchedStoryIds.length > 0) {
    pushWarning(
      warnings,
      {
        code: "story-shape-unmapped",
        message: `The file's story ${unmatchedStoryIds.length === 1 ? "id" : "ids"} ${unmatchedStoryIds.join(", ")} ${unmatchedStoryIds.length === 1 ? "owns" : "own"} text in its TEXT chunk but no shape rectangle declares ${unmatchedStoryIds.length === 1 ? "it" : "them"}, so that text is placed as a stacked frame at the page margin rather than where Publisher put it.`,
        pageIndex: 0,
      },
      warningBudget,
    );
  }
  if (frameGeometryApproximated) {
    pushWarning(
      warnings,
      {
        code: "frame-geometry-approximated",
        message:
          "The file's shape rectangles could not be read from its Escher or Contents records, so the recovered text is placed as stacked frames rather than where Publisher put it.",
        pageIndex: 0,
      },
      warningBudget,
    );
  }

  if (pages.every((draft) => draft.frames.length === 0)) {
    pushWarning(
      warnings,
      {
        code: "empty-page",
        message:
          "The Publisher content stream carries no TEXT chunk with characters, so no text could be placed.",
        pageIndex: 0,
      },
      warningBudget,
    );
  }
  return pages;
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
              ...(run.fontFamily === undefined ? {} : { fontFamily: run.fontFamily }),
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
  const container = openCompoundFile(bytes, {
    ...(options.maxTotalStreamBytes === undefined
      ? {}
      : { maxTotalStreamBytes: options.maxTotalStreamBytes }),
  });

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

  // Read each content stream once, so the chunk-magic probe and the decode below share one read
  // (every read is charged to the container's extraction budget).
  const loaded = contentStreams.map((stream) => ({
    path: stream.path,
    data: container.readStream(stream.path),
  }));
  // Page size lives in the `Contents` document stream (the DOCUMENT chunk / DOCUMENT_SIZE block),
  // not in the `CHNKINK ` stream that carries the words. Read it once, from the first content
  // stream that has one, so the chunk decoder can size the pages the way Publisher did. A file
  // with no readable geometry keeps the US Letter fallback and its `page-geometry-approximated`.
  let pageGeometry: PubPageGeometry | undefined;
  for (const stream of loaded) {
    if (stream.data === undefined) continue;
    pageGeometry = decodePubPageGeometry(stream.data);
    if (pageGeometry !== undefined) break;
  }

  // Frame rectangles live in the Escher stream, or for 95/97 files without one in `Contents`
  // records. Decode them once from the container/loaded streams so the chunk decoder can place the
  // text frames the way Publisher did; a file with none keeps the stacked fallback and its
  // `frame-geometry-approximated`.
  const shapeBounds = decodePubShapeBounds(container, loaded);

  // Text colour indexes live in the Contents palette (95/97/2000 record `0x47`, 2002+ chunk
  // `0x5c`); decode it once from the first content stream that carries a `Contents` palette so
  // the FDPC colour tokens can resolve to `#rrggbb`. A file with no palette keeps defaults only.
  let palette: PubColorPalette = [];
  for (const stream of loaded) {
    if (stream.data === undefined) continue;
    const decoded = decodePubPalette(stream.data);
    if (decoded.length > 0) {
      palette = decoded;
      break;
    }
  }

  // A `CHNKINK ` stream is the authoritative Publisher 2000+ content. Publisher 98 files such as
  // `Sample98.pub` keep both that stream and a legacy root `Contents` stream whose bytes are a
  // duplicate of the same story; importing both would place the words twice and scan the legacy
  // copy as unknown structure, so the legacy copy is named and skipped instead.
  const hasChunkStream = loaded.some(
    (stream) => stream.data !== undefined && isChunkStream(stream.data),
  );

  const pages: DraftPage[] = [];
  for (const stream of loaded) {
    const data = stream.data;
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
    if (hasChunkStream && !isChunkStream(data)) {
      pushWarning(
        warnings,
        {
          code: "stream-ignored",
          message: `The content stream "${stream.path}" duplicates page content that this file also carries as a Quill chunk stream; the chunk text was imported instead and this copy was not scanned.`,
        },
        warningBudget,
      );
      continue;
    }
    const chunkPages = isChunkStream(data)
      ? decodeChunkTextStream(data, warnings, warningBudget, pageGeometry, shapeBounds, palette)
      : undefined;
    if (chunkPages !== undefined) {
      for (const page of chunkPages) {
        if (pages.length >= MAX_IMPORTED_PAGES) break;
        pages.push(page);
      }
      continue;
    }
    const walk = walkQuillRecords(data);
    if (walk === undefined) {
      for (const page of scanTextFallback(data, warnings, warningBudget)) {
        if (pages.length >= MAX_IMPORTED_PAGES) break;
        pages.push(page);
      }
      continue;
    }
    if (walk.truncated) {
      pushWarning(
        warnings,
        {
          code: "content-truncated",
          message: `The content stream "${stream.path}" holds more than ${MAX_QUILL_RECORDS} records; only the first ${MAX_QUILL_RECORDS} were read, so later pages and objects are missing.`,
          pageIndex: Math.max(0, pages.length - 1),
        },
        warningBudget,
      );
    }
    for (const page of decodeQuillStream(data, walk.records, warnings, warningBudget)) {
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
