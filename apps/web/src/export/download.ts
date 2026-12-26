/**
 * The save half of the export: an already-validated byte array becomes a file.
 *
 * In a browser that is a download (`saveBlob`); in the desktop app a PDF goes through the native
 * Save PDF dialog instead (#183), and a raster image or a ZIP bundle through its own native Save
 * dialog (#463). The bytes are produced by `@opub/pdf` in both cases — this module
 * only decides *where* they land, so "route the save" never means "export twice".
 *
 * Kept apart from `runExport` so the renderer stays testable in Node. The bridge is resolved
 * through `../io/desktop.js`, which reads the injected `window.opubDesktop` global and never
 * imports Tauri: a browser bundle contains no native entry point, only this indirection.
 */
import { desktopBridge, type OpubDesktopBridge } from "../io/desktop.js";

/** Copies bytes into a fresh Blob, so the download never aliases a shared buffer. */
export function bytesBlob(bytes: Uint8Array, type: string): Blob {
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  return new Blob([buffer], { type });
}

/** Wraps the bytes as an `application/pdf` Blob. */
export function pdfBlob(bytes: Uint8Array): Blob {
  return bytesBlob(bytes, "application/pdf");
}

/** Wraps the bytes as an `application/zip` Blob (the per-record bundle). */
export function zipBlob(bytes: Uint8Array): Blob {
  return bytesBlob(bytes, "application/zip");
}

/** Wraps the bytes as an image Blob of the given type (`image/png`, `image/jpeg`). */
export function imageBlob(bytes: Uint8Array, mimeType: string): Blob {
  return bytesBlob(bytes, mimeType);
}

/**
 * Points the browser at a temporary object URL and clicks a hidden link, then releases the URL.
 *
 * The revoke is deferred to the next task: revoking synchronously after `click()` races the
 * download in some browsers (notably Firefox), which then saves an empty file.
 */
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Saves PDF bytes. */
export function savePdf(bytes: Uint8Array, fileName: string): void {
  saveBlob(pdfBlob(bytes), fileName);
}

/**
 * What a PDF save did. `cancelled` means the user closed the native dialog: nothing was written, and
 * the caller must not report the file as saved (#183).
 */
export type PdfSaveOutcome = "saved" | "cancelled";

/** A bridge that definitely has the PDF dialog — `desktopBridge()` does not require it. */
type DesktopPdfBridge = OpubDesktopBridge & {
  savePdfAs: (suggestedName?: string) => Promise<string | null>;
};

/**
 * Saves PDF bytes wherever this build can put them.
 *
 * On desktop (`isDesktop === true` with the byte commands present) this is the native Save PDF
 * dialog followed by `writeDocument` — the same bytes `@opub/pdf` produced, written to the path
 * the user chose. A cancelled dialog resolves to `"cancelled"` without touching the disk. Every
 * other build keeps the `<a download>` path.
 *
 * A desktop bridge that somehow lacks `savePdfAs` (an older shell) falls back to the browser
 * download rather than dropping the user's export.
 */
export async function savePdfForExport(
  bytes: Uint8Array,
  fileName: string,
): Promise<PdfSaveOutcome> {
  const bridge = desktopBridge();
  if (bridge === null || typeof bridge.savePdfAs !== "function") {
    savePdf(bytes, fileName);
    return "saved";
  }
  return savePdfWithBridge(bridge as DesktopPdfBridge, bytes, fileName);
}

/**
 * The native half, exported so success, cancel and write-error are unit-tested with a fake bridge.
 *
 * A cancelled dialog is not an error: it returns `"cancelled"` with nothing written. A write
 * failure rejects, so the dialog can surface the shell's message exactly as it does for any other
 * failed path.
 */
export async function savePdfWithBridge(
  bridge: DesktopPdfBridge,
  bytes: Uint8Array,
  fileName: string,
): Promise<PdfSaveOutcome> {
  const path = await bridge.savePdfAs(fileName);
  if (path === null) return "cancelled";
  await bridge.writeDocument(path, bytes);
  return "saved";
}

/** Saves ZIP bytes. */
export function saveZipBlob(bytes: Uint8Array, fileName: string): void {
  saveBlob(zipBlob(bytes), fileName);
}

