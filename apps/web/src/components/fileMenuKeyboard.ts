/**
 * Keyboard decisions for a WAI-ARIA menu button (issue #436, audit item A14).
 *
 * Both toolbar menus — the File menu and the Insert menu — are menu buttons: `aria-haspopup="menu"`
 * on the trigger promises that `ArrowDown` / `ArrowUp` move between `role="menuitem"` items, that
 * `Home`/`End` jump to the ends, and that `Escape` closes and hands focus back to the trigger. Those
 * rules are pure decisions here so `tests/unit/file-menu-keyboard.test.ts` and
 * `tests/unit/insert-menu-keyboard.test.ts` can pin them without a DOM — the repo's vitest
 * environment is `node` and jsdom is not a dependency — while `useMenuButton` (the one component-side
 * caller) only applies what this module returns. Nothing here is File-menu specific, deliberately:
 * a second menu that needs its own copy of these rules is a menu that will drift.
 *
 * Two rules are load-bearing and easy to get wrong:
 *  - a disabled item is *skipped*, never a focus destination, and the wrap counts enabled items only,
 *    so a busy menu with every item disabled yields no action at all rather than an index into a
 *    button that cannot take focus;
 *  - every close is a focus decision. A close that leaves focus on a removed menu item drops it on
 *    `<body>` and a screen-reader user loses their place, so the caller is told whether to return
 *    focus to the trigger (`menuCloseRefocusesTrigger`).
 */

/** What one key press asks the menu to do. `null` means the key is not the menu's to handle. */
export type MenuKeyAction =
  | { readonly kind: "open"; readonly index: number }
  | { readonly kind: "focus"; readonly index: number }
  | { readonly kind: "close"; readonly refocusTrigger: boolean };

/** The rendered state of the menu, as the component already knows it. */
export interface MenuKeyState {
  readonly open: boolean;
  /** One flag per `role="menuitem"`, in DOM order. `true` = enabled (can take focus). */
  readonly enabled: readonly boolean[];
  /** Index of the item that currently holds roving `tabIndex={0}`, or `-1` for none. */
  readonly activeIndex: number;
}

/** Indices of the items that can take focus, in DOM order. */
export function enabledIndexes(enabled: readonly boolean[]): number[] {
  return enabled.flatMap((isEnabled, index) => (isEnabled ? [index] : []));
}

/**
 * The enabled item one step (`1` down, `-1` up) from `fromIndex`, wrapping at either end.
 *
 * `fromIndex` is the *item* index, not a position in the enabled list, so an item that just became
 * disabled cannot push the walk out of bounds: the step finds the next enabled neighbour past it and
 * wraps to the edge it came from. `-1` (no active item) therefore enters at the first item going
 * down and the last going up. Callers pass a non-empty `enabled` list.
 */
function step(enabled: readonly number[], fromIndex: number, direction: 1 | -1): number {
  if (direction === 1) {
    const next = enabled.find((index) => index > fromIndex);
    return next ?? enabled[0]!;
  }
  for (let at = enabled.length - 1; at >= 0; at -= 1) {
    const index = enabled[at]!;
    if (index < fromIndex) return index;
  }
  return enabled[enabled.length - 1]!;
}

/**
 * Resolve one key press. `Enter`/`Space`/`ArrowDown` open on the first enabled item, `ArrowUp` on
 * the last; while open the arrows wrap through enabled items, `Home`/`End` reach the ends, and
 * `Escape`/`Tab` close. `Tab` returns focus to the trigger *before* the browser moves on, so the
 * press leaves from there instead of from an item that is about to be unmounted.
 */
export function resolveMenuKey(key: string, state: MenuKeyState): MenuKeyAction | null {
  const enabled = enabledIndexes(state.enabled);
  if (enabled.length === 0) return null;

  const last = enabled.length - 1;

  if (!state.open) {
    if (key === "Enter" || key === " " || key === "ArrowDown") {
      return { kind: "open", index: enabled[0]! };
    }
    if (key === "ArrowUp") return { kind: "open", index: enabled[last]! };
    return null;
  }

  switch (key) {
    case "ArrowDown":
      return { kind: "focus", index: step(enabled, state.activeIndex, 1) };
    case "ArrowUp":
      return { kind: "focus", index: step(enabled, state.activeIndex, -1) };
    case "Home":
      return { kind: "focus", index: enabled[0]! };
    case "End":
      return { kind: "focus", index: enabled[last]! };
    case "Escape":
    case "Tab":
      return { kind: "close", refocusTrigger: true };
    default:
      return null;
  }
}

/** Roving `tabIndex`: exactly one item is in the tab order — the active one. */
export function menuRovingTabIndex(index: number, activeIndex: number): 0 | -1 {
  return index === activeIndex ? 0 : -1;
}

/** Why the menu is closing; each reason has its own focus obligation. */
export type MenuCloseSource = "escape" | "tab" | "activate" | "pointer" | "outside";

/**
 * Whether closing must put focus back on the trigger.
 *
 * `Escape`, `Tab` and activating an item always do: the alternative is focus on a button that the
 * next render removes. A pointerdown outside the menu is subtler — the browser focuses whatever was
 * clicked, so the trigger is only the fallback for a click on something that cannot take focus; if
 * focus was never inside the menu, it is not ours to move.
 */
export function menuCloseRefocusesTrigger(
  source: MenuCloseSource,
  focusInsideMenu: boolean,
): boolean {
  switch (source) {
    case "escape":
    case "tab":
    case "activate":
    case "pointer":
      return true;
    case "outside":
      return focusInsideMenu;
  }
}
