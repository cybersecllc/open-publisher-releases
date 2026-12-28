/**
 * `.opub` ZIP container read/write (docs/DOCUMENT_SCHEMA.md §1, docs/ARCHITECTURE.md §2,
 * docs/MILESTONES.md M1, issue #6).
 *
 * An `.opub` file is a ZIP archive (see §1 of the schema doc):
 *
 * ```text
 * my-newsletter.opub (ZIP)
 * ├── manifest.json        # format version, app version, created/modified timestamps
 * ├── document.json        # canonical Document JSON validated against DocumentSchema
 * ├── preview.png          # optional thumbnail of page 1, declared in document.assets
 * └── assets/
 *     └── <assetId>.<ext>  # embedded images and fonts, one file per asset
 * ```
 *
 * Container rules enforced here (document-level rules live in `invariants.ts`):
 *   - `document.json` and `manifest.json` are mandatory; an unreadable ZIP, a missing entry,
 *     an unsupported `formatVersion`, schema-invalid JSON, invariant violations, an asset
 *     referenced by the document but absent from `assets/`, an asset stored under the wrong
 *     extension for its mime type, and a sha256 mismatch each produce a distinct
 *     `OpubError` naming the offending entry.
 *   - Entry names are POSIX by spec and are validated before any content is parsed: absolute
 *     names, `..` segments, backslash separators, drive letters and Windows reserved device
 *     names are rejected with `unsafe-entry-path`, and every lookup uses the normalized POSIX
 *     name, so a Windows host cannot resolve an entry the container meant literally.
 *   - Asset file names are derived from the asset's `mimeType` (never from its `filename`,
 *     which is user-visible metadata, not a container path). One role is the exception: an asset
 *     with `role: "preview"` is the page-1 thumbnail and is stored at the root `preview.png` the
 *     format names, so the thumbnail is declared in `document.assets` and digest-verified like any
 *     other asset rather than riding along as an unchecked extra entry (issue #472).
 *   - Asset digests live in `AssetEntry.sha256` in `document.json` (the only place the format
 *     provides them — the manifest has no digest field), and every stored asset is verified
 *     against it on read. `serializeOpub` therefore trusts the digests the caller put in the
 *     document (computing them is the caller's job, e.g. via WebCrypto — this module stays
 *     synchronous and browser-safe).
 *   - Entries the format does not know (extra files at the root, extra files under `assets/`)
 *     are ignored on read, never fatal. A `preview.png` that no asset declares is an archive
 *     written before thumbnails were declared: it is still returned as the preview, with no digest
 *     to check it against.
 *   - `.opub` files arrive from other people, so the reader is also a guard against hostile
 *     archives (#48): the ZIP end-of-central-directory record and central directory are parsed
 *     before fflate inflates anything, and an archive is refused with `zip-too-many-entries`,
 *     `asset-too-large` or `zip-too-large` when it declares more than `MAX_ENTRIES` entries,
 *     more than `MAX_ASSET_UNCOMPRESSED_BYTES` for one entry, or more than
 *     `MAX_TOTAL_UNCOMPRESSED_BYTES` in total. `manifest.json` and `document.json` have their own,
 *     much tighter ceilings (`MAX_MANIFEST_UNCOMPRESSED_BYTES` = 1 MiB,
 *     `MAX_DOCUMENT_UNCOMPRESSED_BYTES` = 32 MiB) and are refused with `asset-too-large` before
 *     their bytes are UTF-8 decoded or handed to `JSON.parse` (#234). Every entry is then
 *     inflated exactly once into a buffer one byte larger than its declared size, so a header that
 *     lies about its size is rejected with `zip-entry-size-mismatch` instead of truncating
 *     silently, and nothing is inflated twice (#234).
 *
 * Determinism: `zipSync` is called with `level: 0` (store — no deflate stream) and a fixed
 * `mtime` of local midnight on 1980-01-01 (the DOS-epoch date fflate would otherwise fill with
 * "now"; fflate reads it with local-time getters, so it must be local midnight), so
 * the same input and the same injected clock always produce byte-identical archives. Entry
 * order is fixed: `manifest.json`, `document.json`, `preview.png` (when present), then
 * `assets/` sorted by asset id (plain string order, not locale order).
 *
 * Points are the canonical unit and are never touched here; this module packages and unpacks
 * the model, it does not interpret it. Browser-safe: `fflate`, `TextEncoder`, `TextDecoder`
 * and the pure-TS `sha256Hex` below — no node: imports.
 */
import { inflateSync, zipSync, type Zippable } from "fflate";
import { z } from "zod";
import type { AssetEntry, Document } from "./schema.js";
import { parseDocument } from "./schema.js";
import { assertValidDocument } from "./invariants.js";

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** Stable codes for every way a `.opub` container can be rejected. */
export type OpubErrorCode =
  // write path
  | "missing-asset-bytes"
  | "undeclared-asset-bytes"
  | "duplicate-preview-asset"
  // print package (#495): an extra entry may not shadow the package's own files
  | "invalid-extra-path"
  // read path
  | "unreadable-zip"
  | "missing-manifest"
  | "invalid-json"
  | "malformed-manifest"
  | "unsupported-format-version"
  | "missing-document"
  | "invalid-document"
  | "invariant-violation"
  | "missing-asset-entry"
  | "unknown-asset-extension"
  | "asset-sha256-mismatch"
  // a placed PDF artwork asset (#492): the bytes must be a PDF and small enough to hold
  | "pdf-asset-invalid"
  | "pdf-asset-too-large"
  | "unsafe-entry-path"
  // read path — input safety limits (#48)
  | "zip-too-many-entries"
  | "zip-too-large"
  | "asset-too-large"
  | "zip-entry-size-mismatch"
  // container kind / portable `.opub-template` (#198)
  | "not-an-opub-document"
  | "not-an-opub-template"
  | "unsupported-template-format-version"
  | "malformed-template-manifest"
  | "missing-template-payload"
  | "invalid-template-payload"
  | "invalid-template-name"
  // Raised by the app, not this package (#502): the SVG sanitizer lives in `@opub/pdf`, so
  // `.opub-template` import cannot run it here without inverting the package layering. The code
  // lives in this closed union so the picker's dialog copy stays exhaustive.
  | "unsafe-template-asset"
  // Text import (#489): a `.docx` is a ZIP archive from an untrusted source and is opened by the
  // same hardened reader as `.opub`, so its rejections surface here too. Kept in the one union
  // because the dialog copy table is exhaustive over it.
  | "docx-unreadable"
  | "docx-too-large";

/** Thrown for every rejected `.opub` archive (or inconsistent `serializeOpub` input). */
export class OpubError extends Error {
  /** Stable machine-readable reason; the message is the human-readable detail. */
  readonly code: OpubErrorCode;

