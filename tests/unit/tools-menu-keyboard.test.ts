/**
 * Tools menu keyboard pattern (issue #721, follows audit item A14).
 *
 * `docs/ACCESSIBILITY.md` recorded that the Tools menu declared `role="menu"` /
 * `aria-haspopup="menu"` but was the one menu button without a dedicated keyboard test: File and
 * Insert were pinned by `tests/unit/file-menu-keyboard.test.ts` and
 * `tests/unit/insert-menu-keyboard.test.ts`, while a future edit to `ToolsMenu` could drop a binding
 * and no test would notice. The Tools menu shares `useMenuButton`, and that hook applies the pure
 * rules of `fileMenuKeyboard.ts`, so this suite pins the same contract for the Tools menu's own item
 * list: four always-enabled items (Find, Check spelling, Keyboard shortcuts, Brand Kit).
 *
 * The suite runs in vitest's `node` environment (the repo has no jsdom), so no DOM key event is
 * driven. The two halves that carry the rule are pinned directly:
 *
 *  - the pure decisions against the Tools menu's item list — the open targets in both directions,
 *    the wrap at index 3, `Home`/`End`, the disabled skip a shared rule must still honour, and the
 *    close-time focus decision;
 *  - the source contract on `ToolsMenu`: the trigger and menu container carry the shared handlers
 *    and refs, every item receives the roving `tabIndex`, and the menu takes its state from the
 *    hook rather than a second copy of the key logic.
 *
 * The contract check is written as a list of requirements so it can be fed a crippled copy of the
 * component as a negative control: a contract that cannot fail is not a contract.
 *
 * What this file cannot prove — that the browser's key event reaches the handler and that the item
 * really takes focus — is the Playwright lane's job; this guards the wiring that has to exist first.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  enabledIndexes,
  menuCloseRefocusesTrigger,
  menuRovingTabIndex,
  resolveMenuKey,
  type MenuKeyState,
} from "../../apps/web/src/components/fileMenuKeyboard.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const toolbar = readFileSync(
  path.join(root, "apps", "web", "src", "components", "Toolbar.tsx"),
  "utf8",
);
const menuButton = readFileSync(
  path.join(root, "apps", "web", "src", "components", "useMenuButton.ts"),
  "utf8",
);

/**
 * The Tools menu's items, in DOM order: Find, Check spelling, Keyboard shortcuts, Brand Kit. The
 * separator between the shortcuts and Brand Kit is not a `role="menuitem"` and is not counted.
 */
const TOOLS_ITEM_COUNT = 4;
const ALL_ENABLED: boolean[] = Array.from({ length: TOOLS_ITEM_COUNT }, () => true);

/** Closed menu with every item enabled. */
function closed(enabled: boolean[] = ALL_ENABLED): MenuKeyState {
  return { open: false, enabled, activeIndex: -1 };
}

/** Open menu whose active (roving `tabIndex={0}`) item is `activeIndex`. */
function open(activeIndex: number, enabled: boolean[] = ALL_ENABLED): MenuKeyState {
  return { open: true, enabled, activeIndex };
}

/** The `ToolsMenu` function body, so an assertion cannot match some other component's handler. */
function toolsMenuSource(): string {
  const start = toolbar.indexOf("function ToolsMenu(");
  if (start < 0) throw new Error("Toolbar.tsx no longer declares ToolsMenu");
  // Bounded by the NEXT top-level declaration rather than a chosen name: ToolsMenu is followed by the
  // exported toolbar, and a name-based end marker would silently swallow whatever comes between.
  const next = /^function |^export function /m.exec(toolbar.slice(start + 1));
  if (next === null) throw new Error("Toolbar.tsx declares nothing after ToolsMenu");
  return toolbar.slice(start, start + 1 + next.index);
}

/** Requirements the Tools menu's source must meet to honour `aria-haspopup="menu"`. */
function toolsMenuContractViolations(source: string): string[] {
  const required: ReadonlyArray<readonly [string, string]> = [
    ["ref={containerRef}", "the outside-click wrapper is not measured"],
    ["ref={triggerRef}", "a close has no trigger to return focus to"],
    ["onKeyDown={onTriggerKeyDown}", "the trigger ignores ArrowDown/ArrowUp/Escape"],
    ["onClick={onTriggerClick}", "the trigger does not open on the first enabled item"],
    ['aria-haspopup="menu"', "the trigger does not declare a menu"],
    ["aria-expanded={open}", "the trigger does not report the menu's state"],
    ["ref={menuRef}", "the focus-on-open effect has no menu to focus inside"],
    ["onKeyDown={onMenuKeyDown}", "the open menu ignores the arrow keys"],
    ["useMenuButton({", "the menu does not use the shared implementation"],
    ["itemCount: TOOLS_MENU_ITEM_COUNT", "the closed menu has no item count to walk"],
    ["activeIndex={activeIndex}", "items do not receive the roving index"],
  ];
  return required.filter(([needle]) => !source.includes(needle)).map(([, label]) => label);
}

