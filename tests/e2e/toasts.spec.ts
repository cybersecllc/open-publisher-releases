import { expect, test } from "@playwright/test";

import { openEditor, openExportDialog, openMastersPanel } from "./helpers";

/**
 * Toast notifications and top-of-canvas mode banners (issue #274).
 *
 * Three user-visible promises are asserted here: a mode that changes what a click on the page means
 * says so in a banner above the rulers and leaves through its `[Done]` button; a finished export
 * raises a polite (`role="status"`) toast naming the file without moving focus; and a toast goes
 * away when its close button is used.
 *
 * Tones are read from `data-toast-tone` because colour alone is not a contract. Errors use
 * `role="alert"`; the long-lived failure path is proven by
 * `tests/unit/toast-store.test.ts`, which fixes
 * the tone durations and the max-three rule without needing a browser.
 */

test("master edit shows a top-of-canvas banner and [Done] leaves the mode", async ({ page }) => {
  await openEditor(page);
  // Entering master-edit starts in the Masters panel, behind the Pages destination (#269).
  await openMastersPanel(page);

  // The banner is an OVERLAY: entering a mode must not move the canvas, or the page slides under a
  // pointer that is already down and every page-point conversion reads a stale element rect.
  const canvasBefore = await page.getByTestId("pasteboard").boundingBox();

  await page
    .locator('[data-testid="master-page-item"][data-master-id="master_default"]')
    .getByTestId("master-edit")
    .click();

  const banner = page.getByTestId("canvas-mode-banner");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("data-mode", "master");
  await expect(page.getByTestId("canvas-mode-banner-message")).toContainText(
    "Editing master page: Default",
  );
  await expect(page.getByTestId("mode-banner-done")).toBeVisible();

  // The banner overlays the top of the canvas rather than pushing it: the canvas keeps its exact
  // position, and the banner's top edge sits at or above it.
  const bannerBox = await banner.boundingBox();
  const canvasAfter = await page.getByTestId("pasteboard").boundingBox();
  expect(bannerBox).not.toBeNull();
  expect(canvasAfter).not.toBeNull();
  expect(canvasBefore).not.toBeNull();
  if (bannerBox === null || canvasAfter === null || canvasBefore === null) return;
  expect(canvasAfter.y).toBe(canvasBefore.y);
  expect(bannerBox.y).toBeLessThanOrEqual(canvasAfter.y + 8);

  await page.getByTestId("mode-banner-done").click();
  await expect(page.getByTestId("canvas-mode-banner")).toHaveCount(0);
  await expect(page.getByTestId("inspector")).toHaveAttribute("data-master-edit", "false");
});

test("an armed draw tool shows the banner and [Done] disarms it", async ({ page }) => {
  await openEditor(page);
  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-rect").click();

  const banner = page.getByTestId("canvas-mode-banner");
  await expect(banner).toHaveAttribute("data-mode", "draw");
  await expect(page.getByTestId("canvas-mode-banner-message")).toContainText("Drawing rectangle");
  await expect(page.getByTestId("pasteboard")).toHaveAttribute("data-draw-tool", "rect");

  await page.getByTestId("mode-banner-done").click();
  await expect(page.getByTestId("canvas-mode-banner")).toHaveCount(0);
  await expect(page.getByTestId("pasteboard")).not.toHaveAttribute("data-draw-tool", "rect");
});

test("a finished export raises a polite success toast that dismisses on demand", async ({
  page,
}) => {
  await openEditor(page);
  await openExportDialog(page);

  const download = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  await download;

  const toast = page.getByTestId("toast").first();
  await expect(toast).toBeVisible();
  await expect(toast).toHaveAttribute("data-toast-tone", "success");
  // Informational/success toasts are polite: a save must not interrupt a screen reader.
  await expect(toast).toHaveAttribute("role", "status");
  await expect(toast.getByTestId("toast-message")).toContainText("Saved ");

  // The toast never takes focus: whatever the user was doing keeps the keyboard.
  const focusMovedToToast = await page.evaluate(() => {
    const active = document.activeElement;
    const host = document.querySelector('[data-testid="toast-host"]');
    return active !== null && host !== null && host.contains(active);
  });
  expect(focusMovedToToast).toBe(false);

  await toast.getByTestId("toast-dismiss").click();
  await expect(page.getByTestId("toast")).toHaveCount(0);
});
