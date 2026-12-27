/**
 * The file half of portable templates (issue #198, #463): an already-serialized
 * `.opub-template` goes wherever this build can put it, and a picked one comes back through the
 * same validation every import uses.
 *
 * In a browser that is `downloadBytes` / a hidden `<input type="file">`. Inside the desktop shell
 * it is the native dialog pair the bridge exposes — `saveTemplateAs` plus `writeDocument` for an
 * export, `openTemplate` for an import — so the user picks a real path instead of the Downloads
 * folder. This module only decides *where* the bytes land, exactly like `export/download.ts` does
 * for PDFs and images (`saveImage` / `saveZip`): the bytes still come from `portableTemplates.ts`,
 * and validation still happens in `importTemplateFile`. Routing a save never means exporting twice.
 *
 * Both new bridge methods are optional, so a shell that predates them is not broken: it keeps the
 * browser download and the file input, and nothing here requires the commands to exist. Nothing in
 * this module measures text or touches the document — a template transfer reads and writes files.
 */
import { type OpubErrorSummary, describeOpubError } from "../io/errors.js";
import { downloadBytes } from "../io/files.js";
import { desktopBridge, fileNameFromPath, type OpubDesktopBridge } from "../io/desktop.js";
import { showToast } from "../state/toastStore.js";
import { getCustomTemplateStore, type CustomTemplateRecord } from "./customTemplates.js";
import { exportTemplateFile, importTemplateFile, type TemplateFile } from "./portableTemplates.js";

/**
 * What a template save did. `cancelled` means the user closed the native dialog: nothing was
 * written, and the caller must not report the file as saved.
 */
export type TemplateSaveOutcome = "saved" | "cancelled";

/** The name the file was offered under, and what became of it. */
export interface TemplateSaveResult {
  readonly fileName: string;
  readonly outcome: TemplateSaveOutcome;
}

/**
 * What an import attempt produced. A cancel is an answer, not an error: `cancelled` is true, there
 * is no record, and the caller must leave its list exactly as it is. `error` carries the dialog
 * copy for a refused file, so the picker never has to know why a container was rejected.
 */
export interface TemplateImportResult {
  readonly cancelled: boolean;
  readonly record?: CustomTemplateRecord;
  readonly error?: OpubErrorSummary;
}

/** A bridge that definitely has the portable-template save dialog. */
type DesktopTemplateSaveBridge = OpubDesktopBridge & {
  saveTemplateAs: (suggestedName?: string) => Promise<string | null>;
};

/** A bridge that definitely has the portable-template open dialog. */
type DesktopTemplateOpenBridge = OpubDesktopBridge & {
  openTemplate: () => Promise<{
    path: string;
    bytes: Uint8Array | ArrayBuffer | number[];
  } | null>;
};

/**
 * The save half of the bridge, or `null` outside the shell / on a shell that predates #463.
 * `desktopBridge()` deliberately does not require `saveTemplateAs`, so the presence check lives
 * here and callers branch once.
 */
export function templateSaveBridge(): DesktopTemplateSaveBridge | null {
  const bridge = desktopBridge();
  if (bridge === null || typeof bridge.saveTemplateAs !== "function") return null;
  return bridge as DesktopTemplateSaveBridge;
}

/** The open half of the bridge, or `null` for the browser's `<input type="file">` path. */
export function templateOpenBridge(): DesktopTemplateOpenBridge | null {
  const bridge = desktopBridge();
  if (bridge === null || typeof bridge.openTemplate !== "function") return null;
  return bridge as DesktopTemplateOpenBridge;
}

/**
 * `writeDocument` takes bytes, but the shell may hand them back as a `Uint8Array`, the raw
 * `ArrayBuffer` Tauri delivers, or a plain number array. Normalizing here keeps `importTemplateFile`
 * with the one shape it accepts — and a `Uint8Array` passes through untouched, so its `byteOffset`
 * is never silently dropped.
 */
export function templateBytesToUint8Array(bytes: Uint8Array | ArrayBuffer | number[]): Uint8Array {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return Uint8Array.from(bytes);
}

