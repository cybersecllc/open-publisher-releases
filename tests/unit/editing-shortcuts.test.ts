/**
 * Shortcut matching (issue #30). The matcher is pure data in / data out, so every rule the editor
 * promises can be pinned here: modifier mapping, the redo aliases, and — most importantly — that a
 * focused text field keeps the keys it owns.
 */
import { describe, expect, it } from "vitest";

import {
  DOCUMENT_SHORTCUT_TABLE,
  SHORTCUT_TABLE,
  VIEW_SHORTCUT_TABLE,
  isTextEntryTarget,
  matchDocumentShortcut,
  matchEditingShortcut,
  shortcutGroups,
  type ShortcutEventLike,
} from "../../apps/web/src/editing/shortcuts.js";

const BODY = { tagName: "BODY" };
const TEXTAREA = { tagName: "TEXTAREA" };
const TEXT_INPUT = { tagName: "INPUT", type: "text" };
const CHECKBOX = { tagName: "INPUT", type: "checkbox" };
const CONTENTEDITABLE = { tagName: "DIV", isContentEditable: true };

function key(
  value: string,
  modifiers: Partial<Pick<ShortcutEventLike, "ctrlKey" | "metaKey" | "shiftKey" | "altKey">> = {},
  target: unknown = BODY,
): ShortcutEventLike {
  return { key: value, target, ...modifiers };
}

