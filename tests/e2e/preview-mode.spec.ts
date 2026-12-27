import { expect, test, type Page } from "@playwright/test";

import {
  collectConsoleErrors,
  objectCount,
  openEditor,
  openViewMenu,
  selectObject,
  STARTER_RULE,
} from "./editor-harness.js";

/**
 * Preview Mode (#479): `W` and the toolbar's Preview button show only the page.
 *
 * These assertions are the user-visible half of the issue; the store half — one boolean, no
 * command, no dirty flag, no undo entry, chrome flags restored — is pinned without a browser in
 * `tests/unit/preview-mode.test.ts`. Here the mode is entered and left the way a user does it, and
 * what is checked is what the DOM shows: the chrome is gone, the sheet is clipped to its trim box,
 * the document is untouched, and a `w` typed into a text frame stays a character.
 */
test.setTimeout(120_000);

const shell = (page: Page) => page.getByTestId("app-shell");

test("W hides the editor chrome, and W again or Escape brings it back", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-fit-page").click();

  // A selection, so the handles are on screen before the toggle and are expected back after it.
  await selectObject(page, STARTER_RULE);
  await expect(page.getByTestId("selection-box")).toBeVisible();
  await expect(shell(page)).toHaveAttribute("data-preview", "off");
  await expect(page.getByTestId("toolbar")).toBeVisible();

  await page.keyboard.press("w");

  await expect(shell(page)).toHaveAttribute("data-preview", "on");
  await expect(page.getByTestId("toolbar")).toBeHidden();
  await expect(page.getByTestId("status-bar")).toBeHidden();
  await expect(page.getByTestId("inspector")).toBeHidden();
  await expect(page.getByTestId("ruler-x")).toBeHidden();
  await expect(page.getByTestId("selection-overlay")).toHaveCount(0);
  // The toolbar hides its own toggle, so the floating exit control is the pointer way out.
  await expect(page.getByTestId("preview-exit")).toBeVisible();

  // Every sheet is clipped to its trim box: the live page used to paint parked bleed.
  const overflow = await page
    .getByTestId("page")
    .first()
    .evaluate((element) => getComputedStyle(element).overflow);
  expect(overflow).toBe("hidden");

  await page.keyboard.press("w");
  await expect(shell(page)).toHaveAttribute("data-preview", "off");
  await expect(page.getByTestId("toolbar")).toBeVisible();
  // The selection was never dropped, so its frame comes back with the rest of the chrome.
  await expect(page.getByTestId("selection-box")).toHaveAttribute("data-object-id", STARTER_RULE);

  // Escape is the second exit, and it too spares the selection.
  await page.keyboard.press("w");
  await expect(shell(page)).toHaveAttribute("data-preview", "on");
  await page.keyboard.press("Escape");
  await expect(shell(page)).toHaveAttribute("data-preview", "off");
  await expect(page.getByTestId("selection-box")).toHaveAttribute("data-object-id", STARTER_RULE);

  expect(errors).toEqual([]);
});

test("the toolbar button toggles the same flag, and the exit control leaves the mode", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await openViewMenu(page);
  const toggle = page.getByTestId("toggle-preview");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(shell(page)).toHaveAttribute("data-preview", "on");
  await expect(page.getByTestId("toolbar")).toBeHidden();

  await page.getByTestId("preview-exit").click();
  await expect(shell(page)).toHaveAttribute("data-preview", "off");
  await expect(page.getByTestId("toolbar")).toBeVisible();
  // Leaving the mode also closed the popover the pointer left behind; open it again to read the
  // same button's pressed state.
  await openViewMenu(page);
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  expect(errors).toEqual([]);
});

test("the mode is view state: the document, the dirty flag and the grid flag are untouched", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  // A user who turned the grid on keeps it on afterwards: the mode hides chrome, it does not switch
  // the view flags off.
  await openViewMenu(page);
  await page.getByTestId("toggle-grid").click();
  await expect(page.getByTestId("page-grid")).toBeVisible();
  const objects = await objectCount(page);
  await expect(page.getByTestId("document-dirty-indicator")).toHaveCount(0);

  await page.keyboard.press("w");
  await expect(shell(page)).toHaveAttribute("data-preview", "on");
  await expect(page.getByTestId("page-grid")).toHaveCount(0);
  await expect(page.getByTestId("document-dirty-indicator")).toHaveCount(0);

  await page.keyboard.press("w");
  await expect(shell(page)).toHaveAttribute("data-preview", "off");
  // The grid came back because its own flag was never touched, and the page still has its objects.
  await expect(page.getByTestId("page-grid")).toBeVisible();
  expect(await objectCount(page)).toBe(objects);
  await expect(page.getByTestId("document-dirty-indicator")).toHaveCount(0);

  expect(errors).toEqual([]);
});

test("a w typed into a text frame is a character, not the toggle", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-fit-page").click();

  await selectObject(page, "title-frame");
  const pane = page.getByTestId("page").first();
  await pane.focus();
  await page.keyboard.press("Enter");
  const input = page.getByTestId("text-edit-input");
  await expect(input).toBeVisible({ timeout: 30_000 });

  await page.keyboard.press("w");
  await page.keyboard.press("w");
  await expect(input).toContainText("w");
  await expect(shell(page)).toHaveAttribute("data-preview", "off");
  await expect(page.getByTestId("toolbar")).toBeVisible();

  // Once the field is left, the key is the editor's again.
  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);
  await page.keyboard.press("w");
  await expect(shell(page)).toHaveAttribute("data-preview", "on");

  expect(errors).toEqual([]);
});
