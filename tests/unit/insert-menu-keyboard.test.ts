/**
 * Insert menu keyboard pattern (issue #436, audit item A14).
 *
 * `docs/ACCESSIBILITY.md` recorded that the Insert menu declared `role="menu"` /
 * `aria-haspopup="menu"` while implementing none of the WAI-ARIA menu button pattern, because the
 * pattern built for the File menu was not shared with it. The fix shares it: `useMenuButton` applies
 * the pure rules of `fileMenuKeyboard.ts` to both menus, so there is one implementation and neither
 * menu can drift from the other.
 *
 * The suite runs in vitest's `node` environment (the repo has no jsdom), so no DOM key event is
 * driven. The two halves that carry the rule are pinned directly:
 *
 *  - the pure decisions against the Insert menu's own item list — thirteen enabled items, so the open
 *    targets, the wrap at index 12, `Home`/`End`, the disabled skip and the close-time focus rule;
 *  - the source contract on `InsertMenu`: the trigger and the menu container carry the shared
 *    handlers and refs, every item gets the roving `tabIndex`, and the menu takes its state from the
 *    hook (so no second copy of the key logic exists to disagree with it).
 *
 * The contract check is written as a list of requirements so it can be fed a crippled copy of the
 * component as a negative control: a contract that cannot fail is not a contract.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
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
 * The Insert menu's items: the nine `INSERT_ITEMS` kinds (text, image, rect, ellipse, line, arrow,
 * polygon, star, table) followed by QR Code, Page Border, Page Parts and Icon.
 */
const INSERT_ITEM_COUNT = 13;
const ALL_ENABLED: boolean[] = Array.from({ length: INSERT_ITEM_COUNT }, () => true);

/** Closed menu with every item enabled. */
function closed(enabled: boolean[] = ALL_ENABLED): MenuKeyState {
  return { open: false, enabled, activeIndex: -1 };
}

/** Open menu whose active (roving `tabIndex={0}`) item is `activeIndex`. */
function open(activeIndex: number, enabled: boolean[] = ALL_ENABLED): MenuKeyState {
  return { open: true, enabled, activeIndex };
}

/** The `InsertMenu` function body, so an assertion cannot match some other component's handler. */
function insertMenuSource(): string {
  const start = toolbar.indexOf("function InsertMenu(");
  if (start < 0) throw new Error("Toolbar.tsx no longer declares InsertMenu");
  // Bounded by the NEXT top-level declaration, not by one chosen name: the toolbar file now holds the
  // View and Tools popovers between InsertMenu and the exported Toolbar (#582), and the old
  // name-based end marker swallowed both, so every "not to contain" assertion below matched another
  // component's markup instead of the Insert menu's.
  const next = /^function |^export function /m.exec(toolbar.slice(start + 1));
  if (next === null) throw new Error("Toolbar.tsx declares nothing after InsertMenu");
  return toolbar.slice(start, start + 1 + next.index);
}

/** Requirements the Insert menu's source must meet to honour `aria-haspopup="menu"`. */
function insertMenuContractViolations(source: string): string[] {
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
    ["itemCount: INSERT_MENU_ITEM_COUNT", "the closed menu has no item count to walk"],
    ["activeIndex={activeIndex}", "items do not receive the roving index"],
    ["index={index}", "the INSERT_ITEMS map does not feed the roving index"],
  ];
  return required.filter(([needle]) => !source.includes(needle)).map(([, label]) => label);
}

