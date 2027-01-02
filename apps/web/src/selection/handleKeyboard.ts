/**
 * Keyboard resize and rotate for the selected object (#40, audit item A8, the "handles half").
 *
 * The eight resize handles and the rotate handle were pointer-only: a keyboard user could select,
 * move and delete an object but could not change its size or angle. This module holds the decision
 * a focused handle's key press needs — *which command does this arrow produce?* — as a pure
 * function over the page model, so `SelectionOverlay` and the unit test read the same rule.
 *
 * The steps mirror the canvas nudge precedent (`guideKeyboard.ts`, the object nudge): `Arrow` moves
 * the handle 1 pt, `Shift+Arrow` 10 pt. Points are canonical (1 in = 72 pt). A rotation handle
 * turns the object 1° per press, or 15° with `Shift` — the same 15° the pointer's Shift-snap uses.
 *
 * Nothing here measures text: the command carries the object's own box (`x`, `y`, `width`,
 * `height`) in its local frame, and the geometry maths is the existing `resizeBox` the pointer drag
 * uses, so a keyboard resize and a pointer resize of the same handle cannot disagree. The result is
 * one `SetObjectGeometry` command, which `@opub/core` applies atomically — exactly one undo step per
 * key press. Locked objects are not filtered here: `SetObjectGeometry` calls `assertUnlocked`, so a
 * command for a locked object (or a child of a locked group) is refused with `object-locked`,
 * exactly like a pointer resize; the overlay never renders a handle for one.
 */
import type { Command, Page, PageObject } from "@opub/core";

import { resizeBox, rotateVector, wrapDeg, type Box, type ResizeHandle } from "./geometry.js";
import { minimumObjectSize } from "./interactions.js";
import { objectBox } from "./objects.js";

/** How far `Arrow` moves a focused resize handle, in points. */
export const HANDLE_RESIZE_STEP_PT = 1;

/** How far `Shift+Arrow` moves a focused resize handle, in points. */
export const HANDLE_RESIZE_STEP_LARGE_PT = 10;

/** How far `ArrowLeft` / `ArrowRight` turns a focused rotate handle, in degrees. */
export const HANDLE_ROTATE_STEP_DEG = 1;

/** How far `Shift+ArrowLeft` / `Shift+ArrowRight` turns a focused rotate handle, in degrees. */
export const HANDLE_ROTATE_STEP_LARGE_DEG = 15;

/** The handle a key press acts on: one of the eight resize handles, or the rotate handle. */
export type HandleKeyboardTarget = ResizeHandle | "rotate";

/** The keyboard key shape the rule reads; a subset of `KeyboardEvent`, so no DOM is needed. */
export interface HandleKeyPress {
  readonly key: string;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
}

const ARROW_KEYS: readonly string[] = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];

/**
 * True when a focused handle owns the press, whether or not it changes anything.
 *
 * A focused handle consumes every plain arrow: an arrow that is perpendicular to its edge produces
 * no command, but letting it fall through would nudge the whole object with the window-level
 * listener instead, which is not what pressing an arrow on a handle means. `Ctrl`/`Meta`/`Alt`
 * chords are never the handle's (they are the platform's), and neither is any non-arrow key.
 */
export function handleKeyboardOwnsKey(press: HandleKeyPress): boolean {
  if (press.ctrlKey === true || press.metaKey === true || press.altKey === true) return false;
  return ARROW_KEYS.includes(press.key);
}

/** The world-space delta one arrow asks for; `null` for a key the handle does not own. */
function arrowDelta(press: HandleKeyPress, stepPt: number): { x: number; y: number } | null {
  switch (press.key) {
    case "ArrowLeft":
      return { x: -stepPt, y: 0 };
    case "ArrowRight":
      return { x: stepPt, y: 0 };
    case "ArrowUp":
      return { x: 0, y: -stepPt };
    case "ArrowDown":
      return { x: 0, y: stepPt };
    default:
      return null;
  }
}

/** True when two boxes hold the same geometry, so a press that changes nothing yields no command. */
function sameBox(a: Box, b: Box): boolean {
  const epsilon = 1e-6;
  return (
    Math.abs(a.x - b.x) < epsilon &&
    Math.abs(a.y - b.y) < epsilon &&
    Math.abs(a.width - b.width) < epsilon &&
    Math.abs(a.height - b.height) < epsilon
  );
}

/**
 * Finds a top-level object or a nested group child by id.
 *
 * A keyboard handle is only drawn for a top-level object, but the rule resolves the tree so the
 * locked-child contract below is the same one the engine enforces (`assertUnlocked` walks the
 * ancestors), and the unit test can drive it directly.
 */