/**
 * Exports one saved template wherever this build can put it (#463).
 *
 * On desktop this is the native Save dialog (`pick_template_save_path`) pre-filled with the file
 * name `templateFileName` derived, followed by `writeDocument`; a cancelled dialog resolves
 * `"cancelled"` with nothing written and no success toast. Every other build — a plain browser, a
 * preview that merely loaded `bridge.js`, or a shell too old to have the command — keeps the
 * `<a download>` path the Playwright lane exercises.
 *
 * The confirmation toast is posted here rather than by the picker because the outcome is decided
 * here: a cancel must leave the screen untouched, and one caller is the only way to guarantee that.
 */
export async function saveTemplateFile(record: CustomTemplateRecord): Promise<TemplateSaveResult> {
  const file = exportTemplateFile(record);
  const bridge = templateSaveBridge();
  const outcome =
    bridge === null
      ? saveTemplateToBrowser(file)
      : await saveTemplateWithBridge(bridge, file.bytes, file.fileName);
  if (outcome === "saved") showToast(`Exported ${file.fileName}`, "success");
  return { fileName: file.fileName, outcome };
}

/** The `<a download>` half of {@link saveTemplateFile}; a browser without one is an error. */
function saveTemplateToBrowser(file: TemplateFile): TemplateSaveOutcome {
  if (!downloadBytes(file.bytes, file.fileName)) {
    throw new Error("This browser cannot start a download.");
  }
  return "saved";
}

/**
 * The native half of {@link saveTemplateFile}, exported so success, cancel and write-error are
 * unit-tested with a fake bridge. A cancelled dialog is not an error: it resolves `"cancelled"`
 * with nothing written, and a write failure rejects so the picker can surface the shell's message.
 */
export async function saveTemplateWithBridge(
  bridge: DesktopTemplateSaveBridge,
  bytes: Uint8Array,
  fileName: string,
): Promise<TemplateSaveOutcome> {
  const path = await bridge.saveTemplateAs(fileName);
  if (path === null) return "cancelled";
  await bridge.writeDocument(path, bytes);
  return "saved";
}

/**
 * The one import path both entry points use: `importTemplateFile` validates the container (format,
 * manifest, payload, document invariants, every asset's sha256 and its SVG safety), the record is
 * stored under a fresh id, and the success toast is posted. A refusal becomes dialog copy and
 * stores nothing — the caller's list keeps whatever it had.
 */
export async function importTemplateFromBytes(
  bytes: Uint8Array,
  fileName: string,
): Promise<TemplateImportResult> {
  try {
    const record = importTemplateFile(bytes);
    await getCustomTemplateStore().save(record);
    showToast(`Imported “${record.name}”`, "success");
    return { cancelled: false, record };
  } catch (importError) {
    return {
      cancelled: false,
      error: describeOpubError(importError, { fileName, operation: "open" }),
    };
  }
}

/**
 * Imports bytes that still have to be read, which is what the hidden `<input type="file">` hands
 * back. Reading can fail on its own — the handle went away between the picker and the read — and
 * that failure is a plain-language refusal like any other, not an unhandled rejection inside a
 * component: it becomes {@link TemplateImportResult.error} through the same `describeOpubError`
 * call the validation failure uses. `importTemplateFromBytes` stays the one place bytes are
 * validated, so the read cannot become a second import path.
 */
export async function importTemplateFromPicker(
  read: () => Promise<Uint8Array>,
  fileName: string,
): Promise<TemplateImportResult> {
  let bytes: Uint8Array;
  try {
    bytes = await read();
  } catch (readError) {
    return {
      cancelled: false,
      error: describeOpubError(readError, { fileName, operation: "open" }),
    };
  }
  return importTemplateFromBytes(bytes, fileName);
}

/**
 * Imports a template through the shell's native open dialog (`pick_template_open` + `read_template`).
 *
 * A cancelled dialog resolves `{ cancelled: true }` with no bytes read and nothing stored, so the
 * picker's Custom list is untouched. A picked file goes through {@link importTemplateFromBytes}, which
 * is the same validation the hidden `<input type="file">` uses — the dialog only changes how the
 * bytes arrive, never what is accepted.
 */
export async function importTemplateFromDesktop(
  bridge: DesktopTemplateOpenBridge,
): Promise<TemplateImportResult> {
  const picked = await bridge.openTemplate();
  if (picked === null) return { cancelled: true };
  return importTemplateFromBytes(
    templateBytesToUint8Array(picked.bytes),
    fileNameFromPath(picked.path),
  );
}
