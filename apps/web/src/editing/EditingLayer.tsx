import { useEffect } from "react";
import { groupObjectsCommand, ungroupObjectsCommand } from "../selection/objectActions.js";
import { selectedObjects } from "../selection/objects.js";
import { useDocumentStore } from "../state/documentStore.js";
import { runEditingAction } from "./editor.js";
import {
  matchEditingShortcut,
  type FindShortcutAction,
  type GroupingAction,
  type ViewAction,
} from "./shortcuts.js";

/**
 * `Mod+G` / `Mod+Shift+G` (#217) through the store's one command engine.
 *
 * Grouping is a selection action, not a history or clipboard action, so it does not go through
 * `editor.ts`: it builds the same `GroupObjects` / `UngroupObjects` command the Inspector's Arrange
 * buttons build (`selection/objectActions.ts`) and runs it through `executeCommand`, which keeps it
 * undoable on the same stack as a canvas drag.
 *
 * Returns `true` when the document changed. A selection of fewer than two siblings, a selection
 * with no group in it, or a command the engine refuses (a locked member) is a no-op, exactly as the
 * Inspector's buttons behave.
 */
export function runGroupingAction(action: GroupingAction): boolean {
  const store = useDocumentStore.getState();
  const page = store.document.pages[store.activePageIndex];
  if (page === undefined) return false;
  const selected = selectedObjects(page, store.selectedObjectIds);
  // `executeCommand` swallows a `CommandError` (a locked member is `object-locked`), so the only
  // evidence that the edit landed is that the store swapped in a new document. A refused command
  // must report `false` and must not move the selection as if it had run.
  const before = store.document;

  try {
    if (action === "group") {
      const command = groupObjectsCommand(
        page.id,
        selected.map((object) => object.id),
      );
      if (command === null) return false;
      const memberIds = new Set(selected.map((object) => object.id));
      store.executeCommand(command);
      if (useDocumentStore.getState().document === before) return false;
      // The group is named after a member (`<firstId>_group` unless that collides), so read it
      // back: selecting the group is what makes a following `Mod+Shift+G` take it apart.
      const after = useDocumentStore.getState().document.pages[store.activePageIndex];
      const group = after?.objects.find(
        (object) =>
          object.type === "group" && object.children.some((child) => memberIds.has(child.id)),
      );
      if (group !== undefined) store.setSelection([group.id]);
      return true;
    }

    const groups = selected.filter((object) => object.type === "group");
    const command = ungroupObjectsCommand(page.id, groups);
    if (command === null) return false;
    const released = groups.flatMap((group) =>
      group.type === "group" ? group.children.map((child) => child.id) : [],
    );
    const ungroupedIds = new Set(groups.map((group) => group.id));
    store.executeCommand(command);
    if (useDocumentStore.getState().document === before) return false;
    if (released.length > 0) {
      // The children are siblings again; keep the rest of the selection and add them back. The
      // group ids themselves no longer name anything at this level, so they must leave the
      // selection in the same step (a stale id edits nothing on the next action).
      const kept = store.selectedObjectIds.filter(
        (id) => !released.includes(id) && !ungroupedIds.has(id),
      );
      store.setSelection([...kept, ...released]);
    }
    return true;
  } catch (error) {
    console.warn(`Editing shortcut "${action}" failed:`, error);
    return false;
  }
}

/**
 * `Mod+=` / `Mod++`, `Mod+-`, `Mod+0` and `W` (#470, #479) through the store's view state.
 *
 * Zoom and Preview Mode are session state, so nothing here reaches the command engine or the undo
 * stack; the zoom actions are the exact functions the status bar's buttons call (`zoomIn`,
 * `zoomOut`, and `setZoom(1)` for the 100 % button), and `togglePreview` is the same store action
 * the toolbar's Preview button calls, so the chord and the pointer route flip the same boolean.
 * Returns `true` when the view changed.
 */
export function runViewAction(action: ViewAction): boolean {
  const store = useDocumentStore.getState();
  const before = { zoom: store.zoom, preview: store.previewMode };
  switch (action) {
    case "zoomIn":
      store.zoomIn();
      break;
    case "zoomOut":
      store.zoomOut();
      break;
    case "zoomReset":
      // `setZoom(1)` is the 100 % button's handler, not a fit or a preset lookup.
      store.setZoom(1);
      break;
    case "togglePreview":
      store.togglePreviewMode();
      break;
  }
  const after = useDocumentStore.getState();
  return after.zoom !== before.zoom || after.previewMode !== before.preview;
}

/**
 * `Escape` while Preview Mode is on (#479): leaves the mode, and reports `true` so the press does
 * not also clear the selection — the selection the user had is part of the chrome state the mode
 * must give back. With the mode off it returns `false` and `Escape` keeps its documented meaning
 * (clear the selection, `editor.ts`). Returns `true` when it left the mode.
 */
export function leavePreviewMode(): boolean {
  if (!useDocumentStore.getState().previewMode) return false;
  useDocumentStore.getState().setPreviewMode(false);
  return true;
}

/**
 * `Mod+F` / `Mod+H` (#480): opens the Find & Replace dialog in the half the chord names.
 *
 * The dialog is session state on the one document store, so this only flips `findReplace`; the
 * replacements themselves go through `executeBatch` when the user runs them. Returns `true` when
 * the dialog opened.
 */
export function runFindAction(action: FindShortcutAction): boolean {
  const store = useDocumentStore.getState();
  store.openFindReplace(action === "replace" ? "replace" : "find");
  return useDocumentStore.getState().findReplace.open;
}

/**
 * Mounts the editing keyboard layer into the editor shell (issue #30, #217).
 *
 * One window-level `keydown` listener — the same pattern `OpubIo` uses for Ctrl/Cmd+O and S — so the
 * shortcuts work wherever focus sits in the shell. The pure matcher decides whether the event is an
 * editing shortcut (and yields to text fields); only then is `preventDefault` called, so typing in
 * an input, browser find and menu accelerators keep their default behaviour. That `preventDefault`
 * is also what keeps the browser and WebView2 from taking the zoom chords for *page* zoom (#470).
 *
 * Grouping (`Mod+G` / `Mod+Shift+G`) and the view chords are executed here; every other action goes
 * to `editor.ts`, which owns history and the clipboard.
 *
 * Renders nothing.
 */
export function EditingLayer() {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = matchEditingShortcut(event);
      if (action === null) return;
      event.preventDefault();
      if (action === "group" || action === "ungroup") {
        runGroupingAction(action);
        return;
      }
      if (action === "zoomIn" || action === "zoomOut" || action === "zoomReset") {
        runViewAction(action);
        return;
      }
      // Preview Mode (#479): `W` toggles it, `Escape` leaves it. Once the mode is on the toolbar —
      // and so its Preview button — is hidden, which is why both keys are handled here: the user can
      // always get the chrome back without a pointer.
      if (action === "togglePreview") {
        runViewAction(action);
        return;
      }
      if (action === "escape" && leavePreviewMode()) return;

      if (action === "find" || action === "replace") {
        runFindAction(action);
        return;
      }
      void runEditingAction(action).catch((error: unknown) => {
        console.warn(`Editing shortcut "${action}" failed:`, error);
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return null;
}