  constructor(code: OpubErrorCode, message: string) {
    super(message);
    this.name = "OpubError";
    this.code = code;
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------------------------
// Input safety limits (#48)
// ---------------------------------------------------------------------------------------------

/**
 * Maximum number of entries an `.opub` archive may contain, directories included. `.opub` files
 * come from other people: the count is checked from the ZIP end-of-central-directory record
 * before the central directory is walked, so a lying header cannot make the reader loop.
 */
export const MAX_ENTRIES = 10_000;

/** Maximum total uncompressed bytes across every entry in an `.opub` archive (1 GiB). */
export const MAX_TOTAL_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;

/**
 * Maximum uncompressed bytes for a single entry (250 MiB) — an asset, `document.json` or the
 * preview. Anything larger cannot be a legitimate asset of a v1 document and is refused before
 * it is inflated.
 */
export const MAX_ASSET_UNCOMPRESSED_BYTES = 250 * 1024 * 1024;

/**
 * Maximum uncompressed bytes for `manifest.json` (1 MiB). The manifest is four short fields, so a
 * megabyte is two orders of magnitude of headroom; the archive is untrusted, and this is the
 * ceiling enforced before the bytes are UTF-8 decoded or handed to `JSON.parse`.
 */
export const MAX_MANIFEST_UNCOMPRESSED_BYTES = 1 * 1024 * 1024;

/**
 * Maximum uncompressed bytes for `document.json` (32 MiB). A v1 document is text, geometry and
 * asset metadata — images and fonts live under `assets/`, never inline — so 32 MiB is generous
 * for a real document while keeping a JSON bomb far from the 250 MiB asset ceiling.
 */
export const MAX_DOCUMENT_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

/**
 * Maximum bytes for a placed PDF artwork asset (#492). A sponsor ad or a venue map is a print-ready
 * PDF; 25 MiB is far above what that is and still small enough to hash, autosave and hand to
 * `pdfDoc.embedPdf` without a visible stall — the same ceiling the editor's image import uses.
 */
export const MAX_PDF_ASSET_BYTES = 25 * 1024 * 1024;

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

/** Human-readable size for limit messages, e.g. `250 MiB (262144000 bytes)`. */
function sizeLabel(bytes: number): string {
  if (bytes >= GIB) return `${bytes / GIB} GiB (${bytes} bytes)`;
  if (bytes >= MIB) return `${bytes / MIB} MiB (${bytes} bytes)`;
  return `${bytes / KIB} KiB (${bytes} bytes)`;
}

// ---------------------------------------------------------------------------------------------
// ZIP central directory (#48)
//
// The reader never trusts fflate to be the first thing that looks at an archive: the end of
// central directory record and the central directory are parsed here first, so entry count and
// declared uncompressed sizes can be checked before a single byte is inflated. `unzipSync` is
// then called with a filter that re-applies the same limits, and every deflated entry is
// inflate-probed to confirm its real size does not exceed the size it declared.
// ---------------------------------------------------------------------------------------------

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP_CENTRAL_ENTRY_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_ENTRY_SIGNATURE = 0x04034b50;
const ZIP64_EXTRA_FIELD_ID = 0x0001;
const ZIP_EOCD_BYTES = 22;
const ZIP_CENTRAL_ENTRY_BYTES = 46;
const ZIP_LOCAL_ENTRY_BYTES = 30;
const MAX_ZIP_COMMENT_BYTES = 0xffff;
const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
/** ZIP compression method 0 — stored (what `serializeOpub` writes). */
const ZIP_METHOD_STORE = 0;
/** ZIP compression method 8 — DEFLATE (what any other writer may use). */
const ZIP_METHOD_DEFLATE = 8;

/** One central-directory entry, after ZIP64 size widening. */
interface ZipCentralEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

interface ZipCentralDirectory {
  entries: ZipCentralEntry[];
  totalUncompressedBytes: number;
}

function unreadable(detail: string): OpubError {
  return new OpubError(
    "unreadable-zip",
    `Not a readable .opub archive: the ZIP container could not be opened (${detail}).`,
  );
}

/** Bounds-checks `length` bytes at `offset` before a `DataView` read. */
function requireBytes(view: DataView, offset: number, length: number, what: string): void {
  if (offset < 0 || length < 0 || offset + length > view.byteLength) {
    throw unreadable(`${what} points past the end of the file (the ZIP structure is truncated).`);
  }
}

function zipUint16(view: DataView, offset: number, what: string): number {
  requireBytes(view, offset, 2, what);
  return view.getUint16(offset, true);
}

function zipUint32(view: DataView, offset: number, what: string): number {
  requireBytes(view, offset, 4, what);
  return view.getUint32(offset, true);
}

/** 64-bit ZIP64 field as a JS number; refuses values beyond `Number.MAX_SAFE_INTEGER`. */
function zipUint64(view: DataView, offset: number, what: string): number {
  requireBytes(view, offset, 8, what);
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw unreadable(`${what} is too large to represent safely.`);
  }
  return Number(value);
}

/**
 * Locates the end-of-central-directory record: the last signature whose comment length makes the
 * record end exactly at the end of the file (so a signature inside a comment cannot fool us).
 */
function findEndOfCentralDirectory(view: DataView): number {
  const last = view.byteLength - ZIP_EOCD_BYTES;
  if (last < 0)
    throw unreadable("the file is too short to carry a ZIP end-of-central-directory record.");
  const first = Math.max(0, last - MAX_ZIP_COMMENT_BYTES);
  for (let offset = last; offset >= first; offset--) {
    if (view.getUint32(offset, true) !== ZIP_EOCD_SIGNATURE) continue;
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + ZIP_EOCD_BYTES + commentLength === view.byteLength) return offset;
  }
  throw unreadable(
    "no ZIP end-of-central-directory record was found (the file is truncated or is not a ZIP).",
  );
}

/** Reads the ZIP64 end-of-central-directory record, when the classic fields are saturated. */
function readZip64DirectoryLocation(
  view: DataView,
  eocdOffset: number,
): { entryCount: number; directorySize: number; directoryOffset: number } {
  const locatorOffset = eocdOffset - 20;
  requireBytes(view, locatorOffset, 20, "the ZIP64 end-of-central-directory locator");
  if (zipUint32(view, locatorOffset, "the ZIP64 locator signature") !== ZIP64_LOCATOR_SIGNATURE) {
    throw unreadable("the archive declares ZIP64 sizes but carries no ZIP64 locator.");
  }
  const recordOffset = zipUint64(
    view,
    locatorOffset + 8,
    "the ZIP64 end-of-central-directory offset",
  );
  requireBytes(view, recordOffset, 56, "the ZIP64 end-of-central-directory record");
  if (zipUint32(view, recordOffset, "the ZIP64 record signature") !== ZIP64_EOCD_SIGNATURE) {
    throw unreadable(
      "the ZIP64 locator does not point at a ZIP64 end-of-central-directory record.",
    );
  }
  return {
    entryCount: zipUint64(view, recordOffset + 32, "the ZIP64 total entry count"),
    directorySize: zipUint64(view, recordOffset + 40, "the ZIP64 central-directory size"),
    directoryOffset: zipUint64(view, recordOffset + 48, "the ZIP64 central-directory offset"),
  };
}

