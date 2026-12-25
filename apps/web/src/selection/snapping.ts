/**
 * Live smart guides for the drag and resize gestures (#26).
 *
 * `@opub/layout` already owns the snapping geometry (`computeSnapGuides`): which alignment
 * candidates exist for a rectangle — page centre, page margins, sibling object edges and centres,
 * ruler guides — and which of them the rectangle is within 6 pt of. This module is the interaction
 * layer on top of it, and stays just as pure: given the box the pointer produced and the page's
 * candidates, it answers
 *
 *   - what box the drag should actually commit (snapped, or the raw box under Alt), and
 *   - which indicator lines to draw, where, and what gap the badge should read.
 *
 * Nothing here touches React, the store or the DOM, so `tests/unit/selection-snapping.test.ts` can
 * assert the exact numbers a user sees.
 *
 * The snapped box is what the caller hands to the command (`MoveObjects` / `SetObjectGeometry`),
 * never a separate visual-only correction: the document lands exactly on the guide.
 */

import type { Guide as PageGuide, PageSetup } from "@opub/core";
import {
  computeSnapGuides,
  pageMargins,
  type Rect,
  type SnapGuide,
  type SnapKind,
} from "@opub/layout";

import { handleSigns, type Box, type Point, type ResizeHandle } from "./geometry.js";

/** Everything a drag may align to on the current page. */
export interface SnapCandidates {
  /** Page setup: width/height, margins and facing-page flag drive the centre and margin lines. */
  readonly pageSetup: PageSetup;
  /** Zero-based page index, so facing pages mirror their inside/outside margins. Defaults to 0. */
  readonly pageIndex?: number;
  /** Boxes of the objects this drag must not align to itself (the other objects on the page). */
  readonly siblings?: readonly Rect[];
  /** The page's saved ruler guides (`Page.guides`). */
  readonly guides?: readonly PageGuide[];
  /** Snap distance in points; `@opub/layout`'s 6 pt default when omitted. */
  readonly thresholdPt?: number;
  /** Grid interval in points; omitted means no grid snapping. */
  readonly gridPt?: number | null;
}

/**
 * What an indicator line came from: every `@opub/layout` snap kind, plus the equal-spacing badge
 * (#272), which is measured here rather than snapped to — see {@link equalSpacingGuides}.
 */
export type SmartGuideKind = SnapKind | "equal-spacing";

/** One alignment line to draw, in page points. */
export interface SmartGuide {
  readonly axis: "x" | "y";
  /** The line's position on its axis: x for a vertical line, y for a horizontal one. */
  readonly positionPt: number;
  readonly kind: SmartGuideKind;
  /**
   * Unsigned distance from the dragged geometry to the line, measured **before** snapping — the gap
   * the guide closed, which is what the distance badge reads. Always `<= thresholdPt`.
   */
  readonly gapPt: number;
  /** Extent of the indicator line across the page, on the perpendicular axis. */
  readonly startPt: number;
  readonly endPt: number;
  /** Where the distance badge sits, in page points. */
  readonly badgeXPt: number;
  readonly badgeYPt: number;
  /** The document guide that produced the line, when `kind` is `"ruler-guide"`. */
  readonly guideId?: string;
}

export interface SnapDragResult {
  /** The geometry the command should commit: snapped, or the input box under Alt. */
  readonly box: Box;
  /** Offset applied to the raw box on each axis (0 under Alt or with nothing in range). */
  readonly delta: Point;
  /** The lines the box actually landed on. Empty when nothing snapped. */
  readonly guides: readonly SmartGuide[];
}

export interface ResizeSnapOptions {
  /** Hold Alt to keep the raw pointer delta (snapping suppressed). */
  readonly altKey?: boolean;
  /**
   * Shift is held, so `resizeFrame` keeps the box's aspect ratio and derives one dimension from the
   * other. A locked ratio couples the axes, so only one snapped edge can be honoured: the guide with
   * the larger correction wins and the other dimension follows the ratio. Without this the overlay
   * would draw a line the committed box never reaches.
   */
  readonly aspectLock?: boolean;
  /** Smallest width/height the snapped box may take, in points. Defaults to 0. */
  readonly minSize?: number;
}

const EPSILON = 1e-6;

/**
 * Position of the "stationary" edge while probing a resize.
 *
 * A resize must only snap the edges the handle actually moves. `computeSnapGuides` snaps both
 * edges and the centre, so probing the real box would let the anchored edge (often parked on a
 * margin guide at drag start) win the nearest-candidate contest and freeze the drag. Probing a box
 * whose other edge sits far outside any possible candidate leaves the moving edge as the only one
 * that can match; the centre then also falls far away, which is what a resize wants — a frame is
 * resized by its edges, not by its centre.
 */
