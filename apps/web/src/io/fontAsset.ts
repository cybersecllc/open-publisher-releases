import { sha256Hex, type AssetEntry, type Document } from "@opub/core";
import {
  createFetchFontLoader,
  describeFontBinary,
  registerEmbeddedFonts,
  type EmbeddedFontAsset,
  type FontBinaryLoader,
  type FontFaceRef,
  type FontRegistry,
} from "@opub/templates";

import { useAssetStore } from "./assetStore.js";
import { readFileBytes } from "./files.js";

/**
 * Browser font ingestion for "Import font…" (issue #477, M8.1).
 *
 * A picked `.ttf`/`.otf` is untrusted input with one extra requirement an image does not have: the
 * *family, weight and style* it will be measured under are decided by the file's own tables, and
 * the layout engine, the canvas and `@opub/pdf` must all resolve the same face. So this module
 * does the one thing both paths need, in one place:
 *
 *   1. validate the bytes (magic number, size cap) and parse the face with `fontkit` — the same
 *      `describeFontBinary` `layoutDocument` uses when it re-reads the archive on open;
 *   2. hash the bytes, which becomes both the asset id (`asset_<sha256[0..16]>`) and the digest the
 *      `.opub` writer verifies on reopen;
 *   3. register that binary in the *active* `FontRegistry` — never a second measurement path, never
 *      a re-measure in the exporter.
 *
 * Refusals are plain-English `Error`s thrown **before** anything is written: a corrupt file never
 * reaches `document.assets` or the asset side-car, so the document is untouched and the panel can
 * show the message inline.
 */

/**
 * Largest font the editor accepts on import, in bytes.
 *
 * A single `.ttf`/`.otf` face is typically 100 KiB–2 MiB; the largest bundled families (CJK-capable
 * builds people do pick) run to a few MiB. 8 MiB is far above anything a page layout needs and small
 * enough that reading, hashing and autosaving it never stalls a frame.
 */
export const MAX_FONT_BYTES = 8 * 1024 * 1024;

/** The two mime types `AssetEntrySchema` accepts for a font binary. */
export type FontMimeType = "font/ttf" | "font/otf";

/** SFNT version tags a single-face TrueType-flavoured font can start with. */
const TRUETYPE_VERSIONS = [0x00010000, 0x74727565 /* 'true' */, 0x74797031 /* 'typ1' */];
/** `OTTO` — an OpenType/CFF font (`.otf`). */
const OTTO_VERSION = 0x4f54544f;
/** `ttcf` — a font collection; the document model stores single faces only. */
const TTCF_VERSION = 0x74746366;

function versionAt(bytes: Uint8Array): number {
  if (bytes.length < 4) return -1;
  return (
    (((bytes[0] as number) << 24) |
      ((bytes[1] as number) << 16) |
      ((bytes[2] as number) << 8) |
      (bytes[3] as number)) >>>
    0
  );
}

/**
 * The font type the *bytes* are, or `null` when they are not a single `.ttf`/`.otf` face.
 *
 * This is the trust boundary, exactly like `sniffImageType` for images: the extension and
 * `File.type` are ignored, so a renamed `.exe` cannot be stored in an `.opub` as `font/ttf`.
 */
export function sniffFontType(bytes: Uint8Array): FontMimeType | null {
  const version = versionAt(bytes);
  if (version === OTTO_VERSION) return "font/otf";
  if (TRUETYPE_VERSIONS.includes(version)) return "font/ttf";
  return null;
}

/** True when the bytes are a `.ttc`/`.otc` collection, which is refused with its own message. */
export function isFontCollection(bytes: Uint8Array): boolean {
  return versionAt(bytes) === TTCF_VERSION;
}

/** `12345678` → `"11.8 MiB"`, `8388608` → `"8 MiB"`; used only in the size-cap message. */
function mebibytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
}

