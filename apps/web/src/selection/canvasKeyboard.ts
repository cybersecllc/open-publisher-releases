/**
 * The canvas's keyboard selection run (#40, audit item A8).
 *
 * The page canvas could only be selected from with a pointer, so a keyboard-only user reached a
 * selection through the Layers panel and nowhere else. This module holds the decision the canvas's
 * `Tab` handler needs — *which object comes next?* — as a pure function over the page model, so the
 * component and its test read the same rule and the answer never depends on the DOM.
 *
 * The run is the page's own paint order (the document's object order, back to front): `Tab` steps
 * forward through it and `Shift+Tab` back. The order is the z-order the user sees, not the Layers
 * panel's topmost-first listing, because a keyboard press moves through the page the same way a
 * click does — from the object painted underneath to the one painted on top.
 *
 * Returning `null` is a real answer: the selection is already at the end of the run it was
 * travelling towards, so the caller must let the browser move focus out of the canvas. A cycle that
 * wrapped would trap every `Tab` inside the page pane.
 */
import type { Page } from "@opub/core";

/** Which way a canvas `Tab` travels through the page's objects. */
export type CanvasCycleDirection = "next" | "previous";

/**
 * The element id an object carries in the interactive canvas's object list (#40, A8). The pane's
 * `aria-activedescendant` names the same string, so the two cannot drift.
 */
export function canvasObjectElementId(objectId: string): string {
  return `canvas-object-${objectId}`;
}

/**
 * Ids the cycle may land on: every *visible* object on the page, in paint order.
 *
 * A hidden object is not painted on the page, so a canvas key press must not select what is not
 * there; the Layers panel is the way back to one. A locked object stays in the run: selecting it is
 * how a keyboard user learns the object exists and is locked (the engine, not this list, refuses to
 * move or delete it), and the Layers panel's lock toggle is a tab stop away.
 */
export function keyboardSelectableIds(page: Page): string[] {
  return page.objects.filter((object) => object.visible).map((object) => object.id);
}

/**
 * The object a `Tab` (`next`) or `Shift+Tab` (`previous`) press should select, or `null` when the
 * press should move focus out of the canvas.
 *
 * An empty selection starts at the front or the back of the run depending on the direction, so the
 * first `Tab` onto the canvas selects the bottom-most object and the first `Shift+Tab` the topmost.
 * A multi-selection is stepped over as one: the anchor is the *last* selected object in paint order,
 * which is the one the previous press landed on.
 */
export function cycleSelection(
  page: Page,
  selectedObjectIds: readonly string[],
  direction: CanvasCycleDirection,
): string | null {
  const ids = keyboardSelectableIds(page);
  if (ids.length === 0) return null;

  const selected = new Set(selectedObjectIds);
  let anchor = -1;
  for (let index = ids.length - 1; index >= 0; index -= 1) {
    if (selected.has(ids[index]!)) {
      anchor = index;
      break;
    }
  }

  if (anchor < 0) return direction === "next" ? ids[0]! : ids[ids.length - 1]!;

  const next = direction === "next" ? anchor + 1 : anchor - 1;
  return next >= 0 && next < ids.length ? ids[next]! : null;
}
