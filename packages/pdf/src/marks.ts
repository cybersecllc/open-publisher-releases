/**
 * Bleed expansion plus crop and registration marks for `@opub/pdf`.
 *
 * This module owns **page geometry for print production**. It is pure: given a trim size, a bleed
 * distance and the requested mark toggles it returns a {@link MarkGeometry} and the mark segments
 * in PDF user space (bottom-left origin). `render.ts` paints them; the tests assert the numbers.
 *
 * Conventions (all points, `1 in = 72 pt`):
 *
 *   - The **trim box** is the designed page: `widthPt × heightPt`. When bleed is on it sits at
 *     `[bleed, bleed, bleed + w, bleed + h]` inside the MediaBox, and the page content is offset by
 *     `bleed` in both axes before drawing.
 *   - The **MediaBox** is the physical sheet: `(w + 2·bleed) × (h + 2·bleed)` when bleed is on,
 *     otherwise exactly the trim size at the origin.
 *   - **No mark ever enters the trim box.** Every mark point has at least one coordinate strictly
 *     outside `[bleed, bleed + w] × [bleed, bleed + h]`, so it also never draws over page content.
 *
 * Marks are only meaningful when there is bleed room outside the trim edge:
 *
 *   - **Crop marks** are four corner "L"s (eight segments). Each segment starts `CROP_MARK_GAP_PT`
 *     outside the trim edge and runs `CROP_MARK_LENGTH_PT` further out, so the whole mark occupies
 *     `CROP_MARK_ROOM_PT = 9 pt` of bleed and ends exactly on the MediaBox edge at the default
 *     9 pt bleed. They mark the four trim corners for the guillotine.
 *   - **Registration marks** are crosshairs at the **centre of each of the four edges**, in the
 *     middle of the bleed band (`bleed / 2` from the trim edge). Each cross is two
 *     `2 · REGISTRATION_ARM_PT` long segments meeting at the centre. Edge centres are chosen over
 *     corners so the registration marks never collide with the corner crop marks.
 */

/** Default bleed: 0.125 in = 9 pt. Matches the document model's "typically 9 pt". */
export const DEFAULT_BLEED_PT = 9;

/** Gap between a trim edge and the start of a crop mark, keeping marks off the artwork. */
export const CROP_MARK_GAP_PT = 2;

/** Length of each crop-mark arm. */
export const CROP_MARK_LENGTH_PT = 7;

/** Bleed room a crop mark needs: the gap plus the arm length. */
export const CROP_MARK_ROOM_PT = CROP_MARK_GAP_PT + CROP_MARK_LENGTH_PT;

/** Half-length of each registration crosshair arm. */
export const REGISTRATION_ARM_PT = 2;

/** Hairline width for both mark kinds. Marks are non-printing registration, not artwork. */
export const MARK_STROKE_WIDTH_PT = 0.25;

/** Per-mark toggles. Every flag defaults to `false`: a plain export has no production marks. */
export interface PdfMarkOptions {
  /** Expand the MediaBox by the bleed and offset the content; set the TrimBox to the trim size. */
  readonly bleed?: boolean;
  /** Draw crop marks at the four trim corners. Requires {@link PdfMarkOptions.bleed}. */
  readonly crop?: boolean;
  /** Draw registration crosshairs at the four edge centres. Requires {@link PdfMarkOptions.bleed}. */
  readonly registration?: boolean;
}

