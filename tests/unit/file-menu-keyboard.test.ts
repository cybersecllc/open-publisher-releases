/**
 * File menu keyboard pattern (issue #436, audit item A14).
 *
 * `docs/ACCESSIBILITY.md` recorded that the File menu declared `role="menu"` and `aria-haspopup="menu"`
 * but implemented none of the WAI-ARIA menu button pattern: opening left focus on the trigger, the
 * arrows did nothing, `Escape` closed without returning focus, and activating an item dropped focus on
 * `<body>`. The fix is `apps/web/src/components/fileMenuKeyboard.ts`, whose decisions `FileMenu` in
 * `Toolbar.tsx` applies.
 *
 * The suite runs in vitest's `node` environment and jsdom is not a dependency (the repo's stated
 * position, see `tests/a11y-canvas-keyboard.test.ts`), so no DOM key event is driven. The two halves
 * that carry the rule are pinned directly instead:
 *
 *  - every decision — the open target in both directions, the wrapping walk over *enabled* items,
 *    `Home`/`End`, the disabled skip, and whether a close returns focus to the trigger;
 *  - the source contract that `FileMenu` wires those decisions to the trigger and the menu, because a
 *    pure rule nothing calls is the defect this audit item was. Comment the `onKeyDown` wiring out of
 *    the component and this file goes red.
 *
 * Since #436 the wiring is shared: `useMenuButton` applies the rules for *both* the File and the
 * Insert menu (see `insert-menu-keyboard.test.ts`), so the assertions about the focus-on-open effect
 * and the close-time focus target point at the hook — the File menu's own contract is that it calls
 * that hook and keeps its `data-testid`s, not that it re-implements the pattern.
 *
 * What this file cannot prove — that the browser's key event reaches the handler and that the item
 * really takes focus — is named rather than implied; `editor-shell.spec.ts` in the Playwright lane is
 * the browser half.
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
/** The shared implementation both menus apply — the rules' only callers. */
const menuButton = readFileSync(
  path.join(root, "apps", "web", "src", "components", "useMenuButton.ts"),
  "utf8",
);

/** The eight items the menu renders, all enabled while the document is idle. */
const ALL_ENABLED: boolean[] = [true, true, true, true, true, true, true, true];

/** Closed menu with every item enabled. */
function closed(enabled: boolean[] = ALL_ENABLED): MenuKeyState {
  return { open: false, enabled, activeIndex: -1 };
}

/** Open menu whose active (roving `tabIndex={0}`) item is `activeIndex`. */
function open(activeIndex: number, enabled: boolean[] = ALL_ENABLED): MenuKeyState {
  return { open: true, enabled, activeIndex };
}

/** The `FileMenu` function body, so an assertion cannot match some other component's handler. */
function fileMenuSource(): string {
  const start = toolbar.indexOf("function FileMenu(");
  if (start < 0) throw new Error("Toolbar.tsx no longer declares FileMenu");
  const end = toolbar.indexOf("\nfunction ", start + 1);
  return toolbar.slice(start, end < 0 ? undefined : end);
}

describe("opening the File menu from the trigger (#40 A14)", () => {
  it("opens on the first enabled item with Enter, Space and ArrowDown", () => {
    for (const key of ["Enter", " ", "ArrowDown"]) {
      expect(resolveMenuKey(key, closed())).toEqual({ kind: "open", index: 0 });
    }
  });

  it("opens on the last enabled item with ArrowUp", () => {
    expect(resolveMenuKey("ArrowUp", closed())).toEqual({ kind: "open", index: 7 });
  });

  it("skips a disabled item at whichever end the press came from", () => {
    const disabledEnds = [false, true, true, true, true, true, true, false];
    expect(resolveMenuKey("ArrowDown", closed(disabledEnds))).toEqual({ kind: "open", index: 1 });
    expect(resolveMenuKey("ArrowUp", closed(disabledEnds))).toEqual({ kind: "open", index: 6 });
  });

  it("does nothing at all when every item is disabled (a busy document)", () => {
    const busy = ALL_ENABLED.map(() => false);
    for (const key of ["Enter", " ", "ArrowDown", "ArrowUp", "Home", "End"]) {
      expect(resolveMenuKey(key, closed(busy))).toBeNull();
      expect(resolveMenuKey(key, open(-1, busy))).toBeNull();
    }
  });

  it("leaves other keys to the page", () => {
    for (const key of ["Tab", "Escape", "a", "PageDown", "ArrowLeft"]) {
      expect(resolveMenuKey(key, closed())).toBeNull();
    }
  });
});

