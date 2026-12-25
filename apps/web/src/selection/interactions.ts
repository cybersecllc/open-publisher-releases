/**
 * Pointer/keyboard → command translation for selection gestures (#25).
 *
 * Kept apart from React so the maths is readable and so the component only wires events:
 * every function here answers "what command should this gesture produce?", never "what does the
 * document look like now". The answer is always a `@opub/core` command; nothing mutates the
 * document directly.
 */
import type { Command, GeometryPatch, Page, PageObject } from "@opub/core";

import {
  boxCentre,
  resizeBox,
  rotateFromPointer,
  rotateVector,
  type Box,
  type Point,
  type ResizeHandle,
} from "./geometry.js";
import {
  objectAtPoint,
  objectBounds,
  objectBox,
  selectedObjects,
  transformableObjects,
} from "./objects.js";

/** Text, image and table objects cannot collapse below 1 pt (the schema's `PositiveDim`). */
export function minimumObjectSize(object: PageObject): number {
  return object.type === "text" || object.type === "image" || object.type === "table" ? 1 : 0;
}

/** Converts a client point into page points through the page element's on-screen box. */
export function pagePointFromClient(
  client: { clientX: number; clientY: number },
  pageElement: HTMLElement,
  widthPt: number,
  heightPt: number,
): Point {
  const rect = pageElement.getBoundingClientRect();
  const scaleX = rect.width === 0 ? 1 : widthPt / rect.width;
  const scaleY = rect.height === 0 ? 1 : heightPt / rect.height;
  return {
    x: (client.clientX - rect.left) * scaleX,
    y: (client.clientY - rect.top) * scaleY,
  };
}

/** The topmost object under a page point (see `objectAtPoint`). */
export function objectUnderPoint(page: Page, point: Point): PageObject | null {
  return objectAtPoint(page.objects, point);
}

export interface MoveStart {
  kind: "move";
  pageId: string;
  start: Point;
  /**
   * Union bounds of the selection when the drag began, in page points. Smart guides (#26) snap this
   * frame and the result is turned back into a delta, so a multi-object drag aligns as one block.
   */
  frame: Box;
  items: { id: string; x: number; y: number }[];
}

export interface ResizeStart {
  kind: "resize";
  pageId: string;
  handle: ResizeHandle;
  start: Point;
  /** The selection frame when the drag began (object box, or union bounds for a multi-select). */
  frame: Box;
  /** Rotation of a single selected object; 0 for a multi-selection frame. */
  rotationDeg: number;
  /**
   * The objects to scale. For a single selection the patch is the frame itself; for a
   * multi-selection each object is scaled inside the frame by the same factors.
   */
  items: { id: string; box: Box; minSize: number }[];
}

export interface RotateStart {
  kind: "rotate";
  pageId: string;
  objectId: string;
  centre: Point;
  start: Point;
  startRotationDeg: number;
}

export type GeometryGesture = MoveStart | ResizeStart | RotateStart;

const EPSILON = 1e-6;

/** The command that moves the gesture's objects by `delta` page points, or `null` for no-op. */
export function moveCommand(gesture: MoveStart, delta: Point): Command | null {
  if (Math.abs(delta.x) < EPSILON && Math.abs(delta.y) < EPSILON) return null;
  return {
    type: "MoveObjects",
    pageId: gesture.pageId,
    objects: gesture.items.map((item) => ({
      id: item.id,
      x: item.x + delta.x,
      y: item.y + delta.y,
    })),
  };
}

/**
 * Builds the move gesture from the selection on `page`, or `null` when nothing on that page is
 * selected. `frame` is the union of the selection's rotated bounds — the box smart guides align.
 */
export function moveStart(page: Page, ids: readonly string[], start: Point): MoveStart | null {
  const objects = transformableObjects(page, ids);
  if (objects.length === 0) return null;
  return {
    kind: "move",
    pageId: page.id,
    start,
    frame: unionOf(objects),
    items: objects.map((object) => ({ id: object.id, x: object.x, y: object.y })),
  };
}

/** The nudge command for arrow keys: same shape as a move, by a fixed step, unlocked members only. */
export function nudgeCommand(page: Page, ids: readonly string[], delta: Point): Command | null {
  const objects = transformableObjects(page, ids);
  if (objects.length === 0) return null;
  return {
    type: "MoveObjects",
    pageId: page.id,
    objects: objects.map((object) => ({
      id: object.id,
      x: object.x + delta.x,
      y: object.y + delta.y,
    })),
  };
}

/**
 * The frame a resize gesture produces for `pointer`: a single selection's own box (rotation-aware,
 * anchored on the opposite edge) or the union frame of a multi-selection. Smart guides (#26) snap
 * this frame before the command is built, so the committed geometry and the guides agree.
 */
export function resizeFrame(gesture: ResizeStart, pointer: Point, aspectLock: boolean): Box | null {
  if (gesture.items.length === 0) return null;
  const delta = { x: pointer.x - gesture.start.x, y: pointer.y - gesture.start.y };

  if (gesture.items.length === 1 && gesture.items[0] !== undefined) {
    const item = gesture.items[0];
    // The pointer delta is in page (world) space; the box's width/height live in its own rotated
    // frame, so map the delta through the inverse rotation before it can change the size.
    const localDelta = rotateVector(delta, -gesture.rotationDeg);
    return resizeBox(item.box, gesture.handle, localDelta, {
      rotationDeg: gesture.rotationDeg,
      aspectLock,
      minSize: item.minSize,
    });
  }

  return resizeBox(gesture.frame, gesture.handle, delta, { aspectLock, minSize: 0 });
}

