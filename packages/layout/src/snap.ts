/**
 * Smart snapping geometry.
 *
 * Pure geometry: given a moving rectangle, its sibling rectangles and the page setup, answer "how far
 * does this rectangle have to move to land on the nearest alignment candidate, and which candidates
 * fired?". No layout state, no mutation, no DOM — the editor turns the deltas into a drag offset and
 * draws the guides; the same numbers are reproducible in a test.
 *
 * Coordinate system: points, page coordinates, origin at the top-left of the page, y growing
 * downwards (the same space `PageObject.x`/`.y` live in). `Rect` contains the object's axis-aligned
 * bounds inclusive of its edges, so `x + width` is the right edge.
 *
 * Facing pages: `margins.inside` / `margins.outside` depend on whether a page is verso or recto.
 * {@link pageMargins} resolves the two side margins for a given page index; pass the page index in
 * `SnapOptions.pageIndex` so the margin candidates land on the correct side. Without it (index 0, a
 * right-hand page) the left margin is `inside` and the right margin is `outside`, and that is also
 * what every page gets when `facingPages` is false.
 *
 * Rotation is out of scope: `Rect` is axis-aligned, and a rotated object must be passed as its
 * axis-aligned bounding box by the caller. Nothing here looks at `rotationDeg`.
 */

import type { Guide as RulerGuide, PageSetup } from "@opub/core";

/** An axis-aligned rectangle in points, page coordinates, edges included. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What a snapping candidate came from. Ordered by tie-break priority, best first. */
export type SnapKind =
  "page-centre" | "margin" | "sibling-edge" | "sibling-centre" | "ruler-guide" | "grid";

const KIND_PRIORITY: Readonly<Record<SnapKind, number>> = {
  "page-centre": 0,
  margin: 1,
  "sibling-edge": 2,
  "sibling-centre": 3,
  "ruler-guide": 4,
  grid: 5,
};

/**
 * Orders strings by UTF-16 code unit, never by host locale.
 *
 * `localeCompare` makes guide order depend on the OS collation; the same drag would report its
 * guides in a different order on a different machine. Code units are the only stable choice.
 */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** One alignment line the editor can draw. */
export interface SnapGuide {
  readonly axis: "x" | "y";
  readonly positionPt: number;
  readonly kind: SnapKind;
  /**
   * True when the rectangle actually snapped to this line (the chosen position for the axis); false
   * for other candidates that merely fell inside the threshold and are shown as "approaching" snaps.
   */
  readonly withinThreshold: boolean;
  /** Id of the document guide that produced this candidate. Only set for `kind: "ruler-guide"`. */
  readonly guideId?: string;
}

/**
 * Spec name for {@link SnapGuide}, kept for existing callers. Note `@opub/core` also exports a
 * `Guide` (a saved document guide line with an id); this one is a transient snap result and only
 * carries a `guideId` when it came from a ruler guide.
 */
export type Guide = SnapGuide;

export interface SnapResult {
  /** Delta that moves the rect onto the chosen x candidate; 0 when nothing is in range. */
  readonly dx: number;
  /** Delta that moves the rect onto the chosen y candidate; 0 when nothing is in range. */
  readonly dy: number;
  /** Every candidate inside the threshold on either axis, sorted by position then kind. */
  readonly guides: readonly SnapGuide[];
}

/** Where the left and right paper margin lines fall on one page, in points from the left edge. */
export interface PageMargins {
  /** Distance from the page's left edge to its left margin line. */
  readonly left: number;
  /** Distance from the page's left edge to its right margin line. */
  readonly right: number;
}

export interface SnapOptions {
  /** Snap distance in points, inclusive. Defaults to 6. Negative values are clamped to 0. */
  readonly thresholdPt?: number;
  /**
   * The current page's ruler guides. Vertical guides (`axis: "x"`) contribute x candidates,
   * horizontal guides (`axis: "y"`) contribute y candidates. Each result carries the guide's `id`.
   */
  readonly guides?: readonly RulerGuide[];
  /** Grid interval in points. `null`/`undefined`, or a non-positive / non-finite value, turns it off. */
  readonly gridPt?: number | null;
  /** Zero-based page index used to mirror facing-page margins. Defaults to 0 (a right-hand page). */
  readonly pageIndex?: number;
}

/** Default snap distance: 6 pt (1/12 in), the Microsoft Publisher ballpark. */
export const DEFAULT_SNAP_THRESHOLD_PT = 6;

/** Tolerance for "same position" comparisons; far below one device pixel at any sane zoom. */
const EPSILON = 1e-9;

interface Candidate {
  readonly positionPt: number;
  readonly kind: SnapKind;
  readonly guideId?: string;
}

interface Chosen {
  readonly delta: number;
  readonly destinationPt: number;
}

/**
 * Resolves the left and right margin lines for one page.
 *
 * With `facingPages: false` every page is `{ left: inside, right: outside }`. With facing pages, the
 * 1-based page number decides: odd pages are right-hand (recto, spine on the left, so `inside` is the
 * left margin); even pages are left-hand (verso) and swap. `pageIndex` is zero-based, so index 0 is
 * page 1. Negative and fractional indices are floored; non-finite indices fall back to page 1.
 */
