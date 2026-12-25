import type { Document } from "@opub/core";
import { deserializeOpub, serializeOpub } from "@opub/core";
import { create } from "zustand";
import { useDocumentStore, type DocumentStore } from "../state/documentStore.js";
import { showToast } from "../state/toastStore.js";
import { OPUB_APP_VERSION } from "../version.js";
import { assetsForDocument, currentAssets, useAssetStore } from "./assetStore.js";
import {
  createDefaultAutosaveStore,
  createDebouncedAutosave,
  isRecoverableAutosave,
  reviveAutosave,
  type AutosaveRecord,
  type AutosaveStore,
  type DebouncedAutosave,
} from "./autosave.js";
import { describeOpubError, type OpubErrorSummary } from "./errors.js";
import { cachedPreviewPng } from "./preview.js";
import {
  desktopBridge,
  fileNameFromPath,
  watchDesktopOpenRequests,
  type OpubDesktopBridge,
} from "./desktop.js";
import { downloadBytes, opubFileName, readFileBytes } from "./files.js";

/**
 * Editor-facing `.opub` session: open, save, and the autosave/crash-recovery lifecycle.
 *
 * The rules this module enforces (see issue #31):
 *   - **A failed open never touches the working document.** `deserializeOpub` runs to completion
 *     before any store is written, so a rejected archive cannot leave a half-applied state; the
 *     error is turned into plain-language dialog copy (`errors.ts`).
 *   - **Save is a pure serialization + download.** The download name comes from the document title,
 *     never from a path, so nothing the user typed can escape the Downloads folder.
 *   - **In the desktop shell the same rules hold over native dialogs.** When `window.opubDesktop`
 *     is present *and* reports `isDesktop`, open/save go through the OS dialog
 *     (`pick_document` → `read_document`, `pick_save_path` → `write_document`) and the bytes take
 *     the identical parse/serialize path; a browser, or the bridge loaded in a browser preview,
 *     keeps the `<input type="file">` + download behaviour above.
 *   - **Autosave is best-effort.** Storage failures are logged, never surfaced as dialogs — losing
 *     the autosave is not a reason to interrupt editing.
 *   - **Crash recovery is opt-in**: a stored snapshot produces a restore prompt with an explicit
 *     Restore / Discard choice; Discard clears the slot.
 *   - **Save in place, not Save As, once a path is known** (issue #214, `docs/SPEC.md` §3.7). A
 *     document opened from the desktop shell, or written once through the native dialog, records
 *     its absolute path; `Ctrl/Cmd+S` then writes straight back to it and only a blank session
 *     falls back to the dialog. The record is bound to the document id it was made for, so a New /
 *     template load (a different document) drops the path instead of overwriting the old file.
 */

/**
 * Recorded in `manifest.json` (#185). Derived from the repository `package.json` in `version.ts`, so
 * a release bump is one edit and saved documents carry the version they were built from.
 */
export { OPUB_APP_VERSION };

export interface ErrorDialogState extends OpubErrorSummary {
  kind: "error";
}

export interface RestoreDialogState {
  kind: "restore";
  savedAtIso: string;
  documentTitle: string;
  pageCount: number;
}

/**
 * The unsaved-changes guard (issue #203, `docs/SPEC.md` §3.7): the user asked for something that
 * replaces the document while it still holds edits nothing on disk has. `target` names what they
 * asked for, so the prompt reads as a sentence about the action rather than a generic warning.
 */
export interface UnsavedChangesDialogState {
  kind: "unsaved";
  /** "another .opub file", "the “Q3 newsletter” template", … */
  target: string;
}

export type IoDialog = ErrorDialogState | RestoreDialogState | UnsavedChangesDialogState | null;

/** What the user can answer an unsaved-changes prompt with. */
export type UnsavedChoice = "save" | "discard" | "cancel";

export interface IoStore {
  dialog: IoDialog;
  /** True while an open/save is in flight; the File menu disables its items. */
  busy: boolean;
  /** When the document was last written to an `.opub` file (open or save). */
  lastSavedAtIso: string | null;
  /** When the autosave snapshot was last written, shown as a quiet reassurance. */
  autosavedAtIso: string | null;
  /**
   * Last autosave write failure, shown in the status bar (issue #151). Autosave is best-effort and
   * never raises a dialog, but a persistent failure (quota, private mode) must not be silent.
   */
  autosaveError: string | null;
  /**
   * Absolute path of the `.opub` this document lives in, when the desktop shell told us one
   * (issue #214). `null` means "never saved here": the next save has to ask for a path.
   */
  currentFilePath: string | null;

