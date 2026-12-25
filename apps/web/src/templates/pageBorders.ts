/**
 * Decorative page borders (#267) — pure geometry, in points, no store and no React.
 *
 * Five classic Publisher borders are expressed with the primitives the model already has: one
 * `GroupObject` whose children are `ShapeObject`s (`rect` frames, filled bars and corner squares).
 * Nothing here needs a schema field, a new painter or an exporter branch — the canvas and
 * `@opub/pdf` already paint a stroked/dashed rectangle identically.
 *
 * The group is sized to the page's **margin box** and its origin sits at the box's top-left, so a
 * child's coordinates are local to that box (`0..width`, `0..height`). Every preset stays inside
 * the box: a frame is inset by half its stroke width, and every computed inset is clamped so a tiny
 * margin box (a business card) yields a degenerate-but-valid rectangle instead of a negative size —
 * `validateDocument` requires width/height >= 1 pt.
 *
 * Insertion is the caller's job: use {@link pageBorderCommand} and execute it through the single
 * `useDocumentStore`. `index: 0` is the z-order rule — `page.objects` is bottom-to-top, so the
 * border is painted before (behind) every existing object, and Ctrl+Z removes it in one step.
 */

import type { AddObjects, GroupObject, PageSetup, ShapeObject } from "@opub/core";

/** The five presets, in the order the Insert -> Page Border… gallery shows them. */
export type PageBorderPreset = "simple" | "double" | "certificate" | "accent-bars" | "coupon";

export interface PageBorderPresetInfo {
  readonly id: PageBorderPreset;
  readonly name: string;
  readonly description: string;
}

export const PAGE_BORDER_PRESETS: ReadonlyArray<PageBorderPresetInfo> = [
  {
    id: "simple",
    name: "Simple Inset Frame",
    description: "One clean rule, inset from the margin lines.",
  },
  {
    id: "double",
    name: "Double Classic Rule",
    description: "Two thin parallel rules — the classic letterhead frame.",
  },
  {
    id: "certificate",
    name: "Formal Certificate",
    description: "Thick outer rule, thin inner rule and four corner squares.",
  },
  {
    id: "accent-bars",
    name: "Modern Accent Bars",
    description: "Solid bars across the top and bottom of the margin box.",
  },
  {
    id: "coupon",
    name: "Dashed Coupon Border",
    description: "A dashed cut-out frame for coupons and vouchers.",
  },
];

/** Colour the gallery opens with; a slate that reads on white and on tinted paper. */
export const DEFAULT_BORDER_COLOR = "#334155";

/** The printable area of one page, in page coordinates (points). */
export interface MarginBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Left/right margin sides for `pageIndex`.
 *
 * Mirrors `pageSides` in `../state/pageLayout.ts` for a plain `PageSetup` (that helper takes a
 * whole `Document`); the unit test compares the two on facing-page documents so they cannot drift.
 */
function marginSides(pageSetup: PageSetup, pageIndex: number): { left: number; right: number } {
  const { margins, facingPages } = pageSetup;
  const verso = facingPages && Math.abs(pageIndex % 2) === 1;
  return verso
    ? { left: margins.outside, right: margins.inside }
    : { left: margins.inside, right: margins.outside };
}

/** The active page's margin box in page coordinates; page 0 is a recto, like `pageSides`. */
export function marginBoxForPage(pageSetup: PageSetup, pageIndex = 0): MarginBox {
  const sides = marginSides(pageSetup, pageIndex);
  return {
    x: sides.left,
    y: pageSetup.margins.top,
    width: Math.max(0, pageSetup.widthPt - sides.left - sides.right),
    height: Math.max(0, pageSetup.heightPt - pageSetup.margins.top - pageSetup.margins.bottom),
  };
}

/** Half a stroke width keeps a frame's outline inside the margin box instead of straddling it. */
function half(strokeWidthPt: number): number {
  return strokeWidthPt / 2;
}