const PROBE_FAR_PT = 1e6;

/** Maps a `@opub/layout` snap guide to the overlay's line plus badge anchor. */
function toSmartGuide(
  guide: SnapGuide,
  gapBox: Box,
  pageSetup: PageSetup,
  badge: Point,
): SmartGuide {
  const gapPt = pairedDistance(guide.axis, guide.kind, guide.positionPt, gapBox);
  const base = {
    axis: guide.axis,
    positionPt: guide.positionPt,
    kind: guide.kind,
    gapPt,
    badgeXPt: badge.x,
    badgeYPt: badge.y,
  };
  const line =
    guide.axis === "x"
      ? { startPt: 0, endPt: pageSetup.heightPt }
      : { startPt: 0, endPt: pageSetup.widthPt };
  return {
    ...base,
    ...line,
    ...(guide.guideId === undefined ? {} : { guideId: guide.guideId }),
  };
}

/** Centre guides pair with the rect's centre; every other kind pairs with an edge (see snap.ts). */
function isCentreGuide(kind: SnapKind): boolean {
  return kind === "page-centre" || kind === "sibling-centre";
}

/** Distance from the guide line to the part of the box the guide pairs with. */
function pairedDistance(axis: "x" | "y", kind: SnapKind, positionPt: number, box: Box): number {
  const start = axis === "x" ? box.x : box.y;
  const size = axis === "x" ? box.width : box.height;
  if (isCentreGuide(kind)) return Math.abs(positionPt - (start + size / 2));
  return Math.min(Math.abs(positionPt - start), Math.abs(positionPt - (start + size)));
}

function snapOptions(candidates: SnapCandidates): {
  thresholdPt?: number;
  guides?: readonly PageGuide[];
  gridPt?: number | null;
  pageIndex?: number;
} {
  const options: {
    thresholdPt?: number;
    guides?: readonly PageGuide[];
    gridPt?: number | null;
    pageIndex?: number;
  } = {};
  if (candidates.thresholdPt !== undefined) options.thresholdPt = candidates.thresholdPt;
  if (candidates.guides !== undefined) options.guides = candidates.guides;
  if (candidates.gridPt !== undefined) options.gridPt = candidates.gridPt;
  if (candidates.pageIndex !== undefined) options.pageIndex = candidates.pageIndex;
  return options;
}

/** Only the lines the box landed on are drawn; the layout calls the rest "approaching" hints. */
function landedGuides(
  guides: readonly SnapGuide[],
  gapBox: Box,
  pageSetup: PageSetup,
  badge: Point,
): SmartGuide[] {
  return guides
    .filter((guide) => guide.withinThreshold)
    .map((guide) => toSmartGuide(guide, gapBox, pageSetup, badge));
}

/**
 * How close the two gaps must be to read as *equal* spacing, in points.
 *
 * Snapping lands an edge exactly on a neighbour, but equal gaps on both sides of a dragged object
 * are a consequence of where the pointer stopped, not of a snap: an exact comparison would only
 * ever fire on a lucky pixel. One point is well under a device pixel at any working zoom, so a drag
 * that looks even on screen badges as even.
 */
export const EQUAL_SPACING_TOLERANCE_PT = 1;

/** Reach of the synthetic margin rectangles; far enough to never be the near edge of the page. */
const MARGIN_PEER_PT = 1e6;

/**
 * Everything an equal-spacing badge may measure a gap against: the page's sibling objects **and**
 * its margin lines.
 *
 * Margins are not rectangles, so each is expressed as the rect that reaches its line from outside
 * the page — the left margin is the rect ending at `sides.left`, the bottom margin the rect starting
 * at `heightPt - margins.bottom`. That way one edge-pairing rule measures a gap to a margin and a
 * gap to a sibling alike.
 */
function spacingPeers(candidates: SnapCandidates): Rect[] {
  const { pageSetup } = candidates;
  const sides = pageMargins(pageSetup, candidates.pageIndex ?? 0);
  const { widthPt, heightPt, margins } = pageSetup;
  const far = MARGIN_PEER_PT;
  return [
    ...(candidates.siblings ?? []),
    { x: -far, y: 0, width: far + sides.left, height: heightPt },
    { x: widthPt - sides.right, y: 0, width: far + sides.right, height: heightPt },
    { x: 0, y: -far, width: widthPt, height: far + margins.top },
    { x: 0, y: heightPt - margins.bottom, width: widthPt, height: far + margins.bottom },
  ];
}