/** Saves raster bytes (PNG or JPEG) as `mimeType`, under `fileName`, with the browser download. */
export function saveImageBlob(bytes: Uint8Array, mimeType: string, fileName: string): void {
  saveBlob(imageBlob(bytes, mimeType), fileName);
}

/**
 * What an image or archive save did. `cancelled` means the user closed the native dialog: nothing
 * was written, and the caller must not report the file as saved (#463).
 */
export type FileSaveOutcome = PdfSaveOutcome;

/** A bridge that definitely has the image dialog — `desktopBridge()` does not require it. */
type DesktopImageBridge = OpubDesktopBridge & {
  saveImageAs: (suggestedName?: string, format?: string) => Promise<string | null>;
};

/** A bridge that definitely has the ZIP dialog. */
type DesktopZipBridge = OpubDesktopBridge & {
  saveZipAs: (suggestedName?: string) => Promise<string | null>;
};

/**
 * The `format` `pick_image_save_path` expects for a raster MIME type: `png` or `jpg`.
 *
 * The bridge refuses a format it cannot filter for, so anything that is not a PNG becomes the
 * JPEG spelling the command accepts; an image export only ever produces one of those two.
 */
export function imageFormatForMimeType(mimeType: string): "png" | "jpg" {
  return mimeType.trim().toLowerCase() === "image/png" ? "png" : "jpg";
}

/**
 * Saves raster bytes (PNG or JPEG) wherever this build can put them (#463).
 *
 * On desktop this is the native Save image dialog filtered to the format being written, followed
 * by `writeDocument`; a cancelled dialog resolves to `"cancelled"` without touching the disk.
 * Every other build keeps the `<a download>` path. A bridge that predates #463 (no `saveImageAs`)
 * falls back to the download rather than dropping the user's image.
 *
 * One call saves one file, so a multi-page export calls this once per page and the user gets one
 * quiet prompt per image — each pre-filled with that page's own numbered name
 * (`flyer-p2-150dpi.png`, from `buildRasterRequest`), never a batch of identical names.
 */
export async function saveImage(
  bytes: Uint8Array,
  mimeType: string,
  fileName: string,
): Promise<FileSaveOutcome> {
  const bridge = desktopBridge();
  if (bridge === null || typeof bridge.saveImageAs !== "function") {
    saveImageBlob(bytes, mimeType, fileName);
    return "saved";
  }
  return saveImageWithBridge(bridge as DesktopImageBridge, bytes, mimeType, fileName);
}

/**
 * The native half of {@link saveImage}, exported so success, cancel and write-error are
 * unit-tested with a fake bridge. A cancelled dialog is not an error: it resolves `"cancelled"`
 * with nothing written, and a write failure rejects so the dialog can surface the shell's message.
 */
export async function saveImageWithBridge(
  bridge: DesktopImageBridge,
  bytes: Uint8Array,
  mimeType: string,
  fileName: string,
): Promise<FileSaveOutcome> {
  const path = await bridge.saveImageAs(fileName, imageFormatForMimeType(mimeType));
  if (path === null) return "cancelled";
  await bridge.writeDocument(path, bytes);
  return "saved";
}

/**
 * Saves ZIP bytes wherever this build can put them (#463).
 *
 * The mail-merge and print-package bundles are serialized in the web layer either way; only the
 * destination differs. On desktop that is the native Save archive dialog (`pick_zip_save_path`)
 * plus `writeDocument`; a cancelled dialog resolves `"cancelled"` and writes nothing. The web
 * build, and a shell too old to have the command, keep the browser download.
 */
export async function saveZip(bytes: Uint8Array, fileName: string): Promise<FileSaveOutcome> {
  const bridge = desktopBridge();
  if (bridge === null || typeof bridge.saveZipAs !== "function") {
    saveZipBlob(bytes, fileName);
    return "saved";
  }
  return saveZipWithBridge(bridge as DesktopZipBridge, bytes, fileName);
}

/** The native half of {@link saveZip}, exported for the same reason as `saveImageWithBridge`. */
export async function saveZipWithBridge(
  bridge: DesktopZipBridge,
  bytes: Uint8Array,
  fileName: string,
): Promise<FileSaveOutcome> {
  const path = await bridge.saveZipAs(fileName);
  if (path === null) return "cancelled";
  await bridge.writeDocument(path, bytes);
  return "saved";
}