/**
 * Clamp an inset so a frame centred at `inset` still has a width/height of at least 1 pt.
 * `validateDocument` rejects a non-line object smaller than 1 pt in either axis.
 */
function clampInset(inset: number, width: number, height: number): number {
  const limit = Math.max(0, Math.min((width - 1) / 2, (height - 1) / 2));
  return Math.min(Math.max(inset, 0), limit);
}

function clampSize(size: number, width: number, height: number): number {
  return Math.max(1, Math.min(size, width, height));
}

interface ShapeDraft {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  strokeWidthPt: number;
  strokeColor?: string;
  fillColor?: string;
  strokeDash?: number[];
}

/** One shape with every schema default spelled out, so an in-memory document validates unparsed. */
function shape(draft: ShapeDraft): ShapeObject {
  return {
    id: draft.id,
    type: "shape",
    name: draft.name,
    shapeKind: "rect",
    x: draft.x,
    y: draft.y,
    width: draft.width,
    height: draft.height,
    rotationDeg: 0,
    opacity: 1,
    locked: false,
    visible: true,
    wrap: { mode: "none", marginPt: 6 },
    shadow: null,
    cornerRadiusPt: 0,
    fillColor: draft.fillColor ?? null,
    strokeColor: draft.strokeColor ?? null,
    strokeWidthPt: draft.strokeWidthPt,
    ...(draft.strokeDash === undefined ? {} : { strokeDash: draft.strokeDash }),
  };
}

/** A stroked frame inset by half its own stroke width, i.e. fully inside the margin box. */
function frame(
  id: string,
  name: string,
  color: string,
  inset: number,
  strokeWidthPt: number,
  width: number,
  height: number,
  strokeDash?: number[],
): ShapeObject {
  const offset = clampInset(inset + half(strokeWidthPt), width, height);
  return shape({
    id,
    name,
    x: offset,
    y: offset,
    width: Math.max(1, width - 2 * offset),
    height: Math.max(1, height - 2 * offset),
    strokeWidthPt,
    strokeColor: color,
    strokeDash,
  });
}

function simpleFrame(id: string, color: string, width: number, height: number): ShapeObject[] {
  return [frame(`${id}_rule`, "Inset frame", color, 0, 1.25, width, height)];
}

function doubleRule(id: string, color: string, width: number, height: number): ShapeObject[] {
  return [
    frame(`${id}_outer`, "Outer rule", color, 3, 0.75, width, height),
    frame(`${id}_inner`, "Inner rule", color, 6, 0.75, width, height),
  ];
}

function certificate(id: string, color: string, width: number, height: number): ShapeObject[] {
  const outerStroke = 3;
  const innerStroke = 0.75;
  // 18 pt in from the margin line for the thin inner rule, then four 12 pt squares pinned to its
  // corners — the shape of a printed certificate frame.
  const innerInset = clampInset(18 + half(innerStroke), width, height);
  const square = clampSize(
    12,
    Math.max(1, width - 2 * innerInset),
    Math.max(1, height - 2 * innerInset),
  );
  const farX = Math.max(innerInset, width - innerInset - square);
  const farY = Math.max(innerInset, height - innerInset - square);
  const corners: ReadonlyArray<[string, number, number]> = [
    ["top-left", innerInset, innerInset],
    ["top-right", farX, innerInset],
    ["bottom-left", innerInset, farY],
    ["bottom-right", farX, farY],
  ];
  return [
    frame(`${id}_outer`, "Outer rule", color, 0, outerStroke, width, height),
    frame(`${id}_inner`, "Inner rule", color, 18, innerStroke, width, height),
    ...corners.map(([corner, x, y]) =>
      shape({
        id: `${id}_corner_${corner}`,
        name: `Corner — ${corner}`,
        x,
        y,
        width: square,
        height: square,
        strokeWidthPt: 0,
        fillColor: color,
      }),
    ),
  ];
}

