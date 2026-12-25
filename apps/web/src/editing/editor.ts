/**
 * The editor's edit layer (issue #30): undo/redo, clipboard, duplicate, delete and selection.
 *
 * This module is the *only* bridge between the zustand document store and the command engine's
 * history in `@opub/core`. It owns no engine of its own: the one engine lives in
 * `state/documentStore.ts` (`executeCommand` / `undo` / `redo`), so a Ctrl/Cmd+Z reaches the same
 * history a canvas drag wrote to. A second `DocumentStore` here would split the undo stack in two —
 * the review of PR #60 caught exactly that, plus clipboard/delete writes that bypassed the store and
 * left `canUndo`/`canRedo` stale.
 *
 * Every mutation below therefore runs `useDocumentStore.getState().executeCommand(...)`, which
 * applies the command to the store's engine and mirrors `document`, `canUndo` and `canRedo` back
 * into the store; the selection is updated with the store's own setter.
 *
 * Clipboard text is written to `navigator.clipboard` when the browser allows it, and every copy is
 * also cached in this module — paste falls back to that cache in insecure contexts, in tests and in
 * browsers that gate `readText`, so Ctrl/Cmd+V keeps working for copies made in this tab.
 */
import type { Command, Document } from "@opub/core";
import { useAssetStore } from "../io/assetStore.js";
import { selectAllIds } from "../selection/selectAll.js";
import { useDocumentStore } from "../state/documentStore.js";
import { showToast } from "../state/toastStore.js";
import {
  buildClipboardPayload,
  parseClipboard,
  pasteObjectsIntoDocument,
  serializeObjectsForClipboard,
  type ClipboardPayload,
} from "./clipboard.js";
import type { EditingAction } from "./shortcuts.js";

/** Last payload copied in this tab: the paste fallback when `readText` is unavailable. */
let lastCopiedText: string | null = null;

/**
 * Runs one command through the store's engine. Returns `false` when nothing changed — the engine
 * rejected the command (`executeCommand` treats a `CommandError` as a no-op), or the store threw.
 * The store has already mirrored `document`, `canUndo` and `canRedo` by the time this returns.
 */
function execute(command: Command): boolean {
  const before = useDocumentStore.getState().document;
  try {
    useDocumentStore.getState().executeCommand(command);
  } catch (error) {
    console.warn("Could not apply the edit:", error);
    return false;
  }
  return useDocumentStore.getState().document !== before;
}

/** Top-level object ids that still exist on the active page. */
function existingIds(document: Document, pageIndex: number, ids: readonly string[]): string[] {
  const page = document.pages[pageIndex];
  if (page === undefined) return [];
  return ids.filter((id) => page.objects.some((object) => object.id === id));
}

// ---------------------------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------------------------

/** Reverts the newest undo entry. Returns `false` when there is nothing to undo. */
export function undo(): boolean {
  const before = useDocumentStore.getState().document;
  useDocumentStore.getState().undo();
  return useDocumentStore.getState().document !== before;
}

/** Re-applies the newest undone entry. Returns `false` when there is nothing to redo. */
export function redo(): boolean {
  const before = useDocumentStore.getState().document;
  useDocumentStore.getState().redo();
  return useDocumentStore.getState().document !== before;
}

/**
 * What the toolbar/menu can enable right now. The store mirrors the engine's flags after every
 * command, undo and redo, so this is the engine's answer — read from the one place the UI reads.
 */
export function historyState(): { canUndo: boolean; canRedo: boolean } {
  const { canUndo, canRedo } = useDocumentStore.getState();
  return { canUndo, canRedo };
}

// ---------------------------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------------------------

function systemClipboard(): Clipboard | undefined {
  return typeof navigator === "undefined" ? undefined : navigator.clipboard;
}

/**
 * Copies the selected objects as `.opub` JSON. The clipboard write is best-effort — the in-tab
 * cache is what paste actually needs, so a denied permission never blocks a copy-then-paste.
 */
export async function copySelection(): Promise<boolean> {
  const { document, activePageIndex, selectedObjectIds } = useDocumentStore.getState();
  const page = document.pages[activePageIndex];
  if (page === undefined || selectedObjectIds.length === 0) return false;

  const text = serializeObjectsForClipboard(
    document,
    page.id,
    selectedObjectIds,
    useAssetStore.getState().assets,
  );
  if (text === null) return false;
  lastCopiedText = text;
  showToast(
    `Copied ${selectedObjectIds.length} object${selectedObjectIds.length === 1 ? "" : "s"}`,
  );

  const clipboard = systemClipboard();
  if (clipboard !== undefined && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text);
    } catch (error) {
      console.warn("Could not write to the system clipboard:", error);
    }
  }
  return true;
}

