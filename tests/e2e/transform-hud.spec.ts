import { expect, test, type Page } from "@playwright/test";

import {
  objectCount,
  objectFrame,
  objectGrabPoint,
  openEditor,
  selectObject,
  selectionBox,
  undo,
} from "./editor-harness";

/**
 * The live transform HUD (#272): resizing an object draws a `W × H` pill and rotating it draws an
 * angle pill, both while the gesture is in flight and both reading the geometry the gesture commits
 * — not the raw pointer position. Releasing the pointer hides the pill.
 *
 * The assertions read the same `selection-box` the user sees, so a pill that disagreed with the
 * committed document would fail here, not just in the unit tests.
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

async function centreOf(page: Page, testId: string): Promise<{ x: number; y: number }> {
  const box = await page.getByTestId(testId).boundingBox();
  if (box === null) throw new Error(`${testId} has no bounding box`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test("resizing draws a W × H pill that reads the committed size and hides on release", async ({
  page,
}) => {
  await openEditor(page);

  const grab = await objectGrabPoint(page, "accent-rule");
  await page.mouse.click(grab.x, grab.y);
  await expect(page.getByTestId("selection-overlay")).toBeVisible();

  const geometry = await pageGeometry(page);
  const handle = await centreOf(page, "selection-handle-e");

  await page.mouse.move(handle.x, handle.y);
  await page.mouse.down();
  await page.mouse.move(handle.x + 40, handle.y + 20, { steps: 8 });

  const hud = page.getByTestId("size-hud");
  await expect(hud).toBeVisible();
  await expect(hud).toHaveAttribute("data-hud-kind", "resize");
  // The pill converts to the document display unit but carries the point values it was built from.
  await expect(hud).toContainText(/(in|mm|cm|pt)/);

  const shownWidth = Number(await hud.getAttribute("data-width-pt"));
  const shownHeight = Number(await hud.getAttribute("data-height-pt"));
  const boxWidth = Number(await page.getByTestId("selection-box").getAttribute("width"));
  const boxHeight = Number(await page.getByTestId("selection-box").getAttribute("height"));
  expect(shownWidth).toBeCloseTo(boxWidth, 6);
  expect(shownHeight).toBeCloseTo(boxHeight, 6);
  // The drag really resized the rule: 40 css px at this zoom is a measurable change.
  expect(boxWidth).toBeGreaterThan(64);
  expect(geometry.scale).toBeGreaterThan(0);

  await page.mouse.up();

  // The pill is transient view state: pointer-up ends the gesture and the pill with it.
  await expect(page.getByTestId("size-hud")).toHaveCount(0);
});

test("rotating draws the angle pill, matching the rotation the overlay commits", async ({
  page,
}) => {
  await openEditor(page);

  const grab = await objectGrabPoint(page, "accent-rule");
  await page.mouse.click(grab.x, grab.y);
  await expect(page.getByTestId("selection-rotate")).toBeVisible();

  const geometry = await pageGeometry(page);
  // Starter rule: 64 × 6 pt at (54, 54) → centre (86, 57) in page points.
  const centre = {
    x: geometry.originX + 86 * geometry.scale,
    y: geometry.originY + 57 * geometry.scale,
  };
  const handle = await centreOf(page, "selection-rotate");
  const radius = centre.y - handle.y;

  await page.mouse.move(handle.x, handle.y);
  await page.mouse.down();
  // Swing from above the centre to the right of it: a quarter turn clockwise.
  await page.mouse.move(centre.x + radius, centre.y, { steps: 10 });

  const hud = page.getByTestId("angle-hud");
  await expect(hud).toBeVisible();
  await expect(hud).toHaveAttribute("data-hud-kind", "rotate");
  await expect(hud).toHaveAttribute("data-hud-label", /°$/);

  const shownAngle = Number(await hud.getAttribute("data-rotation-deg"));
  expect(shownAngle).toBeGreaterThan(80);
  expect(shownAngle).toBeLessThan(100);

  await page.mouse.up();

  // The committed rotation is the one the pill displayed.
  const rotated = page.locator('[data-testid="selection-overlay"] g[transform^="rotate("]').first();
  await expect(rotated).toHaveAttribute("transform", /^rotate\(/);
  const transform = (await rotated.getAttribute("transform")) ?? "";
  const committed = Number(transform.slice("rotate(".length).split(" ")[0]);
  expect(committed).toBeCloseTo(shownAngle, 3);

  await expect(page.getByTestId("angle-hud")).toHaveCount(0);
});

/**
 * Alt+drag duplicate (#272). The copy is previewed as a ghost while the drag is in flight and
 * committed on release as one `AddObjects` at the drag offset, so one Ctrl+Z restores the page —
 * the duplicate never arrives as a create followed by a separate move.
 */
test("Alt+dragging duplicates: the ghost previews the copy and one undo restores the page", async ({
  page,
}) => {
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  await selectObject(page, "accent-rule");

  const original = await selectionBox(page);
  const before = await objectCount(page);
  const grab = await objectGrabPoint(page, "accent-rule");
  const geometry = await pageGeometry(page);
  const dragPx = { x: 60, y: 40 };
  const dragPt = { x: dragPx.x / geometry.scale, y: dragPx.y / geometry.scale };

  await page.keyboard.down("Alt");
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(grab.x + dragPx.x, grab.y + dragPx.y, { steps: 8 });

  // The ghost is the copy, drawn where it will land; the document is untouched while dragging.
  const ghost = page.getByTestId("duplicate-ghost");
  await expect(ghost).toHaveCount(1);
  const ghostX = Number(await ghost.getAttribute("data-x"));
  const ghostY = Number(await ghost.getAttribute("data-y"));
  expect(ghostX).toBeCloseTo(original.x + dragPt.x, 1);
  expect(ghostY).toBeCloseTo(original.y + dragPt.y, 1);
  expect(await objectCount(page)).toBe(before);

  await page.mouse.up();
  await page.keyboard.up("Alt");

  await expect(page.getByTestId("duplicate-ghost")).toHaveCount(0);
  await expect.poll(async () => objectCount(page)).toBe(before + 1);

  // Release commits the copy at the ghost's geometry and selects it, leaving the original alone.
  const copy = await selectionBox(page);
  expect(await page.getByTestId("selection-box").getAttribute("data-object-id")).not.toBe(
    "accent-rule",
  );
  expect(copy.x).toBeCloseTo(ghostX, 1);
  expect(copy.y).toBeCloseTo(ghostY, 1);
  expect(copy.width).toBeCloseTo(original.width, 1);
  expect(copy.height).toBeCloseTo(original.height, 1);

  // One undo removes the whole duplicate and the original is exactly where it started.
  await undo(page);
  await expect.poll(async () => objectCount(page)).toBe(before);
  await expect(objectFrame(page, "accent-rule")).toHaveCount(1);
  await selectObject(page, "accent-rule");
  const restored = await selectionBox(page);
  expect(restored.x).toBeCloseTo(original.x, 6);
  expect(restored.y).toBeCloseTo(original.y, 6);
});
