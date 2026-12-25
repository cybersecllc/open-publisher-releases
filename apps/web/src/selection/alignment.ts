/**
 * One-click align, distribute and centre-on-page geometry (#202, SPEC §3.2).
 *
 * Pure — no DOM, no React, no store — so `tests/unit/selection-alignment.test.ts` can assert the
 * exact deltas a click produces. Everything is in points in page space (+y down, 1 in = 72 pt),
 * never in screen pixels and never in text-measured units: the layout engine owns text metrics and
 * this module only moves boxes.
 *
 * Targets, by operation:
 *
 *   - **Align, 2+ objects** — the selection's bounding box: the union of the selected objects'
 *     rotated bounds, so a rotated frame aligns by the edges a user actually sees.
 *   - **Align, 1 object** — the active page's margin box, i.e. the trim box inset by the page
 *     margins (inside/outside swap on facing verso pages through `@opub/layout`'s
 *     `pageMargins`, so the Inspector and the smart guides agree on which side is which). With
 *     zero margins that box *is* the trim box.
 *   - **Distribute, 3+ objects** — equal gaps between consecutive bounding boxes, in selection
 *     order sorted by leading edge. The first and last boxes do not move; every gap becomes
 *     `(span − Σ widths) / (n − 1)`, which may be negative when the boxes overlap.
 *   - **Centre on page** — the trim box centre on one axis, for any number of objects.
 *
 * Locked objects keep their geometry (the same rule as `transformableObjects`): they are dropped
 * from the calculation, not merely from the command, so an aligned row is aligned among the objects
 * the user may actually move. The caller (Inspector) dispatches the returned moves as exactly one
 * `MoveObjects` command, so apply-then-undo is the identity.
 */
import type { Command, PageObject, PageSetup } from "@opub/core";
import { pageMargins } from "@opub/layout";

import { objectBounds } from "./objects.js";
import { boxCentre, unionBoxes, type Box } from "./geometry.js";

/** The align/distribute operations the Inspector's button row exposes. */
export type AlignmentAction =
  | "align-left"
  | "align-h-center"
  | "align-right"
  | "align-top"
  | "align-v-middle"
  | "align-bottom"
  | "distribute-h"
  | "distribute-v"
  | "center-page-h"
  | "center-page-v";

/** One object's move for this action, in points. `dx`/`dy` are added to `object.x`/`object.y`. */
export interface ObjectDelta {
  readonly id: string;
  readonly dx: number;
  readonly dy: number;
}

/** Below this, a delta is float noise rather than a move worth a history entry. */
const EPSILON_PT = 1e-9;

/** The page's trim box: the physical page, bleed and margins excluded. Origin top-left. */
export function pageTrimBox(pageSetup: PageSetup): Box {
  return { x: 0, y: 0, width: pageSetup.widthPt, height: pageSetup.heightPt };
}

/**
 * The page's margin box — the printable area, top-left origin. `pageIndex` is zero-based and only
 * matters with facing pages, where unequal inside/outside margins mirror.
 */
export function pageMarginBox(pageSetup: PageSetup, pageIndex = 0): Box {
  const sides = pageMargins(pageSetup, pageIndex);
  const { widthPt, heightPt, margins } = pageSetup;
  return {
    x: sides.left,
    y: margins.top,
    width: Math.max(0, widthPt - sides.left - sides.right),
    height: Math.max(0, heightPt - margins.top - margins.bottom),
  };
}

/** The box a one-object align lands on: the margin box inside the trim box. */
function singleObjectTargetBox(pageSetup: PageSetup, pageIndex: number): Box {
  return pageMarginBox(pageSetup, pageIndex);
}

/** Left / centre / right edge of a box on x. */
function edgeX(box: Box, side: "start" | "center" | "end"): number {
  switch (side) {
    case "start":
      return box.x;
    case "center":
      return box.x + box.width / 2;
    default:
      return box.x + box.width;
  }
}

/** Top / middle / bottom edge of a box on y. */
function edgeY(box: Box, side: "start" | "center" | "end"): number {
  switch (side) {
    case "start":
      return box.y;
    case "center":
      return box.y + box.height / 2;
    default:
      return box.y + box.height;
  }
}

/** Keeps only moves that actually move something, so a no-op produces no command. */
function onlyMoves(deltas: readonly ObjectDelta[]): ObjectDelta[] {
  return deltas.filter(
    (delta) => Math.abs(delta.dx) > EPSILON_PT || Math.abs(delta.dy) > EPSILON_PT,
  );
}

/**
 * Deltas for one align operation.
 *
 * With two or more movable objects the target is the selection's own bounding box (union of rotated
 * bounds), which is what "align these to each other" means. With exactly one it is the active page's
 * margin box, so a lone frame snaps to the printable area rather than to itself (a degenerate
 * zero-size target). Nothing selected yields no deltas.
 */
export function alignDeltas(
  objects: readonly PageObject[],
  action: AlignmentAction,
  pageSetup: PageSetup,
  pageIndex = 0,
): ObjectDelta[] {
  // Locked objects keep their geometry: the same rule as `transformableObjects`, applied to the
  // list the caller already has (this module never holds a page).
  const unlocked = objects.filter((object) => !object.locked);
  if (unlocked.length === 0) return [];
  const bounds = unlocked.map((object) => objectBounds(object));
  const target =
    unlocked.length === 1
      ? singleObjectTargetBox(pageSetup, pageIndex)
      : (unionBoxes(bounds) ?? singleObjectTargetBox(pageSetup, pageIndex));

  const deltas: ObjectDelta[] = [];
  for (let index = 0; index < unlocked.length; index += 1) {
    const box = bounds[index]!;
    let dx = 0;
    let dy = 0;
    switch (action) {
      case "align-left":
        dx = edgeX(target, "start") - edgeX(box, "start");
        break;
      case "align-h-center":
        dx = edgeX(target, "center") - edgeX(box, "center");
        break;
      case "align-right":
        dx = edgeX(target, "end") - edgeX(box, "end");
        break;
      case "align-top":
        dy = edgeY(target, "start") - edgeY(box, "start");
        break;
      case "align-v-middle":
        dy = edgeY(target, "center") - edgeY(box, "center");
        break;
      case "align-bottom":
        dy = edgeY(target, "end") - edgeY(box, "end");
        break;
      default:
        return [];
    }
    deltas.push({ id: unlocked[index]!.id, dx, dy });
  }
  return onlyMoves(deltas);
}

