/**
 * Click-and-drag placement for the insert tools (issue #259).
 *
 * The toolbar arms a `drawTool`; the pasteboard turns a pointer drag on a page into the box a
 * `CreateObject` command should use. Keeping that arithmetic here — pure, no React, no store —
 * means the gesture and its unit tests share one implementation of "what bounds did the user
 * draw?", exactly like `selection/geometry.ts` does for moves and resizes.
 *
 * Everything is in page points (+y down, 1 pt = 1/72 in). The UI converts to CSS pixels only at
 * the pointer boundary; no document value is ever an inch or a screen pixel.
 */
import { createObjectSize, type CreatableKind } from "@opub/core";

import { rectFromPoints, type Box, type Point } from "./geometry.js";

/**
 * A pointer that moved less than this in **both** axes is a click, not a drag, and creates the
 * kind's default box at the click point. Two points keeps a shaky click from producing a 1 × 1 pt
 * sliver while still letting a deliberate 3 pt drag through.
 */
export const DRAW_CLICK_THRESHOLD_PT = 2;

/**
 * Kinds the insert menu arms for a drag. Images arrive from a file picker and tables are authored
 * whole, so neither is drawn: picking them keeps its one-click insert behaviour.
 */
const DRAWABLE_KINDS: ReadonlySet<CreatableKind> = new Set<CreatableKind>([
  "text",
  "rect",
  "ellipse",
  "line",
  "arrow",
  "polygon",
  "star",
]);

/** True when picking `kind` from the Insert menu should enter draw mode. */
export function isDrawableKind(kind: CreatableKind): boolean {
  return DRAWABLE_KINDS.has(kind);
}

/**
 * The part of the editor store a cancelled draw touches. Kept structural so the key rule below can
 * be unit-tested in Node, exactly like `spacePanAllowed` in `editing/shortcuts.ts`.
 */
export interface DrawModeHost {
  readonly drawTool: CreatableKind | null;
  setDrawTool: (kind: CreatableKind | null) => void;
}

/**
 * True when `key` is `Escape` and a draw tool is armed: draw mode is cancelled and the cursor
 * returns to Select without running a command, so the document and its history are untouched
 * (#259). `false` means the key was not draw mode's to take — the canvas then clears the object
 * selection as usual.
 */
export function handleDrawModeKey(key: string, host: DrawModeHost): boolean {
  if (key !== "Escape" || host.drawTool === null) return false;
  host.setDrawTool(null);
  return true;
}

/** Clamps a page-space point to the page box, so a drag that leaves the page still draws inside it. */
export function clampPointToPage(point: Point, pageWidthPt: number, pageHeightPt: number): Point {
  return {
    x: Math.min(Math.max(0, point.x), Math.max(0, pageWidthPt)),
    y: Math.min(Math.max(0, point.y), Math.max(0, pageHeightPt)),
  };
}

/** True when the pointer moved far enough in at least one axis to be a drag rather than a click. */
export function isDragFromPoints(start: Point, end: Point): boolean {
  return (
    Math.abs(end.x - start.x) >= DRAW_CLICK_THRESHOLD_PT ||
    Math.abs(end.y - start.y) >= DRAW_CLICK_THRESHOLD_PT
  );
}

/**
 * The default box a click places: the kind's `CreateObject` size, anchored at the click and kept
 * inside the page. A line's zero height is preserved (the schema allows exactly that); every other
 * kind keeps its real height.
 */
function clickPlacement(
  kind: CreatableKind,
  point: Point,
  pageWidthPt: number,
  pageHeightPt: number,
): Box {
  const size = createObjectSize(kind);
  return {
    x: Math.max(0, Math.min(point.x, pageWidthPt - size.width)),
    y: Math.max(0, Math.min(point.y, pageHeightPt - size.height)),
    width: size.width,
    height: size.height,
  };
}

/** The smallest dimension `CreateObject` will accept for a box, in points (see `invariants.ts`). */
export const DRAW_MIN_SIZE_PT = 1;

/**
 * The box a drag from `start` to `end` draws, the kind's default box for a click, or `null` when
 * the drag is too thin to be a real box.
 *
 * The two pointer corners become the box regardless of drag direction, in page points. A drag that
 * moved past the click threshold but collapsed an axis below `DRAW_MIN_SIZE_PT` is **cancelled**
 * rather than clamped: a 1 pt sliver is not a frame the user drew, and inventing one would put a
 * shape in the document and a history entry behind it that nobody asked for. Lines and arrows keep
 * their schema allowance of one zero axis (a vertical or horizontal line), so they only cancel when
 * both axes collapse.
 */
export function placementFromDraw(
  kind: CreatableKind,
  start: Point,
  end: Point,
  pageWidthPt: number,
  pageHeightPt: number,
): Box | null {
  const from = clampPointToPage(start, pageWidthPt, pageHeightPt);
  const to = clampPointToPage(end, pageWidthPt, pageHeightPt);
  if (!isDragFromPoints(from, to)) {
    return clickPlacement(kind, from, pageWidthPt, pageHeightPt);
  }

  const drawn = rectFromPoints(from, to);
  const zeroAxisAllowed = kind === "line" || kind === "arrow";
  const tooThin = zeroAxisAllowed
    ? drawn.width < DRAW_MIN_SIZE_PT && drawn.height < DRAW_MIN_SIZE_PT
    : drawn.width < DRAW_MIN_SIZE_PT || drawn.height < DRAW_MIN_SIZE_PT;
  if (tooThin) return null;
  return {
    x: drawn.x,
    y: drawn.y,
    // A line/arrow drawn straight down (or across) has no extent on one axis; the schema allows
    // exactly that, but keeps the other axis at the 1 pt floor.
    width: Math.max(DRAW_MIN_SIZE_PT, drawn.width),
    height: Math.max(zeroAxisAllowed ? 0 : DRAW_MIN_SIZE_PT, drawn.height),
  };
}