/** The asset id a font's bytes get; the same bytes always produce the same id. */
export function fontAssetId(sha256: string): string {
  return `asset_${sha256.slice(0, 16)}`;
}

/** A validated font ready to be committed: its declaration, its bytes and the face it provides. */
export interface ImportedFont {
  readonly asset: AssetEntry;
  readonly bytes: Uint8Array;
  /** The family/weight/style the binary provides, straight from its own tables. */
  readonly face: FontFaceRef;
}

/**
 * Validates a picked file and turns it into an {@link ImportedFont}.
 *
 * Order matters: the size is checked against `File.size` *before* the file is read into memory, then
 * again against the real byte length (a `Blob` may under-report), then the magic number, then the
 * parse. Every failure is an `Error` whose message is fit to show the user as-is.
 */
export async function readFontAsset(file: File): Promise<ImportedFont> {
  const name = file.name.length > 0 ? file.name : "the font";
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  if (extension !== "ttf" && extension !== "otf") {
    throw new Error(
      `${name} is not a font file: only TrueType (.ttf) and OpenType (.otf) fonts can be embedded in a document.`,
    );
  }
  if (file.size > MAX_FONT_BYTES) {
    throw new Error(
      `${name} is too large (${mebibytes(file.size)}); the limit for an embedded font is ${mebibytes(MAX_FONT_BYTES)}.`,
    );
  }

  const bytes = await readFileBytes(file);
  if (bytes.length > MAX_FONT_BYTES) {
    throw new Error(
      `${name} is too large (${mebibytes(bytes.length)}); the limit for an embedded font is ${mebibytes(MAX_FONT_BYTES)}.`,
    );
  }
  if (isFontCollection(bytes)) {
    throw new Error(
      `${name} is a font collection (.ttc/.otc). Import one .ttf or .otf file per face instead.`,
    );
  }

  const mimeType = sniffFontType(bytes);
  if (mimeType === null) {
    throw new Error(
      `${name} is not a valid font: the file does not start like a TrueType or OpenType font. It may be renamed, damaged, or another kind of file.`,
    );
  }

  let face: FontFaceRef;
  try {
    face = describeFontBinary(bytes);
  } catch {
    throw new Error(
      `${name} could not be read as a font: the file is damaged or uses a format this editor cannot measure.`,
    );
  }

  const sha256 = sha256Hex(bytes);
  return {
    bytes,
    face,
    asset: { id: fontAssetId(sha256), filename: name, mimeType, sha256 },
  };
}

/**
 * Registers a font asset's bytes in `registry` — the one the layout engine measures with.
 *
 * Uses the same `registerEmbeddedFonts` path `layoutDocument` takes on open (embedded faces replace
 * bundled ones of the same family/weight/style), so a freshly imported face and the same face after
 * a save/reopen are the exact same entry. Returns the warning message when the bytes are refused,
 * which the importer turns into a plain-English error.
 */
export function registerFontAsset(
  registry: FontRegistry,
  asset: AssetEntry,
  bytes: Uint8Array,
): string | null {
  const embedded: EmbeddedFontAsset = { assetId: asset.id, mimeType: asset.mimeType, data: bytes };
  const [warning] = registerEmbeddedFonts(registry, [embedded]);
  return warning === undefined ? null : warning.message;
}

/**
 * Every embedded font in a document, with the face its bytes provide.
 *
 * `face` is `null` for bytes that are missing or unreadable (a damaged archive, a rejected import);
 * the panel still lists the asset so the user can remove it. Parsing happens once per asset, and
 * `fontkit.create` on a loaded binary is cheap; the panel memoises this on the asset map identity.
 */
export interface EmbeddedFont {
  readonly assetId: string;
  readonly filename: string;
  readonly mimeType: FontMimeType;
  readonly face: FontFaceRef | null;
}