  showError: (error: OpubErrorSummary) => void;
  showRestore: (restore: Omit<RestoreDialogState, "kind">) => void;
  /** Raises the Save / Discard / Cancel prompt for a replacement of a dirty document. */
  showUnsavedChanges: (target: string) => void;
  dismissDialog: () => void;
  setBusy: (busy: boolean) => void;
  markSaved: (iso: string) => void;
  markAutosaved: (iso: string) => void;
  setAutosaveError: (message: string | null) => void;
}

export const useIoStore = create<IoStore>()((set) => ({
  dialog: null,
  busy: false,
  lastSavedAtIso: null,
  autosavedAtIso: null,
  autosaveError: null,
  currentFilePath: null,

  showError: (error) => set({ dialog: { kind: "error", ...error } }),
  showRestore: (restore) => set({ dialog: { kind: "restore", ...restore } }),
  showUnsavedChanges: (target) => set({ dialog: { kind: "unsaved", target } }),
  dismissDialog: () => set({ dialog: null }),
  setBusy: (busy) => set({ busy }),
  markSaved: (iso) => set({ lastSavedAtIso: iso }),
  markAutosaved: (iso) => set({ autosavedAtIso: iso, autosaveError: null }),
  setAutosaveError: (message) => set({ autosaveError: message }),
}));

// ---------------------------------------------------------------------------------------------
// Unsaved-changes guard (issue #203)
// ---------------------------------------------------------------------------------------------

/**
 * The replacement the user asked for before the prompt went up. It runs only on Discard (or after
 * a Save that completed here), so Cancel is a genuine no-op rather than a lost command: nothing
 * about the working document, its selection or its undo history is touched while the prompt is open.
 */
let pendingReplacement: (() => void) | null = null;

/**
 * Runs `proceed` now when the document is clean, and otherwise raises the prompt and arms `proceed`
 * for Discard. Returns `true` when it proceeded synchronously.
 *
 * Every destructive path (File → Open, New from a template) goes through this instead of asking
 * `dirty` itself, so the three answers have exactly one implementation.
 */
export function replaceDocumentWhenClean(target: string, proceed: () => void): boolean {
  if (!useDocumentStore.getState().dirty) {
    proceed();
    return true;
  }
  pendingReplacement = proceed;
  useIoStore.getState().showUnsavedChanges(target);
  return false;
}

/** Whether an unsaved-changes prompt is waiting for an answer. */
export function hasPendingReplacement(): boolean {
  return pendingReplacement !== null;
}

/**
 * Answers the unsaved-changes prompt.
 *
 * - `cancel` drops the armed replacement; the document, its edits and its history stay as they were.
 * - `discard` runs it, accepting that the edits are gone.
 * - `save` writes the `.opub` first. A browser save is synchronous — the bytes are handed to the
 *   download and the dirty flag is clear — so the replacement then runs. A desktop save can still
 *   be cancelled inside the native dialog, so it is left to run on its own and the user re-triggers
 *   the open/template afterwards; racing a write that may never happen would lose the edits.
 */
export function resolveUnsavedChanges(choice: UnsavedChoice): void {
  const proceed = pendingReplacement;
  pendingReplacement = null;
  useIoStore.setState({ dialog: null });

  if (choice === "cancel") return;
  if (choice === "discard") {
    proceed?.();
    return;
  }
  const started = saveDocument();
  if (started && desktopBridge() === null) proceed?.();
}

/**
 * Keeps the browser's own "leave site?" prompt armed while the document is dirty (issue #203).
 *
 * `beforeunload` cannot ask a question by itself, so the listener stands down when nothing is
 * unsaved: a clean document closes without a dialog, and the check reads the live store rather than
 * a captured boolean so a save followed by a close cannot leave a stale guard behind. Returns the
 * cleanup, so `OpubIo` owns the effect like every other I/O side effect.
 */
