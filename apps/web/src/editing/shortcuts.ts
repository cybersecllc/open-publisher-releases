/**
 * Editing keyboard shortcuts (issue #30) — pure matching, so the table can be unit-tested in Node
 * without a DOM.
 *
 * The matching rules:
 *   - **Modifier** means Ctrl (Windows/Linux) or Cmd (macOS); the two never combine.
 *   - **Text entry wins.** When focus is in a `<textarea>`, a text-ish `<input>`, a `<select>` or a
 *     `contenteditable`, the keys that editing field owns — z, x, c, v, a, Backspace, Delete — are
 *     left alone, so native typing, undo and selection keep working there. Escape still reaches the
 *     editor (it clears the selection), and Ctrl/Cmd+Y still redoes (no text field claims it).
 *   - Anything with Alt is not an editing shortcut (menu accelerators own those).
 *
 * `Mod+A` selects the page's unlocked objects (#470) and still yields to a text field, which owns
 * it — as do the zoom chords `Mod+=`/`Mod++`, `Mod+-` and `Mod+0`, which never reach the document.
 *
 * `W` (#479) is the one plain-key *view* toggle: Preview Mode, which hides the editor's chrome and
 * shows only the page. It yields to a text field too, and `Escape` leaves the mode (see
 * `EditingLayer`); neither touches the document, the command engine or the undo history.
 *
 * `apps/web/src/editing/editor.ts` executes the action; `EditingLayer` installs the listener.
 */

/** Every action `apps/web/src/editing/editor.ts` can run. */
export type EditingAction =
  "undo" | "redo" | "copy" | "cut" | "paste" | "duplicate" | "delete" | "escape" | "selectAll";

/**
 * Actions that change the object tree's grouping rather than the edit history or the clipboard
 * (#217). They are wired by `EditingLayer`, which builds the `GroupObjects` / `UngroupObjects`
 * command: `editor.ts` owns history and clipboard, the selection's Arrange panel owns nothing else.
 */
export type GroupingAction = "group" | "ungroup";

/**
 * View actions (#470, #479): zoom and Preview Mode — session state rather than a document edit.
 * `EditingLayer` runs them against `useDocumentStore`'s view actions, the same ones the status bar's
 * and toolbar's buttons call.
 */
export type ViewAction = "zoomIn" | "zoomOut" | "zoomReset" | "togglePreview";

/**
 * Find & Replace (#480): opening the dialog in one of its two halves. Session state like zoom —
 * nothing here reaches the command engine until the dialog runs a replacement.
 */
export type FindShortcutAction = "find" | "replace";

/** Every action the keyboard layer can trigger: the editor's, plus grouping, view and find. */
export type ShortcutAction = EditingAction | GroupingAction | ViewAction | FindShortcutAction;

/** The key fields of a `KeyboardEvent` the matcher needs — plain data, so tests need no DOM. */
export interface ShortcutEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  /** `KeyboardEvent.target` — the focused element (or `document.body`). */
  target?: unknown;
}

/** One row of the documentation table. */
export interface ShortcutDefinition {
  keys: string;
  action: ShortcutAction;
  description: string;
}

/** The shortcut table, in the order it is documented to the user. */
export const SHORTCUT_TABLE: readonly ShortcutDefinition[] = [
  { keys: "Ctrl/Cmd+Z", action: "undo", description: "Undo" },
  { keys: "Ctrl/Cmd+Shift+Z, Ctrl/Cmd+Y", action: "redo", description: "Redo" },
  { keys: "Ctrl/Cmd+C", action: "copy", description: "Copy selection" },
  { keys: "Ctrl/Cmd+X", action: "cut", description: "Cut selection" },
  { keys: "Ctrl/Cmd+V", action: "paste", description: "Paste" },
  { keys: "Ctrl/Cmd+D", action: "duplicate", description: "Duplicate selection" },
  { keys: "Ctrl/Cmd+A", action: "selectAll", description: "Select all objects on the page" },
  { keys: "Ctrl/Cmd+F", action: "find", description: "Find in the document" },
  { keys: "Ctrl/Cmd+H", action: "replace", description: "Find and replace in the document" },
  { keys: "Ctrl/Cmd+G", action: "group", description: "Group selection" },
  { keys: "Ctrl/Cmd+Shift+G", action: "ungroup", description: "Ungroup selection" },
  { keys: "Delete, Backspace", action: "delete", description: "Delete selection" },
  { keys: "Escape", action: "escape", description: "Clear selection" },
];