/** Copies, then deletes the selection as one undoable command. */
export async function cutSelection(): Promise<boolean> {
  const copied = await copySelection();
  if (!copied) return false;
  return deleteSelection();
}

async function readClipboardText(): Promise<string | null> {
  const clipboard = systemClipboard();
  if (clipboard !== undefined && typeof clipboard.readText === "function") {
    try {
      const text = await clipboard.readText();
      if (text.length > 0) return text;
    } catch (error) {
      console.warn("Could not read the system clipboard:", error);
    }
  }
  return lastCopiedText;
}

/** Applies a parsed payload to the active page as one `AddObjects` command. */
function insertPayload(payload: ClipboardPayload): boolean {
  const state = useDocumentStore.getState();
  const page = state.document.pages[state.activePageIndex];
  if (page === undefined) return false;

  const plan = pasteObjectsIntoDocument(state.document, payload, { pageId: page.id });
  if (plan === null) return false;

  if (!execute(plan.command)) return false;

  // The command declares the asset metadata; the bytes belong in the side-car. Written after the
  // command succeeded so a rejected paste never leaves orphan bytes behind.
  const assetStore = useAssetStore.getState();
  for (const [id, asset] of Object.entries(plan.assets)) assetStore.setAsset(id, asset.bytes);
  useDocumentStore.getState().setSelection([...plan.objectIds]);
  return true;
}

/** Pastes clipboard text from another document/tab, or the last copy made in this one. */
export async function pasteFromClipboard(): Promise<boolean> {
  const text = await readClipboardText();
  if (text === null) return false;
  const payload = parseClipboard(text);
  if (payload === null) return false;
  return insertPayload(payload);
}

// ---------------------------------------------------------------------------------------------
// Duplicate / delete / selection
// ---------------------------------------------------------------------------------------------

/** Copies the selection in memory and pastes the copy offset from the original. */
export function duplicateSelection(): boolean {
  const { document, activePageIndex, selectedObjectIds } = useDocumentStore.getState();
  const page = document.pages[activePageIndex];
  if (page === undefined || selectedObjectIds.length === 0) return false;

  const payload = buildClipboardPayload(
    document,
    page.id,
    selectedObjectIds,
    useAssetStore.getState().assets,
  );
  if (payload === null) return false;
  return insertPayload(payload);
}

/** Deletes the selected objects on the active page. */
export function deleteSelection(): boolean {
  const state = useDocumentStore.getState();
  const page = state.document.pages[state.activePageIndex];
  if (page === undefined) return false;
  const ids = existingIds(state.document, state.activePageIndex, state.selectedObjectIds);
  if (ids.length === 0) return false;

  if (!execute({ type: "DeleteObjects", pageId: page.id, objectIds: ids })) return false;
  useDocumentStore.getState().setSelection([]);
  return true;
}

/** Escape: clears the selection. Returns whether there was one. */
export function clearSelection(): boolean {
  const { selectedObjectIds, setSelection } = useDocumentStore.getState();
  if (selectedObjectIds.length === 0) return false;
  setSelection([]);
  return true;
}

/**
 * `Ctrl/Cmd+A` (#470): selects every unlocked, visible object on the active page.
 *
 * Selection is session state, not a document edit, so this writes no command and adds no undo
 * step — the same as `clearSelection` and the canvas's own click-to-select. The rule about what is
 * selectable lives in `selectAllIds`; locked objects (and the children of locked groups) stay out
 * of the run, so a following move or delete cannot come back as `object-locked`.
 */
export function selectAll(): boolean {
  const state = useDocumentStore.getState();
  const page = state.document.pages[state.activePageIndex];
  if (page === undefined) return false;
  const ids = selectAllIds(page);
  if (ids.length === 0) return false;
  state.setSelection(ids);
  return true;
}

/** Runs one matched shortcut action; async only for the clipboard actions. */
export async function runEditingAction(action: EditingAction): Promise<boolean> {
  switch (action) {
    case "undo":
      return undo();
    case "redo":
      return redo();
    case "copy":
      return copySelection();
    case "cut":
      return cutSelection();
    case "paste":
      return pasteFromClipboard();
    case "duplicate":
      return duplicateSelection();
    case "delete":
      return deleteSelection();
    case "escape":
      return clearSelection();
    case "selectAll":
      return selectAll();
  }
}

/** Test hook: forgets the in-tab clipboard cache (the engine's history is the store's). */
export function resetEditingForTests(): void {
  lastCopiedText = null;
}

/** Test hook: seeds the in-tab clipboard cache (stands in for a previous copy). */
export function setClipboardCacheForTests(text: string | null): void {
  lastCopiedText = text;
}