export function installUnsavedChangesCloseGuard(): () => void {
  if (typeof window === "undefined") return () => {};
  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (!useDocumentStore.getState().dirty) return;
    // Both are needed: Firefox honours `preventDefault`, Chromium only the string `returnValue`.
    event.preventDefault();
    event.returnValue = "";
  };
  window.addEventListener("beforeunload", onBeforeUnload);
  return () => window.removeEventListener("beforeunload", onBeforeUnload);
}

// ---------------------------------------------------------------------------------------------
// Current file path (issue #214)
// ---------------------------------------------------------------------------------------------

/**
 * The document id the tracked path belongs to. A `.opub` path is only meaningful for the document
 * that was read from (or written to) it: a New / template load replaces the document with a fresh
 * id and must not leave `Ctrl/Cmd+S` pointing at the previous file.
 */
let trackedDocumentId: string | null = null;

/**
 * Watches the document store for a replacement (template, New, autosave restore) and drops the
 * tracked path. Installed lazily on the first path record so a browser-only session, which never
 * has a path to lose, pays nothing.
 */
let documentReplacementWatcher: (() => void) | null = null;

function watchDocumentReplacement(): void {
  if (documentReplacementWatcher !== null) return;
  documentReplacementWatcher = useDocumentStore.subscribe((state: DocumentStore) => {
    if (trackedDocumentId === null) return;
    if (state.document.id === trackedDocumentId) return;
    clearCurrentFilePath();
  });
}

/** The tracked path, or `null` when this document has never been written to disk. */
export function getCurrentFilePath(): string | null {
  return useIoStore.getState().currentFilePath;
}

/**
 * Records where the current document lives. `null` (or no call, on a browser) leaves Save As as
 * the only option. The document id is captured here so the watcher above can tell an edit of this
 * document (same id, new Immer patch) from a replacement (different id).
 */
export function setCurrentFilePath(path: string | null): void {
  trackedDocumentId = path === null ? null : useDocumentStore.getState().document.id;
  useIoStore.setState({ currentFilePath: path });
  if (path !== null) watchDocumentReplacement();
}

/** Forgets the tracked path: New / template load, or a deliberate reset in tests. */
export function clearCurrentFilePath(): void {
  trackedDocumentId = null;
  useIoStore.setState({ currentFilePath: null });
}

// ---------------------------------------------------------------------------------------------
// File picker registry
// ---------------------------------------------------------------------------------------------

type Picker = () => void;
let registeredPicker: Picker | null = null;

/**
 * Lets the `OpubIo` component own the real `<input type="file">` (React-controlled, in the DOM for
 * Playwright) while the toolbar triggers it through this registry — no global DOM lookups and no
 * duplicate input element.
 */
export function registerFilePicker(picker: Picker): () => void {
  registeredPicker = picker;
  return () => {
    if (registeredPicker === picker) registeredPicker = null;
  };
}

/**
 * Asks for a document. In the desktop app this is the native dialog plus the shell's byte read;
 * everywhere else (and before `OpubIo` mounts) it clicks the hidden `<input type="file">`.
 *
 * A dirty document is guarded first (issue #203): the prompt goes up *before* any dialog opens, so
 * Discard is what actually starts the open and Cancel leaves the user exactly where they were.
 *
 * The desktop call is async and the toolbar expects a synchronous trigger, so the promise is
 * detached on purpose: every failure inside `openOpubFromDesktop` already lands in the IO store's
 * error dialog, and a second Open while one is in flight is dropped on the `busy` flag.
 */
export function requestOpenFilePicker(): void {
  if (useIoStore.getState().busy) return;
  replaceDocumentWhenClean("another .opub file", startOpenFilePicker);
}

/** The unguarded half: what Open does once the unsaved-changes prompt has been answered. */
function startOpenFilePicker(): void {
  if (useIoStore.getState().busy) return;
  const bridge = desktopBridge();
  if (bridge !== null) {
    void openOpubFromDesktop(bridge);
    return;
  }
  registeredPicker?.();
}

// ---------------------------------------------------------------------------------------------
// Open
// ---------------------------------------------------------------------------------------------

/**
 * Opens serialized `.opub` bytes. Resolves `true` when the document was replaced, `false` when the
 * archive was rejected — in which case the current document, its assets and the selection are
 * exactly as they were, and an error dialog describes the problem.
 */
