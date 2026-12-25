/**
 * Document-side selection helpers (#25): where an object lives, what box it occupies, what is under
 * a page point, and what a marquee touches. Pure — it takes the parsed document and returns ids.
 */
import type { Document, ImageFrameObject, Page, PageObject } from "@opub/core";

import {
  boxCentre,
  boxesIntersect,
  pointInRotatedBox,
  rotatePoint,
  rotatedBounds,
  unionBoxes,
  type Box,
  type Point,
} from "./geometry.js";

/** An object plus the page it belongs to (top-level objects only — a group selects as a whole). */
export interface ObjectLocation {
  pageId: string;
  pageIndex: number;
  object: PageObject;
}

/** The unrotated box of an object, in page points. */
export function objectBox(object: PageObject): Box {
  return { x: object.x, y: object.y, width: object.width, height: object.height };
}

/** The object's box after its rotation, as axis-aligned bounds. */
export function objectBounds(object: PageObject): Box {
  return rotatedBounds(objectBox(object), object.rotationDeg);
}

/** Finds a top-level object by id anywhere in the document. */
export function findObjectLocation(document: Document, id: string): ObjectLocation | null {
  for (let pageIndex = 0; pageIndex < document.pages.length; pageIndex += 1) {
    const page = document.pages[pageIndex]!;
    const object = page.objects.find((candidate) => candidate.id === id);
    if (object !== undefined) return { pageId: page.id, pageIndex, object };
  }
  return null;
}

/** The boxes of `ids` on `page`, in selection order, ignoring ids that are not on it. */
export function selectedObjects(page: Page, ids: readonly string[]): PageObject[] {
  const wanted = new Set(ids);
  return page.objects.filter((object) => wanted.has(object.id));
}

/**
 * The selected objects a pointer gesture may transform (#27): locked objects keep their geometry.
 * They stay selected — the Layers panel can still find and unlock them — but never take part in a
 * move, resize or rotate, and the selection frame only offers handles for the rest.
 */
export function transformableObjects(page: Page, ids: readonly string[]): PageObject[] {
  return selectedObjects(page, ids).filter((object) => !object.locked);
}

/** Union bounds of the selection on `page`, or `null` when nothing there is selected. */
export function selectionBounds(page: Page, ids: readonly string[]): Box | null {
  return unionBoxes(selectedObjects(page, ids).map(objectBounds));
}

/** Point-in-group test: undoes the group's rotation, then asks its children in local space. */
function groupHit(object: Extract<PageObject, { type: "group" }>, point: Point): boolean {
  if (!pointInRotatedBox(objectBox(object), object.rotationDeg, point)) return false;
  const unrotated = rotatePoint(point, boxCentre(objectBox(object)), -object.rotationDeg);
  const local = { x: unrotated.x - object.x, y: unrotated.y - object.y };
  return object.children.some((child) => childHit(child, local));
}

function childHit(object: PageObject, point: Point): boolean {
  if (object.type === "group") return groupHit(object, point);
  return pointInRotatedBox(objectBox(object), object.rotationDeg, point);
}

/**
 * The topmost object at `point` (page points), or `null`. Later objects paint on top, so the list
 * is walked backwards; a group hits when the point is inside its own box and any child.
 */
export function objectAtPoint(objects: readonly PageObject[], point: Point): PageObject | null {
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    const object = objects[index]!;
    if (object.locked || !object.visible) continue;
    if (object.type === "group") {
      if (groupHit(object, point)) return object;
    } else if (pointInRotatedBox(objectBox(object), object.rotationDeg, point)) {
      return object;
    }
  }
  return null;
}

/**
 * The topmost visible object at `point`, locked objects included (#273).
 *
 * Editing hit-tests skip locked objects (`objectAtPoint`); a drop asks the opposite question —
 * *is the thing under the cursor protected?* — so it needs the locked object itself rather than
 * whatever sits beneath it. Groups still resolve as the target, exactly like every other canvas
 * pointer gesture.
 */
