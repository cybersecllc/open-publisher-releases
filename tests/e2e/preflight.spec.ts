import { expect, test, type Page } from "@playwright/test";

import { collectConsoleErrors, openEditor } from "./helpers";

/**
 * Preflight for issue #169, end to end in the real browser.
 *
 * The detectors are pinned as pure functions in `tests/web-preflight.test.ts`; these tests cover
 * what Vitest cannot: the toolbar button really opens the panel, the panel lists the finding the
 * checks return, clicking it selects the object, and the export dialog refuses to run while a
 * blocking finding exists.
 *
 * `?missingImage=1` starts the editor on a document whose image frame points at an asset with no
 * bytes. A saved `.opub` cannot carry that state (the loader rejects the missing reference), but the
 * editor reaches it at runtime when an image replace is undone or rejected — the case the detector
 * exists for.
 */

/** Opens the missing-image fixture and waits for the canvas to paint. */
async function openFixture(page: Page): Promise<void> {
  await openEditor(page, "?missingImage=1");
  await expect(page.getByTestId("page-canvas").first()).toBeVisible({ timeout: 30_000 });
}

test("the preflight panel lists a dangling image asset and selects it when clicked", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openFixture(page);

  await page.getByTestId("preflight-open").click();
  await expect(page.getByTestId("preflight-panel")).toBeVisible();
  await expect(page.getByTestId("preflight-headline")).toContainText("1 blocking issue");

  const finding = page.getByTestId("preflight-finding");
  await expect(finding).toHaveCount(1);
  await expect(finding).toHaveAttribute("data-code", "missing-image");
  await expect(finding).toHaveAttribute("data-severity", "blocking");
  await expect(finding).toContainText("Page 1 · Cover photo");

  await finding.click();
  // The panel stays open, and the object it names is now the selection (#169).
  await expect(page.getByTestId("preflight-panel")).toBeVisible();
  await expect(page.getByTestId("inspector-selection-count")).toHaveText("1 object selected");
  // The geometry fields are editable inputs now (#186); the value is the same inches reading.
  await expect(page.getByTestId("inspector-selection-x")).toHaveValue("1.389");

  expect(errors).toEqual([]);
});

test("a clean document can export while the panel stays open", async ({ page }) => {
  await openEditor(page);
  await page.getByTestId("preflight-open").click();
  await expect(page.getByTestId("preflight-empty")).toContainText("No issues found");
  await expect(page.getByTestId("preflight-export")).toBeEnabled();

  await page.getByTestId("preflight-export").click();
  // The dialog opens on top of the panel; both stay mounted (#169).
  await expect(page.getByTestId("export-dialog")).toBeVisible();
  await expect(page.getByTestId("preflight-panel")).toBeVisible();
  await expect(page.getByTestId("export-preflight")).toHaveAttribute("data-blocked", "false");
  await expect(page.getByTestId("export-submit")).toBeEnabled({ timeout: 30_000 });
});

test("a blocking finding disables export and the dialog explains why", async ({ page }) => {
  await openFixture(page);

  await page.getByTestId("preflight-open").click();
  await expect(page.getByTestId("preflight-export")).toBeDisabled();
  await page.getByTestId("preflight-close").click();
  await expect(page.getByTestId("preflight-panel")).toBeHidden();

  await page.getByTestId("export-open").click();
  await expect(page.getByTestId("export-dialog")).toBeVisible();
  await expect(page.getByTestId("export-preflight")).toHaveAttribute("data-blocked", "true");
  await expect(page.getByTestId("export-preflight")).toContainText("fix the blocking issues");
  await expect(page.getByTestId("export-submit")).toBeDisabled();
});
