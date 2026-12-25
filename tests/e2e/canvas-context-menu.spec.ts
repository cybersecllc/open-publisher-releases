import { expect, test, type Page } from "@playwright/test";

import {
  STARTER_RULE,
  collectConsoleErrors,
  objectCount,
  objectFrame,
  objectGrabPoint,
  openEditor,
  pageCanvas,
  revealObject,
  selectionBoxAttrs,
  shiftClickObject,
  undo,
} from "./editor-harness.js";

/**
 * Canvas right-click menu (#201).
 *
 * The menu is a view over the real selection and the real command engine, so the assertions are
 * things a user can see: the duplicate appears on the canvas (and undoes in one step), the menu
 * stays inside the pasteboard, Escape closes it without dropping the selection, and Group is only
 * offered for a multi-selection.
 */

/** Right-clicks an object's box after panning it into view, like a user would. */
async function rightClickObject(page: Page, objectId: string): Promise<void> {
  await revealObject(page, objectId);
  const grab = await objectGrabPoint(page, objectId);
  await page.mouse.click(grab.x, grab.y, { button: "right" });
}

test("right-click on a shape opens the menu and Duplicate adds one undoable object", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  const before = await objectCount(page);
  expect(await objectFrame(page, STARTER_RULE).count()).toBe(1);

  await rightClickObject(page, STARTER_RULE);

  const menu = page.getByTestId("canvas-context-menu");
  await expect(menu).toBeVisible();
  // Right-clicking an unselected object selects it first: the menu describes that object.
  await expect(page.getByTestId("selection-box")).toHaveAttribute("data-object-id", STARTER_RULE);
  await expect(page.getByTestId("context-menu-duplicate")).toBeEnabled();

  await page.getByTestId("context-menu-duplicate").click();
  await expect.poll(() => objectCount(page)).toBe(before + 1);
  await expect(menu).toBeHidden();

  // One duplicate = one command = one undo.
  await undo(page);
  await expect.poll(() => objectCount(page)).toBe(before);
  await expect(objectFrame(page, STARTER_RULE)).toHaveCount(1);

  expect(errors).toEqual([]);
});

test("the menu clamps inside the canvas, reflects the selection and closes on Escape", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  // Right-clicking empty page space still opens the menu (Paste stays reachable) and the whole
  // panel has to fit inside the pasteboard, even anchored near its bottom-right corner.
  const board = await page.getByTestId("pasteboard").boundingBox();
  if (board === null) throw new Error("pasteboard has no bounding box");
  await page.mouse.click(board.x + board.width - 4, board.y + board.height - 4, {
    button: "right",
  });

  const menu = page.getByTestId("canvas-context-menu");
  await expect(menu).toBeVisible();
  const panel = await menu.boundingBox();
  if (panel === null) throw new Error("context menu has no bounding box");
  expect(panel.x).toBeGreaterThanOrEqual(board.x);
  expect(panel.y).toBeGreaterThanOrEqual(board.y);
  expect(panel.x + panel.width).toBeLessThanOrEqual(board.x + board.width);
  expect(panel.y + panel.height).toBeLessThanOrEqual(board.y + board.height);
  await expect(page.getByTestId("context-menu-cut")).toBeDisabled();
  await expect(page.getByTestId("context-menu-paste")).toBeEnabled();

  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  // A two-object selection enables Group and disables nothing the selection can do.
  await page.getByTestId("zoom-100").click();
  await rightClickObject(page, STARTER_RULE);
  await expect(menu).toBeVisible();
  await expect(page.getByTestId("context-menu-group")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  await shiftClickObject(page, "title-frame");
  await rightClickObject(page, STARTER_RULE);
  await expect(menu).toBeVisible();
  await expect(page.getByTestId("context-menu-group")).toBeEnabled();
  await expect(page.getByTestId("context-menu-ungroup")).toBeDisabled();
  await expect(page.getByTestId("context-menu-replace-image")).toHaveCount(0);

  // Escape closes the menu but keeps the selection it described (the pasteboard's own Escape
  // clears a selection; closing a menu must not).
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(page.getByTestId("selection-box")).toBeVisible();

  expect(errors).toEqual([]);
});