export function pageMargins(pageSetup: PageSetup, pageIndex = 0): PageMargins {
  const { inside, outside } = pageSetup.margins;
  const index = Number.isFinite(pageIndex) ? Math.floor(pageIndex) : 0;
  const verso = pageSetup.facingPages && Math.abs(index % 2) === 1;
  return verso ? { left: outside, right: inside } : { left: inside, right: outside };
}

/** The grid lines bracketing `value`: the one at or below it and the next one up. */
function bracketingGridLines(value: number, gridPt: number): readonly number[] {
  const below = Math.floor(value / gridPt) * gridPt;
  return [below, below + gridPt];
}

interface CandidateContext {
  readonly siblings: readonly Rect[];
  readonly pageSetup: PageSetup;
  readonly guides: readonly RulerGuide[];
  readonly gridPt: number | null;
  readonly pageIndex: number;
}

/**
 * Ruler guides and grid lines are EDGE guides: they pair with the rect's start/end edges, never its
 * centre (see `choose`), so only the edge values are needed to find the nearest grid lines.
 */
function gridCandidates(edgeValues: readonly number[], gridPt: number | null): Candidate[] {
  if (gridPt === null) return [];
  const candidates: Candidate[] = [];
  for (const value of edgeValues) {
    for (const positionPt of bracketingGridLines(value, gridPt)) {
      candidates.push({ positionPt, kind: "grid" });
    }
  }
  return candidates;
}

function xCandidates(edgeValues: readonly number[], ctx: CandidateContext): Candidate[] {
  const { widthPt } = ctx.pageSetup;
  const sides = pageMargins(ctx.pageSetup, ctx.pageIndex);
  const candidates: Candidate[] = [
    { positionPt: widthPt / 2, kind: "page-centre" },
    { positionPt: sides.left, kind: "margin" },
    { positionPt: widthPt - sides.right, kind: "margin" },
  ];
  for (const sibling of ctx.siblings) {
    candidates.push({ positionPt: sibling.x, kind: "sibling-edge" });
    candidates.push({ positionPt: sibling.x + sibling.width, kind: "sibling-edge" });
    candidates.push({ positionPt: sibling.x + sibling.width / 2, kind: "sibling-centre" });
  }
  for (const guide of ctx.guides) {
    if (guide.axis !== "x") continue;
    candidates.push({ positionPt: guide.positionPt, kind: "ruler-guide", guideId: guide.id });
  }
  candidates.push(...gridCandidates(edgeValues, ctx.gridPt));
  return candidates;
}

function yCandidates(edgeValues: readonly number[], ctx: CandidateContext): Candidate[] {
  const { heightPt, margins } = ctx.pageSetup;
  const candidates: Candidate[] = [
    { positionPt: heightPt / 2, kind: "page-centre" },
    { positionPt: margins.top, kind: "margin" },
    { positionPt: heightPt - margins.bottom, kind: "margin" },
  ];
  for (const sibling of ctx.siblings) {
    candidates.push({ positionPt: sibling.y, kind: "sibling-edge" });
    candidates.push({ positionPt: sibling.y + sibling.height, kind: "sibling-edge" });
    candidates.push({ positionPt: sibling.y + sibling.height / 2, kind: "sibling-centre" });
  }
  for (const guide of ctx.guides) {
    if (guide.axis !== "y") continue;
    candidates.push({ positionPt: guide.positionPt, kind: "ruler-guide", guideId: guide.id });
  }
  candidates.push(...gridCandidates(edgeValues, ctx.gridPt));
  return candidates;
}

/** The two moving edges of the rect on one axis: start and end. */
function movingEdges(start: number, size: number): readonly number[] {
  return [start, start + size];
}

/** The three moving values of the rect on one axis: start, end, centre (index 2 is the centre). */
function movingValues(start: number, size: number): readonly number[] {
  return [start, start + size, start + size / 2];
}

/**
 * A guide is either a **centre guide** (page centre, sibling centre) or an **edge/margin guide**
 * (margins, sibling edges, ruler guides, grid lines). The two classes pair with different parts of a
 * moving rect:
 *
 *   - centre guide  ↔  the rect's centre only
 *   - edge/margin   ↔  the rect's start or end edge only
 *
 * This is the operator's rule (2026-12-21): "match guide kind first, then prefer edge over centre if
 * still tied". It removes the old ambiguity where an 8 pt box could snap either by its centre or by
 * its edge, both closing the same gap — M4 renders guides from the same candidates, so the rule has
 * to be shared, not re-derived in the UI. Issue #46 added ruler guides and grid lines as edge guides
 * (a 1 pt grid line is not a meaningful target for a box's centre) without touching the rule itself.
 *
 * Final order: smaller distance, then edge-matched over centre-matched, then
 * page-centre > margin > sibling-edge > sibling-centre > ruler-guide > grid, then lower position.
 */
function isCentreGuide(kind: SnapKind): boolean {
  return kind === "page-centre" || kind === "sibling-centre";
}

