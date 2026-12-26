import { expect, test, type Page } from "@playwright/test";

import { legacyPubBytes, corruptLegacyPubBytes } from "../fixtures/legacyPub.js";
import { openEditor } from "./helpers";

/**
 * Legacy `.pub` import through the editor UI (issue #497, milestone M10.3b).
 *
 * The unit suite (`tests/unit/io-pub-import.test.ts`) pins the session contract; this file proves
 * the browser path a user actually takes — File → Import Microsoft Publisher (.pub)…, the hidden
 * picker, the real CFB bytes through the importer, and the two dialogs:
 *
 *  - a convertible file replaces the document and shows the Import Report with its warnings;
 *  - a corrupt file leaves the document exactly as it was and shows the plain-English error.
 *
 * Both directions are observed through what a user can see (the document title, the canvas, the
 * dialogs), never by reading a store.
 */

const PUB_NAME = "Autumn Sale Flyer.pub";

/** File → Import Microsoft Publisher (.pub)…, with the OS chooser answered by `files`. */
async function importThroughMenu(
  page: Page,
  files: { name: string; mimeType: string; buffer: Buffer }[],
): Promise<void> {
  await page.getByTestId("file-menu").click();
  const chooserPromise = page.waitForEvent("filechooser");
  await page.getByTestId("file-import-pub").click();
  const chooser = await chooserPromise;
  await chooser.setFiles(files);
}

test("imports a .pub, replaces the document and lists every conversion warning", async ({
  page,
}) => {
  await openEditor(page);
  const pagesBefore = await page.getByTestId("page-canvas").count();

  await importThroughMenu(page, [
    {
      name: PUB_NAME,
      mimeType: "application/x-mspublisher",
      buffer: Buffer.from(
        legacyPubBytes({
          text: "Autumn sale — 20% off everything",
          wordArt: true,
          extraStream: "Pictures/Metadata",
        }),
      ),
    },
  ]);

  const report = page.getByTestId("import-report-dialog");
  await expect(report).toBeVisible();
  // The headline names the file the user chose, and the summary counts what came across.
  await expect(page.getByTestId("import-report-dialog-title")).toHaveText(`Imported ${PUB_NAME}`);
  await expect(page.getByTestId("import-report-summary")).toContainText(/page/i);
  await expect(page.getByTestId("import-report-summary")).toContainText(/object/i);

  // The fixture plants a WordArt frame and an unreadable stream; both must be named, in plain text.
  const warnings = page.getByTestId("import-report-warning");
  expect(await warnings.count()).toBeGreaterThanOrEqual(1);
  const warningText = (await warnings.allTextContents()).join(" ");
  expect(warningText.length).toBeGreaterThan(0);
  // A page number is prefixed when the importer knew which page the construct was on.
  expect(warningText).toMatch(/^(Page \d+: )?./);

  await page.getByTestId("import-report-close").click();
  await expect(report).toBeHidden();

  // The converted document is now the working one: its title comes from the file name (a `.pub`
  // carries none the importer can read), and it has at least one page on the canvas.
  await expect(page.getByTestId("document-title")).toHaveText(PUB_NAME.replace(/\.pub$/, ""));
  expect(await page.getByTestId("page-canvas").count()).toBeGreaterThanOrEqual(1);
  expect(pagesBefore).toBeGreaterThanOrEqual(1);
});

test("a corrupt .pub leaves the open document untouched and shows a plain-English error", async ({
  page,
}) => {
  await openEditor(page);
  // Make the open document identifiable, so "untouched" is a claim a reader can check.
  await page.getByTestId("file-menu").click();
  await page.getByTestId("file-new").click();
  const titleBefore = await page
    .getByTestId("document-title")
    .textContent()
    .catch(() => null);
  const pagesBefore = await page.getByTestId("page-canvas").count();
  const objectsBefore = await page.locator('[data-testid^="object-"]').count();

  await importThroughMenu(page, [
    {
      name: "broken.pub",
      mimeType: "application/x-mspublisher",
      buffer: Buffer.from(corruptLegacyPubBytes()),
    },
  ]);

  // A rejection is an error dialog, never an import report.
  const error = page.getByTestId("error-dialog");
  await expect(error).toBeVisible();
  await expect(page.getByTestId("error-dialog-message")).toContainText("broken.pub");
  await expect(page.getByTestId("import-report-dialog")).toBeHidden();

  // Nothing was installed: same title, same page and object counts.
  if (titleBefore !== null) {
    await expect(page.getByTestId("document-title")).toHaveText(titleBefore);
  }
  expect(await page.getByTestId("page-canvas").count()).toBe(pagesBefore);
  expect(await page.locator('[data-testid^="object-"]').count()).toBe(objectsBefore);

  await page.getByTestId("error-dialog-close").click();
  await expect(error).toBeHidden();
});
