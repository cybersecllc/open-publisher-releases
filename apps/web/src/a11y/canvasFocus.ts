/**
 * Focus return after a text edit is committed (#40, A15).
 *
 * A canvas text-edit session mounts its field inside the page pane; committing it (Escape,
 * click-away, page change) unmounts the field, and focus falls to `document.body`. The pane is a
 * real tab stop — the canvas `listbox`/`main` — so it is where focus belongs after the edit.
 *
 * The decision is pure so it can be unit-tested without a DOM: give it the element that holds focus
 * after the commit and the pane, and it answers whether the pane should take focus back. A commit
 * that was caused by a click on another focusable control is left alone: that control now owns
 * focus, which is what a pointer user expects. Every other outcome — a body focus, no focus at all,
 * or focus still inside the pane — hands it back to the canvas.
 */
export function shouldRestoreCanvasFocus(
  active: Element | null,
  pane: HTMLElement | null,
  body: Element | null,
): boolean {
  if (pane === null) return false;
  if (active === null) return true;
  if (body !== null && active === body) return true;
  return pane.contains(active);
}