/** Decodes an entry name the way fflate does: UTF-8 when flag bit 11 is set, Latin-1 otherwise. */
function decodeEntryName(raw: Uint8Array, utf8: boolean): string {
  if (utf8) return new TextDecoder("utf-8").decode(raw);
  let name = "";
  for (const byte of raw) name += String.fromCharCode(byte);
  return name;
}

/** Reads the ZIP64 extended-information field (id 0x0001) for one central-directory entry. */
function readZip64Extra(
  view: DataView,
  fieldOffset: number,
  fieldEnd: number,
  sentinels: { uncompressed: boolean; compressed: boolean; localHeader: boolean },
  initial: { uncompressedSize: number; compressedSize: number; localHeaderOffset: number },
): { uncompressedSize: number; compressedSize: number; localHeaderOffset: number } {
  const result = { ...initial };
  let cursor = fieldOffset;
  const next = (): number => {
    if (cursor + 8 > fieldEnd)
      throw unreadable("a ZIP64 extra field is shorter than its declared sizes.");
    const value = zipUint64(view, cursor, "a ZIP64 extra-field value");
    cursor += 8;
    return value;
  };
  if (sentinels.uncompressed) result.uncompressedSize = next();
  if (sentinels.compressed) result.compressedSize = next();
  if (sentinels.localHeader) result.localHeaderOffset = next();
  return result;
}

/**
 * Parses the ZIP end-of-central-directory record and the central directory. Nothing is inflated
 * here; this is where the entry count and every declared uncompressed size become known.
 */
