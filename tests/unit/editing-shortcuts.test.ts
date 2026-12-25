/**
 * Shortcut matching (issue #30). The matcher is pure data in / data out, so every rule the editor
 * promises can be pinned here: modifier mapping, the redo aliases, and — most importantly — that a
 * focused text field keeps the keys it owns.
 */
import { describe, expect, it } from "vitest";

import {
  SHORTCUT_TABLE,
  isTextEntryTarget,
  matchEditingShortcut,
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
    expect(matchEditingShortcut(key("a", { ctrlKey: true }))).toBeNull();
    expect(matchEditingShortcut(key("s", { ctrlKey: true }))).toBeNull();
    expect(matchEditingShortcut(key("Enter"))).toBeNull();
    expect(matchEditingShortcut(key("Shift"))).toBeNull();
    expect(matchEditingShortcut({ key: "" })).toBeNull();
    expect(matchEditingShortcut(key("z", { ctrlKey: true, altKey: true }))).toBeNull();
    expect(matchEditingShortcut(key("d", { ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(matchEditingShortcut(key("Delete", { shiftKey: true }))).toBeNull();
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
      "group",
      "ungroup",
      "delete",
      "escape",
    ]);
  });
});