describe("moving inside the File menu (#40 A14)", () => {
  it("steps one item down and up", () => {
    expect(resolveMenuKey("ArrowDown", open(0))).toEqual({ kind: "focus", index: 1 });
    expect(resolveMenuKey("ArrowUp", open(3))).toEqual({ kind: "focus", index: 2 });
  });

  it("wraps at both ends", () => {
    expect(resolveMenuKey("ArrowDown", open(7))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("ArrowUp", open(0))).toEqual({ kind: "focus", index: 7 });
  });

  it("jumps to the ends with Home and End", () => {
    expect(resolveMenuKey("Home", open(4))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("End", open(2))).toEqual({ kind: "focus", index: 7 });
  });

  it("skips disabled items in both directions", () => {
    // Items 1 and 5 are disabled: the walk is 0 → 2 → 3 → 4 → 6 → 7 → 0.
    const enabled = ALL_ENABLED.map((_, index) => index !== 1 && index !== 5);

    expect(resolveMenuKey("ArrowDown", open(0, enabled))).toEqual({ kind: "focus", index: 2 });
    expect(resolveMenuKey("ArrowDown", open(4, enabled))).toEqual({ kind: "focus", index: 6 });
    expect(resolveMenuKey("ArrowUp", open(6, enabled))).toEqual({ kind: "focus", index: 4 });
    expect(resolveMenuKey("ArrowUp", open(2, enabled))).toEqual({ kind: "focus", index: 0 });

    // The wrap skips the disabled end too.
    expect(resolveMenuKey("ArrowDown", open(7, enabled))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("ArrowUp", open(0, enabled))).toEqual({ kind: "focus", index: 7 });

    // Home/End land on enabled items, never on the disabled ones they sit beside.
    expect(resolveMenuKey("Home", open(4, enabled))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("End", open(4, enabled))).toEqual({ kind: "focus", index: 7 });
    expect(resolveMenuKey("Home", open(4, [false, true, true]))).toEqual({
      kind: "focus",
      index: 1,
    });
    expect(resolveMenuKey("End", open(4, [true, true, false]))).toEqual({
      kind: "focus",
      index: 1,
    });
  });

  it("enters at the right end when no item is active yet", () => {
    expect(resolveMenuKey("ArrowDown", open(-1))).toEqual({ kind: "focus", index: 0 });
    expect(resolveMenuKey("ArrowUp", open(-1))).toEqual({ kind: "focus", index: 7 });
  });

  it("steps to the neighbour of an item that just became disabled", () => {
    // The active item went disabled mid-menu (the document started saving): the walk must relocate,
    // not fall out of bounds.
    expect(
      resolveMenuKey(
        "ArrowDown",
        open(
          3,
          ALL_ENABLED.map((_, i) => i !== 3),
        ),
      ),
    ).toEqual({
      kind: "focus",
      index: 4,
    });
  });
});

describe("closing the File menu (#40 A14)", () => {
  it("closes on Escape and on Tab", () => {
    expect(resolveMenuKey("Escape", open(2))).toEqual({ kind: "close", refocusTrigger: true });
    expect(resolveMenuKey("Tab", open(2))).toEqual({ kind: "close", refocusTrigger: true });
  });

  it("returns focus to the trigger for Escape, Tab and item activation", () => {
    for (const source of ["escape", "tab", "activate"] as const) {
      expect(menuCloseRefocusesTrigger(source, false)).toBe(true);
    }
  });

  it("only falls back to the trigger for an outside click that had focus in the menu", () => {
    expect(menuCloseRefocusesTrigger("outside", true)).toBe(true);
    // The browser is about to focus whatever was clicked; nothing was stolen from the menu.
    expect(menuCloseRefocusesTrigger("outside", false)).toBe(false);
    // Clicking the trigger itself is the pointer toggle: focus is already home.
    expect(menuCloseRefocusesTrigger("pointer", false)).toBe(true);
  });
});

