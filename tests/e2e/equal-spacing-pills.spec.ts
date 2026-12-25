import { expect, test, type Page } from "@playwright/test";

import { objectGrabPoint, openEditor } from "./editor-harness";

/**
 * Equal-spacing badges (#272): while an object is dragged evenly between its neighbours — here the
 * page's left and right margins — `SmartGuidesOverlay` draws the two gaps it measures and badges
 * each with the same distance, so the user reads "these gaps match" without counting pixels.
 *
 * The starter document's 64 × 6 pt `accent-rule` starts flush on the left margin. Dragging it so
 * its centre lands on the page centre puts 220 pt of space on each side: the page-centre snap guide
 * and the two `equal-spacing` segments, with two `snap-distance-pill` badges reading the same gap.
 */

const PAGE_WIDTH_PT = 612;
const MARGIN_PT = 54;
const RULE_WIDTH_PT = 64;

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

test("an object centred between the margins badges both equal gaps", async ({ page }) => {
  await openEditor(page);

  const geometry = await pageGeometry(page);
  const grab = await objectGrabPoint(page, "accent-rule");

  // The rule is flush with the left margin: centring a 64 pt rule leaves (612 − 54·2 − 64) / 2 =
  // 220 pt on each side. Drag by that distance in page points, converted through the view scale.
  const centringDeltaPt = (PAGE_WIDTH_PT - MARGIN_PT * 2 - RULE_WIDTH_PT) / 2;
  const target = { x: grab.x + centringDeltaPt * geometry.scale, y: grab.y };

  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(target.x, target.y, { steps: 10 });

  await expect(page.getByTestId("smart-guides")).toBeVisible();

  // Two dashed segments, one per gap, both measured from the snapped box.
  const gaps = page.locator('[data-testid="smart-guide"][data-kind="equal-spacing"]');
  await expect(gaps).toHaveCount(2);

  // And one pill per gap; both read the same distance in the document's display unit. Scoped to
  // equal-spacing guides because every guide kind now carries a distance pill (page centre, the two
  // margins and the two edges fire in the same drag), so the unscoped locator counts five.
  const pills = page.locator('[data-testid="snap-distance-pill"][data-kind="equal-spacing"]');
  await expect(pills).toHaveCount(2);
  const labels = await pills.allTextContents();
  expect(labels[0]!.trim()).toBe(labels[1]!.trim());
  expect(labels[0]!).toMatch(/(pt|in|mm|cm)/);

  const gapPts = await pills.evaluateAll((elements) =>
    elements.map((element) => Number(element.getAttribute("data-gap-pt"))),
  );
  for (const gap of gapPts) expect(gap).toBeCloseTo(centringDeltaPt, 1);

  await page.mouse.up();

  // The snap committed the centred box and the transient chrome disappeared with the gesture.
  const x = Number(await page.getByTestId("selection-box").getAttribute("x"));
  expect(x).toBeCloseTo(MARGIN_PT + centringDeltaPt, 1);
  await expect(page.getByTestId("smart-guides")).toHaveCount(0);
  await expect(page.getByTestId("snap-distance-pill")).toHaveCount(0);
});
