import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { deserializeOpub } from "../../packages/core/src/index.js";
import { openEditor, undo } from "./editor-harness";

/**
 * Page Setup and the editable document title (issue #193).
 *
 * The assertions read the Inspector and the toolbar — what a person sees — not the store. The
 * starter document is US Letter in inches with 0.75 in margins and the schema's 12 pt gutter, so
 * every expected string below follows from the points the dialog writes.
 */

const LETTER_SIZE = "8.50 × 11.00 in";
const A4_LANDSCAPE_SIZE = "11.69 × 8.27 in";

test("Page Setup applies Landscape A4 with bleed and columns, and one undo restores Letter", async ({
  page,
}) => {
  await openEditor(page);
  await expect(page.getByTestId("inspector-page-size")).toHaveText(LETTER_SIZE);
  await expect(page.getByTestId("inspector-bleed")).toHaveText("0 in");

  await page.getByTestId("file-menu").click();
  await page.getByTestId("page-setup-open").click();

  const dialog = page.getByTestId("page-setup-dialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("page-setup-size")).toHaveValue("us-letter");

  // The fields speak the document's active display unit (inches here); switching to mm re-expresses
  // the same stored points rather than changing them.
  await page.getByTestId("page-setup-unit-mm").click();
  await expect(page.getByTestId("page-setup-width")).toHaveValue("215.9");
  await page.getByTestId("page-setup-unit-in").click();

  await page.getByTestId("page-setup-size").selectOption("a4");
  await page.getByTestId("page-setup-orientation").selectOption("landscape");
  await page.getByTestId("page-setup-bleed").fill("0.125");
  await page.getByTestId("page-setup-columns").fill("2");
  await page.getByTestId("page-setup-gutter").fill("0.25");

  await page.getByTestId("page-setup-apply").click();
  await expect(dialog).toBeHidden();

  // The canvas's page geometry follows the command immediately; the Inspector reads it back.
  await expect(page.getByTestId("inspector-page-size")).toHaveText(A4_LANDSCAPE_SIZE);
  await expect(page.getByTestId("inspector-bleed")).toHaveText("0.125 in");
  await expect(page.getByTestId("inspector-columns")).toHaveText("2");
  await expect(page.getByTestId("inspector-gutter")).toHaveText("0.25 in");

  // Apply is exactly one `SetPageSetup`: one undo restores every field, not just the last.
  await undo(page);
  await expect(page.getByTestId("inspector-page-size")).toHaveText(LETTER_SIZE);
  await expect(page.getByTestId("inspector-bleed")).toHaveText("0 in");
  await expect(page.getByTestId("inspector-columns")).toHaveText("1");
  await expect(page.getByTestId("inspector-gutter")).toHaveText("0.167 in");

  // The Inspector's Document section opens the same dialog, pre-filled from the restored document.
  await page.getByTestId("inspector-page-setup-open").click();
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("page-setup-size")).toHaveValue("us-letter");
  await page.getByTestId("page-setup-cancel").click();
  await expect(dialog).toBeHidden();
});

test("editing the document title updates the toolbar, tab title and save filename", async ({
  page,
}) => {
  await openEditor(page);
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");

  await page.getByTestId("document-title").click();
  const input = page.getByTestId("document-title-input");
  await expect(input).toBeVisible();
  await input.fill("Q4 Report");
  await input.press("Enter");

  await expect(page.getByTestId("document-title")).toHaveText("Q4 Report");
  await expect(page).toHaveTitle("Q4 Report * — Open Publisher");

  // The saved archive carries the title, and the download name is derived from it.
  await page.getByTestId("file-menu").click();
  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("file-save").click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("Q4 Report.opub");

  const path = await download.path();
  expect(path).not.toBeNull();
  const opened = deserializeOpub(new Uint8Array(await readFile(path!)));
  expect(opened.document.title).toBe("Q4 Report");

  // Renaming is also one undoable edit, and the tab title follows the document back.
  await undo(page);
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");
  await expect(page).toHaveTitle("Untitled * — Open Publisher");
});
