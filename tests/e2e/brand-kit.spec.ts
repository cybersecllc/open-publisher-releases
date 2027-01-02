/**
 * Local Brand Kit end to end (issue #207).
 *
 * The unit suite pins the store, its hex validation and its persistence against an injected
 * storage; this spec pins the user path the issue names: add a brand swatch, apply it to the
 * selection so the change is a real undoable document edit, and prove the swatch survives a reload
 * (the kit is `localStorage`, never inside the `.opub` document). A second test applies a brand
 * font to a text frame's runs and undoes it.
 */
import { expect, test, type Page } from "@playwright/test";

import {
  FONT_READY_CEILING_MS,
  STARTER_RULE,
  collectConsoleErrors,
  dismissRestorePrompt,
  openEditor,
  openToolsMenu,
  selectObject,
  undo,
} from "./editor-harness";

/** Reloads to a fresh document, discarding the autosave draft the reload offers to restore. */
async function reloadEditor(page: Page): Promise<void> {
  await page.reload();
  await expect(page.getByTestId("app-shell")).toBeVisible();
  await dismissRestorePrompt(page);
  await expect(page.getByTestId("font-status")).toHaveText(/^Fonts ready: \d+ faces$/, {
    timeout: FONT_READY_CEILING_MS,
  });
  await expect(page.getByTestId("page-canvas").first()).toBeVisible({
    timeout: FONT_READY_CEILING_MS,
  });
}

test("adds a brand swatch, applies it to the selection, undoes it, and keeps it after reload", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  // Add the colour through the panel.
  await openToolsMenu(page);
  await page.getByTestId("brand-kit-open").click();
  const panel = page.getByTestId("brand-kit-panel");
  await expect(panel).toBeVisible();
  await page.getByTestId("brand-color-input").fill("#1F6FEB");
  await page.getByTestId("brand-color-add").click();
  await expect(page.getByTestId("brand-color-apply-1f6feb")).toBeVisible();

  // A bad hex is refused with inline feedback and the kit is unchanged.
  await page.getByTestId("brand-color-input").fill("#12345");
  await page.getByTestId("brand-color-add").click();
  await expect(page.getByTestId("brand-color-error")).toContainText("hex color");
  await page.getByTestId("brand-color-input").fill("");

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();

  // Select the starter accent rule (a filled shape) and apply the brand colour to it.
  await selectObject(page, STARTER_RULE);
  await expect(page.getByTestId("fill-solid-trigger").locator(".sr-only")).toHaveText("#6366f1");
  await openToolsMenu(page);
  await page.getByTestId("brand-kit-open").click();
  await expect(panel).toBeVisible();
  await page.getByTestId("brand-color-apply-1f6feb").click();
  await expect(page.getByTestId("brand-color-message")).toContainText("Applied #1F6FEB");
  await expect(page.getByTestId("fill-solid-trigger").locator(".sr-only")).toHaveText("#1f6feb");

  // The change is one typed SetObjectStyle: a single undo restores the original fill. Escape closed
  // the panel and, because the canvas also binds Escape to "clear selection", left nothing selected;
  // reselect so the Inspector shows the fill the undo restored.
  await page.keyboard.press("Escape");
  await undo(page);
  await selectObject(page, STARTER_RULE);
  await expect(page.getByTestId("fill-solid-trigger").locator(".sr-only")).toHaveText("#6366f1");

  // The swatch lives on this machine: it must still be there after a reload.
  await reloadEditor(page);
  await openToolsMenu(page);
  await page.getByTestId("brand-kit-open").click();
  await expect(page.getByTestId("brand-kit-panel")).toBeVisible();
  await expect(page.getByTestId("brand-color-apply-1f6feb")).toBeVisible();

  expect(errors).toEqual([]);
});

test("applies the brand heading font to a selected text frame's runs and undoes it", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  await selectObject(page, "title-frame");
  const before = await page.getByTestId("character-font-family").inputValue();

  await openToolsMenu(page);
  await page.getByTestId("brand-kit-open").click();
  const panel = page.getByTestId("brand-kit-panel");
  await expect(panel).toBeVisible();
  await page.getByTestId("brand-font-heading").selectOption("Lora");
  await page.getByTestId("brand-apply-heading").click();
  await expect(page.getByTestId("brand-font-message")).toContainText("Applied heading font Lora");
  await expect(page.getByTestId("character-font-family")).toHaveValue("Lora");

  // The frame's runs were rewritten by one UpdateText: a single undo restores them. Escape closed
  // the panel and cleared the selection (the canvas binds Escape too), so reselect the frame before
  // reading the font the undo restored.
  await page.keyboard.press("Escape");
  await undo(page);
  await selectObject(page, "title-frame");
  await expect(page.getByTestId("character-font-family")).toHaveValue(before);

  expect(errors).toEqual([]);
});