describe("matchEditingShortcut", () => {
  it("maps Ctrl and Cmd to the same actions", () => {
    expect(matchEditingShortcut(key("z", { ctrlKey: true }))).toBe("undo");
    expect(matchEditingShortcut(key("z", { metaKey: true }))).toBe("undo");
    expect(matchEditingShortcut(key("c", { metaKey: true }))).toBe("copy");
    expect(matchEditingShortcut(key("x", { ctrlKey: true }))).toBe("cut");
    expect(matchEditingShortcut(key("v", { ctrlKey: true }))).toBe("paste");
    expect(matchEditingShortcut(key("d", { ctrlKey: true }))).toBe("duplicate");
  });

  it("accepts both redo bindings", () => {
    expect(matchEditingShortcut(key("Z", { ctrlKey: true, shiftKey: true }))).toBe("redo");
    expect(matchEditingShortcut(key("z", { metaKey: true, shiftKey: true }))).toBe("redo");
    expect(matchEditingShortcut(key("y", { ctrlKey: true }))).toBe("redo");
    expect(matchEditingShortcut(key("y", { metaKey: true }))).toBe("redo");
  });

  it("matches the unmodified editing keys", () => {
    expect(matchEditingShortcut(key("Delete"))).toBe("delete");
    expect(matchEditingShortcut(key("Backspace"))).toBe("delete");
    expect(matchEditingShortcut(key("Escape"))).toBe("escape");
  });

  it("ignores keys the editor does not own", () => {
    expect(matchEditingShortcut(key("s", { ctrlKey: true }))).toBeNull();
    expect(matchEditingShortcut(key("Enter"))).toBeNull();
    expect(matchEditingShortcut(key("Shift"))).toBeNull();
    expect(matchEditingShortcut({ key: "" })).toBeNull();
    expect(matchEditingShortcut(key("z", { ctrlKey: true, altKey: true }))).toBeNull();
    expect(matchEditingShortcut(key("d", { ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(matchEditingShortcut(key("Delete", { shiftKey: true }))).toBeNull();
  });

  it("selects all with Mod+A (#470)", () => {
    expect(matchEditingShortcut(key("a", { ctrlKey: true }))).toBe("selectAll");
    expect(matchEditingShortcut(key("A", { metaKey: true }))).toBe("selectAll");
    // A shift or alt variant is not a second binding.
    expect(matchEditingShortcut(key("a", { ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(matchEditingShortcut(key("a", { ctrlKey: true, altKey: true }))).toBeNull();
  });

  it("binds the zoom chords (#470)", () => {
    // `Mod+=` and `Mod++`; `+` is `Shift+=` on a US layout, so both reach the same action.
    expect(matchEditingShortcut(key("=", { ctrlKey: true }))).toBe("zoomIn");
    expect(matchEditingShortcut(key("+", { ctrlKey: true }))).toBe("zoomIn");
    expect(matchEditingShortcut(key("+", { metaKey: true, shiftKey: true }))).toBe("zoomIn");
    expect(matchEditingShortcut(key("=", { metaKey: true, shiftKey: true }))).toBe("zoomIn");
    expect(matchEditingShortcut(key("-", { ctrlKey: true }))).toBe("zoomOut");
    expect(matchEditingShortcut(key("_", { ctrlKey: true, shiftKey: true }))).toBe("zoomOut");
    expect(matchEditingShortcut(key("0", { ctrlKey: true }))).toBe("zoomReset");
    expect(matchEditingShortcut(key("0", { metaKey: true }))).toBe("zoomReset");
    // A bare `=`/`-`/`0` types a character; only the Mod chord is a zoom.
    expect(matchEditingShortcut(key("="))).toBeNull();
    expect(matchEditingShortcut(key("-"))).toBeNull();
    expect(matchEditingShortcut(key("0"))).toBeNull();
    expect(matchEditingShortcut(key("=", { ctrlKey: true, altKey: true }))).toBeNull();
  });

  it("leaves the keys a text field owns to the text field", () => {
    for (const target of [TEXTAREA, TEXT_INPUT, CONTENTEDITABLE]) {
      expect(matchEditingShortcut(key("z", { ctrlKey: true }, target))).toBeNull();
      expect(matchEditingShortcut(key("x", { ctrlKey: true }, target))).toBeNull();
      expect(matchEditingShortcut(key("c", { ctrlKey: true }, target))).toBeNull();
      expect(matchEditingShortcut(key("v", { ctrlKey: true }, target))).toBeNull();
      expect(matchEditingShortcut(key("a", { ctrlKey: true }, target))).toBeNull();
      expect(matchEditingShortcut(key("Backspace", {}, target))).toBeNull();
      expect(matchEditingShortcut(key("Delete", {}, target))).toBeNull();
      expect(matchEditingShortcut(key("Z", { ctrlKey: true, shiftKey: true }, target))).toBeNull();

      // Escape is not owned by a text field: it still clears the editor selection.
      expect(matchEditingShortcut(key("Escape", {}, target))).toBe("escape");
    }
  });

  it("groups and ungroups the selection with Mod+G / Mod+Shift+G (#217)", () => {
    for (const mod of [{ ctrlKey: true }, { metaKey: true }] as const) {
      expect(matchEditingShortcut(key("g", mod))).toBe("group");
      expect(matchEditingShortcut(key("g", { ...mod, shiftKey: true }))).toBe("ungroup");
      expect(matchEditingShortcut(key("G", { ...mod, shiftKey: true }))).toBe("ungroup");
    }
    // Grouping is not a browser key: Alt belongs to the menu accelerators.
    expect(matchEditingShortcut(key("g", { ctrlKey: true, altKey: true }))).toBeNull();
    // `g` is not one of the keys a text field owns, so it reaches the editor from anywhere.
    expect(matchEditingShortcut(key("g", { ctrlKey: true }, TEXTAREA))).toBe("group");
    expect(matchEditingShortcut(key("g", { metaKey: true, shiftKey: true }, TEXTAREA))).toBe(
      "ungroup",
    );
  });

  it("keeps working in non-text inputs", () => {
    expect(matchEditingShortcut(key("Delete", {}, CHECKBOX))).toBe("delete");
    expect(matchEditingShortcut(key("z", { ctrlKey: true }, CHECKBOX))).toBe("undo");
  });
});

describe("isTextEntryTarget", () => {
  it("recognises the editing surfaces", () => {
    expect(isTextEntryTarget(TEXTAREA)).toBe(true);
    expect(isTextEntryTarget({ tagName: "SELECT" })).toBe(true);
    expect(isTextEntryTarget(TEXT_INPUT)).toBe(true);
    expect(isTextEntryTarget({ tagName: "INPUT" })).toBe(true); // no type attribute = text
    expect(isTextEntryTarget(CONTENTEDITABLE)).toBe(true);
    expect(
      isTextEntryTarget({ getAttribute: (name: string) => (name === "role" ? "textbox" : null) }),
    ).toBe(true);
  });

  it("rejects everything else", () => {
    expect(isTextEntryTarget(BODY)).toBe(false);
    expect(isTextEntryTarget(CHECKBOX)).toBe(false);
    expect(isTextEntryTarget({ tagName: "INPUT", type: "range" })).toBe(false);
    expect(isTextEntryTarget(null)).toBe(false);
    expect(isTextEntryTarget("TEXTAREA")).toBe(false);
  });
});

describe("SHORTCUT_TABLE", () => {
  it("documents every action exactly once", () => {
    const actions = SHORTCUT_TABLE.map((row) => row.action);
    expect(new Set(actions).size).toBe(actions.length);
    expect(actions).toEqual([
      "undo",
      "redo",
      "copy",
      "cut",
      "paste",
      "duplicate",
      "selectAll",
      "find",
      "replace",
      "group",
      "ungroup",
      "delete",
      "escape",
    ]);
  });
});

describe("matchDocumentShortcut", () => {
  it("saves with Mod+S and saves as with Mod+Shift+S (#470)", () => {
    expect(matchDocumentShortcut(key("s", { ctrlKey: true }))).toBe("save");
    expect(matchDocumentShortcut(key("S", { metaKey: true }))).toBe("save");
    expect(matchDocumentShortcut(key("s", { ctrlKey: true, shiftKey: true }))).toBe("saveAs");
    expect(matchDocumentShortcut(key("S", { metaKey: true, shiftKey: true }))).toBe("saveAs");
  });

  it("keeps the other file chords shift-insensitive", () => {
    expect(matchDocumentShortcut(key("o", { ctrlKey: true }))).toBe("open");
    expect(matchDocumentShortcut(key("o", { ctrlKey: true, shiftKey: true }))).toBe("open");
    expect(matchDocumentShortcut(key("p", { metaKey: true }))).toBe("print");
    expect(matchDocumentShortcut(key("p", { metaKey: true, shiftKey: true }))).toBe("print");
  });

  it("leaves Alt and unmodified keys alone", () => {
    expect(matchDocumentShortcut(key("s", { ctrlKey: true, altKey: true }))).toBeNull();
    expect(matchDocumentShortcut(key("s"))).toBeNull();
    expect(matchDocumentShortcut(key("a", { ctrlKey: true }))).toBeNull();
    expect(matchDocumentShortcut({ key: "" })).toBeNull();
  });
});

describe("shortcut tables (#470)", () => {
  it("documents Save As beside Save, not instead of it", () => {
    const actions = DOCUMENT_SHORTCUT_TABLE.map((row) => row.action);
    expect(actions).toContain("save");
    expect(actions).toContain("saveAs");
    expect(new Set(actions).size).toBe(actions.length);
  });

  it("gives every view action one row each", () => {
    const actions = VIEW_SHORTCUT_TABLE.map((row) => row.action);
    // `togglePreview` (Preview Mode, W) lives in the view table beside the zoom chords (#479).
    expect(actions).toEqual(["zoomIn", "zoomOut", "zoomReset", "togglePreview"]);
    expect(new Set(actions).size).toBe(actions.length);
  });

  it("renders a View group in the in-app sheet", () => {
    const groups = shortcutGroups();
    const view = groups.find((group) => group.id === "view");
    expect(view, "the in-app sheet has no View group").toBeDefined();
    expect(view?.rows.map((row) => row.id)).toEqual([
      "zoomIn",
      "zoomOut",
      "zoomReset",
      "togglePreview",
    ]);

    // Every live action appears in exactly one group, so the dialog advertises each binding once.
    const ids = groups.flatMap((group) => group.rows.map((row) => row.id));
    expect(new Set(ids).size).toBe(ids.length);
  });
});