/** A straight mark segment in PDF user space (bottom-left origin, y up). */
export interface MarkSegment {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** A rectangle in PDF user space. */
export interface PdfRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The resolved boxes and offsets for one page. */
export interface MarkGeometry {
  /** Bleed distance applied on every side; `0` when bleed is off. */
  readonly bleedPt: number;
  readonly trimWidthPt: number;
  readonly trimHeightPt: number;
  readonly mediaWidthPt: number;
  readonly mediaHeightPt: number;
  /** Translation applied to page content, in points. Equals the bleed on both axes. */
  readonly offsetXPt: number;
  readonly offsetYPt: number;
  readonly mediaBox: PdfRect;
  readonly trimBox: PdfRect;
}

function assertFiniteNonNegative(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite, non-negative number (got ${String(value)})`);
  }
}

/**
 * Resolves the MediaBox/TrimBox and the content offset for a trim size and bleed distance.
 *
 * Validates that every requested mark fits inside the bleed band, so a caller learns about an
 * impossible layout instead of getting marks clipped by the sheet edge or drawn over the artwork.
 */
export function resolveMarkGeometry(
  trimWidthPt: number,
  trimHeightPt: number,
  bleedPt: number,
  marks: PdfMarkOptions = {},
): MarkGeometry {
  if (!Number.isFinite(trimWidthPt) || trimWidthPt <= 0) {
    throw new RangeError(
      `trim width must be a finite, positive number (got ${String(trimWidthPt)})`,
    );
  }
  if (!Number.isFinite(trimHeightPt) || trimHeightPt <= 0) {
    throw new RangeError(
      `trim height must be a finite, positive number (got ${String(trimHeightPt)})`,
    );
  }
  assertFiniteNonNegative(bleedPt, "bleedPt");

  const expanded = marks.bleed === true;
  const bleed = expanded ? bleedPt : 0;

  if ((marks.crop === true || marks.registration === true) && !expanded) {
    throw new RangeError("crop and registration marks require marks.bleed = true");
  }
  if (marks.crop === true && bleed < CROP_MARK_ROOM_PT) {
    throw new RangeError(
      `crop marks need bleedPt >= ${CROP_MARK_ROOM_PT} (got ${String(bleedPt)})`,
    );
  }
  if (marks.registration === true && bleed < 2 * REGISTRATION_ARM_PT) {
    throw new RangeError(
      `registration marks need bleedPt >= ${2 * REGISTRATION_ARM_PT} (got ${String(bleedPt)})`,
    );
  }

  const mediaWidthPt = trimWidthPt + 2 * bleed;
  const mediaHeightPt = trimHeightPt + 2 * bleed;

  return {
    bleedPt: bleed,
    trimWidthPt,
    trimHeightPt,
    mediaWidthPt,
    mediaHeightPt,
    offsetXPt: bleed,
    offsetYPt: bleed,
    mediaBox: { x: 0, y: 0, width: mediaWidthPt, height: mediaHeightPt },
    trimBox: { x: bleed, y: bleed, width: trimWidthPt, height: trimHeightPt },
  };
}

/**
 * The eight crop-mark segments: a horizontal and a vertical arm at each trim corner.
 *
 * Each arm runs from `gap` outside the trim edge to `gap + length` outside it. At the default
 * 9 pt bleed with the default constants the outer ends land exactly on the MediaBox edge.
 */
export function cropMarkSegments(geometry: MarkGeometry): MarkSegment[] {
  const { bleedPt: bleed, trimWidthPt: w, trimHeightPt: h } = geometry;
  if (bleed <= 0) return [];

  const leftOuter = bleed - CROP_MARK_GAP_PT - CROP_MARK_LENGTH_PT;
  const leftInner = bleed - CROP_MARK_GAP_PT;
  const rightInner = bleed + w + CROP_MARK_GAP_PT;
  const rightOuter = bleed + w + CROP_MARK_GAP_PT + CROP_MARK_LENGTH_PT;
  const bottomOuter = bleed - CROP_MARK_GAP_PT - CROP_MARK_LENGTH_PT;
  const bottomInner = bleed - CROP_MARK_GAP_PT;
  const topInner = bleed + h + CROP_MARK_GAP_PT;
  const topOuter = bleed + h + CROP_MARK_GAP_PT + CROP_MARK_LENGTH_PT;

  const trimLeft = bleed;
  const trimRight = bleed + w;
  const trimBottom = bleed;
  const trimTop = bleed + h;

  return [
    // Bottom-left corner.
    { x0: leftOuter, y0: trimBottom, x1: leftInner, y1: trimBottom },
    { x0: trimLeft, y0: bottomOuter, x1: trimLeft, y1: bottomInner },
    // Bottom-right corner.
    { x0: rightInner, y0: trimBottom, x1: rightOuter, y1: trimBottom },
    { x0: trimRight, y0: bottomOuter, x1: trimRight, y1: bottomInner },
    // Top-left corner.
    { x0: leftOuter, y0: trimTop, x1: leftInner, y1: trimTop },
    { x0: trimLeft, y0: topInner, x1: trimLeft, y1: topOuter },
    // Top-right corner.
    { x0: rightInner, y0: trimTop, x1: rightOuter, y1: trimTop },
    { x0: trimRight, y0: topInner, x1: trimRight, y1: topOuter },
  ];
}

/**
 * The eight registration segments: a horizontal and a vertical arm of one crosshair per edge
 * centre. Centres sit `bleed / 2` outside each trim edge, in the middle of the bleed band.
 */
export function registrationMarkSegments(geometry: MarkGeometry): MarkSegment[] {
  const { bleedPt: bleed, mediaWidthPt: mw, mediaHeightPt: mh } = geometry;
  if (bleed <= 0) return [];

  // Clamp the arm to the available half-band so a small bleed still yields an in-bounds cross.
  const arm = Math.min(REGISTRATION_ARM_PT, bleed / 2);
  const leftCentre = { x: bleed / 2, y: mh / 2 };
  const rightCentre = { x: mw - bleed / 2, y: mh / 2 };
  const bottomCentre = { x: mw / 2, y: bleed / 2 };
  const topCentre = { x: mw / 2, y: mh - bleed / 2 };

  const cross = (cx: number, cy: number): MarkSegment[] => [
    { x0: cx - arm, y0: cy, x1: cx + arm, y1: cy },
    { x0: cx, y0: cy - arm, x1: cx, y1: cy + arm },
  ];

  return [
    ...cross(leftCentre.x, leftCentre.y),
    ...cross(rightCentre.x, rightCentre.y),
    ...cross(bottomCentre.x, bottomCentre.y),
    ...cross(topCentre.x, topCentre.y),
  ];
}
