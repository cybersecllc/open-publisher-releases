/**
 * Print-shop package — "Collect for Output" / Pack and Go (#495).
 *
 * A print shop receives one `.zip` that holds everything needed to place the job, instead of a
 * document plus a side-channel folder of fonts and images:
 *
 * ```text
 * newsletter-print.zip
 * ├── manifest.json      # every other entry: path, kind, mime type, byte size, sha256
 * ├── document.json      # the canonical Document JSON (validated by parseDocument)
 * ├── README.txt         # plain-English note telling the shop what the folder holds
 * └── assets/
 *     └── <assetId>.<ext>  # every asset the document declares, under its container name
 * ```
 *
 * Why this is not `serializeOpub`: an `.opub` is the editable container, and its `manifest.json`
 * carries no per-entry digests (they live in `document.json`). A print package is an output bundle
 * for a third party, so its own manifest is the point: it lists each file with the sha256, byte
 * size and mime type a prepress operator can check without opening the document. The archive is
 * still written by `packContainer` — the same fflate store writer, the same fixed local-midnight
 * 1980-01-01 mtime and the same `level: 0` — so it is byte-deterministic for a fixed clock.
 *
 * `manifest.json` cannot list its own digest: the hash would have to contain the hash. Every other
 * entry is listed, and the manifest is the only one omitted; the README says so in plain English.
 *
 * Asset policy: the caller passes a byte map keyed by asset id. Every asset declared in
 * `document.assets` must have bytes (`missing-asset-bytes`), every byte in the map must belong to a
 * declared asset (`undeclared-asset-bytes`), and the declared `sha256` must match the bytes handed
 * in (`asset-sha256-mismatch`) — a package is refused rather than written with an asset whose digest
 * the manifest would then misreport. Digests are **checked**, not recomputed: recomputing would
 * silently bless stale or wrong bytes, which is exactly what a print package must not do.
 *
 * Every declared asset is stored under `assets/<assetId>.<ext>`, including a `role: "preview"`
 * thumbnail. The `.opub` container puts that one at the root `preview.png`; a print package has no
 * such single-purpose layout, and a uniform `assets/` tree is what the manifest can describe without
 * an exception. The path is derived from the mime type by `assetPath`, never from the user-visible
 * `filename`.
 *
 * Points are canonical and nothing here converts them; the README prints the page size in both
 * inches and points exactly as `pageSetup` states it.
 */
import type { Zippable } from "fflate";

import { OpubError, assetPath, packContainer, sha256Hex } from "./opub.js";
import { parseDocument, type AssetEntry, type Document } from "./schema.js";

/** Manifest discriminant, so a print package is never mistaken for an `.opub` or a template. */
export const PRINT_PACKAGE_KIND = "opub-print-package" as const;

/** Version of the package layout (not of the document schema, which travels inside it). */
export const PRINT_PACKAGE_FORMAT_VERSION = 1 as const;

/** Entry names the package fixes. They are the same names `docs` uses for `.opub` where shared. */
export const PRINT_PACKAGE_MANIFEST_ENTRY = "manifest.json" as const;
export const PRINT_PACKAGE_DOCUMENT_ENTRY = "document.json" as const;
export const PRINT_PACKAGE_README_ENTRY = "README.txt" as const;

/** Prefix every asset byte is stored under. */
export const PRINT_PACKAGE_ASSET_PREFIX = "assets/" as const;

/** What an entry is, so the shop can tell the document from a font without opening it. */
export type PrintPackageEntryKind =
  "document" | "asset" | "readme" | "pdf" | "source" | "font" | "licence" | "instructions";

/**
 * An entry the caller adds beside the document and its assets — the rendered print PDF, the
 * `.opub` source, a bundled font binary, its OFL notice, the shop instructions.
 *
 * The core package does not render or read these files: a browser action produces the bytes and
 * hands them over here, so there is still exactly one ZIP writer, one entry order and one manifest.
 */