function findObjectDeep(objects: readonly PageObject[], id: string): PageObject | undefined {
  for (const object of objects) {
    if (object.id === id) return object;
    if (object.type === "group") {
      const child = findObjectDeep(object.children, id);
      if (child !== undefined) return child;
    }
  }
  return undefined;
}

/**
 * The one command a focused handle's key press produces, or `null` when the press changes nothing
 * (a perpendicular arrow, a resize already at its minimum, an unsupported key, a chord).
 *
 * A resize is the existing `resizeBox` maths under the handle's own frame: the edge opposite the
 * handle is anchored, a rotated object keeps its anchor corner still, and a text/image/table object
 * cannot collapse below 1 pt (the schema's `PositiveDim`). A rotate is the object's current angle
 * plus the 1°/15° step, wrapped into `(-180, 180]` the way the pointer gesture wraps it.
 *
 * The command is not filtered for a lock: the engine refuses a locked object or a locked group's
 * child with `object-locked`, so the keyboard and the pointer share one enforcement point.
 */
export function handleKeyboardCommand(
  page: Page,
  objectId: string,
  target: HandleKeyboardTarget,
  press: HandleKeyPress,
): Command | null {
  if (!handleKeyboardOwnsKey(press)) return null;
  const object = findObjectDeep(page.objects, objectId);
  if (object === undefined) return null;

  if (target === "rotate") {
    const rotationDeg = nextRotationDeg(object.rotationDeg, press);
    if (rotationDeg === null) return null;
    return {
      type: "SetObjectGeometry",
      pageId: page.id,
      objects: [{ id: object.id, rotationDeg }],
    };
  }

  const stepPt = press.shiftKey === true ? HANDLE_RESIZE_STEP_LARGE_PT : HANDLE_RESIZE_STEP_PT;
  const delta = arrowDelta(press, stepPt);
  if (delta === null) return null;
  const box = objectBox(object);
  // The box's width/height live in its own unrotated frame; the arrow delta is in world space.
  const localDelta = rotateVector(delta, -object.rotationDeg);
  const next = resizeBox(box, target, localDelta, {
    rotationDeg: object.rotationDeg,
    minSize: minimumObjectSize(object),
  });
  if (sameBox(next, box)) return null;
  return {
    type: "SetObjectGeometry",
    pageId: page.id,
    objects: [{ id: object.id, x: next.x, y: next.y, width: next.width, height: next.height }],
  };
}

/** The edge or corner each resize handle sits on, as the accessible name spells it. */
export const HANDLE_EDGE_NAMES: Record<ResizeHandle, string> = {
  nw: "top-left corner",
  n: "top edge",
  ne: "top-right corner",
  e: "right edge",
  se: "bottom-right corner",
  s: "bottom edge",
  sw: "bottom-left corner",
  w: "left edge",
};

/**
 * The handle's accessible name: the action, the object it acts on, and (for a resize) the edge or
 * corner it pulls. `objectName` is the same human label the Layers panel and the object list use
 * (`objectLabel`), so a reader hears one name for the object everywhere.
 */
export function handleAccessibleName(target: HandleKeyboardTarget, objectName: string): string {
  if (target === "rotate") return `Rotate ${objectName}`;
  return `Resize ${objectName} from the ${HANDLE_EDGE_NAMES[target]}`;
}

/** The instruction a handle's tooltip carries; kept as one string so docs and code agree. */
export function handleKeyHint(target: HandleKeyboardTarget): string {
  if (target === "rotate") {
    return `Arrow keys rotate by ${HANDLE_ROTATE_STEP_DEG}°; Shift+Arrow by ${HANDLE_ROTATE_STEP_LARGE_DEG}°`;
  }
  return `Arrow keys resize by ${HANDLE_RESIZE_STEP_PT} pt; Shift+Arrow by ${HANDLE_RESIZE_STEP_LARGE_PT} pt`;
}

/**
 * The object's rotation after one press; `null` when the press is not a rotate step.
 *
 * The single place the 1°/15° step and the `(-180, 180]` wrap live, so {@link handleKeyboardCommand}
 * and any readout cannot disagree about the new angle.
 */
export function nextRotationDeg(currentDeg: number, press: HandleKeyPress): number | null {
  if (press.key !== "ArrowLeft" && press.key !== "ArrowRight") return null;
  if (press.ctrlKey === true || press.metaKey === true || press.altKey === true) return null;
  const stepDeg = press.shiftKey === true ? HANDLE_ROTATE_STEP_LARGE_DEG : HANDLE_ROTATE_STEP_DEG;
  const direction = press.key === "ArrowRight" ? 1 : -1;
  return wrapDeg(currentDeg + direction * stepDeg);
}