describe("opening the Tools menu from the trigger (#721)", () => {
  it("opens on the first enabled item with Enter, Space and ArrowDown", () => {
    for (const key of ["Enter", " ", "ArrowDown"]) {
      expect(resolveMenuKey(key, closed())).toEqual({ kind: "open", index: 0 });
    }
  });

  it("opens on the last item with ArrowUp, which is Brand Kit", () => {
    expect(resolveMenuKey("ArrowUp", closed())).toEqual({ kind: "open", index: 3 });
  });

  it("skips a disabled item at whichever end the press came from", () => {
    const disabledEnds = [false, true, true, false];
    expect(resolveMenuKey("ArrowDown", closed(disabledEnds))).toEqual({ kind: "open", index: 1 });
    expect(resolveMenuKey("ArrowUp", closed(disabledEnds))).toEqual({ kind: "open", index: 2 });
  });

  it("does nothing at all when no item can take focus", () => {
    const none = ALL_ENABLED.map(() => false);
    for (const key of ["Enter", " ", "ArrowDown", "ArrowUp", "Home", "End"]) {
      expect(resolveMenuKey(key, closed(none))).toBeNull();
      expect(resolveMenuKey(key, open(-1, none))).toBeNull();
    }
  });

  it("leaves other keys to the page", () => {
    for (const key of ["Tab", "Escape", "a", "PageDown", "ArrowLeft"]) {
      expect(resolveMenuKey(key, closed())).toBeNull();
    }
  });
});

describe("moving inside the Tools menu (#721)", () => {
  it("steps one item down and up", () => {
    expect(resolveMenuKey("ArrowDown", open(0))).toEqual({ kind: "focus", index: 1 });
    expect(resolveMenuKey("ArrowDown", open(1))).toEqual({ kind: "focus", index: 2 });
    expect(resolveMenuKey("ArrowUp", open(2))).toEqual({ kind: "focus", index: 1 });
  });

  it("wraps at both ends of the four items", () => {
    expect(resolveMenuKey("ArrowDown", open(3))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("ArrowUp", open(0))).toEqual({ kind: "focus", index: 3 });
  });

  it("jumps to the ends with Home and End", () => {
    expect(resolveMenuKey("Home", open(2))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("End", open(1))).toEqual({ kind: "focus", index: 3 });
  });

  it("skips disabled items in both directions", () => {
    // Items 1 and 2 cannot take focus: the walk is 0 → 3 → 0.
    const enabled = ALL_ENABLED.map((_, index) => index !== 1 && index !== 2);

    expect(resolveMenuKey("ArrowDown", open(0, enabled))).toEqual({ kind: "focus", index: 3 });
    expect(resolveMenuKey("ArrowUp", open(3, enabled))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("ArrowDown", open(3, enabled))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("ArrowUp", open(0, enabled))).toEqual({ kind: "focus", index: 3 });

    // `Home`/`End` land on the enabled ends, never on the disabled item beside them.
    expect(resolveMenuKey("Home", open(3, [false, true, true, true]))).toEqual({
      kind: "focus",
      index: 1,
    });
    expect(resolveMenuKey("End", open(0, [true, true, true, false]))).toEqual({
      kind: "focus",
      index: 2,
    });
  });

  it("enters at the right end when no item is active yet", () => {
    expect(resolveMenuKey("ArrowDown", open(-1))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("ArrowUp", open(-1))).toEqual({ kind: "focus", index: 3 });
  });

  it("reaches all four items in one pass of ArrowDown from the first", () => {
    const visited: number[] = [];
    let index = 0;
    for (let step = 0; step < TOOLS_ITEM_COUNT; step += 1) {
      visited.push(index);
      const action = resolveMenuKey("ArrowDown", open(index));
      if (action?.kind !== "focus") throw new Error("ArrowDown stopped moving inside the menu");
      index = action.index;
    }
    expect(visited).toEqual([0, 1, 2, 3]);
    // Four presses bring the walk back to the first item — the loop covers the whole menu.
    expect(index).toBe(0);
  });
});

