/**
 * The save half of the export: an already-validated byte array becomes a file.
 *
 * In a browser that is a download (`saveBlob`); in the desktop app a PDF goes through the native
 * Save PDF dialog instead (#183). The bytes are produced by `@opub/pdf` in both cases — this module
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
export function saveZip(bytes: Uint8Array, fileName: string): void {
  saveBlob(zipBlob(bytes), fileName);
}

/** Saves raster bytes (PNG or JPEG) as `mimeType`, under `fileName`. */
export function saveImage(bytes: Uint8Array, mimeType: string, fileName: string): void {
  saveBlob(imageBlob(bytes, mimeType), fileName);
}