export async function openOpubBytes(bytes: Uint8Array, fileName: string): Promise<boolean> {
  useIoStore.getState().setBusy(true);
  try {
    // Validate everything first: nothing below this line runs for a rejected archive.
    const opened = deserializeOpub(bytes);
    useDocumentStore.getState().setDocument(opened.document);
    useAssetStore.getState().setAssets(opened.assets);
    useIoStore.setState({
      dialog: null,
      lastSavedAtIso: new Date().toISOString(),
    });
    return true;
  } catch (error) {
    useIoStore.getState().showError(describeOpubError(error, { fileName, operation: "open" }));
    return false;
  } finally {
    useIoStore.getState().setBusy(false);
  }
}

/** Opens a picked or dropped file; read failures (perms, ejection) surface in the same dialog. */
export async function openOpubFile(file: Blob & { name?: string }): Promise<boolean> {
  const fileName = file.name ?? "the dropped file";
  try {
    return await openOpubBytes(await readFileBytes(file), fileName);
  } catch (error) {
    useIoStore.getState().showError(describeOpubError(error, { fileName, operation: "open" }));
    return false;
  }
}

/**
 * Native open (`window.opubDesktop`): show the shell's dialog, read the chosen file's bytes, then
 * hand them to `openOpubBytes` — the same validation the `<input type="file">` path goes through,
 * so a damaged archive produces the same error dialog and never touches the working document.
 *
 * Exported (rather than hidden behind `requestOpenFilePicker`) so the branch is testable without
 * a DOM. `bridge.open()` resolving to `null` is a cancelled dialog: a no-op, not an error.
 */
export async function openOpubFromDesktop(bridge: OpubDesktopBridge): Promise<boolean> {
  useIoStore.getState().setBusy(true);
  try {
    const path = await bridge.open();
    if (path === null) return false;
    return await readAndOpenDesktopDocument(bridge, path);
  } catch (error) {
    // The dialog itself failed (IPC gone, shell closed mid-prompt): nothing was read.
    useIoStore.getState().showError(describeOpubError(error, { operation: "open" }));
    return false;
  } finally {
    useIoStore.getState().setBusy(false);
  }
}

/**
 * Opens a `.opub` the shell *handed* to the app rather than one the user picked in a dialog: a
 * file association (`opub://open-path`), a command-line argument, or the cold-start queue. The
 * path comes from the OS, so the read is the first thing that can fail — a deleted or unreadable
 * file lands in the same error dialog as the other open paths, with the file name in the message.
 *
 * A request that arrives while an open/save is in flight is dropped rather than queued: the user
 * is already looking at a dialog, and racing two parses would leave whichever finished last as the
 * document. Returns `false` without touching the working document in every non-open case.
 */
export async function openOpubFromDesktopPath(
  bridge: OpubDesktopBridge,
  path: string,
): Promise<boolean> {
  if (typeof path !== "string" || path.trim().length === 0) return false;
  if (useIoStore.getState().busy) return false;

  useIoStore.getState().setBusy(true);
  try {
    return await readAndOpenDesktopDocument(bridge, path);
  } finally {
    useIoStore.getState().setBusy(false);
  }
}

/**
 * The shared tail of both desktop opens: read the bytes, then run the same validation the
 * `<input type="file">` path runs. `fileName` is for dialog copy only.
 */
async function readAndOpenDesktopDocument(
  bridge: OpubDesktopBridge,
  path: string,
): Promise<boolean> {
  const fileName = fileNameFromPath(path);
  let bytes: Uint8Array;
  try {
    bytes = toBytes(await bridge.readDocument(path));
  } catch (error) {
    useIoStore.getState().showError(describeOpubError(error, { fileName, operation: "open" }));
    return false;
  }
  // Track the path only after the archive is accepted: a rejected file must not become the target
  // of the next `Ctrl/Cmd+S`. `openOpubBytes` replaces the document first, so the id captured here
  // is the opened one (issue #214).
  const opened = await openOpubBytes(bytes, fileName);
  if (opened) setCurrentFilePath(path);
  return opened;
}