/** Sort order for distribute: leading edge, then trailing edge, then id — deterministic. */
function leadingOrder(objects: readonly PageObject[], axis: "x" | "y"): PageObject[] {
  const sorted = objects.slice();
  sorted.sort((a, b) => {
    const boxA = objectBounds(a);
    const boxB = objectBounds(b);
    const lead = axis === "x" ? boxA.x - boxB.x : boxA.y - boxB.y;
    if (lead !== 0) return lead;
    const trail =
      axis === "x"
        ? boxA.x + boxA.width - (boxB.x + boxB.width)
        : boxA.y + boxA.height - (boxB.y + boxB.height);
    if (trail !== 0) return trail;
    return a.id.localeCompare(b.id);
  });
  return sorted;
}

/**
 * Deltas for equal-gap distribution on one axis.
 *
 * Fewer than three movable objects cannot be distributed (two boxes define their own gap and the
 * ends are both fixed), so this returns no deltas and the caller leaves the document untouched.
 * The outer two boxes are pinned; the inner ones are placed so every consecutive gap is the same.
 */
export function distributeDeltas(objects: readonly PageObject[], axis: "x" | "y"): ObjectDelta[] {
  const unlocked = objects.filter((object) => !object.locked);
  if (unlocked.length < 3) return [];
  const ordered = leadingOrder(unlocked, axis);
  const bounds = ordered.map((object) => objectBounds(object));
  const size = (box: Box) => (axis === "x" ? box.width : box.height);
  const start = (box: Box) => (axis === "x" ? box.x : box.y);

  const first = bounds[0]!;
  const last = bounds[bounds.length - 1]!;
  const span = start(last) + size(last) - start(first);
  const occupied = bounds.reduce((total, box) => total + size(box), 0);
  const gap = (span - occupied) / (ordered.length - 1);

  const deltas: ObjectDelta[] = [];
  let cursor = start(first) + size(first);
  for (let index = 1; index < ordered.length; index += 1) {
    cursor += gap;
    const delta = index === ordered.length - 1 ? 0 : cursor - start(bounds[index]!);
    deltas.push({
      id: ordered[index]!.id,
      dx: axis === "x" ? delta : 0,
      dy: axis === "y" ? delta : 0,
    });
    cursor += size(bounds[index]!);
  }
  return onlyMoves(deltas);
}

/**
 * Deltas that put every movable object's bounding-box centre on the page's trim centre for one
 * axis. This is the classic "centre on page", not "centre inside the margins": a full-bleed hero
 * image should centre on the sheet.
 */
export function centerOnPageDeltas(
  objects: readonly PageObject[],
  axis: "x" | "y",
  pageSetup: PageSetup,
): ObjectDelta[] {
  const unlocked = objects.filter((object) => !object.locked);
  if (unlocked.length === 0) return [];
  const centre = boxCentre(pageTrimBox(pageSetup));
  return onlyMoves(
    unlocked.map((object) => {
      const box = objectBounds(object);
      return axis === "x"
        ? { id: object.id, dx: centre.x - boxCentre(box).x, dy: 0 }
        : { id: object.id, dx: 0, dy: centre.y - boxCentre(box).y };
    }),
  );
}

/** Deltas for any action in the row, whatever its group. */
export function alignmentDeltas(
  objects: readonly PageObject[],
  action: AlignmentAction,
  pageSetup: PageSetup,
  pageIndex = 0,
): ObjectDelta[] {
  switch (action) {
    case "distribute-h":
      return distributeDeltas(objects, "x");
    case "distribute-v":
      return distributeDeltas(objects, "y");
    case "center-page-h":
      return centerOnPageDeltas(objects, "x", pageSetup);
    case "center-page-v":
      return centerOnPageDeltas(objects, "y", pageSetup);
    default:
      return alignDeltas(objects, action, pageSetup, pageIndex);
  }
}

/**
 * One `MoveObjects` command for `action`, addressed to `pageId` — or `null` when nothing moves.
 *
 * Locked objects are already absent from the deltas, and `MoveObjects` would refuse the whole
 * command if one were included, so skipping them here is what keeps a mixed selection working.
 */
export function alignmentCommand(
  pageId: string,
  objects: readonly PageObject[],
  action: AlignmentAction,
  pageSetup: PageSetup,
  pageIndex = 0,
): Command | null {
  const deltas = alignmentDeltas(objects, action, pageSetup, pageIndex);
  if (deltas.length === 0) return null;
  const byId = new Map(objects.map((object) => [object.id, object]));
  const moves = deltas
    .map((delta) => {
      const object = byId.get(delta.id);
      return object === undefined
        ? null
        : { id: delta.id, x: object.x + delta.dx, y: object.y + delta.dy };
    })
    .filter((move): move is { id: string; x: number; y: number } => move !== null);
  if (moves.length === 0) return null;
  return { type: "MoveObjects", pageId, objects: moves };
}
