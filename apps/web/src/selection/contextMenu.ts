/**
 * Which items the canvas right-click menu offers (#201), decided as a pure function.
 *
 * The menu itself is the view: it renders one button per flag and dispatches the same command
 * helpers the toolbar, inspector and keyboard shortcuts use. Keeping the decision here means the
 * enablement matrix — the part with the rules — is testable without a DOM, while
 * `tests/e2e/canvas-context-menu.spec.ts` proves the rendered wiring in a browser.
 *
 * The rules mirror what the command engine will accept, so the menu never offers an item that
 * would only come back as an `object-locked` error:
 *
 *   - editing a selection (cut, duplicate, arrange, group, ungroup, delete) needs at least one
 *     selected object and none of them locked — `assertUnlocked` also walks up to the enclosing
 *     groups, so a child inside a locked group is treated as locked;
 *   - Copy works on locked objects (it only reads them) and Paste never needs a selection;
 *   - Group needs two selected objects, Ungroup needs a selected group, Replace image needs exactly
 *     one selected image frame;
 *   - Lock is offered whenever something is selected, because locking and unlocking are both legal
 *     edits on a locked object; the label flips once every selected object is already locked.
 */
import type { PageObject } from "@opub/core";

/** One flag per menu item; `unlock` carries the Lock item's label, not a second item. */
export interface ContextMenuAvailability {
  copy: boolean;
  cut: boolean;
  paste: boolean;
  duplicate: boolean;
  arrange: boolean;
  /** Flip Horizontal / Flip Vertical (#483): a shape or image in the selection, none locked. */
  flip: boolean;
  group: boolean;
  ungroup: boolean;
  lock: boolean;
  unlock: boolean;
  replaceImage: boolean;
  delete: boolean;
}

/** True when `id` is somewhere below `objects`, a group's children included. */
function containsId(objects: readonly PageObject[], id: string): boolean {
  for (const object of objects) {
    if (object.id === id) return true;
    if (object.type === "group" && containsId(object.children, id)) return true;
  }
  return false;
}

/**
 * True when `id` sits inside a locked group. Selection ids are top-level objects, so this is false
 * for every ordinary selection — it exists so the menu's enable rules agree with `assertUnlocked`
 * for a group nested in another group.
 */
export function lockedThroughAncestors(objects: readonly PageObject[], id: string): boolean {
  for (const object of objects) {
    if (object.type !== "group") continue;
    if (!containsId(object.children, id)) continue;
    if (object.locked) return true;
    if (lockedThroughAncestors(object.children, id)) return true;
  }
  return false;
}

/**
 * The enablement for a selection on one page. `selected` are the selected top-level objects (in
 * selection order) and `pageObjects` the page they live on, which is where the locked-group
 * ancestors are looked up.
 */
export function contextMenuAvailability(
  selected: readonly PageObject[],
  pageObjects: readonly PageObject[],
): ContextMenuAvailability {
  const hasSelection = selected.length > 0;
  const locked = selected.some(
    (object) => object.locked || lockedThroughAncestors(pageObjects, object.id),
  );
  const editable = hasSelection && !locked;
  // Only shapes and image frames carry the flip flags in the schema (#483), so the menu offers the
  // action only when at least one of them is selected — a text frame alone gets no Flip items.
  const flippable = selected.some((object) => object.type === "shape" || object.type === "image");
  return {
    copy: hasSelection,
    cut: editable,
    paste: true,
    duplicate: editable,
    arrange: editable,
    flip: editable && flippable,
    group: editable && selected.length >= 2,
    ungroup: editable && selected.some((object) => object.type === "group"),
    lock: hasSelection,
    unlock: hasSelection && selected.every((object) => object.locked),
    replaceImage: editable && selected.length === 1 && selected[0]?.type === "image",
    delete: editable,
  };
}