/**
 * Subscribes the editor to the paths the desktop shell hands over (file association, command-line
 * argument, cold-start queue). Returns the unsubscribe function, so the caller is a React effect.
 *
 * The handler resolves the bridge at delivery time, not at install time, so a bridge that appears
 * after the app bundle still opens the file. Outside the shell (`desktopBridge() === null`) the
 * subscription is inert: a browser build has no OS hand-off, and a browser preview that loaded
 * `bridge.js` reports `isDesktop: false`.
 *
 * `bus` is forwarded to `watchDesktopOpenRequests` only so a Node test can supply an `EventTarget`;
 * production passes nothing and the helper uses `window`.
 */
export function installDesktopOpenHandling(bus?: EventTarget): () => void {
  return watchDesktopOpenRequests((path) => {
    const bridge = desktopBridge();
    if (bridge === null) return;
    void openOpubFromDesktopPath(bridge, path);
  }, bus);
}

/** The bridge may answer with a typed array, an ArrayBuffer or a JSON number array. */
function toBytes(bytes: Uint8Array | ArrayBuffer | number[]): Uint8Array {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return Uint8Array.from(bytes);
}

// ---------------------------------------------------------------------------------------------
// Save
// ---------------------------------------------------------------------------------------------

/**
 * After an explicit save the recovery slot is dropped: the file on disk is now the newest copy,
 * so offering the same document back as crash recovery on the next launch is noise (issue #238).
 * The clear is queued behind any in-flight snapshot write by the debounced writer.
 */
function clearAutosaveAfterSave(): void {
  useIoStore.setState({ autosavedAtIso: null });
  void clearAutosaveNow();
}

/** The bytes every save path writes: the current document plus only the assets it can carry.
 *
 * `assetsForDocument` matters because the asset side-car outlives the document's declarations
 * when an image paste or a `ReplaceImageAsset` is undone, and `serializeOpub` rejects bytes no
 * declaration can name.
 *
 * `preview.png` (issue #472, `docs/SPEC.md` §3.7) comes from {@link cachedPreviewPng} — a thumbnail
 * rendered off this path, from the layout the canvas already computed, while the user was editing.
 * Reading a cache is all a save does, so a missing preview (not rendered yet, or a backend that
 * refused) is an archive without the optional entry: never a failed save, never a slower one.
 */
function serializeCurrentDocument(): { bytes: Uint8Array; fileName: string } {
  const document = useDocumentStore.getState().document;
  const fileName = opubFileName(document.title);
  const preview = cachedPreviewPng(document);
  const bytes = serializeOpub({
    document,
    assets: assetsForDocument(document, currentAssets()),
    appVersion: OPUB_APP_VERSION,
    now: () => new Date(),
    ...(preview === undefined ? {} : { preview }),
  });
  return { bytes, fileName };
}

/**
 * A completed `.opub` write. The status bar shows when, and the document is no longer unsaved: the
 * dirty flag (issue #203) is cleared only here and on `setDocument`, never by undo or by an
 * autosave — an autosave snapshot is not a file the user asked for, so it must not claim to be one.
 */
function markDocumentSaved(): void {
  useIoStore.getState().markSaved(new Date().toISOString());
  useDocumentStore.getState().clearDirty();
}

/**
 * Saves the document.
 *
 * In the desktop app this writes straight back to the tracked path when one is known (the file was
 * opened from, or last written through, the native dialog — issue #214), and otherwise starts the
 * native save (dialog, then `write_document`). In a browser it downloads `<title>.opub`. `true`
 * means a save was started — the desktop dialog can still be cancelled after this returns, in
 * which case nothing is written and `lastSavedAtIso` is unchanged.
 *
 * The desktop half is async and the callers (toolbar, Ctrl/Cmd+S) are not, so its promise is
 * detached: `saveDocumentToDesktop` reports every failure through the IO store's error dialog.
 */
export function saveDocument(): boolean {
  if (useIoStore.getState().busy) return false;

  const bridge = desktopBridge();
  if (bridge !== null) {
    void saveDocumentToDesktop(bridge);
    return true;
  }

  let fileName = "document.opub";
  try {
    const serialized = serializeCurrentDocument();
    fileName = serialized.fileName;
    const started = downloadBytes(serialized.bytes, serialized.fileName);
    markDocumentSaved();
    clearAutosaveAfterSave();
    // The browser download is the save; confirm it by name the same way the desktop shell does.
    if (started) showToast(`Saved ${fileName}`, "success");
    return started;
  } catch (error) {
    useIoStore.getState().showError(describeOpubError(error, { fileName, operation: "save" }));
    return false;
  }
}

