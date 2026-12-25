/**
 * One answer per pointer move: what a resize/rotate gesture commits, and what the live HUD (#272)
 * reads. Both come out of the same call so they cannot disagree.
 *
 * The overlay's number is only trustworthy if it is derived from the same box the command carries —
 * not from the raw pointer frame. Snapping moves the frame by up to `thresholdPt` and Shift's ratio
 * lock derives one dimension from the other, so the two numbers differ exactly where a user would
 * notice. `Pasteboard` therefore asks this module rather than computing a command and a label
 * separately, and `tests/unit/selection-hud.test.ts` asserts the HUD equals the committed geometry.
 *
 * Pure: no React, no store, no DOM.
 */

import type { Command, DisplayUnit } from "@opub/core";

import type { Point } from "./geometry.js";
import { resizeHud, rotateHud, type TransformHud } from "./hud.js";
import {
  resizeCommandForFrame,
  resizeFrame,
  rotationCommand,
  rotateTarget,
  type ResizeStart,
  type RotateStart,
} from "./interactions.js";
import { snapDuringResize, type SnapCandidates, type SmartGuide } from "./snapping.js";

/** The command to commit plus the pill to draw; `guides` is what the overlay should show. */
export interface GestureFeedback {
  readonly command: Command | null;
  readonly hud: TransformHud;
  readonly guides: readonly SmartGuide[];
}

export interface ResizeFeedbackOptions {
  /** The document's display unit; the HUD converts from points only here. */
  readonly unit: DisplayUnit;
  /** Shift: keep the frame's aspect ratio. */
  readonly aspectLock: boolean;
  /** Alt: suppress snapping and keep the raw pointer frame. */
  readonly altKey: boolean;
  /** Smallest width/height the snapped box may take, in points. */
  readonly minSize?: number;
  /**
   * The page's alignment candidates, or `null` when this gesture must not snap (a rotated single
   * object resizes along its own axes, where a page-space snap would tilt it).
   */
  readonly candidates: SnapCandidates | null;
}

/**
 * The resize this pointer position produces.
 *
 * `null` only for an empty gesture. The returned `hud` always describes `command`'s frame: the
 * snapped box when snapping applied, the raw frame under Alt or with no candidates.
 */
export function resizeFeedback(
  gesture: ResizeStart,
  pointer: Point,
  options: ResizeFeedbackOptions,
): GestureFeedback | null {
  const raw = resizeFrame(gesture, pointer, options.aspectLock);
  if (raw === null) return null;

  if (options.candidates === null) {
    return {
      command: resizeCommandForFrame(gesture, raw),
      hud: resizeHud(raw, options.unit),
      guides: [],
    };
  }

  const snap = snapDuringResize(raw, gesture.handle, options.candidates, {
    altKey: options.altKey,
    aspectLock: options.aspectLock,
    minSize: options.minSize ?? 0,
  });
  return {
    // Commit the snapped frame itself: with Shift the ratio couples the axes, so no pointer
    // reproduces that frame (see `resizeCommandForFrame`).
    command: resizeCommandForFrame(gesture, snap.box),
    hud: resizeHud(snap.box, options.unit),
    guides: snap.guides,
  };
}

export interface RotateFeedbackOptions {
  /** Shift: snap the angle to 15°. */
  readonly snap: boolean;
}

/** The rotation this pointer position produces, with the angle pill reading the same degrees. */
export function rotateFeedback(
  gesture: RotateStart,
  pointer: Point,
  options: RotateFeedbackOptions,
): GestureFeedback {
  const rotationDeg = rotateTarget(gesture, pointer, options.snap);
  return {
    command: rotationCommand(gesture, rotationDeg),
    hud: rotateHud(rotationDeg),
    guides: [],
  };
}