function readCentralDirectory(bytes: Uint8Array): ZipCentralDirectory {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(view);

  if (
    zipUint16(view, eocdOffset + 4, "the EOCD disk number") !== 0 ||
    zipUint16(view, eocdOffset + 6, "the EOCD central-directory disk") !== 0
  ) {
    throw unreadable("multi-disk ZIP archives are not supported.");
  }

  let entryCount = zipUint16(view, eocdOffset + 10, "the EOCD entry count");
  let directorySize = zipUint32(view, eocdOffset + 12, "the EOCD central-directory size");
  let directoryOffset = zipUint32(view, eocdOffset + 16, "the EOCD central-directory offset");
  if (entryCount === UINT16_MAX || directorySize === UINT32_MAX || directoryOffset === UINT32_MAX) {
    ({ entryCount, directorySize, directoryOffset } = readZip64DirectoryLocation(view, eocdOffset));
  }

  if (entryCount > MAX_ENTRIES) {
    throw new OpubError(
      "zip-too-many-entries",
      `Refusing .opub archive: it declares ${entryCount} entries, over the ${MAX_ENTRIES}-entry limit (MAX_ENTRIES).`,
    );
  }

  requireBytes(view, directoryOffset, directorySize, "the ZIP central directory");
  const directoryEnd = directoryOffset + directorySize;
  if (directoryEnd > eocdOffset) {
    throw unreadable("the ZIP central directory overlaps the end-of-central-directory record.");
  }

  const entries: ZipCentralEntry[] = [];
  let totalUncompressedBytes = 0;
  let cursor = directoryOffset;
  for (let index = 0; index < entryCount; index++) {
    requireBytes(view, cursor, ZIP_CENTRAL_ENTRY_BYTES, `central-directory entry ${index + 1}`);
    if (
      zipUint32(view, cursor, "a central-directory entry signature") !== ZIP_CENTRAL_ENTRY_SIGNATURE
    ) {
      throw unreadable(`central-directory entry ${index + 1} is missing its signature.`);
    }
    const flags = zipUint16(view, cursor + 8, "central-directory entry flags");
    if ((flags & 0x0001) !== 0) throw unreadable(`entry ${index + 1} is encrypted.`);
    const compressionMethod = zipUint16(view, cursor + 10, "central-directory compression method");
    const compressedSizeRaw = zipUint32(view, cursor + 20, "central-directory compressed size");
    const uncompressedSizeRaw = zipUint32(view, cursor + 24, "central-directory uncompressed size");
    const nameLength = zipUint16(view, cursor + 28, "central-directory name length");
    const extraLength = zipUint16(view, cursor + 30, "central-directory extra length");
    const commentLength = zipUint16(view, cursor + 32, "central-directory comment length");
    const localHeaderOffsetRaw = zipUint32(
      view,
      cursor + 42,
      "central-directory local-header offset",
    );

    const nameStart = cursor + ZIP_CENTRAL_ENTRY_BYTES;
    const extraStart = nameStart + nameLength;
    const entryEnd = extraStart + extraLength + commentLength;
    if (entryEnd > directoryEnd || entryEnd > view.byteLength) {
      throw unreadable(`central-directory entry ${index + 1} runs past the end of the directory.`);
    }

    let uncompressedSize = uncompressedSizeRaw;
    let compressedSize = compressedSizeRaw;
    let localHeaderOffset = localHeaderOffsetRaw;
    if (
      uncompressedSizeRaw === UINT32_MAX ||
      compressedSizeRaw === UINT32_MAX ||
      localHeaderOffsetRaw === UINT32_MAX
    ) {
      const extraEnd = extraStart + extraLength;
      let field = extraStart;
      let widened = false;
      while (field + 4 <= extraEnd) {
        const fieldId = zipUint16(view, field, "a ZIP extra-field id");
        const fieldSize = zipUint16(view, field + 2, "a ZIP extra-field size");
        const valuesEnd = field + 4 + fieldSize;
        if (valuesEnd > extraEnd) break;
        if (fieldId === ZIP64_EXTRA_FIELD_ID) {
          ({ uncompressedSize, compressedSize, localHeaderOffset } = readZip64Extra(
            view,
            field + 4,
            valuesEnd,
            {
              uncompressed: uncompressedSizeRaw === UINT32_MAX,
              compressed: compressedSizeRaw === UINT32_MAX,
              localHeader: localHeaderOffsetRaw === UINT32_MAX,
            },
            { uncompressedSize, compressedSize, localHeaderOffset },
          ));
          widened = true;
          break;
        }
        field = valuesEnd;
      }
      if (
        !widened ||
        uncompressedSize === UINT32_MAX ||
        compressedSize === UINT32_MAX ||
        localHeaderOffset === UINT32_MAX
      ) {
        throw unreadable(
          `central-directory entry ${index + 1} declares ZIP64 sizes but no ZIP64 extra field.`,
        );
      }
    }

    entries.push({
      name: decodeEntryName(bytes.subarray(nameStart, extraStart), (flags & 0x0800) !== 0),
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    totalUncompressedBytes += uncompressedSize;
    cursor = entryEnd;
  }

  return { entries, totalUncompressedBytes };
}

/**
 * Per-entry ceilings for the JSON entries (#234). These are tighter than
 * `MAX_ASSET_UNCOMPRESSED_BYTES` because `manifest.json` and `document.json` are decoded to a
 * string and handed to `JSON.parse`, which can expand them many times over in memory — a 200 MiB
 * JSON bomb there would OOM the reader long before any schema check runs.
 */
const JSON_ENTRY_LIMITS = new Map<string, { limit: number; constant: string }>([
  [
    "manifest.json",
    { limit: MAX_MANIFEST_UNCOMPRESSED_BYTES, constant: "MAX_MANIFEST_UNCOMPRESSED_BYTES" },
  ],
  [
    "document.json",
    { limit: MAX_DOCUMENT_UNCOMPRESSED_BYTES, constant: "MAX_DOCUMENT_UNCOMPRESSED_BYTES" },
  ],
  [
    // A portable `.opub-template` payload is a document subset, so it shares the document ceiling
    // rather than the 250 MiB asset one (#198).
    "template.json",
    { limit: MAX_DOCUMENT_UNCOMPRESSED_BYTES, constant: "MAX_DOCUMENT_UNCOMPRESSED_BYTES" },
  ],
]);

/** Rejects a JSON entry whose size exceeds its dedicated ceiling, naming the entry and constant. */
function assertJsonEntryWithinLimit(name: string, size: number, verb: string): void {
  const entryLimit = JSON_ENTRY_LIMITS.get(name);
  if (entryLimit === undefined || size <= entryLimit.limit) return;
  // `asset-too-large` is the per-entry ceiling code every consumer already maps (adding a code
  // would break the closed `Record<OpubErrorCode, …>` copy table in the app); the message names
  // the JSON-specific constant so the rejection stays diagnosable.
  throw new OpubError(
    "asset-too-large",
    `Refusing .opub entry "${name}": it ${verb} ${sizeLabel(size)} uncompressed, over the ${sizeLabel(entryLimit.limit)} limit for JSON entries (${entryLimit.constant}).`,
  );
}

/**
 * Applies the per-entry (JSON entries, then assets) and archive-total limits to sizes declared in
 * the central directory, before anything is inflated.
 */
function assertDeclaredSizesWithinLimits(directory: ZipCentralDirectory): void {
  for (const entry of directory.entries) {
    assertJsonEntryWithinLimit(entry.name, entry.uncompressedSize, "declares");
    if (entry.uncompressedSize > MAX_ASSET_UNCOMPRESSED_BYTES) {
      throw new OpubError(
        "asset-too-large",
        `Refusing .opub entry "${entry.name}": it declares ${sizeLabel(entry.uncompressedSize)} uncompressed, over the per-asset limit of ${sizeLabel(MAX_ASSET_UNCOMPRESSED_BYTES)} (MAX_ASSET_UNCOMPRESSED_BYTES).`,
      );
    }
  }
  if (directory.totalUncompressedBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
    throw new OpubError(
      "zip-too-large",
      `Refusing .opub archive: its ${directory.entries.length} entries declare ${sizeLabel(directory.totalUncompressedBytes)} uncompressed in total, over the ${sizeLabel(MAX_TOTAL_UNCOMPRESSED_BYTES)} limit (MAX_TOTAL_UNCOMPRESSED_BYTES).`,
    );
  }
}

/** Byte range of one entry's stored (possibly deflated) data, located through its local header. */
function localEntryData(bytes: Uint8Array, view: DataView, entry: ZipCentralEntry): Uint8Array {
  const offset = entry.localHeaderOffset;
  requireBytes(view, offset, ZIP_LOCAL_ENTRY_BYTES, `the local header of entry "${entry.name}"`);
  if (zipUint32(view, offset, "a local-header signature") !== ZIP_LOCAL_ENTRY_SIGNATURE) {
    throw unreadable(`the local header of entry "${entry.name}" is missing its signature.`);
  }
  const nameLength = zipUint16(view, offset + 26, "a local-header name length");
  const extraLength = zipUint16(view, offset + 28, "a local-header extra length");
  const dataStart = offset + ZIP_LOCAL_ENTRY_BYTES + nameLength + extraLength;
  requireBytes(view, dataStart, entry.compressedSize, `the data of entry "${entry.name}"`);
  return bytes.subarray(dataStart, dataStart + entry.compressedSize);
}

/**
 * Inflates every entry exactly once, straight from the central directory (#234).
 *
 * STORE entries are sliced out of the archive (no copy of the payload); DEFLATE entries are
 * inflated into a buffer one byte larger than their declared size, so a header that lies about
 * its size is refused with `zip-entry-size-mismatch` instead of truncating silently — and the
 * same buffer is what the caller receives, so no entry is ever inflated twice. Peak memory is
 * therefore at most one entry's declared uncompressed size (+1 byte), not twice the archive.
 */
function inflateEntries(
  bytes: Uint8Array,
  directory: ZipCentralDirectory,
): Record<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const inflated: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
  for (const entry of directory.entries) {
    // Directory entries carry no payload and are not files the format knows.
    if (entry.name.endsWith("/")) continue;
    // A name declared twice makes "which copy is the document" depend on directory order, which is
    // attacker-controlled: `document.json` could be listed once valid and once hostile. Refuse the
    // shape instead of letting the last write win (#652).
    if (Object.hasOwn(inflated, entry.name)) {
      throw new OpubError(
        "unsafe-entry-path",
        `Rejected .opub entry "${entry.name}": the central directory declares it more than once, so which copy is the entry is ambiguous.`,
      );
    }

    if (entry.compressionMethod === ZIP_METHOD_STORE) {
      if (entry.compressedSize !== entry.uncompressedSize) {
        throw new OpubError(
          "zip-entry-size-mismatch",
          `Refusing .opub entry "${entry.name}": it is stored uncompressed but declares ${entry.uncompressedSize} bytes while carrying ${entry.compressedSize}.`,
        );
      }
      inflated[entry.name] = localEntryData(bytes, view, entry);
      continue;
    }
    if (entry.compressionMethod !== ZIP_METHOD_DEFLATE) {
      throw unreadable(
        `entry "${entry.name}" uses unsupported compression method ${entry.compressionMethod} (only store and DEFLATE are accepted).`,
      );
    }

    const compressed = localEntryData(bytes, view, entry);
    const probe = new Uint8Array(entry.uncompressedSize + 1);
    let entryBytes: Uint8Array;
    try {
      entryBytes = inflateSync(compressed, { out: probe });
    } catch (err) {
      throw unreadable(`entry "${entry.name}" is not a valid DEFLATE stream (${messageOf(err)}).`);
    }
    if (entryBytes.length > entry.uncompressedSize) {
      throw new OpubError(
        "zip-entry-size-mismatch",
        `Refusing .opub entry "${entry.name}": it declares ${entry.uncompressedSize} uncompressed bytes but its data inflates past that (at least ${entryBytes.length} bytes).`,
      );
    }
    inflated[entry.name] = entryBytes;
  }
  return inflated;
}

// ---------------------------------------------------------------------------------------------
// Entry-name safety
// ---------------------------------------------------------------------------------------------

/**
 * Windows reserved device names. A file called `CON`, `NUL.txt` or `LPT1` cannot be created on
 * Windows, and `assets/CON.png` reads as a device on a Windows host — so an archive that carries
 * one is rejected on every host rather than only misbehaving there.
 */
const RESERVED_DEVICE_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
]);

