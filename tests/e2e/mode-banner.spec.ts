import { expect, test, type Page } from "@playwright/test";

import { openMastersPanel, selectObject } from "./editor-harness.js";
import { openEditor } from "./helpers";

/**
 * Top-of-canvas mode banners (issue #274).
 *
 * Master edit, crop and draw each change what a click on the page means. While one of them is
 * active the shell states it in a banner anchored above the rulers, with one `[Done]` button that
 * leaves the mode through the store action the rest of the chrome already uses. Each test here
 * enters the mode the way a user does, asserts the banner's mode and wording, clicks `[Done]`, and
 * asserts both the banner and the mode are gone — a banner that outlives its mode would be lying
 * about what the next click does.
 */

/** An 8 × 8 solid PNG, so the croppable frame is a real image the browser can decode. */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4o6GBFTEMLQkAe3tLAfuiUfAAAAAASUVORK5CYII=";

/**
 * Drops a PNG over the active page using the same window-level drag events a real file drop
 * produces (`OpubIo` listens on `window`). The drop point is a fraction into the page box, so the
 * placement lands on the page rather than the pasteboard around it.
 */
async function dropPng(page: Page): Promise<void> {
  await page.evaluate((base64) => {
    const pageElement = document.querySelector<HTMLElement>(
      '[data-testid="pasteboard"] [data-page-index="0"]',
    );
    if (pageElement === null) throw new Error("the active page is not on screen");
    const rect = pageElement.getBoundingClientRect();

    const dataTransfer = new DataTransfer();
    const raw = atob(base64);
    const bytes = new Uint8Array(raw.length);
    for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
    dataTransfer.items.add(new File([bytes], "photo.png", { type: "image/png" }));

    const point = {
      clientX: rect.left + rect.width * 0.4,
      clientY: rect.top + rect.height * 0.35,
    };
    for (const type of ["dragenter", "dragover", "drop"]) {
      window.dispatchEvent(new DragEvent(type, { ...point, dataTransfer, bubbles: true }));
    }
  }, PNG_BASE64);
}

test("master edit names itself in a banner and [Done] leaves the mode", async ({ page }) => {
  await openEditor(page);
  // Master edit is entered from the Masters panel, behind the Pages destination (#269).
  await openMastersPanel(page);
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
  await expect(page.getByTestId("inspector")).toHaveAttribute("data-master-edit", "true");

  await page.getByTestId("mode-banner-done").click();
  await expect(page.getByTestId("canvas-mode-banner")).toHaveCount(0);
  await expect(page.getByTestId("inspector")).toHaveAttribute("data-master-edit", "false");
});

test("cropping an image names itself in a banner and [Done] ends the crop", async ({ page }) => {
  await openEditor(page);
  await dropPng(page);

  const objectId = await page.getByTestId("selection-box").getAttribute("data-object-id");
  if (objectId === null) throw new Error("the dropped image is not selected");
  await selectObject(page, objectId);

  const pill = page.getByTestId("image-quick-pill");
  await expect(pill).toHaveAttribute("data-object-id", objectId);
  await pill.getByTestId("image-pill-crop").click();

  const banner = page.getByTestId("canvas-mode-banner");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("data-mode", "crop");
  await expect(page.getByTestId("canvas-mode-banner-message")).toContainText("Cropping image");
  await expect(pill).toHaveAttribute("data-cropping", "true");

  await page.getByTestId("mode-banner-done").click();
  await expect(page.getByTestId("canvas-mode-banner")).toHaveCount(0);
  await expect(pill).toHaveAttribute("data-cropping", "false");
});

test("an armed draw tool names itself in a banner and [Done] disarms it", async ({ page }) => {
  await openEditor(page);

  const banner = page.getByTestId("canvas-mode-banner");
  await expect(banner).toHaveCount(0);

  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-rect").click();
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("data-mode", "draw");
  await expect(page.getByTestId("canvas-mode-banner-message")).toContainText("Drawing rectangle");
  await expect(page.getByTestId("pasteboard")).toHaveAttribute("data-draw-tool", "rect");

  await page.getByTestId("mode-banner-done").click();
  await expect(page.getByTestId("canvas-mode-banner")).toHaveCount(0);
  await expect(page.getByTestId("pasteboard")).not.toHaveAttribute("data-draw-tool", "rect");
});