/**
 * "Save As…": always asks for a path, even when the document already lives in a file (issue #214).
 *
 * Browser behaviour is identical to `saveDocument` — a download already is an explicit save-as.
 * In the desktop shell it opens the native dialog regardless of `currentFilePath` and re-points the
 * session at the chosen file, so the next `Ctrl/Cmd+S` writes in place there.
 */
export function saveDocumentAs(): boolean {
  if (useIoStore.getState().busy) return false;

  const bridge = desktopBridge();
  if (bridge !== null) {
    void saveDocumentAsToDesktop(bridge);
    return true;
  }
  return saveDocument();
}

/**
 * Native save. Writes in place when this session tracks a path, and only prompts when it does not;
 * `saveDocumentAsToDesktop` is the always-prompt variant. Exported so both branches are testable
 * without a desktop shell.
 */
export async function saveDocumentToDesktop(bridge: OpubDesktopBridge): Promise<boolean> {
  const path = getCurrentFilePath();
  if (path !== null) return writeDocumentToPath(bridge, path);
  return promptAndWriteDocument(bridge);
}

/** Native Save As: prompt for a new path, then write — never short-circuits on a tracked path. */
export async function saveDocumentAsToDesktop(bridge: OpubDesktopBridge): Promise<boolean> {
  return promptAndWriteDocument(bridge);
}

/**
 * Serialize + write to a path the session already owns. No dialog, so a `Ctrl/Cmd+S` on a document
 * opened from disk is one write and nothing else.
 */
async function writeDocumentToPath(bridge: OpubDesktopBridge, path: string): Promise<boolean> {
  useIoStore.getState().setBusy(true);
  let fileName = fileNameFromPath(path);
  try {
    const serialized = serializeCurrentDocument();
    fileName = serialized.fileName;
    await bridge.writeDocument(path, serialized.bytes);
    setCurrentFilePath(path);
    markDocumentSaved();
    clearAutosaveAfterSave();
    showToast(`Saved ${fileName}`, "success");
    return true;
  } catch (error) {
    useIoStore.getState().showError(describeOpubError(error, { fileName, operation: "save" }));
    return false;
  } finally {
    useIoStore.getState().setBusy(false);
  }
}

/**
 * Serialize, ask the shell where to put the file, write the bytes there, and track the answer.
 *
 * A cancelled dialog writes nothing, leaves `lastSavedAtIso` alone — the UI keeps saying the
 * document was last saved when it was — and leaves any previously tracked path untouched.
 */
async function promptAndWriteDocument(bridge: OpubDesktopBridge): Promise<boolean> {
  useIoStore.getState().setBusy(true);
  let fileName = "document.opub";
  try {
    const serialized = serializeCurrentDocument();
    fileName = serialized.fileName;
    const path = await bridge.saveAs(serialized.fileName);
    if (path === null) return false;

    await bridge.writeDocument(path, serialized.bytes);
    setCurrentFilePath(path);
    markDocumentSaved();
    clearAutosaveAfterSave();
    showToast(`Saved ${fileName}`, "success");
    return true;
  } catch (error) {
    useIoStore.getState().showError(describeOpubError(error, { fileName, operation: "save" }));
    return false;
  } finally {
    useIoStore.getState().setBusy(false);
  }
}

// ---------------------------------------------------------------------------------------------
// Autosave lifecycle
// ---------------------------------------------------------------------------------------------

let autosaveStore: AutosaveStore | undefined;

/** The storage used by autosave; overridable so tests never need a browser. */
export function getAutosaveStore(): AutosaveStore {
  autosaveStore ??= createDefaultAutosaveStore();
  return autosaveStore;
}

/** Replaces the storage (tests, or a deliberate reset). */
export function setAutosaveStore(store: AutosaveStore): void {
  autosaveStore = store;
}

/** Snapshot written by the running autosave loop; kept so a restore can be applied without re-reading. */
let pendingRestore: { document: Document; assets: Record<string, Uint8Array> } | undefined;