/**
 * Document-level file actions `OpubIo` can run, with the bindings it accepts (#40).
 *
 * Kept beside the editing table so the in-app cheat sheet and `docs/SHORTCUTS.md` have one source
 * to verify against; `matchDocumentShortcut` below is what the window listener actually calls, so a
 * binding cannot appear here without also being executable (and vice versa).
 */
export type DocumentShortcutAction = "open" | "save" | "saveAs" | "print";

/** One row of the document-level shortcut table. */
export interface DocumentShortcutDefinition {
  keys: string;
  action: DocumentShortcutAction;
  description: string;
}

/** The document shortcuts, in the order the cheat sheet shows them. */
export const DOCUMENT_SHORTCUT_TABLE: readonly DocumentShortcutDefinition[] = [
  { keys: "Ctrl/Cmd+O", action: "open", description: "Open an .opub document" },
  {
    keys: "Ctrl/Cmd+S",
    action: "save",
    description: "Save the document (in place when the session already owns a file)",
  },
  {
    keys: "Ctrl/Cmd+Shift+S",
    action: "saveAs",
    description: "Save the document as a new file",
  },
  { keys: "Ctrl/Cmd+P", action: "print", description: "Print the document" },
];

/**
 * The view shortcuts (#470): the zoom chords, next to the status bar's buttons. Kept apart from
 * `SHORTCUT_TABLE` because they change the view, not the document — nothing here reaches the
 * command engine or the undo stack.
 */
export interface ViewShortcutDefinition {
  keys: string;
  action: ViewAction;
  description: string;
}

/** The view shortcuts, in the order the cheat sheet shows them. */
export const VIEW_SHORTCUT_TABLE: readonly ViewShortcutDefinition[] = [
  { keys: "Ctrl/Cmd+=, Ctrl/Cmd++", action: "zoomIn", description: "Zoom in" },
  { keys: "Ctrl/Cmd+-", action: "zoomOut", description: "Zoom out" },
  { keys: "Ctrl/Cmd+0", action: "zoomReset", description: "Reset zoom to 100%" },
  {
    keys: "W",
    action: "togglePreview",
    description: "Preview Mode: show only the page, with the editor's chrome hidden",
  },
];

/**
 * Maps a keydown event to a document action, or `null` when `OpubIo` should ignore it.
 *
 * `Ctrl` and `Cmd` are interchangeable and never combine; `Alt` is left to the menu accelerators.
 * Shift picks the Save As variant of `s` (#470) and is otherwise ignored.
 */
export function matchDocumentShortcut(event: ShortcutEventLike): DocumentShortcutAction | null {
  if (typeof event.key !== "string" || event.key.length === 0) return null;
  if (!(event.ctrlKey === true || event.metaKey === true) || event.altKey === true) return null;
  switch (event.key.toLowerCase()) {
    case "o":
      return "open";
    case "s":
      // The one Shift-sensitive document chord: `Mod+Shift+S` is Save As (#470), not an alias.
      return event.shiftKey === true ? "saveAs" : "save";
    case "p":
      return "print";
    default:
      return null;
  }
}

/**
 * Keys the canvas itself owns (#40, A8): the object run, keyboard entry into text editing, nudges,
 * leaving crop mode, and the two pan gestures.
 *
 * Every row here has one handler, named in the `handler` field: a row may not appear unless the
 * component that consumes it exists. The sheet renders these rows, so an absent handler is a key the
 * dialog advertises and nothing answers.
 */
export type CanvasShortcutAction = "cycleSelection" | "editText" | "nudge" | "leaveCrop" | "pan";

/** One row of the canvas shortcut table; `handler` is where the key is consumed. */
export interface CanvasShortcutDefinition {
  keys: string;
  action: CanvasShortcutAction;
  description: string;
  handler: string;
}

