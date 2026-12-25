import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { deserializeOpub } from "../../packages/core/src/index.js";
import { openEditor } from "./editor-harness.js";

/**
 * Page Setup persistence (issue #193): a non-default setup must survive the `.opub` round trip.
 *
 * `page-setup.spec.ts` pins the dialog and its undo; this spec pins the part the acceptance
 * criterion names — that the values are *in the saved archive* and that re-opening that archive
 * brings them back. The assertions are the saved document's `pageSetup` (read with the same
 * `deserializeOpub` the app uses) and the Inspector of the re-opened document, not the store.
 *
 * A4 portrait is 595.28 × 841.89 pt, so landscape stores 841.89 × 595.28 pt; 0.125 in of bleed is
 * 9 pt and a 0.25 in gutter is 18 pt.
 */

const A4_PORTRAIT_WIDTH_PT = 595.2755905511812;
const A4_PORTRAIT_HEIGHT_PT = 841.8897637795277;
const BLEED_PT = 9;
const GUTTER_PT = 18;

test("a non-default page setup survives saving to .opub and re-opening it", async ({ page }) => {
  await openEditor(page);
  await expect(page.getByTestId("inspector-page-size")).toHaveText("8.50 × 11.00 in");

  // File → Page Setup: A4 landscape with bleed, two columns and a wider gutter.
  await page.getByTestId("file-menu").click();
  await page.getByTestId("page-setup-open").click();
  const dialog = page.getByTestId("page-setup-dialog");
  await expect(dialog).toBeVisible();
  await page.getByTestId("page-setup-size").selectOption("a4");
  await page.getByTestId("page-setup-orientation").selectOption("landscape");
  await page.getByTestId("page-setup-bleed").fill("0.125");
  await page.getByTestId("page-setup-columns").fill("2");
  await page.getByTestId("page-setup-gutter").fill("0.25");
  await page.getByTestId("page-setup-apply").click();
  await expect(dialog).toBeHidden();

  await expect(page.getByTestId("inspector-page-size")).toHaveText("11.69 × 8.27 in");
  await expect(page.getByTestId("inspector-bleed")).toHaveText("0.125 in");
  await expect(page.getByTestId("inspector-columns")).toHaveText("2");
  await expect(page.getByTestId("inspector-gutter")).toHaveText("0.25 in");

  // Save through the real File → Save path and read the archive the browser downloaded.
  await page.getByTestId("file-menu").click();
  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("file-save").click();
  const download = await downloadPromise;
  const path = await download.path();
  expect(path, "the save should have been written to a temp path").not.toBeNull();
  const bytes = new Uint8Array(await readFile(path as string));

  const saved = deserializeOpub(bytes);
  // The dialog formats lengths to three decimals of the display unit (inches), so a preset's
  // exact point size can land a few thousandths of a point away; 0.05 pt is far tighter than the
  // 0.5 pt preset tolerance and still accounts for that display rounding.
  expect(saved.document.pageSetup.widthPt).toBeCloseTo(A4_PORTRAIT_HEIGHT_PT, 1);
  expect(saved.document.pageSetup.heightPt).toBeCloseTo(A4_PORTRAIT_WIDTH_PT, 1);
  expect(saved.document.pageSetup.bleedPt).toBeCloseTo(BLEED_PT, 6);
  expect(saved.document.pageSetup.columns.count).toBe(2);
  expect(saved.document.pageSetup.columns.gutterPt).toBeCloseTo(GUTTER_PT, 6);

  // Re-open that same archive through File → Open: the Inspector must read the stored setup back.
  await page.getByTestId("file-input").setInputFiles({
    name: download.suggestedFilename(),
    mimeType: "application/zip",
    buffer: Buffer.from(bytes),
  });
  await expect(page.getByTestId("error-dialog")).toBeHidden();

  await expect(page.getByTestId("inspector-page-size")).toHaveText("11.69 × 8.27 in");
  await expect(page.getByTestId("inspector-bleed")).toHaveText("0.125 in");
  await expect(page.getByTestId("inspector-columns")).toHaveText("2");
  await expect(page.getByTestId("inspector-gutter")).toHaveText("0.25 in");

  // The Page Setup dialog agrees with the Inspector, proving the reopened document is really A4
  // landscape rather than a stale control value next to a Letter page.
  await page.getByTestId("inspector-page-setup-open").click();
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("page-setup-size")).toHaveValue("a4");
  await expect(page.getByTestId("page-setup-orientation")).toHaveValue("landscape");
  await page.getByTestId("page-setup-cancel").click();
  await expect(dialog).toBeHidden();
});