/** The live debounced writer, so a save or a crash reset can flush/cancel it from outside React. */
let activeAutosave: DebouncedAutosave | undefined;

/**
 * Writes any pending autosave snapshot now (no-op when autosave is not running).
 *
 * Used before a crash reset: the edits from the instant the tree threw still exist only in the
 * debounced writer until they are flushed to storage.
 */
export function flushAutosaveNow(): Promise<void> {
  return activeAutosave?.flush() ?? Promise.resolve();
}

/**
 * Drops a scheduled autosave write without storing it (no-op when autosave is not running).
 *
 * Used after a programmatic document replacement (opening a file, recovering from a crash): the
 * replacement is not a user edit, and snapshotting it would overwrite the snapshot that matters.
 */
export function cancelPendingAutosave(): void {
  activeAutosave?.cancel();
}

/**
 * Drops any pending autosave write and empties the recovery slot (no-op slot when autosave has not
 * started). Called after an explicit save: a cleanly saved document must never be offered back as
 * crash recovery on the next launch (issue #238). Ordered behind in-flight writes by the debounced
 * writer, so a slow snapshot cannot land after the clear.
 */
export function clearAutosaveNow(): Promise<void> {
  if (activeAutosave !== undefined) return activeAutosave.clear();
  return getAutosaveStore()
    .clear()
    .catch((error: unknown) => console.warn("Could not clear the autosave slot:", error));
}

/**
 * Starts autosaving the current document. Returns the cleanup that stops it (React effect shape).
 *
 * Nothing is written at mount (issue #238): an untouched starter document is not a crash, and
 * snapshotting it would both litter `opub-autosave/current` with a document the user never edited
 * and overwrite the snapshot the restore probe is about to offer. The first snapshot follows a
 * document change with the same id — an edit through a command, undo or redo.
 */
export function startAutosave(options: { delayMs?: number } = {}): () => void {
  const store = getAutosaveStore();
  const debounced: DebouncedAutosave = createDebouncedAutosave(store, {
    delayMs: options.delayMs,
    onSaved: (record) => useIoStore.getState().markAutosaved(record.savedAtIso),
    onError: (error) => {
      console.warn("Autosave failed:", error);
      useIoStore
        .getState()
        .setAutosaveError(
          error instanceof Error ? error.message : "Could not write the autosave snapshot.",
        );
    },
  });

  // Same filter as save: a snapshot carrying undeclared bytes would restore a session that can
  // never be saved again.
  const schedule = () => {
    const document = useDocumentStore.getState().document;
    debounced.schedule(document, assetsForDocument(document, currentAssets()));
  };

  activeAutosave = debounced;

  // An edit keeps the document id and yields a new document; a replacement (open, template load,
  // New, restore) changes the id. Only edits are snapshotted, and asset writes only count once the
  // document has been edited, so neither the mount nor a programmatic replacement writes a slot
  // (issue #238).
  let edited = false;
  const unsubscribeDocument = useDocumentStore.subscribe((state, previous) => {
    if (state.document === previous.document) return;
    if (state.document.id !== previous.document.id) {
      edited = false;
      debounced.cancel();
      return;
    }
    edited = true;
    schedule();
  });
  const unsubscribeAssets = useAssetStore.subscribe((state, previous) => {
    if (state.assets !== previous.assets && edited) schedule();
  });

  const onPageHide = () => {
    // A tab closing mid-quiet-period must not lose the last edit.
    void debounced.flush();
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") onPageHide();
  };
  window.addEventListener("pagehide", onPageHide);
  document.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    unsubscribeDocument();
    unsubscribeAssets();
    window.removeEventListener("pagehide", onPageHide);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    debounced.cancel();
    if (activeAutosave === debounced) activeAutosave = undefined;
  };
}

let restoreProbe: Promise<void> | undefined;

/**
 * Starts autosave only after the crash-recovery probe has finished, and keeps it paused while the
 * restore prompt is open.
 *
 * The ordering still matters: the probe decides whether the slot holds real interrupted work, and
 * an autosave write while the prompt is open would replace the snapshot it is offering. `startAutosave`
 * itself no longer snapshots at mount (issue #238), so a clean launch writes nothing at all.
 *
 * Returns the stop function (React effect shape), valid even when startup is deferred.
 */