export interface PrintPackageExtra {
  /** Archive path, POSIX, relative to the root: `spring-fair-print.pdf`, `fonts/Inter-Regular.ttf`. */
  readonly path: string;
  readonly kind: Exclude<PrintPackageEntryKind, "document" | "asset" | "readme">;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

/** One row of `manifest.json`. */
export interface PrintPackageEntry {
  /** Archive path, POSIX, relative to the archive root. */
  path: string;
  kind: PrintPackageEntryKind;
  mimeType: string;
  /** Uncompressed byte size of the stored entry. */
  bytes: number;
  /** Lowercase hex sha256 of exactly the stored bytes. */
  sha256: string;
  /** The asset id from `document.assets`; present on `kind: "asset"` rows only. */
  assetId?: string;
}

/** `manifest.json` of a print package. */
export interface PrintPackageManifest {
  kind: typeof PRINT_PACKAGE_KIND;
  formatVersion: typeof PRINT_PACKAGE_FORMAT_VERSION;
  appVersion: string;
  createdIso: string;
  document: {
    id: string;
    title: string;
    pageCount: number;
  };
  /** Every entry except `manifest.json` itself, in the archive's fixed order. */
  entries: PrintPackageEntry[];
}

export interface PackPrintPackageInput {
  /** The document to bundle. Re-parsed with `parseDocument`, so defaults are materialised. */
  document: Document;
  /** Raw bytes keyed by asset id — exactly the assets `document.assets` declares. */
  assets: Readonly<Record<string, Uint8Array>>;
  /** Recorded in `manifest.json`; defaults to `"0.0.0"`. */
  appVersion?: string;
  /** Injectable clock; defaults to the system time. Same input + same clock → same bytes. */
  now?: () => Date;
  /**
   * Files the caller bundles beside the document — rendered PDF, `.opub` source, bundled fonts and
   * their licences, shop instructions. Stored at the archive root under their own path (parents
   * implied), listed in the manifest after the assets, and sorted by path so the bytes stay
   * deterministic however the caller ordered them.
   */
  extras?: readonly PrintPackageExtra[];
}

const encoder = new TextEncoder();

/** Rounds a point value to at most three decimals and drops trailing zeros: `612`, `8.25`. */
function formatPt(value: number): string {
  return String(Number(value.toFixed(3)));
}

/** `8.5` for 612 pt, `0.125` for 9 pt — inches as a human writes them, at most three decimals. */
function formatInches(pt: number): string {
  return String(Number((pt / 72).toFixed(3)));
}

/** Reads a mime type as the three families a print shop cares about. */
function assetFamily(mimeType: AssetEntry["mimeType"]): "font" | "image" | "pdf" {
  if (mimeType === "font/ttf" || mimeType === "font/otf") return "font";
  if (mimeType === "application/pdf") return "pdf";
  return "image";
}

/** Plain-English summary of `assets/`, e.g. `4 files: 2 fonts, 1 image, 1 placed PDF`. */
function assetSummary(assets: readonly { entry: AssetEntry }[]): string {
  const counts = { font: 0, image: 0, pdf: 0 };
  for (const asset of assets) counts[assetFamily(asset.entry.mimeType)] += 1;
  const parts = [
    counts.font === 0 ? "" : `${counts.font} font${counts.font === 1 ? "" : "s"}`,
    counts.image === 0 ? "" : `${counts.image} image${counts.image === 1 ? "" : "s"}`,
    counts.pdf === 0 ? "" : `${counts.pdf} placed PDF${counts.pdf === 1 ? "" : "s"}`,
  ].filter((part) => part.length > 0);
  const total = assets.length;
  return `${total} file${total === 1 ? "" : "s"}${parts.length === 0 ? "" : `: ${parts.join(", ")}`}`;
}

/** Plain-English one-liner for an extra entry, keyed by what it is. */
const EXTRA_KIND_LABELS: Readonly<Record<PrintPackageExtra["kind"], string>> = {
  pdf: "print-ready PDF, bleed and crop marks already applied — place this file",
  source: "Open Publisher source archive — keep it for edits and re-exports",
  font: "bundled font binary used by the print PDF",
  licence: "SIL Open Font License notice — ship it with the font",
  instructions: "page size, bleed, page count, fonts and preflight status",
};

/**
 * The README a print shop opens first. Deliberately ASCII and line-oriented so it reads correctly
 * in Notepad, `less` and a mail preview alike, and carries no timestamp the manifest does not
 * already carry — it is a description of the folder, not a second provenance record.
 */
function readmeText(
  document: Document,
  assets: readonly { entry: AssetEntry }[],
  extras: readonly PrintPackageExtra[],
): string {
  const setup = document.pageSetup;
  const bleedLine =
    setup.bleedPt > 0
      ? `${formatInches(setup.bleedPt)} in (${formatPt(setup.bleedPt)} pt)`
      : "none (trim at the page edge)";
  const lines = [
    "Open Publisher print package",
    "============================",
    "",
    `Document:  ${document.title}`,
    `Pages:     ${document.pages.length}`,
    `Page size: ${formatInches(setup.widthPt)} x ${formatInches(setup.heightPt)} in ` +
      `(${formatPt(setup.widthPt)} x ${formatPt(setup.heightPt)} pt)`,
    `Bleed:     ${bleedLine}`,
    "",
    "What this folder holds",
    "----------------------",
    `manifest.json   sha256, byte size and MIME type of every other file in the package`,
    `document.json   the Open Publisher source document: layout, text and page setup`,
    `assets/         ${assetSummary(assets)} this document references`,
    `README.txt      this note`,
    ...(extras.length === 0
      ? []
      : [
          "",
          "Print and source files",
          "----------------------",
          ...extras.map((extra) => `${extra.path.padEnd(28)} ${EXTRA_KIND_LABELS[extra.kind]}`),
        ]),
    "",
    "The files under assets/ are the exact bytes document.json references, stored under",
    "the asset id the document uses. Keep the folder intact when copying it: the document",
    "links assets by id, and a renamed file will not resolve.",
    "",
    "Check any file against manifest.json before you place the job:",
    "  Linux/macOS:  sha256sum <path>",
    "  Windows:      Get-FileHash <path> -Algorithm SHA256",
    "",
    "manifest.json is the one entry it cannot list: a file's digest cannot contain",
    "the digest of the file that lists it.",
    "",
  ];
  return lines.join("\n");
}

function manifestEntry(
  path: string,
  kind: PrintPackageEntryKind,
  mimeType: string,
  bytes: Uint8Array,
): PrintPackageEntry {
  return { path, kind, mimeType, bytes: bytes.length, sha256: sha256Hex(bytes) };
}

/** Entry names an extra may not claim: the package's own three, and the asset tree. */
const RESERVED_EXTRA_PATHS: ReadonlySet<string> = new Set([
  PRINT_PACKAGE_MANIFEST_ENTRY,
  PRINT_PACKAGE_DOCUMENT_ENTRY,
  PRINT_PACKAGE_README_ENTRY,
]);

/** Refuses an extra whose path the archive cannot hold unambiguously. */
function assertExtraPath(path: string): void {
  const segments = path.split("/");
  const invalid =
    path.length === 0 ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.endsWith("/") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..") ||
    RESERVED_EXTRA_PATHS.has(path) ||
    path.startsWith(PRINT_PACKAGE_ASSET_PREFIX);
  if (!invalid) return;
  throw new OpubError(
    "invalid-extra-path",
    `packPrintPackage: extra entry path "${path}" is not a plain archive-relative name — reserved entries, the assets/ tree and traversing or absolute paths are the package's own.`,
  );
}

/**
 * Validates extras and returns them in archive order (path, code-unit sort).
 *
 * Sorting is what keeps the manifest and the stored entry order deterministic when a caller builds
 * its file list from a set or a directory walk; it also makes the duplicate check order-free.
 */
function sortExtras(extras: readonly PrintPackageExtra[]): readonly PrintPackageExtra[] {
  const seen = new Set<string>();
  for (const extra of extras) {
    assertExtraPath(extra.path);
    if (seen.has(extra.path)) {
      throw new OpubError(
        "invalid-extra-path",
        `packPrintPackage: extra entry path "${extra.path}" appears twice — the manifest could not say which of the two files it describes.`,
      );
    }
    seen.add(extra.path);
  }
  return [...extras].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Bundles `document` and its declared assets into a deterministic print-shop ZIP.
 *
 * Refusals (all `OpubError` with stable codes):
 *   - `missing-asset-bytes` — a declared asset has no bytes in the map;
 *   - `undeclared-asset-bytes` — the map carries an id `document.assets` does not declare, so the
 *     package could not say which mime type it is;
 *   - `asset-sha256-mismatch` — the bytes hash to something other than the declared `sha256`;
 *   - `invalid-extra-path` — an extra names a reserved entry, the `assets/` tree, an absolute or
 *     traversing path, or the same path twice (the manifest could not say which file it holds).
 *
 * Entry order is fixed — `manifest.json`, `document.json`, `README.txt`, then `assets/` sorted by
 * asset id, then extras sorted by path — and `packContainer` pins store compression plus a
 * local-midnight 1980-01-01 mtime, so the same input and clock produce byte-identical archives.
 */
export function packPrintPackage(input: PackPrintPackageInput): Uint8Array {
  const now = (input.now ?? (() => new Date()))();
  const createdIso = now.toISOString();

  // Re-parse: defaults are materialised (`bleedPt`, `displayUnit`, …) so the README and the
  // bundled document.json describe the same document, and a package never carries a document the
  // editor would refuse to open.
  const document = parseDocument(input.document);

  const collected: { entry: AssetEntry; path: string; bytes: Uint8Array; sha256: string }[] = [];
  for (const assetId of Object.keys(document.assets).sort()) {
    const entry = document.assets[assetId]!;
    const bytes = input.assets[assetId];
    if (bytes === undefined) {
      throw new OpubError(
        "missing-asset-bytes",
        `packPrintPackage: asset "${assetId}" is declared in document.assets but no bytes were provided for it.`,
      );
    }
    const digest = sha256Hex(bytes);
    if (digest !== entry.sha256) {
      throw new OpubError(
        "asset-sha256-mismatch",
        `packPrintPackage: asset "${assetId}" ("${entry.filename}") is declared with sha256 "${entry.sha256}" but the provided bytes hash to "${digest}" — a print package may only contain the bytes the document declares.`,
      );
    }
    collected.push({ entry, path: assetPath(assetId, entry.mimeType), bytes, sha256: digest });
  }
  for (const assetId of Object.keys(input.assets)) {
    if (!Object.hasOwn(document.assets, assetId)) {
      throw new OpubError(
        "undeclared-asset-bytes",
        `packPrintPackage: bytes were provided for asset "${assetId}", which document.assets does not declare — the package has no declared mime type to store it under.`,
      );
    }
  }

  const documentBytes = encoder.encode(JSON.stringify(document));
  const extras = sortExtras(input.extras ?? []);
  const readmeBytes = encoder.encode(readmeText(document, collected, extras));

  const entries: PrintPackageEntry[] = [
    manifestEntry(PRINT_PACKAGE_DOCUMENT_ENTRY, "document", "application/json", documentBytes),
    manifestEntry(PRINT_PACKAGE_README_ENTRY, "readme", "text/plain", readmeBytes),
    ...collected.map((asset) => ({
      ...manifestEntry(asset.path, "asset", asset.entry.mimeType, asset.bytes),
      assetId: asset.entry.id,
    })),
    ...extras.map((extra) => manifestEntry(extra.path, extra.kind, extra.mimeType, extra.bytes)),
  ];

  const manifest: PrintPackageManifest = {
    kind: PRINT_PACKAGE_KIND,
    formatVersion: PRINT_PACKAGE_FORMAT_VERSION,
    appVersion: input.appVersion ?? "0.0.0",
    createdIso,
    document: {
      id: document.id,
      title: document.title,
      pageCount: document.pages.length,
    },
    entries,
  };

  const files: Zippable = {};
  files[PRINT_PACKAGE_MANIFEST_ENTRY] = encoder.encode(JSON.stringify(manifest));
  files[PRINT_PACKAGE_DOCUMENT_ENTRY] = documentBytes;
  files[PRINT_PACKAGE_README_ENTRY] = readmeBytes;
  for (const asset of collected) files[asset.path] = asset.bytes;
  for (const extra of extras) files[extra.path] = extra.bytes;

  return packContainer(files);
}
