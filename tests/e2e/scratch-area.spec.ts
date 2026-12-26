import { expect, test, type Page } from "@playwright/test";

import {
  collectConsoleErrors,
  inspectDownload,
  objectFrame,
  openEditor,
  openExportDialog,
  pageCanvas,
} from "./helpers";

/**
 * Scratch area (#258): an object dragged past the right edge of Page 1 keeps painting on the grey
 * pasteboard, can be clicked there to select it again, and can be dragged back onto the sheet.
 *
 * The spec reads what a user sees: the rendered object's own box, the selection frame's
 * `data-object-id`, and `document.elementFromPoint` at the parked point. `elementFromPoint` is the
 * assertion that matters — it fails when the SVG still clips the parked object even though its
 * bounding box exists, which is exactly the bug the issue reported.
 *
 * The second test pins the other half of the issue: opening the live page's clip must not move the
 * trim. While the rule is parked, the rail's thumbnails keep their default clip and a real PDF
 * export still produces one 612 × 792 pt sheet — the exporter reads the document, never this
 * canvas switch.
 *
 * Zoom is dropped to 50% so the parked object (and the pointer points that address it) stay inside
 * the pasteboard's own `overflow-hidden` viewport on a laptop-sized Playwright window.
 */

const STARTER_RULE = "accent-rule";

interface Point {
  x: number;
  y: number;
}

async function pageBox(
  page: Page,
): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await page.getByTestId("page").first().boundingBox();
  if (box === null) throw new Error("page has no bounding box");
  return box;
}

async function frameCentre(page: Page, objectId: string): Promise<Point> {
  const box = await objectFrame(page, objectId).first().boundingBox();
  if (box === null) throw new Error(`${objectId} has no bounding box`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Whether the DOM's topmost element at `point` is the painted object (or a child of it). */
async function objectAtPoint(page: Page, objectId: string, point: Point): Promise<boolean> {
  return page.evaluate(
    ({ x, y, id }) => {
      const hit = document.elementFromPoint(x, y);
      return hit !== null && hit.closest(`[data-object-id="${id}"]`) !== null;
    },
    { x: point.x, y: point.y, id: objectId },
  );
}

/** Drags from `from` to `to` with Control held, so smart guides cannot move the committed box. */
async function drag(page: Page, from: Point, to: Point): Promise<void> {
  await page.keyboard.down("Control");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up("Control");
}

/**
 * Opens the editor at 50% and drags the starter rule 48 CSS px past the sheet's right trim edge
 * (96 pt at 50%), so its left edge clears the page. Returns the sheet box and the parked point.
 */
async function parkRule(page: Page): Promise<{
  sheet: { x: number; y: number; width: number; height: number };
  parked: Point;
}> {
  await openEditor(page);
  await page.getByTestId("zoom-select").selectOption("50");
  // The select is the single zoom readout (#465): its selected option is the percentage.
  expect(await page.getByTestId("zoom-select").inputValue()).toBe("50");

  // The live page is the only canvas that opens its clip; thumbnails and previews keep the default.
  await expect(pageCanvas(page)).toHaveCSS("overflow", "visible");

  const sheet = await pageBox(page);
  const start = await frameCentre(page, STARTER_RULE);
  const parked = { x: sheet.x + sheet.width + 48, y: start.y };
  await drag(page, start, parked);

  const ruleBox = await objectFrame(page, STARTER_RULE).first().boundingBox();
  expect(ruleBox).not.toBeNull();
  expect(ruleBox?.x).toBeGreaterThan(sheet.x + sheet.width);
  return { sheet, parked };
}

test("a parked object stays visible, re-selects and drags back onto the page", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const { sheet, parked } = await parkRule(page);

  // Clear the selection first: with the frame's handles over the rule, the topmost hit is chrome.
  // Escape leaves the parked rule as the only thing painted at that point.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("selection-box")).toHaveCount(0);
  expect(await objectAtPoint(page, STARTER_RULE, parked)).toBe(true);

  // Re-select it there. The hit-test is in page points, so coordinates outside 0..612 are valid.
  await page.mouse.click(parked.x, parked.y);
  await expect(page.getByTestId("selection-box")).toHaveAttribute("data-object-id", STARTER_RULE);

  // Drag it back onto the sheet. Drop the selection first: the frame's handles cover the 3 px-tall
  // rule, and a press on a handle is a resize. From empty chrome this press selects and moves.
  await page.keyboard.press("Escape");
  const back = { x: sheet.x + sheet.width * 0.4, y: sheet.y + 120 };
  await drag(page, parked, back);

  const restored = await objectFrame(page, STARTER_RULE).first().boundingBox();
  expect(restored).not.toBeNull();
  expect(restored?.x).toBeGreaterThanOrEqual(sheet.x);
  expect(restored?.x).toBeLessThan(sheet.x + sheet.width);
  expect(restored?.y).toBeLessThan(sheet.y + sheet.height);
  await expect(page.getByTestId("selection-box")).toHaveAttribute("data-object-id", STARTER_RULE);

  expect(errors).toEqual([]);
});

test("parking a rule leaves the thumbnails, the trim and the exported PDF unchanged", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await parkRule(page);

  // Only the interactive page canvas opens its clip: a rail miniature still clips at the trim.
  await expect(page.getByTestId("page-thumbnail").first()).toHaveCSS("overflow", "hidden");

  // The exporter reads the document, not this switch: the parked rule moves no page geometry.
  await openExportDialog(page);
  await expect(page.getByTestId("export-page-count")).toHaveText("1 page");
  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const result = await inspectDownload(await downloadPromise);
  expect(result.pageCount).toBe(1);
  expect(result.sizes[0]).toEqual({ width: 612, height: 792 });

  expect(errors).toEqual([]);
});
