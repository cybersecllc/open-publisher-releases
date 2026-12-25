/**
 * The live transform readout (#272): the `W × H` pill drawn while an object is resized and the
 * angle pill drawn while it is rotated.
 *
 * The formatting math lives in `hudMath.ts` — pure, unit-tested without a browser — and the
 * gesture-facing factories live here, so the overlay draws a typed `TransformHud` rather than raw
 * numbers. Points stay canonical: the label is built at the display boundary and nothing converted
 * is stored.
 *
 * `tests/unit/selection-hud.test.ts` asserts that the label reads the geometry the gesture actually
 * commits (snapped frame included), so the number on screen is never a lie about the document.
 */

import type { DisplayUnit } from "@opub/core";

import type { Box } from "./geometry.js";
import { formatRotation, sizeHudLabel } from "./hudMath.js";

/** What the HUD is reporting, in document units plus the text the user reads. */
export type TransformHud =
  | {
      readonly kind: "resize";
      readonly widthPt: number;
      readonly heightPt: number;
      readonly label: string;
    }
  | {
      readonly kind: "rotate";
      readonly rotationDeg: number;
      readonly label: string;
    };

/** The resize pill for the box the gesture is about to commit. */
export function resizeHud(box: Box, unit: DisplayUnit): TransformHud {
  return {
    kind: "resize",
    widthPt: box.width,
    heightPt: box.height,
    label: sizeHudLabel(box, unit),
  };
}

/** The angle pill for the rotation the gesture is about to commit. */
export function rotateHud(rotationDeg: number): TransformHud {
  return { kind: "rotate", rotationDeg, label: formatRotation(rotationDeg) };
}

// Re-exported so the overlay and the readout tests keep one import surface for the pill math.
export {
  formatDimension,
  formatRotation,
  formatSnapGap,
  hudPillLayout,
  sizeHudLabel,
  type HudPillLayout,
} from "./hudMath.js";
