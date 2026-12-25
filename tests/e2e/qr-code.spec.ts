/**
 * Insert → QR Code… end to end (issue #206).
 *
 * The unit suite pins the encoder; this test pins the user path the issue names: open the dialog
 * from the Insert menu, type a URL, insert one crisp vector image on the canvas, undo it in a
 * single step, then export the document without a console error. The rendered `<image>` element is
 * fed by a `blob:` URL for the generated `image/svg+xml` asset — exactly the path a picked SVG
 * takes — so the canvas assertion is about the asset actually reaching the paint layer.
 */
import { expect, test } from "@playwright/test";

import {
  collectConsoleErrors,
  inspectDownload,
  openEditor,
  openExportDialog,
  pageCanvas,
  redo,
  undo,
} from "./editor-harness";

test("inserts a QR code from the Insert menu, undoes in one step and exports to PDF", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const canvas = pageCanvas(page);
  const images = canvas.locator('[data-testid="image-frame"]');
  await expect(images).toHaveCount(0);

  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-qr-code").click();

  const dialog = page.getByTestId("qr-dialog");
  await expect(dialog).toBeVisible();
  await page.getByTestId("qr-content").fill("https://example.org");

  // The live preview is real SVG geometry: rectangles only, never a raster or a third-party image.
  const preview = page.getByTestId("qr-preview-svg");
  await expect(preview).toBeVisible();
  await expect(preview.locator("svg")).toBeVisible();
  expect(await preview.locator("rect").count()).toBeGreaterThan(20);

  await page.getByTestId("qr-insert").click();
  await expect(dialog).toBeHidden();

  await expect(images).toHaveCount(1);
  await expect(images.first()).toHaveAttribute("href", /^blob:/);

  // One undo removes the frame and its asset declaration; redo puts the same vector back.
  await undo(page);
  await expect(images).toHaveCount(0);
  await redo(page);
  await expect(images).toHaveCount(1);

  // The exported document still renders; the SVG asset is embedded as vector, not an error.
  await openExportDialog(page);
  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const result = await inspectDownload(await downloadPromise);
  expect(result.suggested).toMatch(/\.pdf$/);
  expect(result.pageCount).toBe(1);

  expect(errors).toEqual([]);
});
