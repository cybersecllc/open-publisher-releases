import { useEffect, type RefObject } from "react";

/**
 * Focus management for the shell's modal dialogs (#40, audit item A10).
 *
 * `role="dialog" aria-modal="true"` tells assistive technology that everything outside the dialog
 * is unavailable. Before this module the shell declared that promise and implemented none of it:
 * the Export dialog never moved focus in, nothing trapped `Tab`, and closing a dialog sent focus to
 * `document.body` instead of back to the control that opened it — so a keyboard-only run could
 * reach the trigger but not the form, and could leave the form into the toolbar behind it.
 *
 * The behaviour is the three standard parts of a modal, each with a pure piece so it can be tested
 * without a browser:
 *
 * - **move in** — focus the dialog's `[data-autofocus]` element when it has one, else its first
 *   focusable descendant;
 * - **trap** — `Tab` / `Shift+Tab` wrap at the ends instead of walking into the page behind;
 * - **restore** — the element that had focus when the dialog opened gets it back on close.
 *
 * `focusableIn` and `nextFocusIndex` are plain functions over a DOM node and a list length; the
 * hook only wires them to effects and a key listener.
 */

/** Everything the browser will tab to inside a dialog, minus anything explicitly removed. */
export const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "[contenteditable='true']",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/**
 * The tabbable descendants of `root`, in DOM order.
 *
 * `hidden` and `aria-hidden="true"` subtrees are skipped because their controls are not in the
 * accessibility tree either; `tabindex="-1"` elements are excluded by the selector itself.
 */
export function focusableIn(root: ParentNode | null): HTMLElement[] {
  if (root === null) return [];
  const found = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return found.filter((element) => {
    if (element.tabIndex < 0) return false;
    if (element.closest("[hidden]") !== null) return false;
    const hiddenAncestor = element.closest<HTMLElement>("[aria-hidden='true']");
    if (hiddenAncestor !== null && hiddenAncestor !== root) return false;
    return true;
  });
}

/**
 * Where `Tab` (`shift === false`) or `Shift+Tab` (`shift === true`) goes inside a wrapped list.
 *
 * `current` is the index of the focused element, or `null` when focus is somewhere else (the
 * dialog itself, or the page behind it) — the caller then puts focus on the first or last element.
 * Returns `null` for an empty list, so a caller can leave the event alone.
 */
export function nextFocusIndex(
  count: number,
  current: number | null,
  shift: boolean,
): number | null {
  if (count <= 0) return null;
  if (current === null) return shift ? count - 1 : 0;
  if (current < 0 || current >= count) return shift ? count - 1 : 0;
  return (current + (shift ? -1 : 1) + count) % count;
}

/**
 * Move focus into `containerRef` while `open`, keep `Tab` inside it, and restore focus on close.
 *
 * The element that had focus when the dialog opened is captured before focus moves, because the
 * trigger may be the very button whose `onClick` set `open` to `true`.
 */
export function useModalFocus(open: boolean, containerRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    const returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const preferred = container?.querySelector<HTMLElement>("[data-autofocus]") ?? null;
    const first = preferred ?? focusableIn(container)[0] ?? container;
    first?.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
      const items = focusableIn(containerRef.current);
      if (items.length === 0) return;
      const focused = document.activeElement;
      const current =
        focused instanceof HTMLElement ? items.findIndex((item) => item === focused) : -1;
      const target = nextFocusIndex(items.length, current === -1 ? null : current, event.shiftKey);
      if (target === null) return;
      event.preventDefault();
      items[target]?.focus();
    };

    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      // The dialog is already out of the document when this cleanup runs, so the restore is
      // deferred one task: focusing an element that is about to be re-rendered is otherwise a
      // no-op and focus silently lands on `document.body`.
      setTimeout(() => {
        if (returnTo !== null && returnTo.isConnected) returnTo.focus();
      }, 0);
    };
  }, [open, containerRef]);
}
