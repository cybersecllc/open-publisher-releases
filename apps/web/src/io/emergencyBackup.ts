import { serializeOpub } from "@opub/core";

import { createBlankDocument } from "../state/newDocument.js";
import { useDocumentStore } from "../state/documentStore.js";
import { useAssetStore } from "./assetStore.js";
import { downloadBytes, opubFileName, type DownloadOptions } from "./files.js";
import { saveInputWithPreview } from "./preview.js";
import { cancelPendingAutosave, flushAutosaveNow, OPUB_APP_VERSION } from "./session.js";

/**
 * Last-resort rescue for a crashed render (issue #236).
 *
 * When the React tree throws, the editor can no longer paint, but the zustand stores still hold the
 * document and its asset bytes. This module turns that live state into a normal `.opub` without
 * touching the canvas — the exact same `serializeOpub` + `assetsForDocument` path a regular save
 * uses, so a rescued archive opens like any other. It is deliberately separate from `session.ts`:
 * the boundary needs serialization, not dialogs or file pickers.
 *
 * `recoverFromCrash` is the state half: reset to a blank document and keep the pre-crash autosave
 * snapshot on disk, so the unsaved work is still offered on the next launch.
 */

/** Appended before the extension so a rescue never overwrites the file the user last saved. */
export const EMERGENCY_BACKUP_SUFFIX = "-recovered.opub";

/** `<title>-recovered.opub`, with the title run through the same sanitiser as a normal save. */
export function emergencyBackupFileName(title: string): string {
  return opubFileName(title, EMERGENCY_BACKUP_SUFFIX);
}

export interface EmergencyBackup {
  bytes: Uint8Array;
  fileName: string;
}

/**
 * Serialises the current store state. Throws when the document cannot be written (a declared asset
 * whose bytes are missing, an invalid document) — the caller shows the failure instead of handing
 * the user a corrupt download.
 *
 * The thumbnail takes the same route as a normal save ({@link saveInputWithPreview}): the cached
 * page-1 render is declared with its digest and carried in the bytes map, or the declaration is
 * stripped when nothing is cached. A rescue never depends on a render having finished.
 */
export function buildEmergencyBackup(): EmergencyBackup {
  const document = useDocumentStore.getState().document;
  const fileName = emergencyBackupFileName(document.title);
  const bytes = serializeOpub({
    // Same filter as a save: undeclared asset bytes would make the archive unusable.
    ...saveInputWithPreview(document),
    appVersion: OPUB_APP_VERSION,
    now: () => new Date(),
  });
  return { bytes, fileName };
}

/**
 * Builds and offers the backup as a download. Returns `false` when no browser download is possible
 * (SSR, a test) — and lets a serialization failure throw so the recovery screen can say so.
 */
export function downloadEmergencyBackup(options: DownloadOptions = {}): boolean {
  const backup = buildEmergencyBackup();
  return downloadBytes(backup.bytes, backup.fileName, options);
}

/**
 * Puts the editor back into a working, blank state after a crash.
 *
 * Order matters. The pending autosave snapshot (the edits from just before the crash) is flushed
 * first; only then is the document replaced. Replacing it makes the autosave subscriber schedule a
 * snapshot of the *blank* document, which would otherwise overwrite the real unsaved work within one
 * quiet period — so that fresh schedule is cancelled, leaving the crash snapshot on disk for the
 * next launch's restore prompt.
 */
export function recoverFromCrash(): void {
  void flushAutosaveNow();
  useDocumentStore.getState().setDocument(createBlankDocument({ title: "Untitled" }));
  useAssetStore.getState().clear();
  cancelPendingAutosave();
}
