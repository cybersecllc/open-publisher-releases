import { expect, test } from "@playwright/test";

import {
  FONT_READY_CEILING_MS,
  collectConsoleErrors,
  openEditor,
  selectObject,
} from "./editor-harness";

/**
 * Shrink-to-fit from the Inspector (#264).
 *
 * The user-visible contract: a text frame whose story no longer fits is badged (`overflow-badge`),
 * and choosing Auto-fit → "Shrink to fit" makes the layout engine shrink the runs until the story
 * fits, so the badge clears without the frame's geometry changing. The command itself and its undo
 * identity are pinned in `tests/unit/autofit-control.test.ts`; this spec owns the canvas result.
 *
 * The frame is made to overflow by dragging its north-east handle down — a real resize, the same
 * gesture `undo-redo.spec.ts` uses — not by reaching into the store.
 */
test("Auto-fit 'Shrink to fit' clears the overflow badge", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  await selectObject(page, "body-frame");

  // #189: the text-frame layout controls sit in the Inspector for the same selection, defaulting
  // to one column (so the gutter is disabled) and top alignment.
  await expect(page.getByTestId("inspector-text-layout")).toBeVisible();
  await expect(page.getByTestId("text-columns")).toHaveValue("1");
  await expect(page.getByTestId("text-column-gutter")).toBeDisabled();
  await expect(page.getByTestId("text-vertical-align")).toHaveValue("top");

  // Ctrl suppresses smart-guide snapping (Alt-drag duplicates since #272), so the committed height is the pointer delta.
  const handle = await page.getByTestId("selection-handle-ne").boundingBox();
  expect(handle).not.toBeNull();
  if (handle === null) return;
  await page.keyboard.down("Control");
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2 + 320, {
    steps: 8,
  });
  await page.mouse.up();
  await page.keyboard.up("Control");

  // The body story no longer fits: the chain tail is badged.
  const badge = page.locator('[data-testid="overflow-badge"][data-frame-id="body-frame"]');
  await expect(badge).toBeVisible({ timeout: FONT_READY_CEILING_MS });

  const autoFit = page.getByTestId("text-autofit");
  await expect(autoFit).toHaveValue("none");

  await autoFit.selectOption("shrink-to-fit");

  // The select keeps the choice, and the badge — the layout's `hasOverflow` — clears.
  await expect(autoFit).toHaveValue("shrink-to-fit");
  await expect(badge).toHaveCount(0, { timeout: FONT_READY_CEILING_MS });
  await expect(page.getByTestId("text-flow-overlay").getByTestId("overflow-badge")).toHaveCount(0);

  expect(errors).toEqual([]);
});