/**
 * The equal-spacing badges for a box sitting evenly between two neighbours on one axis (#272).
 *
 * Not a snap: the box is where the gesture put it, and this only *reports* that the gap to the
 * nearest neighbour behind it and the gap to the nearest one in front of it are the same. The
 * badges are the two gaps themselves, so the user reads `20 pt` on both sides and sees they match.
 * Neighbours that overlap the box on the axis are not neighbours for spacing purposes; a box with
 * nothing on one side has no equal spacing to report.
 */
function axisSpacing(
  axis: "x" | "y",
  box: Box,
  peers: readonly Rect[],
  tolerancePt: number,
): SmartGuide[] {
  const start = axis === "x" ? box.x : box.y;
  const size = axis === "x" ? box.width : box.height;
  const end = start + size;

  let before: number | null = null;
  let after: number | null = null;
  for (const peer of peers) {
    const peerStart = axis === "x" ? peer.x : peer.y;
    const peerSize = axis === "x" ? peer.width : peer.height;
    const peerEnd = peerStart + peerSize;
    if (peerEnd <= start + EPSILON) {
      before = before === null ? peerEnd : Math.max(before, peerEnd);
    } else if (peerStart >= end - EPSILON) {
      after = after === null ? peerStart : Math.min(after, peerStart);
    }
  }
  if (before === null || after === null) return [];

  const gapBefore = start - before;
  const gapAfter = after - end;
  if (Math.abs(gapBefore - gapAfter) > tolerancePt + EPSILON) return [];
  const gapPt = (gapBefore + gapAfter) / 2;
  // Two objects butted together are not "evenly spaced"; they are flush, and a 0 badge is noise.
  if (gapPt <= EPSILON) return [];

  // The gaps run along `axis`, so each reads as a line on the perpendicular axis at the box's
  // centre — the same orientation a smart guide uses, so the overlay draws both the same way.
  const cross = axis === "x" ? box.y + box.height / 2 : box.x + box.width / 2;
  const segment = (
    from: number,
    to: number,
  ): { axis: "x" | "y"; positionPt: number; startPt: number; endPt: number } => ({
    axis: axis === "x" ? "y" : "x",
    positionPt: cross,
    startPt: from,
    endPt: to,
  });
  const beforeSegment = segment(before, start);
  const afterSegment = segment(end, after);
  return [
    {
      ...beforeSegment,
      kind: "equal-spacing",
      gapPt,
      badgeXPt: (before + start) / 2,
      badgeYPt: cross,
    },
    {
      ...afterSegment,
      kind: "equal-spacing",
      gapPt,
      badgeXPt: (end + after) / 2,
      badgeYPt: cross,
    },
  ];
}

/**
 * The equal-spacing indicators for `box` against `peers`, one pair of badges per axis that reads
 * evenly. `peers` are the rects whose edges a gap is measured to — siblings and, through
 * {@link spacingPeers}, the page's margin lines.
 */
export function equalSpacingGuides(
  box: Box,
  peers: readonly Rect[],
  tolerancePt: number = EQUAL_SPACING_TOLERANCE_PT,
): SmartGuide[] {
  const tolerance = Number.isFinite(tolerancePt)
    ? Math.max(0, tolerancePt)
    : EQUAL_SPACING_TOLERANCE_PT;
  return [...axisSpacing("x", box, peers, tolerance), ...axisSpacing("y", box, peers, tolerance)];
}

/**
 * Snaps a moving box to the page's alignment candidates.
 *
 * `altKey` suppresses snapping entirely and returns the raw box, so the object keeps the exact
 * pointer delta. Otherwise the box is translated (never scaled) onto the nearest candidate on each
 * axis, and the lines it landed on are returned for the overlay.
 */
export function snapDuringDrag(
  box: Box,
  candidates: SnapCandidates,
  altKey = false,
): SnapDragResult {
  if (altKey) return { box: { ...box }, delta: { x: 0, y: 0 }, guides: [] };

  const result = computeSnapGuides(
    box,
    candidates.siblings ?? [],
    candidates.pageSetup,
    snapOptions(candidates),
  );

  const badge = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const snapped = {
    x: box.x + result.dx,
    y: box.y + result.dy,
    width: box.width,
    height: box.height,
  };
  return {
    box: snapped,
    delta: { x: result.dx, y: result.dy },
    guides: [
      ...landedGuides(result.guides, box, candidates.pageSetup, badge),
      ...equalSpacingGuides(snapped, spacingPeers(candidates)),
    ],
  };
}

