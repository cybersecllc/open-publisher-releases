/**
 * The WAI-ARIA menu button pattern, applied to a rendered menu (issue #436, audit item A14).
 *
 * The *decisions* are pure and live in `fileMenuKeyboard.ts`; this hook is the one place that carries
 * them out against real elements — the trigger's `onKeyDown`, the menu container's `onKeyDown`, the
 * roving `tabIndex`, the focus-on-open effect, the outside-click close and the focus that every close
 * owes the trigger.
 *
 * There is exactly one copy of this wiring on purpose. A second menu that declares
 * `aria-haspopup="menu"` either shares this hook or lies about the pattern it implements: the audit
 * item that opened this work was a menu whose ARIA claimed the pattern and whose code implemented
 * none of it. `FileMenu` and `InsertMenu` in `Toolbar.tsx` both call this hook; neither re-implements
 * a key rule, so a fix here reaches both.
 *
 * The hook is deliberately unaware of *what* an item does and of *why* it is disabled: the caller
 * passes the item count (for the closed state, when the buttons are not mounted yet) and an
 * `itemEnabled` predicate, and the rendered buttons are the truth once the menu is open.
 */
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";

import { menuCloseRefocusesTrigger, resolveMenuKey } from "./fileMenuKeyboard.js";

/** The menu's shape, as the component already knows it. */
export interface MenuButtonOptions {
  /**
   * How many `role="menuitem"` buttons the menu renders, in the order the roving index counts them
   * (separators are not items). While the menu is closed those buttons are not in the DOM, so this is
   * what the hook uses to know which indices exist before it opens.
   */
  readonly itemCount: number;
  /**
   * Whether the item at `index` can take focus while the menu is *closed* — the case where the
   * rendered buttons cannot be asked. Ignored while open, where a disabled button is the truth.
   * Defaults to "always enabled", which is what a menu without disabled items wants.
   */
  readonly itemEnabled?: (index: number) => boolean;
}

/** What a menu component binds to its trigger, its menu container and its items. */
export interface MenuButton {
  readonly open: boolean;
  /** Index of the item that currently holds roving `tabIndex={0}`, or `-1` for none. */
  readonly activeIndex: number;
  /** Wraps the trigger *and* the menu: an outside pointerdown is measured against it. */
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly menuRef: RefObject<HTMLDivElement | null>;
  /** Close the menu; `refocusTrigger` is the focus decision for the reason at hand. */
  readonly closeMenu: (refocusTrigger: boolean) => void;
  /** Activate an item: focus goes home first, then the item's own action runs. */
  readonly selectItem: (action: () => void) => void;
  readonly onMenuKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  readonly onTriggerKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  readonly onTriggerClick: () => void;
}

/**
 * Apply the menu button pattern to one menu.
 *
 * The caller renders `ref={containerRef}` on the wrapper, `ref={triggerRef}` and
 * `onKeyDown={onTriggerKeyDown}` / `onClick={onTriggerClick}` on the trigger, `ref={menuRef}` and
 * `onKeyDown={onMenuKeyDown}` on the `role="menu"` container, and `tabIndex={menuRovingTabIndex(
 * index, activeIndex)}` on every item.
 */
export function useMenuButton(options: MenuButtonOptions): MenuButton {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  /** The item the next open must focus; it does not exist until the open render has happened. */
  const openFocusIndex = useRef(-1);

  /** The rendered `role="menuitem"` elements in DOM order — the order the roving index counts. */
  const menuItems = (): HTMLButtonElement[] =>
    Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);

  /**
   * One flag per item, `true` = enabled. While the menu is open the rendered buttons are the truth
   * (a disabled one cannot take focus); while it is closed they are not in the DOM yet, so the
   * caller's `itemEnabled` decides.
   */
  const availability = (): boolean[] =>
    menuRef.current === null
      ? Array.from(
          { length: options.itemCount },
          (_, index) => options.itemEnabled?.(index) ?? true,
        )
      : menuItems().map((item) => !item.disabled);

  /**
   * Close the menu. `refocusTrigger` is the focus decision `menuCloseRefocusesTrigger` makes for the
   * reason at hand; when it is true the trigger is focused *before* the items unmount, so focus never
   * falls to `<body>`.
   */
  const closeMenu = (refocusTrigger: boolean) => {
    if (refocusTrigger) triggerRef.current?.focus();
    setOpen(false);
    setActiveIndex(-1);
  };

  /**
   * Apply one key press to the menu (WAI-ARIA menu pattern, #436). `resolveMenuKey` owns every
   * decision; this only carries it out.
   */
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const action = resolveMenuKey(event.key, { open, enabled: availability(), activeIndex });
    if (action === null) return;
    switch (action.kind) {
      case "open": {
        event.preventDefault();
        openFocusIndex.current = action.index;
        setActiveIndex(action.index);
        setOpen(true);
        return;
      }
      case "focus": {
        event.preventDefault();
        setActiveIndex(action.index);
        menuItems()[action.index]?.focus();
        return;
      }
      case "close": {
        // Escape is the menu's press to consume; `Tab` is left to the browser, which moves on from
        // the trigger this focus returns to.
        if (event.key === "Escape") event.preventDefault();
        closeMenu(action.refocusTrigger);
        return;
      }
    }
  };

  /**
   * The trigger's own keys *except* `Enter`/`Space`: a native button already activates on those, and
   * the click below opens on the first enabled item, which is the same result without consuming the
   * press twice.
   */
  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Enter" || event.key === " ") return;
    onMenuKeyDown(event);
  };

  const onTriggerClick = () => {
    if (open) {
      closeMenu(menuCloseRefocusesTrigger("pointer", false));
      return;
    }
    // A click is also what `Enter`/`Space` deliver: open on the first enabled item.
    const first = resolveMenuKey("Enter", { open: false, enabled: availability(), activeIndex });
    const index = first?.kind === "open" ? first.index : -1;
    openFocusIndex.current = index;
    setActiveIndex(index);
    setOpen(true);
  };

  /** Activate an item: focus goes home first, then the item's own action runs. */
  const selectItem = (action: () => void) => {
    closeMenu(menuCloseRefocusesTrigger("activate", true));
    action();
  };

  // Focus the item an open-by-keyboard chose, once that item exists.
  useEffect(() => {
    if (!open) return;
    const index = openFocusIndex.current;
    openFocusIndex.current = -1;
    if (index < 0) return;
    menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[index]?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (containerRef.current?.contains(event.target as Node)) return;
      // A click on another control focuses it; a click on nothing must not leave focus on `<body>`.
      const focusInsideMenu = menuRef.current?.contains(document.activeElement) ?? false;
      closeMenu(menuCloseRefocusesTrigger("outside", focusInsideMenu));
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      closeMenu(menuCloseRefocusesTrigger("escape", true));
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return {
    open,
    activeIndex,
    containerRef,
    triggerRef,
    menuRef,
    closeMenu,
    selectItem,
    onMenuKeyDown,
    onTriggerKeyDown,
    onTriggerClick,
  };
}
