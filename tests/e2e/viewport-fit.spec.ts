import { expect, test, type Page } from "@playwright/test";

import { parseDocument, serializeOpub } from "../../packages/core/src/index.js";
import { openEditor } from "./helpers";

/**
 * Viewport refit on document load and the X ruler origin on facing pages (issue #180).
 *
 * Two user-visible symptoms, both on spreads:
 *
 * - adopting a document left the previous view in place until "Fit page" was clicked, because the
 *   pasteboard's `ResizeObserver` does not fire when its size is unchanged — so opening a
 *   facing-pages `.opub` left page 1 half-clipped off the viewport;
 * - the X ruler measured from the document origin (page 1's top-left on a single-column layout),
 *   not the active page's edge, so on a spread its zero sat over empty pasteboard and a guide
 *   dragged out of it landed at the wrong X.
 *
 * Both assertions read only rendered geometry, exactly what the user sees.
 */

/** A three-page, facing-pages `.opub` built with the real core writer. */
function spreadOpub(): Buffer {
  const document = parseDocument({
    schemaVersion: 1,
    id: "doc_spread_180",
    title: "Facing spread",
    displayUnit: "in",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: true,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [
      { id: "page_a", objects: [] },
      { id: "page_b", objects: [] },
      { id: "page_c", objects: [] },
    ],
    assets: {},
  });
  return Buffer.from(serializeOpub({ document, assets: {} }));
}

/** The page canvases' bounding boxes, in the order they are stacked. */
async function pageBoxes(page: Page) {
  return page
    .getByTestId("page")
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON()));
}

test("opening a facing-pages document fits page 1 inside the pasteboard", async ({ page }) => {
  await openEditor(page);
  // The starter document is single-column and already fitted; opening a spread must refit it.
  await expect(page.getByTestId("page-stack")).toHaveAttribute("data-spreads", "false");

  await page.getByTestId("file-input").setInputFiles({
    name: "spread.opub",
    mimeType: "application/zip",
    buffer: spreadOpub(),
  });

  await expect(page.getByTestId("page")).toHaveCount(3, { timeout: 30_000 });
  await expect(page.getByTestId("page-stack")).toHaveAttribute("data-spreads", "true");

  const pasteboard = await page.getByTestId("pasteboard").boundingBox();
  expect(pasteboard).not.toBeNull();
  if (pasteboard === null) return;

  const [firstPage] = await pageBoxes(page);
  expect(firstPage).toBeDefined();
  if (firstPage === undefined) return;

  // Page 1 stands in the right-hand column at leftPt = 636 pt. After the refit it must sit wholly
  // inside the visible pasteboard, not hang off its left edge as it did before #180.
  expect(firstPage.x).toBeGreaterThanOrEqual(pasteboard.x - 1);
  expect(firstPage.y).toBeGreaterThanOrEqual(pasteboard.y - 1);
  expect(firstPage.x + firstPage.width).toBeLessThanOrEqual(pasteboard.x + pasteboard.width + 1);
  expect(firstPage.y + firstPage.height).toBeLessThanOrEqual(pasteboard.y + pasteboard.height + 1);
});

test("a guide dragged from the X ruler lands on page 1 of a spread", async ({ page }) => {
  await openEditor(page, "?pages=3");
  await page.getByTestId("toggle-spreads").click();
  await expect(page.getByTestId("page-stack")).toHaveAttribute("data-spreads", "true");
  // Fit page 1 so its whole width is visible on the pasteboard, then use the actual zoom.
  await page.getByTestId("zoom-fit-page").click();
  const zoom = Number(await page.getByTestId("ruler-x").getAttribute("data-zoom"));
  expect(zoom).toBeGreaterThan(0);

  const rulerBox = await page.getByTestId("ruler-x").boundingBox();
  const [firstPage] = await pageBoxes(page);
  expect(rulerBox).not.toBeNull();
  expect(firstPage).toBeDefined();
  if (rulerBox === null || firstPage === undefined) return;

  // Pointer one document inch into page 1, measured from the page's rendered left edge.
  const pointerX = firstPage.x + 72 * zoom;
  expect(pointerX).toBeGreaterThan(rulerBox.x);
  expect(pointerX).toBeLessThan(rulerBox.x + rulerBox.width);

  const guides = page.getByTestId("guide-line");
  const baseline = await guides.count();
  await page.mouse.move(pointerX, rulerBox.y + rulerBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(pointerX, rulerBox.y + rulerBox.height - 2, { steps: 4 });
  await page.mouse.up();

  await expect(guides).toHaveCount(baseline + 1);
  const dropped = guides.last();
  await expect(dropped).toHaveAttribute("data-guide-axis", "x");
  // Before #180 the origin omitted page 1's 636 pt left offset, so this drop clamped to the page
  // edge (612) instead of landing an inch in.
  expect(Number(await dropped.getAttribute("data-position"))).toBeCloseTo(72, 0);
});