describe("opening the Insert menu from the trigger (#40 A14)", () => {
  it("opens on the first enabled item with Enter, Space and ArrowDown", () => {
    for (const key of ["Enter", " ", "ArrowDown"]) {
      expect(resolveMenuKey(key, closed())).toEqual({ kind: "open", index: 0 });
    }
  });

  it("opens on the last item with ArrowUp, which is the last dialog launcher", () => {
    expect(resolveMenuKey("ArrowUp", closed())).toEqual({ kind: "open", index: 12 });
  });

  it("skips a disabled item at whichever end the press came from", () => {
    const disabledEnds = ALL_ENABLED.map((_, index) => index !== 0 && index !== 12);
    expect(resolveMenuKey("ArrowDown", closed(disabledEnds))).toEqual({ kind: "open", index: 1 });
    expect(resolveMenuKey("ArrowUp", closed(disabledEnds))).toEqual({ kind: "open", index: 11 });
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

describe("moving inside the Insert menu (#40 A14)", () => {
  it("steps one item down and up across the insert kinds and the launchers", () => {
    // Item 8 is Table (3 × 3), item 9 is QR Code: the roving index crosses the two halves of the
    // menu without caring that one half is data-driven.
    expect(resolveMenuKey("ArrowDown", open(8))).toEqual({ kind: "focus", index: 9 });
    expect(resolveMenuKey("ArrowUp", open(9))).toEqual({ kind: "focus", index: 8 });
    expect(resolveMenuKey("ArrowDown", open(0))).toEqual({ kind: "focus", index: 1 });
  });

  it("wraps at both ends of the thirteen items", () => {
    expect(resolveMenuKey("ArrowDown", open(12))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("ArrowUp", open(0))).toEqual({ kind: "focus", index: 12 });
  });

  it("jumps to the ends with Home and End", () => {
    expect(resolveMenuKey("Home", open(7))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("End", open(7))).toEqual({ kind: "focus", index: 12 });
  });

  it("skips disabled items in both directions", () => {
    // Items 1 and 10 cannot take focus: the walk is 0 → 2 → … → 9 → 11 → 12 → 0.
    const enabled = ALL_ENABLED.map((_, index) => index !== 1 && index !== 10);

    expect(resolveMenuKey("ArrowDown", open(0, enabled))).toEqual({ kind: "focus", index: 2 });
    expect(resolveMenuKey("ArrowDown", open(9, enabled))).toEqual({ kind: "focus", index: 11 });
    expect(resolveMenuKey("ArrowUp", open(11, enabled))).toEqual({ kind: "focus", index: 9 });
    expect(resolveMenuKey("ArrowUp", open(2, enabled))).toEqual({ kind: "focus", index: 0 });

    // `End` lands on the last item that can take focus, not on the disabled one beside it.
    expect(
      resolveMenuKey(
        "End",
        open(
          0,
          ALL_ENABLED.map((_, i) => i !== 12),
        ),
      ),
    ).toEqual({
      kind: "focus",
      index: 11,
    });
  });

  it("enters at the right end when no item is active yet", () => {
    expect(resolveMenuKey("ArrowDown", open(-1))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("ArrowUp", open(-1))).toEqual({ kind: "focus", index: 12 });
  });
});

describe("closing the Insert menu (#40 A14)", () => {
  it("closes on Escape and on Tab", () => {
    expect(resolveMenuKey("Escape", open(4))).toEqual({ kind: "close", refocusTrigger: true });
    expect(resolveMenuKey("Tab", open(4))).toEqual({ kind: "close", refocusTrigger: true });
  });

  it("returns focus to the trigger for Escape, Tab and item activation", () => {
    for (const source of ["escape", "tab", "activate"] as const) {
      expect(menuCloseRefocusesTrigger(source, false)).toBe(true);
    }
  });

  it("hands every insert an activate-close, so focus never falls to <body>", () => {
    const source = insertMenuSource();
    // Every item is a `selectItem(...)`, which is the activate path — never a bare `setOpen(false)`.
    expect(source).not.toContain("setOpen(");
    // One `selectItem(...)` per launcher plus the one inside the `INSERT_ITEMS` map.
    expect(source.match(/selectItem\(/g) ?? []).toHaveLength(5);
  });
});

describe("roving tabIndex over the Insert items (#40 A14)", () => {
  it("puts exactly one of the thirteen items in the tab order", () => {
    const tabIndexes = ALL_ENABLED.map((_, index) => menuRovingTabIndex(index, 9));
    expect(tabIndexes.filter((value) => value === 0)).toHaveLength(1);
    expect(tabIndexes[9]).toBe(0);
    expect(tabIndexes.filter((value) => value === -1)).toHaveLength(12);
  });

  it("leaves no item in the tab order while nothing is active", () => {
    expect(ALL_ENABLED.map((_, index) => menuRovingTabIndex(index, -1))).toEqual(
      ALL_ENABLED.map(() => -1),
    );
  });
});

describe("InsertMenu wires the pattern to the rendered elements (#40 A14)", () => {
  it("meets every requirement of the menu button contract", () => {
    expect(insertMenuContractViolations(insertMenuSource())).toEqual([]);
  });

  it("has a contract that fails when the wiring is removed (negative control)", () => {
    const source = insertMenuSource();
    const crippled = source
      .replace("onKeyDown={onMenuKeyDown}", "")
      .replace("onKeyDown={onTriggerKeyDown}", "")
      .replace("useMenuButton({", "");

    const violations = insertMenuContractViolations(crippled);
    expect(violations).toContain("the trigger ignores ArrowDown/ArrowUp/Escape");
    expect(violations).toContain("the open menu ignores the arrow keys");
    expect(violations).toContain("the menu does not use the shared implementation");
    // The untouched source has none of them, so the check discriminates rather than always passing.
    expect(insertMenuContractViolations(source)).toHaveLength(0);
  });

  it("gets the roving tabIndex from the shared item, not from per-item rewrites", () => {
    // The menu renders `MenuItemButton` (which owns `tabIndex={menuRovingTabIndex(...)}`), not raw
    // buttons: a raw `<button role="menuitem">` here is exactly the state the audit item found.
    const source = insertMenuSource();
    expect(toolbar).toContain("tabIndex={menuRovingTabIndex(index, activeIndex)}");
    expect(source).not.toContain('role="menuitem"');
    expect(source.match(/<MenuItemButton\b/g) ?? []).toHaveLength(5);
  });

  it("numbers every item exactly once, in DOM order", () => {
    const source = insertMenuSource();
    // Four explicit launchers at 9..12 plus the `index={index}` the INSERT_ITEMS map supplies.
    for (let index = 9; index < INSERT_ITEM_COUNT; index += 1) {
      expect(source).toContain(`index={${index}}`);
    }
    expect(source).toContain("{INSERT_ITEMS.map((item, index) => (");
    // The closed-state count and the rendered items must stay in one place.
    expect(toolbar).toContain("const INSERT_MENU_ITEM_COUNT = INSERT_ITEMS.length + 4;");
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
    const source = insertMenuSource();
    for (const testId of [
      "insert-menu",
      "insert-menu-items",
      "insert-image-input",
      "insert-qr-code",
      "insert-page-border",
      "insert-page-parts",
      "insert-icon",
    ]) {
      expect(source).toContain(`"${testId}"`);
    }
    for (const item of [
      "insert-text",
      "insert-image",
      "insert-rect",
      "insert-ellipse",
      "insert-line",
      "insert-arrow",
      "insert-polygon",
      "insert-star",
      "insert-table",
    ]) {
      expect(toolbar).toContain(`"${item}"`);
    }
  });
});