function choose(
  values: readonly number[],
  candidates: readonly Candidate[],
  threshold: number,
): Chosen | null {
  let best: {
    delta: number;
    distance: number;
    edgeRank: number;
    priority: number;
    positionPt: number;
  } | null = null;

  for (const [index, value] of values.entries()) {
    const valueIsCentre = index === values.length - 1;
    for (const candidate of candidates) {
      // Rule 1: a guide only pairs with the part of the rect it is a guide *for*.
      if (isCentreGuide(candidate.kind) !== valueIsCentre) continue;
      const delta = candidate.positionPt - value;
      const distance = Math.abs(delta);
      if (distance > threshold + EPSILON) continue;

      const edgeRank = valueIsCentre ? 1 : 0; // Rule 2: edge beats centre at equal distance.
      const priority = KIND_PRIORITY[candidate.kind];
      if (best === null) {
        best = { delta, distance, edgeRank, priority, positionPt: candidate.positionPt };
        continue;
      }
      const better =
        distance < best.distance - EPSILON ||
        (Math.abs(distance - best.distance) <= EPSILON &&
          (edgeRank < best.edgeRank ||
            (edgeRank === best.edgeRank &&
              (priority < best.priority ||
                (priority === best.priority && candidate.positionPt < best.positionPt)))));
      if (better) best = { delta, distance, edgeRank, priority, positionPt: candidate.positionPt };
    }
  }
  return best === null ? null : { delta: best.delta, destinationPt: best.positionPt };
}

function guidesFor(
  axis: "x" | "y",
  candidates: readonly Candidate[],
  values: readonly number[],
  threshold: number,
  chosen: Chosen | null,
): SnapGuide[] {
  if (chosen === null) return [];
  const seen = new Set<string>();
  const guides: SnapGuide[] = [];
  for (const candidate of candidates) {
    const paired = values.filter(
      (_, index) => (index === values.length - 1) === isCentreGuide(candidate.kind),
    );
    if (paired.length === 0) continue;
    const distance = Math.min(...paired.map((value) => Math.abs(candidate.positionPt - value)));
    if (distance > threshold + EPSILON) continue;
    // Only the line the rect actually lands on is a real snap; the rest are "approaching" hints.
    const withinThreshold = Math.abs(candidate.positionPt - chosen.destinationPt) <= EPSILON;
    // Ids are part of the key so two distinct ruler guides on the same line are both reported.
    const key = `${candidate.positionPt}:${candidate.kind}:${candidate.guideId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const guide: SnapGuide = {
      axis,
      positionPt: candidate.positionPt,
      kind: candidate.kind,
      withinThreshold,
      ...(candidate.guideId === undefined ? {} : { guideId: candidate.guideId }),
    };
    guides.push(guide);
  }
  return guides;
}

/** Normalises the grid interval: anything that is not a positive finite number means "grid off". */
function normaliseGridPt(gridPt: number | null | undefined): number | null {
  if (gridPt === null || gridPt === undefined) return null;
  return Number.isFinite(gridPt) && gridPt > 0 ? gridPt : null;
}

/**
 * Computes the snap offset for `movingRect` plus the guide lines that fired.
 *
 * A centre guide pairs with the rect's centre; an edge/margin guide (margins, sibling edges, ruler
 * guides, grid lines) pairs with the rect's start or end edge (see `choose` for the full order). When
 * nothing is within `thresholdPt` the axis delta is 0 and no guide for that axis is reported.
 */
export function computeSnapGuides(
  movingRect: Rect,
  siblings: readonly Rect[],
  pageSetup: PageSetup,
  options: SnapOptions = {},
): SnapResult {
  const raw = options.thresholdPt ?? DEFAULT_SNAP_THRESHOLD_PT;
  const threshold = Number.isFinite(raw) ? Math.max(0, raw) : DEFAULT_SNAP_THRESHOLD_PT;

  const ctx: CandidateContext = {
    siblings,
    pageSetup,
    guides: options.guides ?? [],
    gridPt: normaliseGridPt(options.gridPt),
    pageIndex: options.pageIndex ?? 0,
  };

  const xValues = movingValues(movingRect.x, movingRect.width);
  const yValues = movingValues(movingRect.y, movingRect.height);

  const xCands = xCandidates(movingEdges(movingRect.x, movingRect.width), ctx);
  const yCands = yCandidates(movingEdges(movingRect.y, movingRect.height), ctx);

  const chosenX = choose(xValues, xCands, threshold);
  const chosenY = choose(yValues, yCands, threshold);

  const guides: SnapGuide[] = [
    ...guidesFor("x", xCands, xValues, threshold, chosenX),
    ...guidesFor("y", yCands, yValues, threshold, chosenY),
  ].sort(
    (a, b) =>
      compareCodeUnits(a.axis, b.axis) ||
      a.positionPt - b.positionPt ||
      KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind],
  );

  return {
    dx: chosenX === null || chosenX.delta === 0 ? 0 : chosenX.delta,
    dy: chosenY === null || chosenY.delta === 0 ? 0 : chosenY.delta,
    guides,
  };
}
