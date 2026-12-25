/**
 * X ruler origin on facing pages (issue #180).
 *
 * The ruler's value 0 must sit on the *active page's* left edge. Pan only offsets the document
 * origin (page 1's top-left), so on a spread — where page 1 stands in the right-hand column at
 * `leftPt = widthPt + gap` — the X origin must add that page offset too. Without it the ruler
 * highlighted empty pasteboard and a guide dragged out of it landed `leftPt` points too far left
 * (clamped to 0 on page 1, so it silently pinned to the page edge).
 *
 * The origin and the pointer-to-guide mapping are pure and shared by the ticks, the page band and
 * the drop handler; these tests exercise them directly.
 */
import { describe, expect, it } from "vitest";

import { rulerGuidePositionPt, rulerOriginPx } from "../../apps/web/src/components/Ruler.js";
import { PAGE_GAP_PT } from "../../apps/web/src/state/pageLayout.js";

const LETTER_WIDTH = 612;
/** Page 1's left edge in a spread, in points. */
const SPREAD_PAGE_LEFT_PT = LETTER_WIDTH + PAGE_GAP_PT;

describe("rulerOriginPx", () => {
  it("adds the active page's left offset on the X axis for a spread", () => {
    const origin = rulerOriginPx({
      axis: "x",
      zoom: 0.5,
      pan: { x: -120, y: 40 },
      pageLeftPt: SPREAD_PAGE_LEFT_PT,
      pageTopPt: 0,
    });
    expect(origin).toBeCloseTo(-120 + SPREAD_PAGE_LEFT_PT * 0.5, 10);
  });

  it("keeps the old behaviour on a single-column document (left offset is 0)", () => {
    expect(
      rulerOriginPx({
        axis: "x",
        zoom: 2,
        pan: { x: 35, y: 10 },
        pageLeftPt: 0,
        pageTopPt: 0,
      }),
    ).toBe(35);
  });

  it("ignores the left offset on the Y axis and adds the page's top offset", () => {
    const origin = rulerOriginPx({
      axis: "y",
      zoom: 0.5,
      pan: { x: -120, y: 40 },
      pageLeftPt: SPREAD_PAGE_LEFT_PT,
      pageTopPt: 0,
    });
    expect(origin).toBe(40);
    expect(
      rulerOriginPx({
        axis: "y",
        zoom: 2,
        pan: { x: 0, y: 0 },
        pageLeftPt: SPREAD_PAGE_LEFT_PT,
        pageTopPt: 408,
      }),
    ).toBe(816);
  });
});

describe("guide drop from the X ruler on a spread", () => {
  it("lands under the pointer at the page's own zero, not at the document origin", () => {
    const zoom = 0.5;
    const pan = { x: -120, y: 40 };
    const originPx = rulerOriginPx({
      axis: "x",
      zoom,
      pan,
      pageLeftPt: SPREAD_PAGE_LEFT_PT,
      pageTopPt: 0,
    });

    // Pointer exactly on the ruler's 0 tick: page 1's left edge → guide at 0 pt.
    const atZero = rulerGuidePositionPt({
      originPx,
      localPx: originPx,
      zoom,
      pageLengthPt: LETTER_WIDTH,
      snapToGrid: false,
      gridPt: 18,
    });
    expect(atZero).toBe(0);

    // Pointer one displayed inch into the page: guide at 72 pt (points are canonical).
    const oneInch = 72 * zoom;
    const oneInchPt = rulerGuidePositionPt({
      originPx,
      localPx: originPx + oneInch,
      zoom,
      pageLengthPt: LETTER_WIDTH,
      snapToGrid: false,
      gridPt: 18,
    });
    expect(oneInchPt).toBeCloseTo(72, 10);

    // The same pointer measured from the document origin (the pre-#180 math) is off by leftPt.
    const documentOrigin = pan.x;
    const wrongPt = (originPx + oneInch - documentOrigin) / zoom;
    expect(wrongPt).toBeCloseTo(SPREAD_PAGE_LEFT_PT + 72, 10);
  });

  it("clamps to the page and honours grid snapping", () => {
    const zoom = 1;
    const originPx = 100;
    expect(
      rulerGuidePositionPt({
        originPx,
        localPx: originPx - 50,
        zoom,
        pageLengthPt: LETTER_WIDTH,
        snapToGrid: false,
        gridPt: 18,
      }),
    ).toBe(0);
    expect(
      rulerGuidePositionPt({
        originPx,
        localPx: originPx + LETTER_WIDTH + 50,
        zoom,
        pageLengthPt: LETTER_WIDTH,
        snapToGrid: false,
        gridPt: 18,
      }),
    ).toBe(LETTER_WIDTH);
    // 100.4 pt from the origin snaps to the 18 pt grid → 108.
    expect(
      rulerGuidePositionPt({
        originPx,
        localPx: originPx + 100.4,
        zoom,
        pageLengthPt: LETTER_WIDTH,
        snapToGrid: true,
        gridPt: 18,
      }),
    ).toBe(108);
  });
});