function accentBars(id: string, color: string, width: number, height: number): ShapeObject[] {
  const thickness = Math.max(1, Math.min(8, height / 6));
  return [
    shape({
      id: `${id}_top`,
      name: "Top bar",
      x: 0,
      y: 0,
      width: Math.max(1, width),
      height: thickness,
      strokeWidthPt: 0,
      fillColor: color,
    }),
    shape({
      id: `${id}_bottom`,
      name: "Bottom bar",
      x: 0,
      y: Math.max(0, height - thickness),
      width: Math.max(1, width),
      height: thickness,
      strokeWidthPt: 0,
      fillColor: color,
    }),
  ];
}

function dashedCoupon(id: string, color: string, width: number, height: number): ShapeObject[] {
  // 7 on / 4 off in points: legible at 100% and still distinct after PDF export.
  return [frame(`${id}_dashes`, "Dashed coupon frame", color, 0, 1.25, width, height, [7, 4])];
}

function presetShapes(
  preset: PageBorderPreset,
  id: string,
  color: string,
  width: number,
  height: number,
): ShapeObject[] {
  switch (preset) {
    case "simple":
      return simpleFrame(id, color, width, height);
    case "double":
      return doubleRule(id, color, width, height);
    case "certificate":
      return certificate(id, color, width, height);
    case "accent-bars":
      return accentBars(id, color, width, height);
    case "coupon":
      return dashedCoupon(id, color, width, height);
  }
}

export interface PageBorderRequest {
  /** Which of the five presets to generate. */
  readonly preset: PageBorderPreset;
  /** `#RRGGBB` or `#RRGGBBAA`; the schema's colour contract for fills and strokes. */
  readonly color: string;
  /** Group id; child ids derive from it (`<id>_outer`, `<id>_corner_top-left`, …). */
  readonly id: string;
  /** Page setup the margin box comes from. */
  readonly pageSetup: PageSetup;
  /** Zero-based page index, so facing pages mirror their inside/outside margins. Defaults to 0. */
  readonly pageIndex?: number;
  /** Lock the group so the border cannot be dragged off the page; inherited by its children. */
  readonly locked?: boolean;
}

/**
 * Build the border group. Its box is the margin box in page coordinates and the children are
 * local to it, which is the group contract in `schema.ts` ("children coordinates are relative").
 */
export function buildPageBorderGroup(request: PageBorderRequest): GroupObject {
  const box = marginBoxForPage(request.pageSetup, request.pageIndex ?? 0);
  // The schema requires a 1 pt minimum on every object; a degenerate margin box wider than 0 but
  // narrower than 1 pt still gets a valid (if clipped) group rather than a rejected one.
  const width = Math.max(1, box.width);
  const height = Math.max(1, box.height);
  const info = PAGE_BORDER_PRESETS.find((preset) => preset.id === request.preset);
  return {
    id: request.id,
    type: "group",
    name: info === undefined ? "Page border" : info.name,
    x: box.x,
    y: box.y,
    width,
    height,
    rotationDeg: 0,
    opacity: 1,
    locked: request.locked ?? false,
    visible: true,
    wrap: { mode: "none", marginPt: 6 },
    children: presetShapes(request.preset, request.id, request.color, width, height),
  };
}

export interface PageBorderInsertRequest extends PageBorderRequest {
  /** Page the border goes on. */
  readonly pageId: string;
}

/**
 * The single undoable command that inserts a border.
 *
 * `index: 0` is the z-order rule: `pages[].objects` is bottom-to-top (see `canvas/model.ts` and
 * `pdf/objects.ts`), so inserting at the front paints the border behind every existing object and
 * still leaves hit-testing untouched — a grouped child is addressed through its group.
 */
export function pageBorderCommand(request: PageBorderInsertRequest): AddObjects {
  return {
    type: "AddObjects",
    pageId: request.pageId,
    objects: [buildPageBorderGroup(request)],
    index: 0,
  };
}