/** The canvas shortcuts, in the order the cheat sheet shows them. */
export const CANVAS_SHORTCUT_TABLE: readonly CanvasShortcutDefinition[] = [
  {
    keys: "Tab, Shift+Tab",
    action: "cycleSelection",
    description: "Select the next object on the page (previous with Shift)",
    handler:
      "components/PageView.tsx onCanvasKeyDown -> selection/canvasKeyboard.ts cycleSelection",
  },
  {
    keys: "Enter, F2",
    action: "editText",
    description: "Edit the selected text frame",
    handler: "components/PageView.tsx onCanvasKeyDown -> editing/textEditEntry.ts TEXT_EDIT_KEYS",
  },
  {
    keys: "Arrow keys, Shift+Arrow",
    action: "nudge",
    description: "Nudge the selection 1 pt (10 pt with Shift)",
    handler: "components/Pasteboard.tsx window keydown -> selection/geometry.ts nudgeDelta",
  },
  {
    keys: "Enter, Escape",
    action: "leaveCrop",
    description: "Leave image crop mode while cropping",
    handler: "canvas/PageCanvas.tsx crop keydown effect -> onCropDone",
  },
  {
    keys: "Space+drag, middle-drag",
    action: "pan",
    description: "Pan the pasteboard",
    handler: "components/Pasteboard.tsx pointerdown PAN_BUTTON / spacePanAllowed -> spaceHeld",
  },
];

/** Keys an open text-editing session owns, once the caret is in a frame (#40). */
export type TextEditShortcutAction = "caret" | "commitText";

/** One row of the text-editing shortcut table; `handler` is where the key is consumed. */
export interface TextEditShortcutDefinition {
  keys: string;
  action: TextEditShortcutAction;
  description: string;
  handler: string;
}

/** The text-editing shortcuts, in the order the cheat sheet shows them. */
export const TEXT_EDIT_SHORTCUT_TABLE: readonly TextEditShortcutDefinition[] = [
  {
    keys: "Arrow keys, Home, End",
    action: "caret",
    description: "Move the caret inside the text frame (Shift extends the selection)",
    handler: "editing/TextEditingOverlay.tsx CARET_KEYS -> editing/textEdit.ts moveSelection",
  },
  {
    keys: "Escape",
    action: "commitText",
    description: "Finish editing the text frame",
    handler: "editing/TextEditingOverlay.tsx textarea onKeyDown Escape -> commit",
  },
];

/** One group of the in-app cheat sheet (`components/ShortcutsDialog.tsx`). */
export interface ShortcutGroup {
  readonly id: string;
  readonly title: string;
  readonly rows: readonly {
    readonly id: string;
    readonly keys: string;
    readonly description: string;
  }[];
}

/**
 * The rows the in-app shortcut sheet renders — generated from the live tables above, never a second
 * hand-copied list. The edit and document tables are the ones `docs/SHORTCUTS.md` mirrors;
 * `tests/docs-shortcuts.test.ts` keeps that document's own cheat sheet and detail tables in step.
 * The canvas and text-editing tables name their handler per row, so a row exists only where the
 * component that consumes the key does.
 */
export function shortcutGroups(): ShortcutGroup[] {
  return [
    {
      id: "edit",
      title: "Edit",
      rows: SHORTCUT_TABLE.map((row) => ({
        id: row.action,
        keys: row.keys,
        description: row.description,
      })),
    },
    {
      id: "view",
      title: "View",
      rows: VIEW_SHORTCUT_TABLE.map((row) => ({
        id: row.action,
        keys: row.keys,
        description: row.description,
      })),
    },
    {
      id: "canvas",
      title: "Canvas",
      rows: CANVAS_SHORTCUT_TABLE.map((row) => ({
        id: row.action,
        keys: row.keys,
        description: row.description,
      })),
    },
    {
      id: "text",
      title: "Text editing",
      rows: TEXT_EDIT_SHORTCUT_TABLE.map((row) => ({
        id: row.action,
        keys: row.keys,
        description: row.description,
      })),
    },
    {
      id: "file",
      title: "File",
      rows: DOCUMENT_SHORTCUT_TABLE.map((row) => ({
        id: row.action,
        keys: row.keys,
        description: row.description,
      })),
    },
  ];
}

