import { expect, test } from "@playwright/test";

import { inspectDownload, openEditor, openExportDialog } from "./helpers";

/**
 * Plain-English export presets (#221), in the real dialog.
 *
 * The preset is a shortcut for the controls below it, not a second export path, so these specs
 * assert both halves: choosing a preset moves the detailed controls, and editing a control moves
 * the selector to "Custom" instead of leaving a preset looking selected. The saved file is
 * re-parsed with pdf-lib where the preset changes the sheet, so "it still exports" means bytes.
 */

test("the dialog starts on the home preset and exports a trim-size PDF", async ({ page }) => {
  await openEditor(page);
  await openExportDialog(page);

  await expect(page.getByTestId("export-preset")).toHaveValue("home");
  await expect(page.getByTestId("export-preset-description")).toContainText("home printer");

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const result = await inspectDownload(await downloadPromise);

  expect(result.pageCount).toBe(1);
  expect(result.sizes[0]).toEqual({ width: 612, height: 792 });
});

test("'Send to print shop' ticks bleed and crop marks and exports a bled sheet", async ({
  page,
}) => {
  await openEditor(page);
  await openExportDialog(page);

  await page.getByTestId("export-preset").selectOption("print-shop");
  await expect(page.getByTestId("export-crop")).toBeChecked();
  await expect(page.getByTestId("export-bleed")).toBeChecked();
  await expect(page.getByTestId("export-mode")).toHaveValue("standard");
  await expect(page.getByTestId("export-summary")).toContainText("1 page → 1 PDF sheet");

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const result = await inspectDownload(await downloadPromise);

  // 612 × 792 trim plus 2 × 9 pt of bleed: the marks live in that band.
  expect(result.pageCount).toBe(1);
  expect(result.sizes[0]).toEqual({ width: 630, height: 810 });
});

test("'Folded booklet' selects the booklet imposition and editing a control falls back to Custom", async ({
  page,
}) => {
  await openEditor(page, "?pages=5");
  await openExportDialog(page);

  await page.getByTestId("export-preset").selectOption("booklet");
  await expect(page.getByTestId("export-mode")).toHaveValue("booklet");
  await expect(page.getByTestId("export-crop")).not.toBeChecked();
  await expect(page.getByTestId("export-preset")).toHaveValue("booklet");

  // A preset is never sticky: turning on a mark makes the form a different combination.
  await page.getByTestId("export-crop").check();
  await expect(page.getByTestId("export-preset")).toHaveValue("custom");
  await expect(page.getByTestId("export-preset-description")).toContainText("Your own combination");

  await page.getByTestId("export-preset").selectOption("booklet");
  await expect(page.getByTestId("export-crop")).not.toBeChecked();

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const result = await inspectDownload(await downloadPromise);

  // Five pages, padded to four sides of two landscape sheets.
  expect(result.pageCount).toBe(4);
  expect(result.sizes[0]).toEqual({ width: 792, height: 612 });
});

test("'Multiple per sheet' sets the 2 × 2 N-up grid", async ({ page }) => {
  await openEditor(page, "?pages=5");
  await openExportDialog(page);

  await page.getByTestId("export-preset").selectOption("cards");
  await expect(page.getByTestId("export-mode")).toHaveValue("nup");
  await expect(page.getByTestId("export-rows")).toHaveValue("2");
  await expect(page.getByTestId("export-cols")).toHaveValue("2");
  await expect(page.getByTestId("export-summary")).toContainText("5 pages → 2 PDF sheets");

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  expect((await inspectDownload(await downloadPromise)).pageCount).toBe(2);
});

test("'Web / social image' switches to PNG at 150 dpi and hides the PDF arrangement", async ({
  page,
}) => {
  await openEditor(page);
  await openExportDialog(page);

  await page.getByTestId("export-preset").selectOption("web-image");
  await expect(page.getByTestId("export-output")).toHaveValue("png");
  await expect(page.getByTestId("export-dpi")).toHaveValue("150");
  await expect(page.getByTestId("export-mode")).toHaveCount(0);
  await expect(page.getByTestId("export-summary")).toContainText("1 PNG image");
  await expect(page.getByTestId("export-summary")).toContainText("150 dpi");

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const download = await downloadPromise;

  expect(download.suggestedFilename()).toMatch(/\.png$/);
  await expect(page.getByTestId("export-done")).toContainText("PNG image at 150 dpi");
});

test("a preset does not bypass validation: an invalid page range still blocks Export", async ({
  page,
}) => {
  await openEditor(page);
  await openExportDialog(page);

  await page.getByTestId("export-preset").selectOption("print-shop");
  await page.getByTestId("export-page-range").fill("9");

  await expect(page.getByTestId("export-summary")).toContainText("outside this document");
  await expect(page.getByTestId("export-submit")).toBeDisabled();
});