describe("closing the Tools menu (#721)", () => {
  it("closes on Escape and on Tab", () => {
    expect(resolveMenuKey("Escape", open(2))).toEqual({ kind: "close", refocusTrigger: true });
    expect(resolveMenuKey("Tab", open(2))).toEqual({ kind: "close", refocusTrigger: true });
  });

  it("returns focus to the trigger for Escape, Tab and item activation", () => {
    for (const source of ["escape", "tab", "activate"] as const) {
      expect(menuCloseRefocusesTrigger(source, false)).toBe(true);
    }
  });

  it("hands every Tools item an activate-close, so focus never falls to <body>", () => {
    const source = toolsMenuSource();
    // Every item is a `selectItem(...)`, which is the activate path — never a bare `setOpen(false)`.
    expect(source).not.toContain("setOpen(");
    expect(source.match(/selectItem\(/g) ?? []).toHaveLength(4);
  });
});

describe("roving tabIndex over the Tools items (#721)", () => {
  it("puts exactly one of the four items in the tab order", () => {
    const tabIndexes = ALL_ENABLED.map((_, index) => menuRovingTabIndex(index, 2));
    expect(tabIndexes.filter((value) => value === 0)).toHaveLength(1);
    expect(tabIndexes[2]).toBe(0);
    expect(tabIndexes.filter((value) => value === -1)).toHaveLength(3);
  });

  it("leaves no item in the tab order while nothing is active", () => {
    expect(ALL_ENABLED.map((_, index) => menuRovingTabIndex(index, -1))).toEqual(
      ALL_ENABLED.map(() => -1),
    );
  });

  it("counts every item so the closed menu can walk them", () => {
    expect(enabledIndexes(ALL_ENABLED)).toEqual([0, 1, 2, 3]);
  });
});

describe("ToolsMenu wires the pattern to the rendered elements (#721)", () => {
  it("meets every requirement of the menu button contract", () => {
    expect(toolsMenuContractViolations(toolsMenuSource())).toEqual([]);
  });

  it("has a contract that fails when the wiring is removed (negative control)", () => {
    const source = toolsMenuSource();
    const crippled = source
      .replace("onKeyDown={onMenuKeyDown}", "")
      .replace("onKeyDown={onTriggerKeyDown}", "")
      .replace("useMenuButton({", "");

    const violations = toolsMenuContractViolations(crippled);
    expect(violations).toContain("the trigger ignores ArrowDown/ArrowUp/Escape");
    expect(violations).toContain("the open menu ignores the arrow keys");
    expect(violations).toContain("the menu does not use the shared implementation");
    // The untouched source has none of them, so the check discriminates rather than always passing.
    expect(toolsMenuContractViolations(source)).toHaveLength(0);
  });

  it("gets the roving tabIndex from the shared item, not from per-item rewrites", () => {
    // The menu renders `MenuItemButton` (which owns `tabIndex={menuRovingTabIndex(...)}`), not raw
    // buttons: a raw `<button role="menuitem">` here is exactly the state A14 found in other menus.
    const source = toolsMenuSource();
    expect(toolbar).toContain("tabIndex={menuRovingTabIndex(index, activeIndex)}");
    expect(source).not.toContain('role="menuitem"');
    expect(source.match(/<MenuItemButton\b/g) ?? []).toHaveLength(4);
  });

  it("numbers all four items exactly once, in DOM order", () => {
    const source = toolsMenuSource();
    for (let index = 0; index < TOOLS_ITEM_COUNT; index += 1) {
      expect(source).toContain(`index={${index}}`);
    }
    // The closed-state count and the rendered items must stay in one place.
    expect(toolbar).toContain("const TOOLS_MENU_ITEM_COUNT = 4;");
  });

  it("focuses the item an open chose once the items exist", () => {
    // The open decision cannot focus anything by itself: the items mount on the next render, so the
    // focus is applied by the shared hook's effect.
    expect(menuButton).toContain("openFocusIndex.current = action.index");
    expect(menuButton).toMatch(/menuRef\.current\?\.querySelectorAll[\s\S]*\.focus\(\)/);
  });

  it("returns focus to the trigger on a close, before the menu unmounts", () => {
    expect(menuButton).toContain("if (refocusTrigger) triggerRef.current?.focus();");
    expect(menuButton).toContain('menuCloseRefocusesTrigger("escape"');
    expect(menuButton).toContain('menuCloseRefocusesTrigger("activate"');
  });

  it("keeps the trigger and menu identifiers the e2e specs click", () => {
    const source = toolsMenuSource();
    for (const testId of [
      "tools-menu",
      "tools-menu-items",
      "find-replace-open",
      "spellcheck-open",
      "shortcuts-open",
      "brand-kit-open",
    ]) {
      expect(source).toContain(`"${testId}"`);
    }
  });
});