/** Keys an editing field owns while it has focus (so the editor must not steal them). */
export const TEXT_ENTRY_OWNED_KEYS: readonly string[] = [
  "z",
  "x",
  "c",
  "v",
  "a",
  "backspace",
  "delete",
];

/** `<input type>`s that are not text entry — they keep the editor shortcuts. */
const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/**
 * True when `target` is somewhere a keystroke means "type text": textarea, text-ish input, select,
 * contenteditable, or an ARIA textbox. Works on any object with the relevant fields, so a plain
 * `{ tagName: "TEXTAREA" }` is enough in tests.
 */
export function isTextEntryTarget(target: unknown): boolean {
  if (target === null || typeof target !== "object") return false;
  const element = target as {
    tagName?: unknown;
    type?: unknown;
    isContentEditable?: unknown;
    getAttribute?: unknown;
  };
  const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = typeof element.type === "string" ? element.type.toLowerCase() : "text";
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  if (element.isContentEditable === true) return true;
  if (typeof element.getAttribute === "function") {
    const role = (element.getAttribute as (name: string) => string | null)("role");
    return role === "textbox" || role === "searchbox";
  }
  return false;
}

/**
 * True when `Space` may arm the canvas pan (#217) for a keystroke whose `target` is `target`.
 *
 * The pan modifier is a *view* gesture, so it is only armed when nothing would rather have the
 * space bar: a focused text field types it, and an open text-edit session owns the keyboard even
 * if focus has slipped off the overlay's `<textarea>` (the session commits on the next outside
 * press, so the press that follows must be a press, not the start of a pan). Both the key that
 * arms the pan and the press that consumes it ask this one question.
 */
export function spacePanAllowed(target: unknown, textEditOpen: boolean): boolean {
  return !textEditOpen && !isTextEntryTarget(target);
}

/**
 * Maps a keydown event to an editing action, or `null` when the editor should ignore it.
 * Does not call `preventDefault` — the caller decides, once it knows the action will run.
 */
export function matchEditingShortcut(event: ShortcutEventLike): ShortcutAction | null {
  if (typeof event.key !== "string" || event.key.length === 0) return null;
  const key = event.key.toLowerCase();
  const mod = event.ctrlKey === true || event.metaKey === true;
  const shift = event.shiftKey === true;

  if (event.altKey === true) return null;

  if (TEXT_ENTRY_OWNED_KEYS.includes(key) && isTextEntryTarget(event.target)) return null;

  // Find & Replace (#480) yields to any text field as well: inside a frame (or the dialog's own
  // inputs) the browser's find and the field's own text keep `Mod+F` / `Mod+H`.
  if (mod && (key === "f" || key === "h") && isTextEntryTarget(event.target)) return null;

  // Preview Mode (#479): `W` is a plain-key view toggle, not a chord, so it is matched here — before
  // the `mod` block — and it yields to a text field like every other command: typing "w" into a
  // title, a font size or a text frame must never blank the chrome out from under the caret. It is
  // deliberately not `Mod+W`, which is the browser's and the desktop shell's close-window chord.
  if (!mod && !shift && key === "w") {
    return isTextEntryTarget(event.target) ? null : "togglePreview";
  }

  if (mod) {
    // View chords (#470), matched before the Shift branches because `+` *is* `Shift+=` on a US
    // layout and `_` is `Shift+-`: the chord is the same gesture either way.
    switch (key) {
      case "=":
      case "+":
        return "zoomIn";
      case "-":
      case "_":
        return "zoomOut";
      case "0":
        return "zoomReset";
      default:
        break;
    }
    if (shift) {
      switch (key) {
        case "z":
          return "redo";
        // The one Mod+Shift chord that is not a redo alias: it undoes a group (#217).
        case "g":
          return "ungroup";
        default:
          return null;
      }
    }
    switch (key) {
      case "z":
        return "undo";
      case "y":
        return "redo";
      case "c":
        return "copy";
      case "x":
        return "cut";
      case "v":
        return "paste";
      case "d":
        return "duplicate";
      case "a":
        return "selectAll";
      case "g":
        return "group";
      case "f":
        return "find";
      case "h":
        return "replace";
      default:
        return null;
    }
  }

  if (shift) return null;
  if (key === "delete" || key === "backspace") return "delete";
  if (key === "escape") return "escape";
  return null;
}