/** The rect a resize probes with: the moving edges keep their true position, the rest move away. */
function movingEdgeProbe(box: Box, handle: ResizeHandle): Rect {
  const { sx, sy } = handleSigns(handle);
  const [x, width] = probeSpan(box.x, box.width, sx);
  const [y, height] = probeSpan(box.y, box.height, sy);
  return { x, y, width, height };
}

/** A span whose `sign` edge is `start`/`start + size`, and whose other edge is out of range. */
function probeSpan(start: number, size: number, sign: -1 | 0 | 1): readonly [number, number] {
  if (sign === 1) return [-PROBE_FAR_PT, start + size + PROBE_FAR_PT];
  if (sign === -1) return [start, PROBE_FAR_PT - start];
  return [PROBE_FAR_PT, 0];
}

/**
 * Snaps the edges a resize handle is moving, leaving the anchored edges exactly where they are.
 *
 * `box` is the box the raw pointer delta produced (see `resizeFrame`). The returned `delta` is the
 * correction to add to the pointer in page space: feeding `pointer + delta` back through
 * `resizeCommand` makes the command produce the snapped geometry, so the document lands on the
 * guide. A snap that would take the frame below `minSize` is dropped rather than clamped.
 */
export function snapDuringResize(
  box: Box,
  handle: ResizeHandle,
  candidates: SnapCandidates,
  options: ResizeSnapOptions = {},
): SnapDragResult {
  if (options.altKey === true) {
    return { box: { ...box }, delta: { x: 0, y: 0 }, guides: [] };
  }

  const { sx, sy } = handleSigns(handle);
  const minSize = options.minSize ?? 0;
  const aspectLock = options.aspectLock === true && box.width > 0 && box.height > 0;
  const probe = movingEdgeProbe(box, handle);
  // The probe parks the other edge a million points away, so grid lines (which are derived from the
  // edge values themselves) would come back at that same far-away position with a zero distance and
  // outbid the moving edge. Resizes therefore snap to page, sibling and ruler lines only.
  const result = computeSnapGuides(
    probe,
    candidates.siblings ?? [],
    candidates.pageSetup,
    snapOptions({ ...candidates, gridPt: null }),
  );

  let dx = sx === 0 ? 0 : result.dx;
  let dy = sy === 0 ? 0 : result.dy;

  if (aspectLock) {
    // Shift keeps the ratio, so the two axes are not independent: honouring both corrections would
    // commit a box that lands on neither guide. Keep the larger one and let the other dimension
    // follow the ratio below.
    if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
    else dx = 0;
  }

  const next = { ...box };
  if (sx === 1) {
    if (box.width + dx < minSize - EPSILON) dx = 0;
    else next.width = box.width + dx;
  } else if (sx === -1) {
    if (box.width - dx < minSize - EPSILON) dx = 0;
    else {
      next.x = box.x + dx;
      next.width = box.width - dx;
    }
  }
  if (sy === 1) {
    if (box.height + dy < minSize - EPSILON) dy = 0;
    else next.height = box.height + dy;
  } else if (sy === -1) {
    if (box.height - dy < minSize - EPSILON) dy = 0;
    else {
      next.y = box.y + dy;
      next.height = box.height - dy;
    }
  }

  if (aspectLock) {
    // The honoured edge moved; the other dimension follows the ratio from `box` (which Shift already
    // locked), anchored on the handle's fixed edge — the same anchoring `resizeBox` uses.
    const aspect = box.width / box.height;
    if (Math.abs(dx) > EPSILON) {
      next.height = next.width / aspect;
      next.y = sy === -1 ? box.y + (box.height - next.height) : box.y;
    } else if (Math.abs(dy) > EPSILON) {
      next.width = next.height * aspect;
      next.x = sx === -1 ? box.x + (box.width - next.width) : box.x;
    }
  }

  const axes = new Set<"x" | "y">();
  if (sx !== 0 && Math.abs(dx) > EPSILON) axes.add("x");
  if (sy !== 0 && Math.abs(dy) > EPSILON) axes.add("y");

  const badge = {
    x: sx === 1 ? box.x + box.width : sx === -1 ? box.x : box.x + box.width / 2,
    y: sy === 1 ? box.y + box.height : sy === -1 ? box.y : box.y + box.height / 2,
  };
  const guides = landedGuides(result.guides, probe, candidates.pageSetup, badge).filter((guide) =>
    axes.has(guide.axis),
  );

  return {
    box: next,
    delta: { x: dx, y: dy },
    guides: [...guides, ...equalSpacingGuides(next, spacingPeers(candidates))],
  };
}