/**
 * Why an archive entry name is unsafe to address, or `undefined` when it is a plain relative
 * POSIX path. ZIP entry names are POSIX by spec, so anything a Windows host could reinterpret is
 * a container bug, not a platform quirk.
 */
function entryNameProblem(name: string): string | undefined {
  if (name.length === 0) return "the name is empty";
  // A NUL truncates the name in every C API (and in plenty of JS-to-OS bridges), so
  // `manifest.json\0.png` could be read as `manifest.json` on one host and as a distinct entry on
  // another. It is never a legitimate entry name.
  if (name.includes("\0")) return "it contains a NUL byte";
  if (name.includes("\\")) return "it uses a backslash separator (entry names are POSIX paths)";
  if (name.startsWith("/")) return "it is an absolute path";
  if (/^[A-Za-z]:/.test(name)) return "it carries a Windows drive letter";
  if (name.split("/").includes("..")) return 'it contains a ".." segment';
  for (const segment of name.split("/")) {
    // Windows drops trailing dots and spaces, so `CON.` and `NUL ` are the same device names.
    const base = (segment.split(".")[0] ?? "").replace(/[ .]+$/, "");
    if (RESERVED_DEVICE_NAMES.has(base.toUpperCase())) {
      return `it names the Windows reserved device "${base}"`;
    }
  }
  return undefined;
}

/**
 * Canonical key for an entry name: POSIX separators, no `./` prefix, no repeated slashes. Only
 * applied after `entryNameProblem` has cleared the name, so normalization can never turn a
 * rejected path into an accepted one.
 */