export function startAutosaveAfterRestore(options: { delayMs?: number } = {}): () => void {
  let stop: (() => void) | undefined;
  let deferredUnsubscribe: (() => void) | undefined;
  let cancelled = false;

  const begin = () => {
    if (cancelled || stop !== undefined) return;
    stop = startAutosave(options);
  };

  void probeAutosaveForRestore().then(() => {
    if (cancelled || stop !== undefined) return;
    if (useIoStore.getState().dialog?.kind === "restore") {
      // The prompt is up: hold autosave until the user answers it, then start.
      deferredUnsubscribe = useIoStore.subscribe((state) => {
        if (state.dialog?.kind === "restore") return;
        deferredUnsubscribe?.();
        deferredUnsubscribe = undefined;
        begin();
      });
    } else {
      begin();
    }
  });

  return () => {
    cancelled = true;
    deferredUnsubscribe?.();
    deferredUnsubscribe = undefined;
    stop?.();
  };
}

/**
 * Reads the autosave slot once and, when it holds a valid snapshot, raises the restore prompt.
 * Invalid or stale records are cleared so the prompt cannot reappear on every load.
 */
export function probeAutosaveForRestore(): Promise<void> {
  restoreProbe ??= (async () => {
    const store = getAutosaveStore();
    let raw: unknown;
    try {
      raw = await store.load();
    } catch (error) {
      console.warn("Could not read the autosave slot:", error);
      return;
    }
    if (raw === undefined || raw === null) return;

    try {
      const revived = reviveAutosave(raw);
      // An empty or starter-identical snapshot is not an interrupted session: offering it back is
      // the false crash-recovery prompt of issue #238. Drop it instead of asking the user to
      // discard a document that never existed.
      if (!isRecoverableAutosave(revived.document, useDocumentStore.getState().document)) {
        pendingRestore = undefined;
        await store.clear().catch(() => undefined);
        return;
      }
      pendingRestore = revived;
      useIoStore.getState().showRestore({
        savedAtIso: (raw as AutosaveRecord).savedAtIso,
        documentTitle: revived.document.title,
        pageCount: revived.document.pages.length,
      });
    } catch (error) {
      console.warn("Discarding an unusable autosave record:", error);
      pendingRestore = undefined;
      await store.clear().catch(() => undefined);
    }
  })();
  return restoreProbe;
}

/**
 * Applies the snapshot captured by `probeAutosaveForRestore`. Returns `false` when there is no
 * usable snapshot (the prompt would not have been shown in that case).
 */
export function restoreAutosave(): boolean {
  if (pendingRestore === undefined) {
    useIoStore.getState().dismissDialog();
    return false;
  }
  const { document, assets } = pendingRestore;
  pendingRestore = undefined;
  useDocumentStore.getState().setDocument(document);
  useAssetStore.getState().setAssets(assets);
  useIoStore.getState().dismissDialog();
  return true;
}

/** Declines recovery: clears the stored snapshot so it is never offered again. */
export function discardAutosave(): void {
  pendingRestore = undefined;
  useIoStore.getState().dismissDialog();
  void getAutosaveStore()
    .clear()
    .catch((error: unknown) => console.warn("Could not clear the autosave slot:", error));
}

/**
 * Dismisses the restore prompt without deciding what to do with the snapshot (issue #151: Escape
 * must not delete the autosave).
 *
 * Unlike {@link discardAutosave} this never calls `clear()`, so the stored bytes stay on disk for a
 * later launch. The working document is left as it is (the blank starter), and the snapshot is no
 * longer offered in this session — the pending copy is dropped so a stray Restore click cannot apply
 * it after the fact.
 */
export function dismissRestorePrompt(): void {
  pendingRestore = undefined;
  useIoStore.getState().dismissDialog();
}

/** Test-only reset of module singletons (autosave store, probe memo, pending snapshot). */
export function resetIoSessionForTests(): void {
  autosaveStore = undefined;
  restoreProbe = undefined;
  pendingRestore = undefined;
  activeAutosave = undefined;
  pendingReplacement = null;
  clearCurrentFilePath();
  useIoStore.setState({
    dialog: null,
    busy: false,
    lastSavedAtIso: null,
    autosavedAtIso: null,
    autosaveError: null,
  });
}