describe("roving tabIndex (#40 A14)", () => {
  it("puts exactly one item in the tab order", () => {
    const tabIndexes = ALL_ENABLED.map((_, index) => menuRovingTabIndex(index, 4));
    expect(tabIndexes.filter((value) => value === 0)).toHaveLength(1);
    expect(tabIndexes[4]).toBe(0);
    expect(tabIndexes.filter((value) => value === -1)).toHaveLength(7);
  });

  it("leaves no item in the tab order while nothing is active", () => {
    expect(ALL_ENABLED.map((_, index) => menuRovingTabIndex(index, -1))).toEqual(
      ALL_ENABLED.map(() => -1),
    );
  });

  it("counts the enabled indices the walk uses", () => {
    expect(enabledIndexes([true, false, true, false, false, true, true, false])).toEqual([
      0, 2, 5, 6,
    ]);
  });
});

describe("FileMenu wires the pattern to the rendered elements (#40 A14)", () => {
  it("gives the trigger and the menu container the same key handler and keeps aria-haspopup", () => {
    const source = fileMenuSource();
    expect(source).toContain("onKeyDown={onTriggerKeyDown}");
    expect(source).toContain("onKeyDown={onMenuKeyDown}");
    expect(source).toContain('aria-haspopup="menu"');
    expect(source).toContain("aria-expanded={open}");
  });

  it("takes the whole pattern from the shared hook, not a private copy", () => {
    const source = fileMenuSource();
    expect(source).toContain("useMenuButton({");
    // The focus bookkeeping, the roving index and every close decision belong to the hook; if
    // FileMenu grew its own again the two menus would drift and this contract would be a lie.
    expect(source).not.toContain("openFocusIndex");
    expect(source).not.toContain("resolveMenuKey(");
    expect(source).not.toContain("document.addEventListener");
  });

  it("focuses the item an open chose once the items exist", () => {
    // The open decision cannot focus anything by itself: the items mount on the next render.
    expect(menuButton).toContain("openFocusIndex.current = action.index");
    expect(menuButton).toMatch(/menuRef\.current\?\.querySelectorAll[\s\S]*\.focus\(\)/);
  });

  it("applies the roving tabIndex to every File menu item, recent rows included", () => {
    const source = fileMenuSource();
    expect(toolbar).toContain("tabIndex={menuRovingTabIndex(index, activeIndex)}");
    // The four fixed items before Open Recent keep literal indices — New blank, New from
    // template, Open, Import Microsoft Publisher (#497) — and the recent block starts right after
    // them.
    for (let index = 0; index < 4; index += 1) {
      expect(source).toContain(`index={${index}}`);
    }
    expect(source).toContain("startIndex: FILE_MENU_LEADING_ITEMS");
    // The recent block's own rows are numbered by `recentDocumentMenuItems`, so the items after it
    // take their index from how many rows that block rendered; a literal here would collide with
    // a recent row as soon as the list is non-empty.
    for (const offset of ["", " + 1", " + 2", " + 3", " + 4"]) {
      expect(source).toContain(`index={afterRecent${offset}}`);
    }
    // The closed-menu availability table is built from these counts, so an item that does not
    // update it would let `ArrowUp` open on an index no button occupies. Keep them in one place.
    expect(toolbar).toContain("const FILE_MENU_LEADING_ITEMS = 4;");
    expect(toolbar).toContain("const FILE_MENU_TRAILING_ITEMS = 5;");
    expect(source).toContain("itemCount: afterRecent + FILE_MENU_TRAILING_ITEMS");
    // Ten literal buttons: four leading (#497 added the `.pub` import), five trailing, plus the
    // mapped recent row. The recent rows are one mapped `MenuItemButton`, which is why they are not
    // counted as literals.
    expect(source.match(/<MenuItemButton\b/g) ?? []).toHaveLength(10);
  });

  it("returns focus to the trigger on a close, before the menu unmounts", () => {
    expect(menuButton).toContain("if (refocusTrigger) triggerRef.current?.focus();");
    expect(menuButton).toContain('menuCloseRefocusesTrigger("outside"');
    expect(menuButton).toContain('menuCloseRefocusesTrigger("activate"');
    expect(menuButton).toContain('menuCloseRefocusesTrigger("escape"');
  });

  it("does not rename or drop a test id the e2e specs click", () => {
    const source = fileMenuSource();
    for (const testId of [
      "file-menu",
      "file-menu-items",
      "file-new",
      "file-new-from-template",
      "file-open",
      "file-save",
      "file-save-as",
      "file-save-template",
      "page-setup-open",
      "file-print",
    ]) {
      expect(source).toContain(`"${testId}"`);
    }
  });
});
