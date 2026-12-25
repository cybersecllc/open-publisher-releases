/**
 * The floating `Replace | Crop` pill for a single selected image frame (#273).
 *
 * Kept pure and DOM-free so the two decisions — *when* the pill appears and *where* it sits — are
 * testable without a browser. The component only renders what this returns; every action it fires
 * is the same command or file-picker path the Inspector and canvas context menu already use.
 */
import type { ImageFrameObject, Page } from "@opub/core";

import { lockedThroughAncestors } from "./contextMenu.js";
import type { Box, Point } from "./geometry.js";
import { objectBounds, selectedObjects } from "./objects.js";

/**
 * The image frame the pill belongs to: exactly one selected, visible, unlocked image frame.
 *
 * A multi-selection is not a photo the user can Replace or Crop as a unit, and a locked frame —
 * including one inside a locked group — would only receive an `object-locked` refusal, so the
 * pill stays out of the way rather than offering actions that cannot run.
 */
export function quickPillFrame(
  page: Page,
  selectedIds: readonly string[],
): ImageFrameObject | null {
  if (selectedIds.length !== 1) return null;
  const selected = selectedObjects(page, selectedIds);
  const frame = selected.length === 1 ? selected[0]! : null;
  if (frame === null || frame.type !== "image" || !frame.visible) return null;
  if (frame.locked || lockedThroughAncestors(page.objects, frame.id)) return null;
  return frame;
}

/** The pill's fixed on-screen size in CSS px; the placement below clamps with these. */
export const QUICK_PILL_WIDTH = 132;
export const QUICK_PILL_HEIGHT = 26;

/** Space between the pill and the selection / canvas edge, in CSS px. */
const GAP_PX = 8;
const EDGE_PX = 4;

export interface QuickPillPlacement {
  readonly left: number;
  readonly top: number;
  /** True when the frame's top edge was too close to the canvas top, so the pill hangs below. */
  readonly below: boolean;
}

/**
 * Where the pill sits in pasteboard CSS px.
 *
 * The pasteboard translates and scales the page stack, so the frame's page-point box is mapped
 * through exactly that transform: `pan + (page origin + box offset) * zoom`. The pill prefers the
 * space just above the frame's bounding box (rotation included) and flips below when that would
 * leave the canvas, then clamps horizontally so it never falls outside the viewport.
 */
export function quickPillPlacement(input: {
  readonly bounds: Box;
  readonly pageLeftPt: number;
  readonly pageTopPt: number;
  readonly pan: Point;
  readonly zoom: number;
  readonly viewport: { readonly width: number; readonly height: number };
}): QuickPillPlacement {
  const zoom = input.zoom > 0 ? input.zoom : 1;
  const left = input.pan.x + (input.pageLeftPt + input.bounds.x) * zoom;
  const top = input.pan.y + (input.pageTopPt + input.bounds.y) * zoom;
  const bottom = top + input.bounds.height * zoom;

  const above = top - QUICK_PILL_HEIGHT - GAP_PX;
  const below = above < EDGE_PX;
  const preferredTop = below ? bottom + GAP_PX : above;
  const maxTop = Math.max(EDGE_PX, input.viewport.height - QUICK_PILL_HEIGHT - EDGE_PX);
  const clampedTop = Math.min(Math.max(EDGE_PX, preferredTop), maxTop);
  const maxLeft = Math.max(EDGE_PX, input.viewport.width - QUICK_PILL_WIDTH - EDGE_PX);
  const clampedLeft = Math.min(Math.max(EDGE_PX, left), maxLeft);
  return { left: clampedLeft, top: clampedTop, below };
}

/** Convenience for the component: the frame's page-space bounding box, or `null`. */
export function quickPillBounds(frame: ImageFrameObject): Box {
  return objectBounds(frame);
}
