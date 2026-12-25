import { expect, test, type Page } from "@playwright/test";

import { openEditor } from "./helpers";

/**
 * Smart guides (#26): while an object is dragged, its edges and centre snap to the page centre, the
 * margins, sibling objects and the page's ruler guides; the overlay draws the line and the measured
 * gap, and the committed geometry is the snapped one. Alt keeps the raw pointer delta.
 *
 * The starter document puts `accent-rule` (64 × 6 pt) at the page's top-left margin and saves a
 * vertical ruler guide at the page centre (306 pt on a US-Letter page), so the page-centre snap and
 * the document guide snap land on the same line — exactly the case a user sees first.
 */

const PAGE_WIDTH_PT = 612;

interface PageGeometry {
  originX: number;
  originY: number;
  scale: number;
}

async function pageGeometry(page: Page): Promise<PageGeometry> {
  const box = await page.getByTestId("page").first().boundingBox();
  if (box === null) throw new Error("page has no bounding box");
  return { originX: box.x, originY: box.y, scale: box.width / PAGE_WIDTH_PT };
}

async function ruleCentre(page: Page): Promise<{ x: number; y: number }> {
  // Scope to the page canvas: the pages rail renders page thumbnails that carry the same
  // `data-object-id`, and `.first()` would otherwise grab the thumbnail and drag nothing.
  const box = await page
    .locator('[data-testid="page-canvas"] [data-object-id="accent-rule"]')
    .first()
    .boundingBox();
  if (box === null) throw new Error("accent-rule has no bounding box");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test("dragging an object snaps its centre to the page-centre guide and commits there", async ({
  page,
}) => {
  await openEditor(page);

  const geometry = await pageGeometry(page);
  const start = await ruleCentre(page);
  // Move the pointer so the rule's centre sits exactly on the page centre (x = 306 pt).
  const targetX = geometry.originX + (PAGE_WIDTH_PT / 2) * geometry.scale;

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(targetX, start.y, { steps: 8 });

  await expect(page.getByTestId("smart-guides")).toBeVisible();
  const verticalGuide = page.locator('[data-testid="smart-guide"][data-axis="x"]').first();
  await expect(verticalGuide).toHaveAttribute("data-position-pt", "306");
  await expect(page.getByTestId("snap-distance-pill").first()).toBeVisible();
  await expect(page.getByTestId("snap-distance-pill").first()).toContainText(/(pt|in|mm|cm)/);

  await page.mouse.up();

  // The command committed the snapped box: a 64 pt rule centred on 306 starts at 274.
  const x = Number(await page.getByTestId("selection-box").getAttribute("x"));
  expect(x).toBeCloseTo(274, 3);
  // The lines are transient: they disappear with the gesture.
  await expect(page.getByTestId("smart-guides")).toHaveCount(0);
});

test("holding Ctrl suppresses snapping and keeps the raw pointer delta", async ({ page }) => {
  await openEditor(page);

  const geometry = await pageGeometry(page);
  const start = await ruleCentre(page);
  // Land 3 pt to the right of the page centre: inside the 6 pt threshold, so without Alt this snaps.
  const targetX = geometry.originX + (PAGE_WIDTH_PT / 2 + 3) * geometry.scale;

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.keyboard.down("Control");
  await page.mouse.move(targetX, start.y, { steps: 8 });

  await expect(page.getByTestId("smart-guides")).toHaveCount(0);

  await page.mouse.up();
  await page.keyboard.up("Control");

  // 309 - 32 = 277: the rule kept the unsnapped position instead of jumping to 274.
  const x = Number(await page.getByTestId("selection-box").getAttribute("x"));
  expect(x).toBeCloseTo(277, 3);
});