export function objectAtPointIncludingLocked(
  objects: readonly PageObject[],
  point: Point,
): PageObject | null {
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    const object = objects[index]!;
    if (!object.visible) continue;
    if (object.type === "group") {
      if (groupHit(object, point)) return object;
    } else if (pointInRotatedBox(objectBox(object), object.rotationDeg, point)) {
      return object;
    }
  }
  return null;
}

/** An image frame inside a group, plus whether it inherits a lock from any ancestor group. */
export interface GroupImageHit {
  readonly frame: ImageFrameObject;
  readonly locked: boolean;
}

/**
 * The topmost image frame inside `group` under `point`, or `null`.
 *
 * Group children live in the group's local coordinates (`groupHit` subtracts the group origin),
 * so the point is unrotated and translated before asking each child. `locked` is inherited down
 * the tree: a child of a locked group may not be edited even when its own `locked` flag is false
 * (`assertUnlocked` in `@opub/core` walks the same ancestors).
 */
export function imageInGroupAtPoint(
  group: Extract<PageObject, { type: "group" }>,
  point: Point,
): GroupImageHit | null {
  if (!pointInRotatedBox(objectBox(group), group.rotationDeg, point)) return null;
  const unrotated = rotatePoint(point, boxCentre(objectBox(group)), -group.rotationDeg);
  const local = { x: unrotated.x - group.x, y: unrotated.y - group.y };
  return imageChildAtPoint(group.children, local, group.locked);
}

function imageChildAtPoint(
  children: readonly PageObject[],
  point: Point,
  inheritedLock: boolean,
): GroupImageHit | null {
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index]!;
    if (!child.visible) continue;
    if (child.type === "group") {
      const hit = imageInGroupAtPoint(child, point);
      if (hit !== null) return { frame: hit.frame, locked: hit.locked || inheritedLock };
    } else if (
      child.type === "image" &&
      pointInRotatedBox(objectBox(child), child.rotationDeg, point)
    ) {
      return { frame: child, locked: inheritedLock || child.locked };
    }
  }
  return null;
}

/** A page's trim-box size in points; the scratch area is everything outside it (#258). */
export interface PageSize {
  readonly widthPt: number;
  readonly heightPt: number;
}

/** True when `point` (page points) lies outside the page's trim box. */
export function pointOutsidePage(point: Point, size: PageSize): boolean {
  return point.x < 0 || point.y < 0 || point.x > size.widthPt || point.y > size.heightPt;
}

/**
 * The topmost object parked outside `page` at `point`, or `null` (#258).
 *
 * A press beyond the trim box lands on the pasteboard rather than on a `[data-page-index]` element,
 * so the caller has no page-relative point yet. This is the decision such a press needs: only a
 * point outside the page can be a scratch-area hit — inside it, the ordinary page path owns
 * hit-testing — and the walk itself is `objectAtPoint`, topmost-first with locked and hidden frames
 * skipped. A locked parked frame therefore cannot be selected by clicking it on the pasteboard,
 * exactly like a locked frame on the page. Master-page objects are painted on the page but are not
 * listed in `page.objects`, so they are never scratch hits.
 */
export function objectParkedAtPoint(page: Page, point: Point, size: PageSize): PageObject | null {
  if (!pointOutsidePage(point, size)) return null;
  return objectAtPoint(page.objects, point);
}

/**
 * Ids of the objects whose rotated bounds intersect `rect` (a marquee), top-to-bottom order.
 * Hidden and locked objects are skipped: a marquee only ever picks up objects it may move (#27),
 * and a locked object stays reachable through the Layers panel.
 */
export function objectsInRect(page: Page, rect: Box): string[] {
  return page.objects
    .filter(
      (object) => object.visible && !object.locked && boxesIntersect(objectBounds(object), rect),
    )
    .map((object) => object.id);
}