/** Compares family names the way `FontRegistry` does: case- and punctuation-insensitive. */
function normalizeFamily(family: string): string {
  return family.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * True when the document still resolves text in `family` somewhere.
 *
 * A run's family resolves through one cascade (`resolveRunStyle`), whose only *stored* sources are
 * a run's own `fontFamily`, the character style that run names, and the paragraph style its
 * paragraph names (which may itself name a character style). Walking exactly those references — not
 * every style in the document — is what "remove only when unused" means: removing a declaration
 * something still resolves would make that text silently fall back to a bundled face on the next
 * layout, while an unreferenced style blocking the removal would be a dead end for the user.
 */
export function fontFamilyInUse(document: Document, family: string): boolean {
  const wanted = normalizeFamily(family);
  const matches = (value: string | undefined): boolean =>
    value !== undefined && normalizeFamily(value) === wanted;

  const paragraphStyleIds = new Set<string>();
  const characterStyleIds = new Set<string>();

  for (const story of Object.values(document.stories)) {
    for (const paragraph of story.paragraphs) {
      if (paragraph.styleId !== undefined) paragraphStyleIds.add(paragraph.styleId);
      for (const run of paragraph.runs) {
        if (matches(run.fontFamily)) return true;
        if (run.styleId !== undefined) characterStyleIds.add(run.styleId);
      }
    }
  }
  for (const id of paragraphStyleIds) {
    const style = document.styles.paragraph[id];
    if (style === undefined) continue;
    if (matches(style.fontFamily)) return true;
    if (style.characterStyleId !== undefined && style.characterStyleId !== null) {
      characterStyleIds.add(style.characterStyleId);
    }
  }
  for (const id of characterStyleIds) {
    const style = document.styles.character[id];
    if (style !== undefined && matches(style.fontFamily)) return true;
  }
  return false;
}

/** Every font asset declared by `document`, in declaration order, with its parsed face. */
export function embeddedFonts(
  document: Document,
  assets: Readonly<Record<string, Uint8Array>>,
): EmbeddedFont[] {
  const out: EmbeddedFont[] = [];
  for (const [assetId, entry] of Object.entries(document.assets)) {
    if (entry.mimeType !== "font/ttf" && entry.mimeType !== "font/otf") continue;
    const bytes = assets[assetId];
    let face: FontFaceRef | null = null;
    if (bytes !== undefined) {
      try {
        face = describeFontBinary(bytes);
      } catch {
        face = null;
      }
    }
    out.push({ assetId, filename: entry.filename, mimeType: entry.mimeType, face });
  }
  return out;
}

/** The font bytes the open document declares, keyed by asset id — what the registry needs. */
export function documentFontAssets(
  document: Document,
  assets: Readonly<Record<string, Uint8Array>>,
): EmbeddedFontAsset[] {
  const out: EmbeddedFontAsset[] = [];
  for (const [assetId, entry] of Object.entries(document.assets)) {
    if (entry.mimeType !== "font/ttf" && entry.mimeType !== "font/otf") continue;
    const bytes = assets[assetId];
    if (bytes === undefined) continue;
    out.push({ assetId, mimeType: entry.mimeType, data: bytes });
  }
  return out;
}

/**
 * The exporter's font loader: an embedded face is served from the document's own bytes, a bundled
 * face from the app's `/fonts` directory.
 *
 * `@opub/pdf` asks for bytes by the `file` name the layout result carries — the asset id for an
 * embedded face, `Inter-Regular.ttf` for a bundled one — so this is the one place that decides
 * which. Without it an export that used an imported font would fetch `/fonts/asset_ab12….ttf` and
 * fail, even though the canvas had painted it.
 */
export function createDocumentFontLoader(): FontBinaryLoader {
  const bundled = createFetchFontLoader(`${import.meta.env.BASE_URL}fonts`);
  return (file) => {
    const embedded = useAssetStore.getState().assets[file];
    if (embedded !== undefined) return embedded;
    return bundled(file);
  };
}
