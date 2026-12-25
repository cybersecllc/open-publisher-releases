/**
 * `Ctrl/Cmd+A` (#470): which objects a select-all press selects.
 *
 * A pure function over the page model, because the rule has three parts a reviewer needs to see in
 * one place:
 *
 *   - **Top-level objects only.** The selection unit is the page's own object list; a group
 *     selects as a whole, exactly like a click on it.
 *   - **Unlocked and visible only.** A hidden object is not painted, and a locked one may not be
 *     edited — `objectAtPoint` and `objectsInRect` skip the same two, so select-all picks up
 *     exactly what a pointer could. A lock is also inherited: a child of a locked group is locked,
 *     which is why the ancestor walk is consulted rather than the object's own flag (the same
 *     `lockedThroughAncestors` rule `assertUnlocked` enforces and the context menu mirrors).
 *   - **Topmost-first.** Later objects paint on top, so the walk runs backwards: the first id is
 *     the object the user sees in front, the way the Layers panel lists them.
 */
import type { Page } from "@opub/core";

import { lockedThroughAncestors } from "./contextMenu.js";

/** Ids a `Mod+A` press selects on `page`, topmost first. */
export function selectAllIds(page: Page): string[] {
  const ids: string[] = [];
  for (let index = page.objects.length - 1; index >= 0; index -= 1) {
    const object = page.objects[index]!;
    if (!object.visible || object.locked) continue;
    if (lockedThroughAncestors(page.objects, object.id)) continue;
    ids.push(object.id);
  }
  return ids;
}
