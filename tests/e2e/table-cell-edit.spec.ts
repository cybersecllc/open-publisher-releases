import { expect, test, type Page } from "@playwright/test";

import { collectConsoleErrors, openEditor, pageCanvas } from "./editor-harness.js";

/**
 * Typing into a table cell, end to end (#168, slice 3 acceptance).
 *
 * The regression this pins: `PageCanvas`'s window-capture double-click listener used to claim the
 * gesture for *any* text frame containing the point — including the starter document's body frame,
 * which is painted under an inserted table. It then `stopPropagation()`ed, so `PageView`'s
 * table-cell handler never ran and the overlay never mounted. Only the top-most object may claim
 * the gesture now (`topmostObjectAt`), so a table painted over a text frame stays editable.
 */
async function insertTable(page: Page, xIn: string, yIn: string): Promise<string> {
  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-table").click();
  const selection = page.getByTestId("selection-box");
  await expect(selection).toBeVisible();
  const objectId = await selection.getAttribute("data-object-id");
  expect(objectId).not.toBeNull();

  // The one-click insert centres the table on the page, exactly under the starter document's
  // centre guides, which are pointer-opaque chrome above the page. Move it clear of them so the
  // double-click reaches the page the way a user's would.
  const x = page.getByTestId("inspector-selection-x");
  await x.fill(xIn);
  await x.press("Enter");
  const y = page.getByTestId("inspector-selection-y");
  await y.fill(yIn);
  await y.press("Enter");

  await expect(pageCanvas(page, 0).locator(`g[data-object-id="${objectId}"]`)).toHaveCount(1);
  return objectId as string;
}

test("double-clicking an interior table cell opens the cell session and commits its text", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  const tableId = await insertTable(page, "1.5", "2");

  const table = pageCanvas(page, 0).locator(`g[data-object-id="${tableId}"]`).first();
  const box = await table.boundingBox();
  expect(box, "the inserted table has a painted bounding box").not.toBeNull();
  if (box === null) throw new Error("table has no bounding box");

  // Interior cell (row 1, column 1 of a 3 × 3 table): the centre of the painted grid.
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;

  await page.mouse.dblclick(x, y);
  const input = page.getByTestId("table-cell-edit-input");
  await expect(input).toBeVisible({ timeout: 5_000 });
  await expect(input).toBeFocused();

  await input.fill("Hello");
  await input.press("Escape");

  // The session committed through `SetTableCellText` and the canvas repainted the cell from the
  // laid-out `TableCellLayout`: the typed word is painted, and the session is closed. (The store
  // is not reachable from this context without a dev-server import path tsc cannot resolve.)
  await expect(input).toBeHidden();
  const painted = pageCanvas(page, 0).locator(`g[data-object-id="${tableId}"]`);
  await expect(painted).toContainText("Hello");

  // One Escape commits one command, so a single undo puts the cell back and keeps the table.
  await page.keyboard.press("Control+z");
  await expect(painted).not.toContainText("Hello");
  await expect(painted).toBeVisible();

  expect(errors).toEqual([]);
});
