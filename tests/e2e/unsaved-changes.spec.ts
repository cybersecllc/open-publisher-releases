/**
 * Unsaved-changes dirty indicator and discard guard (issue #203, `docs/SPEC.md` §3.7).
 *
 * The unit suite pins the store and the session gate; this spec pins what a person sees. A real edit
 * paints the toolbar bullet and puts `*` in the tab title, choosing a template over that dirty
 * document raises the Save / Discard / Cancel prompt, and Cancel leaves the document exactly as it
 * was — same title, same page count, still dirty — with the picker still open. The leave-site guard
 * is exercised the way the browser does: dispatch `beforeunload` and read `defaultPrevented`.
 */
import { expect, test, type Page } from "@playwright/test";

import { FONT_READY_CEILING_MS, openEditor } from "./helpers";

/** The built-in template card the spec tries to load over the dirty document. */
const NEWSLETTER_ID = "newsletter";
const NEWSLETTER_TITLE = "4-Page Newsletter";

/** Adds one page through the rail: a real `AddPage` command, so the session becomes unsaved. */
async function addPage(page: Page): Promise<void> {
  await page.getByTestId("page-add").click();
  await expect(page.getByTestId("page-item")).toHaveCount(2);
}

/** Runs the browser's own close check and reports whether the guard stopped it. */
async function beforeUnloadPrevented(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
}

test("cancelling a destructive template replacement keeps the dirty document", async ({ page }) => {
  await openEditor(page, "?templates=0");

  // A fresh session is clean: no bullet, no asterisk in the tab.
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");
  await expect(page.getByTestId("document-dirty-indicator")).toHaveCount(0);
  await expect(page).toHaveTitle("Untitled — Open Publisher");

  await addPage(page);
  await expect(page.getByTestId("document-dirty-indicator")).toBeVisible();
  await expect(page).toHaveTitle("Untitled * — Open Publisher");

  // The picker itself is harmless to open; only Create replaces the document.
  await page.getByTestId("template-open").click();
  const picker = page.getByTestId("template-picker");
  await expect(picker).toBeVisible({ timeout: FONT_READY_CEILING_MS });

  const row = page.locator(`[data-testid="template-row"][data-template-id="${NEWSLETTER_ID}"]`);
  await expect(row).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await row.click();

  const create = page.getByTestId("template-create");
  await expect(create).toBeEnabled({ timeout: FONT_READY_CEILING_MS });
  await create.click();

  // The guard runs before the template command: the prompt names exactly what would replace the
  // document, and nothing has been replaced while it is up.
  const prompt = page.getByTestId("unsaved-dialog");
  await expect(prompt).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await expect(page.getByTestId("unsaved-dialog-message")).toContainText(
    `the “${NEWSLETTER_TITLE}” template`,
  );
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");
  await expect(page.getByTestId("page-item")).toHaveCount(2);

  await page.getByTestId("unsaved-cancel").click();
  await expect(prompt).toBeHidden();

  // Cancel is a true no-op: the picker stays open, and the document, its page count, its dirty
  // state and its tab title are all still exactly what the user had before choosing a template.
  await expect(picker).toBeVisible();
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");
  await expect(page.getByTestId("page-item")).toHaveCount(2);
  await expect(page.getByTestId("document-dirty-indicator")).toBeVisible();
  await expect(page).toHaveTitle("Untitled * — Open Publisher");

  // Closing the picker afterwards keeps the document too: the armed replacement was dropped, not
  // merely hidden behind the dialog.
  await page.getByTestId("template-picker-cancel").click();
  await expect(picker).toBeHidden();
  await expect(page.getByTestId("page-item")).toHaveCount(2);
  await expect(page.getByTestId("document-dirty-indicator")).toBeVisible();
});

test("the leave-site guard is armed while dirty and stands down when clean", async ({ page }) => {
  await openEditor(page, "?templates=0");
  expect(await beforeUnloadPrevented(page)).toBe(false);

  await addPage(page);
  await expect(page.getByTestId("document-dirty-indicator")).toBeVisible();
  expect(await beforeUnloadPrevented(page)).toBe(true);
});