function normalizeEntryName(name: string): string {
  return name
    .replace(/\/{2,}/g, "/")
    .replace(/\/\.\//g, "/")
    .replace(/^(?:\.\/)+/, "");
}

/**
 * Validates every entry name and re-keys the archive by its normalized POSIX name, so all
 * lookups below are host-independent. Runs before any content is parsed: a hostile archive is
 * rejected for its shape, never for a downstream symptom.
 */
function readEntries(raw: Record<string, Uint8Array>): Record<string, Uint8Array> {
  // Null prototype: an entry legitimately named `toString` or `constructor` must not collide with
  // `Object.prototype`, and a lookup for an absent entry must never resolve a prototype method.
  const entries: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
  for (const name of Object.keys(raw).sort()) {
    const problem = entryNameProblem(name);
    if (problem !== undefined) {
      throw new OpubError(
        "unsafe-entry-path",
        `Rejected .opub entry "${name}": ${problem}. Entry names must be relative POSIX paths with no "..", drive letter, backslash or Windows reserved device name.`,
      );
    }
    const normalized = normalizeEntryName(name);
    if (Object.hasOwn(entries, normalized)) {
      throw new OpubError(
        "unsafe-entry-path",
        `Rejected .opub entry "${name}": it collides with another entry once normalized to "${normalized}".`,
      );
    }
    entries[normalized] = raw[name]!;
  }
  return entries;
}

/**
 * Unpacks an archive into its entries, applying every safety rule before any content is parsed:
 * central-directory entry count (`zip-too-many-entries`), per-entry and archive-wide size ceilings
 * (`asset-too-large`, `zip-too-large`), entry-name safety (`unsafe-entry-path`), and a size-lie
 * probe on every DEFLATE stream (`zip-entry-size-mismatch`). Each entry is inflated exactly once.
 *
 * Exported for the portable `.opub-template` reader: the template container is the same ZIP with a
 * different manifest, so it must be opened by the same hardened code — not by a second, weaker
 * copy that would drift the moment a limit changes (#48, #234).
 */
export function readOpubEntries(bytes: Uint8Array): Record<string, Uint8Array> {
  try {
    const directory = readCentralDirectory(bytes);
    assertDeclaredSizesWithinLimits(directory);
    return readEntries(inflateEntries(bytes, directory));
  } catch (err) {
    if (err instanceof OpubError) throw err;
    throw new OpubError(
      "unreadable-zip",
      `Not a readable .opub archive: the ZIP container could not be opened (${messageOf(err)}).`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------------------------

/** Container metadata; see `docs/DOCUMENT_SCHEMA.md` §1. */
export interface OpubManifest {
  formatVersion: 1;
  appVersion: string;
  createdIso: string;
  modifiedIso: string;
}

/**
 * An ISO 8601 timestamp, as written into both container manifests. Exported because the portable
 * `.opub-template` manifest (`template.ts`) validates the same fields and must not grow a second,
 * subtly different date rule.
 */
export const IsoDateSchema = z.string().refine((value) => Number.isFinite(Date.parse(value)), {
  message: "expected an ISO 8601 date such as 2026-12-21T00:00:00.000Z",
});

/** Structural validation for `manifest.json` (after the `formatVersion === 1` gate). */
export const OpubManifestSchema = z.object({
  formatVersion: z.literal(1),
  appVersion: z.string(),
  createdIso: IsoDateSchema,
  modifiedIso: IsoDateSchema,
});

// ---------------------------------------------------------------------------------------------
// sha256 (pure TS, synchronous, browser-safe)
// ---------------------------------------------------------------------------------------------

/** FIPS 180-4 round constants (fractional parts of the cube roots of the first 64 primes). */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (value: number, bits: number): number =>
  ((value >>> bits) | (value << (32 - bits))) >>> 0;

/**
 * Synchronous SHA-256 of a byte array, returned as lowercase hex (64 chars). Pure TypeScript —
 * no `node:crypto`, so it runs identically in Node and the browser. Tests cross-check it against
 * `node:crypto`.
 */
export function sha256Hex(bytes: Uint8Array): string {
  const bitLength = BigInt(bytes.length) * 8n;
  const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(bytes);
  buffer[bytes.length] = 0x80;

  const view = new DataView(buffer.buffer);
  view.setUint32(paddedLength - 8, Number((bitLength >> 32n) & 0xffffffffn), false);
  view.setUint32(paddedLength - 4, Number(bitLength & 0xffffffffn), false);

  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const words = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const w15 = words[i - 15]!;
      const w2 = words[i - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      words[i] = (words[i - 16]! + s0 + words[i - 7]! + s1) | 0;
    }

    let a = state[0]!;
    let b = state[1]!;
    let c = state[2]!;
    let d = state[3]!;
    let e = state[4]!;
    let f = state[5]!;
    let g = state[6]!;
    let h = state[7]!;

    for (let i = 0; i < 64; i++) {
      const bigS1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + bigS1 + ch + SHA256_K[i]! + words[i]!) | 0;
      const bigS0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (bigS0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    state[0] = (state[0]! + a) | 0;
    state[1] = (state[1]! + b) | 0;
    state[2] = (state[2]! + c) | 0;
    state[3] = (state[3]! + d) | 0;
    state[4] = (state[4]! + e) | 0;
    state[5] = (state[5]! + f) | 0;
    state[6] = (state[6]! + g) | 0;
    state[7] = (state[7]! + h) | 0;
  }

  let hex = "";
  for (let i = 0; i < 8; i++) hex += (state[i]! >>> 0).toString(16).padStart(8, "0");
  return hex;
}

// ---------------------------------------------------------------------------------------------
// MIME type → asset file extension
// ---------------------------------------------------------------------------------------------

/** The one file extension each declared mime type maps to in the container. */
const MIME_TO_EXT: Record<AssetEntry["mimeType"], string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "font/ttf": "ttf",
  "font/otf": "otf",
};

/**
 * Container path for one asset: the extension comes from the declared mime type, never from the
 * user-visible `filename`. Exported so the `.opub-template` writer/reader (`template.ts`) stores
 * assets under exactly the same names the `.opub` container does.
 *
 * A `role: "preview"` asset is the one exception: the format names the page-1 thumbnail
 * `preview.png` at the archive root, and that is where its bytes live, so one digest covers it.
 */
export const assetPath = (assetId: string, mimeType: AssetEntry["mimeType"]): string =>
  `assets/${assetId}.${MIME_TO_EXT[mimeType]}`;

/** Root entry the format reserves for the page-1 thumbnail (`docs/DOCUMENT_SCHEMA.md` §1). */
export const PREVIEW_ENTRY = "preview.png";

// ---------------------------------------------------------------------------------------------
// Placed PDF artwork (#492)
// ---------------------------------------------------------------------------------------------

/**
 * The PDF header a `.pdf` asset must carry. The PDF spec puts `%PDF-` at offset 0, but allows up to
 * 1024 bytes of leading junk (a prepended MIME header, a BOM, mail-gateway padding) that readers
 * skip — so the signature is searched in the same window every PDF reader searches.
 */
const PDF_HEADER = "%PDF-";
const PDF_HEADER_SEARCH_BYTES = 1024;

/** True when `%PDF-` appears in the first kilobyte of `bytes`. */
export function hasPdfSignature(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, PDF_HEADER_SEARCH_BYTES);
  const header = PDF_HEADER.split("").map((char) => char.charCodeAt(0));
  for (let start = 0; start + header.length <= limit; start += 1) {
    let matched = true;
    for (let index = 0; index < header.length; index += 1) {
      if (bytes[start + index] !== header[index]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/**
 * Refuses a PDF asset whose bytes are over {@link MAX_PDF_ASSET_BYTES} or are not a PDF at all.
 *
 * Shared by the writer and the reader so a `.opub` this build produces is one this build opens: an
 * `application/pdf` asset with a PNG's bytes behind it would fail inside `embedPdf` at export time,
 * far from the cause. The message names the entry, and both refusals are `OpubError`s with stable
 * codes, so the picker can show plain English instead of a stack trace.
 */
export function assertPdfAssetBytes(assetId: string, bytes: Uint8Array, verb: string): void {
  if (bytes.length > MAX_PDF_ASSET_BYTES) {
    throw new OpubError(
      "pdf-asset-too-large",
      `${verb}: PDF asset "${assetId}" is ${sizeLabel(bytes.length)}, over the ${sizeLabel(MAX_PDF_ASSET_BYTES)} limit for a placed PDF (MAX_PDF_ASSET_BYTES).`,
    );
  }
  if (!hasPdfSignature(bytes)) {
    throw new OpubError(
      "pdf-asset-invalid",
      `${verb}: PDF asset "${assetId}" does not start with a "%PDF-" header — its bytes are not a PDF file.`,
    );
  }
}

/** Asset id `withPreviewAsset` declares the thumbnail under; ids are UUID-suffixed, so it is free. */
export const PREVIEW_ASSET_ID = "preview";

/** The archive path one declared asset is stored at — `preview.png` for the thumbnail role. */
export function assetEntryPath(assetId: string, entry: AssetEntry): string {
  return entry.role === "preview" ? PREVIEW_ENTRY : assetPath(assetId, entry.mimeType);
}

// ---------------------------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------------------------

export interface SerializeOpubInput {
  document: Document;
  /**
   * Raw asset bytes keyed by asset id. Must contain exactly the assets declared in
   * `document.assets` — neither missing (the container could not load) nor extra (there is no
   * declared mime type to derive a file name from). The page-1 thumbnail is one of these: declare
   * it with {@link withPreviewAsset} and pass its PNG bytes here under the same id.
   */
  assets: Record<string, Uint8Array>;
  /** Recorded in `manifest.json`; defaults to `"0.0.0"`. */
  appVersion?: string;
  /** Injectable clock; defaults to the system time. `createdIso` and `modifiedIso` both use it. */
  now?: () => Date;
}

/**
 * Serializes a document plus its asset bytes into an `.opub` ZIP archive (deterministic: same
 * input + same clock → same bytes). See the module header for the layout and ordering.
 *
 * The thumbnail is not a side channel: it is the asset whose `role` is `"preview"`, written to
 * `preview.png` from the same `assets` map every other asset comes from. Its bytes are therefore
 * covered by the `sha256` the document declares for it, and the reader checks them on open.
 */
export function serializeOpub(input: SerializeOpubInput): Uint8Array {
  const now = (input.now ?? (() => new Date()))();
  const nowIso = now.toISOString();

  const manifest: OpubManifest = {
    formatVersion: 1,
    appVersion: input.appVersion ?? "0.0.0",
    createdIso: nowIso,
    modifiedIso: nowIso,
  };

  const files: Zippable = {};
  files["manifest.json"] = new TextEncoder().encode(JSON.stringify(manifest));
  files["document.json"] = new TextEncoder().encode(JSON.stringify(input.document));

  const assetIds = Object.keys(input.document.assets).sort();
  let previewBytes: Uint8Array | undefined;
  for (const assetId of assetIds) {
    const entry = input.document.assets[assetId]!;
    const bytes = input.assets[assetId];
    if (bytes === undefined) {
      throw new OpubError(
        "missing-asset-bytes",
        `serializeOpub: asset "${assetId}" is declared in document.assets but no bytes were provided for it.`,
      );
    }
    if (entry.role === "preview") {
      if (previewBytes !== undefined) {
        throw new OpubError(
          "duplicate-preview-asset",
          `serializeOpub: asset "${assetId}" declares the preview role, but a preview.png was already written — a document carries one thumbnail.`,
        );
      }
      previewBytes = bytes;
      continue;
    }
    // A placed PDF (#492) must be one the reader will accept: same cap, same `%PDF-` signature.
    if (entry.mimeType === "application/pdf") assertPdfAssetBytes(assetId, bytes, "serializeOpub");
    files[assetPath(assetId, entry.mimeType)] = bytes;
  }

  // `preview.png` sits between `document.json` and the assets, as the format documents.
  if (previewBytes !== undefined) files[PREVIEW_ENTRY] = previewBytes;

  for (const assetId of Object.keys(input.assets)) {
    if (!Object.hasOwn(input.document.assets, assetId)) {
      throw new OpubError(
        "undeclared-asset-bytes",
        `serializeOpub: bytes were provided for asset "${assetId}", which document.assets does not declare — the container has no way to store it (no declared mime type to derive a file name from).`,
      );
    }
  }

  return packContainer(files);
}

/**
 * Packs a container's entries into the archive bytes both formats ship.
 *
 * fflate reads the mtime with LOCAL-time getters and throws outside 1980-2099, so local midnight
 * on 1980-01-01 is the fixed point: `1980-01-01T00:00 UTC` becomes 1979-12-31 19:00 on a UTC-5
 * machine and fails. Local midnight is also what makes the bytes deterministic across time zones.
 * `level: 0` (store) keeps the archive byte-identical for identical input. Shared with
 * `template.ts` so an `.opub-template` is written by exactly the same writer rules.
 */
export function packContainer(files: Zippable): Uint8Array {
  return zipSync(files, { level: 0, mtime: new Date(1980, 0, 1, 0, 0, 0) });
}

// ---------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------

/**
 * Verifies every declared asset against the archive: the file exists under the name its mime type
 * dictates, and its bytes hash to the declared sha256. Returns the stored bytes keyed by asset id.
 *
 * Shared with the `.opub-template` reader (`template.ts`) so a template's images are checked by the
 * same code — and refused with the same codes — as a document's.
 */
export function verifyDeclaredAssets(
  declared: Readonly<Record<string, AssetEntry>>,
  entries: Readonly<Record<string, Uint8Array>>,
  declaredIn = "document.assets",
): Record<string, Uint8Array> {
  const assets: Record<string, Uint8Array> = {};
  for (const assetId of Object.keys(declared).sort()) {
    const entry = declared[assetId]!;
    const expected = assetEntryPath(assetId, entry);
    const found = entries[expected];
    if (found === undefined) {
      const misplaced = misplacedAssetFile(entries, assetId, expected);
      if (misplaced !== undefined) {
        const misplacedExt = misplaced.slice(misplaced.lastIndexOf("/") + 1).slice(assetId.length);
        throw new OpubError(
          "unknown-asset-extension",
          `Asset "${assetId}" (mime type "${entry.mimeType}") must be stored as "${expected}", but the archive holds "${misplaced}" — unknown asset extension "${misplacedExt}" for mime type "${entry.mimeType}".`,
        );
      }
      throw new OpubError(
        "missing-asset-entry",
        `Asset "${assetId}" is declared in ${declaredIn} but the archive is missing its file "${expected}".`,
      );
    }
    const actual = sha256Hex(found);
    if (actual !== entry.sha256) {
      throw new OpubError(
        "asset-sha256-mismatch",
        `Asset "${assetId}" sha256 mismatch: ${declaredIn} declares "${entry.sha256}" but the stored bytes in "${expected}" hash to "${actual}".`,
      );
    }
    // A declared PDF artwork asset (#492): the digest proves the bytes are the ones declared, this
    // proves the declared bytes are a PDF this build can embed and small enough to hold.
    if (entry.mimeType === "application/pdf") {
      assertPdfAssetBytes(assetId, found, "deserializeOpub");
    }
    assets[assetId] = found;
  }
  return assets;
}

export interface DeserializedOpub {
  document: Document;
  /** Stored bytes for every asset declared in `document.assets`, keyed by asset id. */
  assets: Record<string, Uint8Array>;
  /** The `preview.png` payload, when the archive carries one. */
  preview?: Uint8Array;
  manifest: OpubManifest;
}

/**
 * Reads and fully validates an `.opub` archive: manifest gate (format version + shape),
 * `parseDocument` schema validation, `validateDocument` invariant check (throwing with every
 * violation listed), and per-asset presence + sha256 verification. Every rejection is an
 * `OpubError` with a stable `code` and a message naming the offending entry.
 */
export function deserializeOpub(bytes: Uint8Array): DeserializedOpub {
  const entries = readOpubEntries(bytes);

  // -- manifest.json: present, JSON, an object, formatVersion 1, well-formed ---------------
  if (!Object.hasOwn(entries, "manifest.json")) {
    throw new OpubError(
      "missing-manifest",
      `Missing required .opub entry "manifest.json" — the archive cannot be identified.`,
    );
  }
  const rawManifest = parseJsonEntry(entries["manifest.json"]!, "manifest.json");
  if (typeof rawManifest !== "object" || rawManifest === null || Array.isArray(rawManifest)) {
    throw new OpubError(
      "malformed-manifest",
      "manifest.json must be a JSON object with formatVersion, appVersion, createdIso and modifiedIso.",
    );
  }
  // A portable `.opub-template` is the same ZIP with a `kind` discriminant in its manifest. Handed
  // to the document opener it must fail as the wrong kind, not as "no document inside" — the user
  // has a file that is fine, just not a document (#198).
  const declaredKind: unknown = (rawManifest as { kind?: unknown }).kind;
  if (declaredKind === "opub-template") {
    throw new OpubError(
      "not-an-opub-document",
      "This is an .opub-template (a reusable template), not an .opub document — open it from the Template Picker, which starts a new document from it.",
    );
  }
  const formatVersion: unknown = (rawManifest as { formatVersion?: unknown }).formatVersion;
  if (formatVersion !== 1) {
    throw new OpubError(
      "unsupported-format-version",
      `manifest.json has formatVersion ${JSON.stringify(formatVersion)} — expected 1 (this build reads .opub format version 1 only).`,
    );
  }
  const manifestResult = OpubManifestSchema.safeParse(rawManifest);
  if (!manifestResult.success) {
    const details = manifestResult.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new OpubError("malformed-manifest", `manifest.json is malformed — ${details}`);
  }
  const manifest: OpubManifest = {
    formatVersion: 1,
    appVersion: manifestResult.data.appVersion,
    createdIso: manifestResult.data.createdIso,
    modifiedIso: manifestResult.data.modifiedIso,
  };

  // -- document.json: present, JSON, schema-valid, invariant-valid --------------------------
  if (!Object.hasOwn(entries, "document.json")) {
    throw new OpubError(
      "missing-document",
      `Missing required .opub entry "document.json" — the archive contains no document.`,
    );
  }
  let document: Document;
  try {
    document = parseDocument(parseJsonEntry(entries["document.json"]!, "document.json"));
  } catch (err) {
    if (err instanceof OpubError) throw err; // invalid JSON in document.json
    throw new OpubError("invalid-document", `document.json: ${messageOf(err)}`);
  }
  try {
    assertValidDocument(document);
  } catch (err) {
    throw new OpubError("invariant-violation", `document.json: ${messageOf(err)}`);
  }

  // -- assets: every declared asset stored, under the right name, with a matching digest ----
  const assets = verifyDeclaredAssets(document.assets, entries);

  // The thumbnail is one of those declared assets (role `"preview"`), so its bytes were just
  // digest-checked above. An archive written before thumbnails were declared still carries a
  // bare `preview.png`; it is returned as-is, with no digest to check it against.
  const declaredPreviewId = Object.keys(document.assets)
    .sort()
    .find((assetId) => document.assets[assetId]?.role === "preview");
  let preview: Uint8Array | undefined;
  if (declaredPreviewId !== undefined) preview = assets[declaredPreviewId];
  else if (Object.hasOwn(entries, PREVIEW_ENTRY)) preview = entries[PREVIEW_ENTRY];

  // Everything else the format does not define (extra entries at the root or under assets/) is
  // ignored — extra entries are never fatal.

  return { document, assets, preview, manifest };
}

// ---------------------------------------------------------------------------------------------
// Thumbnail declaration (#472)
//
// The generated page-1 thumbnail travels through the document, not beside it: `withPreviewAsset`
// returns a document that declares the PNG under `PREVIEW_ASSET_ID` with its sha256 (computed by
// the in-package digest above, so the writer stays browser-safe and synchronous), and
// `serializeOpub` stores those bytes at `preview.png` because of the `role`. The reader then
// verifies them with every other asset, so a preview is never the one unverified entry in an
// archive. `withoutPreviewAsset` is the inverse: the editor opens a document with its thumbnail
// stripped, because the thumbnail is derived from a layout the editor is about to recompute.
// ---------------------------------------------------------------------------------------------

/** PNG signature, then `IHDR` length/type, then big-endian width and height. */
const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Pixel size read straight out of a PNG's IHDR chunk, or `undefined` for non-PNG bytes. */
function pngPixelSize(bytes: Uint8Array): { widthPx: number; heightPx: number } | undefined {
  if (bytes.length < 24) return undefined;
  if (!PNG_SIGNATURE_BYTES.every((byte, index) => bytes[index] === byte)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // 8 signature + 4 length + 4 "IHDR"; width and height are the first two IHDR fields.
  if (view.getUint32(12, false) !== 0x49484452) return undefined;
  const widthPx = view.getUint32(16, false);
  const heightPx = view.getUint32(20, false);
  if (widthPx === 0 || heightPx === 0) return undefined;
  return { widthPx, heightPx };
}

/**
 * A copy of `document` that declares `png` as its page-1 thumbnail asset.
 *
 * Pure: the input is never mutated, and any thumbnail the document already declared is replaced.
 * The digest is recomputed from `png` here, so the archive the writer produces can never carry a
 * stale one; the pixel dimensions come from the PNG's own header when it has one.
 */
export function withPreviewAsset(document: Document, png: Uint8Array): Document {
  const size = pngPixelSize(png);
  const entry: AssetEntry = {
    id: PREVIEW_ASSET_ID,
    filename: PREVIEW_ENTRY,
    mimeType: "image/png",
    sha256: sha256Hex(png),
    ...(size === undefined ? {} : { widthPx: size.widthPx, heightPx: size.heightPx }),
    role: "preview",
  };
  const assets: Record<string, AssetEntry> = {};
  for (const [assetId, declared] of Object.entries(document.assets)) {
    if (declared.role !== "preview" && assetId !== PREVIEW_ASSET_ID) assets[assetId] = declared;
  }
  assets[PREVIEW_ASSET_ID] = entry;
  return { ...document, assets };
}

/**
 * A copy of `document` with every thumbnail declaration removed.
 *
 * The editor opens an archive without its preview: the thumbnail is a function of a layout the
 * editor recomputes, so keeping it in the working document would let a stale render be saved back
 * over a fresh one. Exposes nothing else — a document that never had a thumbnail is returned as a
 * shallow copy with the same asset entries.
 */
export function withoutPreviewAsset(document: Document): Document {
  const assets: Record<string, AssetEntry> = {};
  let removed = false;
  for (const [assetId, declared] of Object.entries(document.assets)) {
    if (declared.role === "preview") {
      removed = true;
      continue;
    }
    assets[assetId] = declared;
  }
  return removed ? { ...document, assets } : document;
}

/** True when `document` declares a page-1 thumbnail asset. */
export function hasPreviewAsset(document: Document): boolean {
  return Object.values(document.assets).some((entry) => entry.role === "preview");
}

/**
 * JSON-decodes one archive entry, throwing a named error when it is not valid JSON. Exported for
 * `template.ts`: the template payload is read with the same size ceiling and the same
 * `invalid-json` code as `document.json`.
 */
export function parseJsonEntry(bytes: Uint8Array, entryName: string): unknown {
  // Belt and braces: the central-directory pass already refused an oversized declaration, but a
  // JSON bomb must be stopped here too, before the bytes become a string and a parsed object.
  assertJsonEntryWithinLimit(entryName, bytes.length, "carries");
  const text = new TextDecoder("utf-8").decode(bytes);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new OpubError("invalid-json", `${entryName} is not valid JSON: ${messageOf(err)}`);
  }
}

/**
 * When the correctly-named asset file is absent, looks for a file that belongs to the same
 * asset under a different name (`assets/<id>.<anything else>`, one path segment) so the error
 * can name the misplaced file instead of just reporting a miss.
 */
function misplacedAssetFile(
  entries: Record<string, Uint8Array>,
  assetId: string,
  expected: string,
): string | undefined {
  const prefix = `assets/${assetId}.`;
  const candidates: string[] = [];
  for (const name of Object.keys(entries).sort()) {
    if (name === expected) continue;
    if (!name.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    if (rest.length > 0 && !rest.includes("/")) candidates.push(name);
  }
  return candidates[0];
}
