/**
 * Refit on document replacement (issue #180).
 *
 * `setDocument` used to set `fitted = false` and stop there: the only fit trigger was the
 * pasteboard's `ResizeObserver` via `setViewport`, which does not fire when the container size is
 * unchanged. Opening a facing-pages `.opub` (or swapping a spread for a single-page template)
 * therefore left page 1 half-clipped until the user pressed "Fit page".
 *
 * These tests pin both halves of the contract without a DOM: a measured viewport refits through
 * the exact same `zoomToFitPage` path the toolbar uses, and an unmeasured (zero-sized) viewport
 * keeps the view untouched and leaves `fitted = false` so the first measurement still fits.
 */
import type { Document } from "@opub/core";
import { beforeEach, describe, expect, it } from "vitest";

import {
  pageLeftPt,
  pageTopPt,
  pageWidthPt,
  useDocumentStore,
} from "../../apps/web/src/state/documentStore.js";
import { createBlankDocument } from "../../apps/web/src/state/newDocument.js";

const VIEWPORT = { width: 1200, height: 900 };

/** A four-page document with spreads on, so page 1 sits in the right-hand column (`leftPt` > 0). */
function spreadDocument(): Document {
  const document = createBlankDocument({ pageCount: 4 });
  return {
    ...document,
    pageSetup: { ...document.pageSetup, facingPages: true },
  };
}

function store() {
  return useDocumentStore.getState();
}

beforeEach(() => {
  // Each test states the viewport it needs; start from "not measured yet".
  useDocumentStore.setState({
    viewport: { width: 0, height: 0 },
    fitted: false,
    zoom: 1,
    pan: { x: 0, y: 0 },
    activePageIndex: 0,
  });
});

describe("setDocument refits the view", () => {
  it("fits and centres page 1 of a facing-pages document in a measured viewport", () => {
    const document = spreadDocument();

    // What the toolbar's "Fit page" produces for this viewport and document: adopt it while the
    // viewport is unmeasured, then measure and fit — the reference the refit must reproduce.
    store().setDocument(document);
    useDocumentStore.setState({ viewport: VIEWPORT });
    store().zoomToFitPage();
    const expectedZoom = store().zoom;
    const expectedPan = store().pan;
    expect(expectedZoom).toBeGreaterThan(0);

    // A stale, user-panned view is in place when the new document is adopted.
    useDocumentStore.setState({ zoom: 4, pan: { x: 900, y: -400 }, fitted: true });

    store().setDocument(document);

    expect(store().zoom).toBeCloseTo(expectedZoom, 10);
    expect(store().pan.x).toBeCloseTo(expectedPan.x, 10);
    expect(store().pan.y).toBeCloseTo(expectedPan.y, 10);
    expect(store().fitted).toBe(true);

    // Page 1 (leftPt = 636 pt) is fully inside the viewport, not clipped off its left edge.
    const zoom = store().zoom;
    const pan = store().pan;
    const left = pan.x + pageLeftPt(document, 0) * zoom;
    const top = pan.y + pageTopPt(document, 0) * zoom;
    expect(left).toBeGreaterThan(0);
    expect(top).toBeGreaterThan(0);
    expect(left + pageWidthPt(document) * zoom).toBeLessThanOrEqual(VIEWPORT.width);
  });

  it("refits when a single-column document replaces a spread", () => {
    useDocumentStore.setState({ viewport: VIEWPORT });
    store().setDocument(spreadDocument());

    // The spread fit starts page 1 in the right-hand column.
    const spreadPanX = store().pan.x;
    expect(spreadPanX).toBeLessThan(0);

    const single = createBlankDocument({ pageCount: 1 });
    store().setDocument(single);

    expect(store().fitted).toBe(true);
    expect(store().pan.x).toBeGreaterThan(spreadPanX);
    // A single page at leftPt 0 is centred horizontally.
    const centredLeft = store().pan.x;
    const centredRight = centredLeft + pageWidthPt(single) * store().zoom;
    expect((centredLeft + centredRight) / 2).toBeCloseTo(VIEWPORT.width / 2, 6);
  });

  it("leaves the view untouched and stays unfitted while the viewport is zero-sized", () => {
    const document = spreadDocument();
    useDocumentStore.setState({ zoom: 2.5, pan: { x: 40, y: 60 }, fitted: true });

    store().setDocument(document);

    expect(store().zoom).toBe(2.5);
    expect(store().pan).toEqual({ x: 40, y: 60 });
    // Not fitted yet: the first real measurement (`setViewport`) must still fit the new document.
    expect(store().fitted).toBe(false);
  });
});