test("keyboard: arrows move the menu focus without nudging, Enter runs the item", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  await rightClickObject(page, STARTER_RULE);
  const menu = page.getByTestId("canvas-context-menu");
  await expect(menu).toBeVisible();

  // The menu opens on its first item. Cut, Copy, Paste, Duplicate: three steps down.
  await expect(page.getByTestId("context-menu-cut")).toBeFocused();
  const before = await selectionBoxAttrs(page);
  for (let step = 0; step < 3; step += 1) await page.keyboard.press("ArrowDown");
  await expect(page.getByTestId("context-menu-duplicate")).toBeFocused();
  // Arrow keys belong to the menu while it is open: the pasteboard's window-level nudge
  // listener must not also move the selected object a point per press.
  expect(await selectionBoxAttrs(page)).toEqual(before);

  const beforeCount = await objectCount(page);
  await page.keyboard.press("Enter");
  await expect.poll(() => objectCount(page)).toBe(beforeCount + 1);
  await expect(menu).toBeHidden();

  // Enter ran the same command the pointer would: one undo takes the duplicate away.
  await undo(page);
  await expect.poll(() => objectCount(page)).toBe(beforeCount);

  expect(errors).toEqual([]);
});

test("a click away from the menu dismisses it", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  await rightClickObject(page, STARTER_RULE);
  const menu = page.getByTestId("canvas-context-menu");
  await expect(menu).toBeVisible();

  const board = await page.getByTestId("pasteboard").boundingBox();
  if (board === null) throw new Error("pasteboard has no bounding box");
  // A press anywhere outside the panel closes it — here the pasteboard corner furthest from the
  // menu, which sits next to the right-clicked object.
  await page.mouse.click(board.x + 6, board.y + board.height - 6);
  await expect(menu).toBeHidden();

  expect(errors).toEqual([]);
});

test("Bring to front, Lock and Delete each run their undoable command", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  const lastObject = pageCanvas(page, 0).locator("[data-object-id]").last();

  // `accent-rule` is the starter page's first (backmost) object, so Front must make it last.
  await rightClickObject(page, STARTER_RULE);
  await page.getByTestId("context-menu-front").click();
  await expect.poll(() => lastObject.getAttribute("data-object-id")).toBe(STARTER_RULE);
  await undo(page);
  await expect.poll(() => lastObject.getAttribute("data-object-id")).not.toBe(STARTER_RULE);

  // Lock: the selection chrome reports the lock, and one undo unlocks it again.
  await rightClickObject(page, STARTER_RULE);
  await page.getByTestId("context-menu-lock").click();
  await expect(page.getByTestId("selection-box")).toHaveAttribute("data-locked", "true");
  // A locked object still opens the menu, but only for what a locked object may do: read (Copy),
  // unlock, or paste. The edits the engine refuses are disabled rather than offered.
  await rightClickObject(page, STARTER_RULE);
  await expect(page.getByTestId("context-menu-lock")).toHaveText("Unlock");
  await expect(page.getByTestId("context-menu-delete")).toBeDisabled();
  await expect(page.getByTestId("context-menu-cut")).toBeDisabled();
  await expect(page.getByTestId("context-menu-duplicate")).toBeDisabled();
  await page.keyboard.press("Escape");
  await undo(page);
  await expect(page.getByTestId("selection-box")).toHaveAttribute("data-locked", "false");

  // Delete removes the object; one undo restores it.
  const before = await objectCount(page);
  await rightClickObject(page, STARTER_RULE);
  await page.getByTestId("context-menu-delete").click();
  await expect.poll(() => objectCount(page)).toBe(before - 1);
  await undo(page);
  await expect.poll(() => objectCount(page)).toBe(before);
  await expect(objectFrame(page, STARTER_RULE)).toHaveCount(1);

  expect(errors).toEqual([]);
});
