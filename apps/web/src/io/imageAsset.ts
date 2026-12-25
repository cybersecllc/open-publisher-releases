import { sha256Hex, type AssetEntry } from "@opub/core";
import { sanitizeSvg } from "@opub/pdf";

import { readFileBytes } from "./files.js";

/**
 * Browser image asset ingestion for "replace image" (issue #50): turn a picked `File` into the
 * bytes the asset side-car stores and the `AssetEntry` metadata the document carries.
 *
 * The id is derived from the content hash, so picking the same file twice reuses one asset instead
 * of growing the document. Intrinsic dimensions are best-effort: `createImageBitmap` measures a
 * raster without a DOM decode; an SVG (or a browser that refuses the bitmap) still works with the
 * dimensions omitted — they are optional in `AssetEntrySchema`.
 */

const SUPPORTED_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/svg+xml"]);

const MIME_LABEL: Record<string, string> = {
  "image/png": "PNG",
  "image/jpeg": "JPEG",
  "image/webp": "WebP",
  "image/svg+xml": "SVG",
};

/** PNG's 8-byte signature: `89 50 4E 47 0D 0A 1A 0A`. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Compares `length` bytes of `bytes` at `offset` with `expected` (all values masked to a byte). */
function bytesMatch(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (bytes.length < offset + expected.length) return false;
  return expected.every((value, index) => bytes[offset + index] === value);
}

/** ASCII text at `offset`, or `""` when the slice is short. */
function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  if (bytes.length < offset + length) return "";
  let out = "";
  for (let index = offset; index < offset + length; index += 1) {
    out += String.fromCharCode(bytes[index] as number);
  }
  return out;
}

/**
 * True when the first kilobyte decodes as text whose root looks like an SVG document.
 *
 * SVG has no fixed magic number, so this is the only sniff available; it is deliberately loose
 * (the sanitizer, not this check, decides whether the SVG is safe). A NUL byte means binary.
 */
function looksLikeSvg(bytes: Uint8Array): boolean {
  const prefix = bytes.subarray(0, 1024);
  if (prefix.includes(0)) return false;
  const text = new TextDecoder("utf-8", { fatal: false })
    .decode(prefix)
    .replace(/^\uFEFF/, "")
    .trimStart();
  return text.startsWith("<") && /<svg[\s>]/i.test(text);
}

/**
 * The image type the *bytes* are, ignoring `File.type` and the extension.
 *
 * This is the trust boundary: a `.png` that actually holds a JPEG or a PHP script must not be
 * stored in an `.opub` as `image/png`.
 */
export function sniffImageType(bytes: Uint8Array): AssetEntry["mimeType"] | null {
  if (bytesMatch(bytes, 0, PNG_SIGNATURE)) return "image/png";
  if (bytesMatch(bytes, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (asciiAt(bytes, 0, 4) === "RIFF" && asciiAt(bytes, 8, 4) === "WEBP") return "image/webp";
  if (looksLikeSvg(bytes)) return "image/svg+xml";
  return null;
}

/** Rejects bytes that do not match the declared MIME type with a message the editor can show. */
function assertContentMatchesType(
  declared: AssetEntry["mimeType"],
  bytes: Uint8Array,
  filename: string,
): void {
  const actual = sniffImageType(bytes);
  if (actual === null) {
    throw new Error(
      `"${filename}" is not a valid image: its content is not PNG, JPEG, WebP or SVG.`,
    );
  }
  if (actual !== declared) {
    throw new Error(
      `"${filename}" is not a valid image: the file content is ${MIME_LABEL[actual]}, which does not match the declared ${MIME_LABEL[declared]}.`,
    );
  }
}

/**
 * Largest image the editor accepts on import, in bytes (issue #232).
 *
 * The import path reads the whole file, hashes it synchronously in JS and writes it to IndexedDB, so
 * an unbounded pick freezes the tab. 25 MiB is far above any print-resolution image the editor is
 * meant to place and still small enough to hash and autosave without a visible stall.
 */
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

/** `12345678` → `"11.8 MiB"`, `26214400` → `"25 MiB"`; used only in the size-cap message. */
function mebibytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
}

/**
 * Refuses a file over {@link MAX_IMAGE_BYTES}. Called with `File.size` before the bytes are read and
 * again with the actual byte length, so a `Blob` that under-reports its size cannot slip past.
 */
function assertWithinSizeCap(sizeBytes: number): void {
  if (sizeBytes > MAX_IMAGE_BYTES) {
    throw new Error(
      `Image is too large (${mebibytes(sizeBytes)}); the limit is ${mebibytes(MAX_IMAGE_BYTES)}.`,
    );
  }
}

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
};

/**
 * True when `file` is one of the formats the editor places (PNG, JPEG, WebP, SVG).
 *
 * The window drop handler needs this before it decides whether a dropped file is a document or an
 * image: it accepts the same MIME types and extensions {@link imageMimeType} does, so a browser
 * that reports no `File.type` for a `.png` still classifies as an image.
 */
export function isImageFile(file: Pick<File, "name" | "type">): boolean {
  try {
    imageMimeType(file);
    return true;
  } catch {
    return false;
  }
}

/** `image/png` etc. from the file's MIME type, falling back to its extension. */
export function imageMimeType(file: Pick<File, "name" | "type">): string {
  if (SUPPORTED_MIME.has(file.type)) return file.type;
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  const fromName = MIME_BY_EXTENSION[extension];
  if (fromName !== undefined) return fromName;
  throw new Error(`Unsupported image type "${file.type || extension || "unknown"}"`);
}

async function intrinsicSize(
  bytes: Uint8Array,
  mimeType: string,
): Promise<{ widthPx: number; heightPx: number } | null> {
  if (mimeType === "image/svg+xml" || typeof createImageBitmap !== "function") return null;
  try {
    const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mimeType }));
    const size = { widthPx: bitmap.width, heightPx: bitmap.height };
    bitmap.close?.();
    return size;
  } catch {
    return null;
  }
}

/**
 * Runs the shared SVG sanitizer on uploaded bytes. Any `SvgError` (script, foreignObject, event
 * handler, external reference, stylesheet…) makes the upload fail here, before the bytes reach the
 * asset store — the same rules the PDF exporter enforces, applied much earlier.
 */
function assertSafeSvg(bytes: Uint8Array, filename: string): void {
  try {
    sanitizeSvg(bytes);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid SVG";
    throw new Error(`"${filename}" is an unsafe SVG and was rejected (${detail}).`, {
      cause: error,
    });
  }
}

/** Reads `file` into an `AssetEntry` plus the bytes the asset store must hold. */
export async function readImageAsset(
  file: File,
): Promise<{ asset: AssetEntry; bytes: Uint8Array }> {
  const mimeType = imageMimeType(file);
  assertWithinSizeCap(file.size);
  const bytes = await readFileBytes(file);
  assertWithinSizeCap(bytes.length);
  assertContentMatchesType(mimeType as AssetEntry["mimeType"], bytes, file.name);
  if (mimeType === "image/svg+xml") assertSafeSvg(bytes, file.name);
  const sha256 = sha256Hex(bytes);
  const size = await intrinsicSize(bytes, mimeType);
  return {
    bytes,
    asset: {
      id: `asset_${sha256.slice(0, 16)}`,
      filename: file.name.length > 0 ? file.name : "image",
      mimeType: mimeType as AssetEntry["mimeType"],
      sha256,
      ...(size === null ? {} : size),
    },
  };
}