/**
 * The resize command for the current pointer position.
 *
 * A single selection resizes its own box around the anchored opposite edge (rotation-aware, so a
 * rotated frame keeps its anchor corner still). A multi-selection resizes the union frame and each
 * member is scaled inside it by the same factors — the conventional group-resize behaviour.
 */
export function resizeCommand(
  gesture: ResizeStart,
  pointer: Point,
  aspectLock: boolean,
): Command | null {
  const next = resizeFrame(gesture, pointer, aspectLock);
  if (next === null) return null;
  return resizeCommandForFrame(gesture, next);
}

/**
 * The resize command for an explicit target frame.
 *
 * Smart guides (#26) compute the snapped frame themselves — with Shift the ratio couples the axes, so
 * the pointer that would produce that frame does not exist in general. Committing the frame directly
 * keeps the document exactly on the guide the overlay drew.
 */
export function resizeCommandForFrame(gesture: ResizeStart, next: Box): Command | null {
  if (gesture.items.length === 0) return null;

  if (gesture.items.length === 1 && gesture.items[0] !== undefined) {
    const item = gesture.items[0];
    if (sameBox(next, item.box)) return null;
    return {
      type: "SetObjectGeometry",
      pageId: gesture.pageId,
      objects: [{ id: item.id, x: next.x, y: next.y, width: next.width, height: next.height }],
    };
  }

  if (sameBox(next, gesture.frame)) return null;
  const scaleX = gesture.frame.width === 0 ? 1 : next.width / gesture.frame.width;
  const scaleY = gesture.frame.height === 0 ? 1 : next.height / gesture.frame.height;
  const patches: GeometryPatch[] = gesture.items.map((item) => ({
    id: item.id,
    x: next.x + (item.box.x - gesture.frame.x) * scaleX,
    y: next.y + (item.box.y - gesture.frame.y) * scaleY,
    width: item.box.width * scaleX,
    height: item.box.height * scaleY,
  }));
  return { type: "SetObjectGeometry", pageId: gesture.pageId, objects: patches };
}

const ROTATION_SNAP_DEG = 15;

/**
 * The rotation a rotate gesture produces for `pointer`; Shift snaps to 15°.
 *
 * Split out from {@link rotateCommand} so the live angle HUD (#272) and the command can read the
 * same number instead of each re-deriving it — the pill then cannot disagree with the document.
 */
export function rotateTarget(gesture: RotateStart, pointer: Point, snap: boolean): number {
  return rotateFromPointer(gesture.centre, gesture.start, pointer, gesture.startRotationDeg, {
    snapDeg: snap ? ROTATION_SNAP_DEG : undefined,
  });
}

/** The rotate command for an explicit rotation (see {@link rotateTarget}); `null` when unchanged. */
export function rotationCommand(gesture: RotateStart, rotationDeg: number): Command | null {
  if (Math.abs(rotationDeg - gesture.startRotationDeg) < EPSILON) return null;
  return {
    type: "SetObjectGeometry",
    pageId: gesture.pageId,
    objects: [{ id: gesture.objectId, rotationDeg }],
  };
}

/** The rotate command for the current pointer position; Shift snaps to 15°. */
export function rotateCommand(gesture: RotateStart, pointer: Point, snap: boolean): Command | null {
  return rotationCommand(gesture, rotateTarget(gesture, pointer, snap));
}

/** Builds a resize/rotate start record from the current selection on `page`. */
export function resizeStart(
  page: Page,
  ids: readonly string[],
  handle: ResizeHandle,
  start: Point,
): ResizeStart | null {
  const objects = transformableObjects(page, ids);
  if (objects.length === 0) return null;

  if (objects.length === 1 && objects[0] !== undefined) {
    const object = objects[0];
    return {
      kind: "resize",
      pageId: page.id,
      handle,
      start,
      frame: objectBox(object),
      rotationDeg: object.rotationDeg,
      items: [{ id: object.id, box: objectBox(object), minSize: minimumObjectSize(object) }],
    };
  }

  const frame = unionOf(objects);
  return {
    kind: "resize",
    pageId: page.id,
    handle,
    start,
    frame,
    rotationDeg: 0,
    items: objects.map((object) => ({
      id: object.id,
      box: objectBox(object),
      minSize: minimumObjectSize(object),
    })),
  };
}

/** Builds the rotate start record; only a single, unlocked selected object gets a rotate handle. */
export function rotateStart(page: Page, ids: readonly string[], start: Point): RotateStart | null {
  const objects = selectedObjects(page, ids);
  if (objects.length !== 1 || objects[0] === undefined || objects[0].locked) return null;
  const object = objects[0];
  return {
    kind: "rotate",
    pageId: page.id,
    objectId: object.id,
    centre: boxCentre(objectBox(object)),
    start,
    startRotationDeg: object.rotationDeg,
  };
}

function unionOf(objects: readonly PageObject[]): Box {
  const bounds = objects.map(objectBounds);
  const minX = Math.min(...bounds.map((box) => box.x));
  const minY = Math.min(...bounds.map((box) => box.y));
  const maxX = Math.max(...bounds.map((box) => box.x + box.width));
  const maxY = Math.max(...bounds.map((box) => box.y + box.height));
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function sameBox(a: Box, b: Box): boolean {
  return (
    Math.abs(a.x - b.x) < EPSILON &&
    Math.abs(a.y - b.y) < EPSILON &&
    Math.abs(a.width - b.width) < EPSILON &&
    Math.abs(a.height - b.height) < EPSILON
  );
}
