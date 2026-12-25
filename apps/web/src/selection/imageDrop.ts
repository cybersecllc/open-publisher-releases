/**
 * Which frame a photo dropped on the canvas replaces (issue #273).
 *
 * Dropping a photo used to always place a new frame (#200), so dropping onto a template's
 * placeholder produced an overlapping second photo instead of filling it. The decision is kept
 * here, pure and DOM-free, so it is testable without a browser: the drop handler only maps the
 * pointer to page points and reads the files.
 */
import type { ImageFrameObject, Page } from "@opub/core";

import type { Point } from "./geometry.js";
import { imageInGroupAtPoint, objectAtPointIncludingLocked } from "./objects.js";
import { objectUnderPoint } from "./interactions.js";

/**
 * The image frame a photo dropped at `point` (page points) replaces, or `null` to place a new one.
 *
 * Only the topmost object counts: an image frame under a caption or a shape is not what the user
 * sees under the cursor, and rewriting a frame they cannot see would be a surprise. Locked frames
 * and grouped children are excluded for the same reason they are excluded from every other canvas
 * edit — `objectUnderPoint` resolves a group as the click target and skips locked objects — so a
 * drop there places a new frame rather than mutating a protected object.
 */
export function imageReplaceTarget(page: Page, point: Point): ImageFrameObject | null {
  const object = objectUnderPoint(page, point);
  return object !== null && object.type === "image" ? object : null;
}

/**
 * What a photo drop at `point` would do (#273): replace the frame under the cursor, hit a frame
 * that may not be edited, or miss and place a new frame.
 *
 * `locked` is the invariant the drop must respect: a locked frame — or an image inside a locked
 * group — is refused with the command engine's `object-locked` answer instead of silently
 * creating a second frame on top of it, which would leave the user with an overlapping copy of a
 * photo they asked to swap. Grouped children that are *not* locked are deliberately not
 * replacement targets: `objectUnderPoint` addresses the group, and inventing a path into its
 * children here would make drop behave unlike every other canvas gesture.
 */
export type ImageDropTarget =
  | { readonly kind: "replace"; readonly frame: ImageFrameObject }
  | { readonly kind: "locked"; readonly frame: ImageFrameObject };

export function imageDropTarget(page: Page, point: Point): ImageDropTarget | null {
  const topmost = objectAtPointIncludingLocked(page.objects, point);
  if (topmost === null) return null;

  if (topmost.type === "image") {
    return topmost.locked
      ? { kind: "locked", frame: topmost }
      : { kind: "replace", frame: topmost };
  }

  if (topmost.type === "group" && topmost.locked) {
    const hit = imageInGroupAtPoint(topmost, point);
    if (hit !== null && hit.locked) return { kind: "locked", frame: hit.frame };
  }
  return null;
}

/** How a set of dropped image files is applied: at most one replacement, the rest new frames. */
export interface ImageDropPlan {
  /** File that replaces `target`'s asset, or `null` when the drop missed a frame. */
  readonly replace: File | null;
  /** Files placed as new image frames on the active page, in drop order. */
  readonly place: readonly File[];
}

/**
 * Splits dropped files into one replacement and the frames to create.
 *
 * Only the frame under the cursor is replaced — a two-file drop onto a photo fills that photo and
 * places the second file as its own frame, which is what a user dragging a pair of pictures
 * expects; silently reassigning the second file over a frame they did not point at would lose the
 * first.
 */
export function planImageDrop(
  images: readonly File[],
  target: ImageFrameObject | null,
): ImageDropPlan {
  const [first, ...rest] = images;
  if (target === null || first === undefined) {
    return { replace: null, place: [...images] };
  }
  return { replace: first, place: rest };
}
