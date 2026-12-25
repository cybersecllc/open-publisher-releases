import { expect, test } from "@playwright/test";

import { collectConsoleErrors, inspectDownload, openEditor, openExportDialog } from "./helpers";

/**
 * PDF export (issue #32), end to end in the real browser.
 *
 * These cover the parts Vitest cannot: the toolbar button really opens the dialog, the dialog waits
 * for the bundled fonts, the export fetches its faces from `/fonts`, and the browser saves a file.
 * Each saved download is re-parsed with pdf-lib, so the assertion is about the file a user gets,
 * not about the DOM.
 */

test("exporting the starter document downloads a one-page PDF", async ({ page }) => {
  const errors = collectConsoleErrors(page);

  await openEditor(page);
  await openExportDialog(page);
  await expect(page.getByTestId("export-mode")).toHaveValue("standard");
  await expect(page.getByTestId("export-page-count")).toHaveText("1 page");

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const download = await downloadPromise;

  const result = await inspectDownload(download);
  expect(result.suggested).toMatch(/\.pdf$/);
  expect(result.pageCount).toBe(1);
  expect(result.sizes[0]).toEqual({ width: 612, height: 792 });

  await expect(page.getByTestId("export-done")).toContainText("1 page");
  // The completion line is a polite live region, so it is announced without stealing focus (#40, A11).
  await expect(page.getByTestId("export-done")).toHaveRole("status");
  expect(errors).toEqual([]);
});

test("an N-up export of the 5-page fixture downloads a single tile sheet", async ({ page }) => {
  await openEditor(page, "?pages=5");
  await openExportDialog(page);

  await page.getByTestId("export-mode").selectOption("nup");
  await page.getByTestId("export-rows").fill("3");
  await page.getByTestId("export-cols").fill("2");
  await page.getByTestId("export-page-range").fill("1-4");

  await expect(page.getByTestId("export-summary")).toContainText("4 pages → 1 PDF sheet");

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const result = await inspectDownload(await downloadPromise);

  expect(result.pageCount).toBe(1);
  expect(result.suggested).toContain("-nup.pdf");
});

test("a booklet export of 5 pages downloads 4 imposed sides with bleed boxes", async ({ page }) => {
  await openEditor(page, "?pages=5");
  await openExportDialog(page);

  await page.getByTestId("export-mode").selectOption("booklet");
  await page.getByTestId("export-crop").check();
  await expect(page.getByTestId("export-bleed")).toBeChecked();

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const result = await inspectDownload(await downloadPromise);

  expect(result.pageCount).toBe(4);
  // The booklet sheet is the EMBEDDED page's size, rotated for a landscape spread — not the trim
  // size. Crop marks imply bleed, so the page is 612+2*9 by 792+2*9 = 630 × 810, and the sheet is
  // 810 wide by 630 high. (Before the geometry fix this read 792 × 612, i.e. the trim size, which
  // scaled a bled page into a half narrower than the page.)
  expect(result.sizes[0]).toEqual({ width: 810, height: 630 });
});

test("an invalid page range is reported without starting an export", async ({ page }) => {
  await openEditor(page);
  await openExportDialog(page);

  await page.getByTestId("export-page-range").fill("9");
  await expect(page.getByTestId("export-summary")).toContainText("outside this document");
  await expect(page.getByTestId("export-submit")).toBeDisabled();
});
