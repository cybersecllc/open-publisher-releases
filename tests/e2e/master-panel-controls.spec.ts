import { expect, test, type Page } from "@playwright/test";

import { openEditor, openMastersPanel } from "./helpers";

/**
 * Master panel controls (#219).
 *
 * Acceptance criteria for the panel are behavioural: a user must be able to create a master page,
 * toggle its Watermark flag, assign it to a page, and delete an unused one — and every one of those
 * must be a single undo step, because each is one core command through `useDocumentStore`
 * (`CreateMasterPage`, `UpdateMasterPage`, `AssignMasterPage`, `DeleteMasterPage`). This spec
 * asserts exactly that, one test per control, so a regression names the command it broke.
 *
 * `tests/e2e/master-pages.spec.ts` covers the same controls inside a longer flow plus tokens,
 * master-edit mode and watermark painting; this file keeps the create/toggle/assign/delete history
 * contract isolated and readable.
 *
 * Selectors are the panel's own testids: `master-create`, `master-page-count`, `master-page-item`
 * (with `data-master-id` / `data-watermark` / `data-assigned-here`), `master-watermark-toggle`,
 * `master-watermark-badge`, `master-delete`, `master-delete-reason`, `master-assign`, `master-usage`.
 *
 * Undo is the document history, not the focused control's: each test blurs to the panel heading
 * before pressing Control+z, the way a user would after clicking a button.
 */

/** The master item for `masterId` in the panel. */
function masterItem(page: Page, masterId: string) {
  return page.locator(`[data-testid="master-page-item"][data-master-id="${masterId}"]`);
}

/** Moves focus out of the control just clicked so the shortcut reaches the document history. */
async function blurToPanel(page: Page): Promise<void> {
  await page.getByTestId("master-page-count").click();
}

test("+ Master creates an empty master, and undo removes it", async ({ page }) => {
  await openEditor(page);
  await openMastersPanel(page);

  await expect(page.getByTestId("master-page-count")).toHaveText("1");
  await page.getByTestId("master-create").click();

  await expect(page.getByTestId("master-page-count")).toHaveText("2");
  const created = page.getByTestId("master-page-item").last();
  await expect(created.getByTestId("master-page-name")).toHaveText("Master 1");
  await expect(created).toHaveAttribute("data-watermark", "false");
  await expect(created).toHaveAttribute("data-assigned-here", "false");
  await expect(created.getByTestId("master-usage")).toHaveText("Not assigned");
  // A master no page uses can be deleted; the starter's assigned master cannot.
  await expect(created.getByTestId("master-delete")).toBeEnabled();
  await expect(created.getByTestId("master-delete-reason")).toHaveCount(0);
  await expect(masterItem(page, "master_default").getByTestId("master-delete")).toBeDisabled();

  await blurToPanel(page);
  await page.keyboard.press("Control+z");
  await expect(page.getByTestId("master-page-count")).toHaveText("1");
  await expect(masterItem(page, "master_default")).toHaveAttribute("data-assigned-here", "true");

  await page.keyboard.press("Control+Shift+z");
  await expect(page.getByTestId("master-page-count")).toHaveText("2");
  await expect(
    page.getByTestId("master-page-item").last().getByTestId("master-page-name"),
  ).toHaveText("Master 1");
});

test("the WM checkbox flips the watermark flag as its own undo step", async ({ page }) => {
  await openEditor(page);
  await openMastersPanel(page);
  await page.getByTestId("master-create").click();
  const created = page.getByTestId("master-page-item").last();
  await expect(created).toHaveAttribute("data-watermark", "false");

  await created.getByTestId("master-watermark-toggle").check();
  await expect(created).toHaveAttribute("data-watermark", "true");
  await expect(created.getByTestId("master-watermark-badge")).toHaveText("Watermark");
  // The flag belongs to the master: it is not a second master, and the box stays checked.
  await expect(page.getByTestId("master-page-count")).toHaveText("2");
  await expect(created.getByTestId("master-watermark-toggle")).toBeChecked();

  await blurToPanel(page);
  await page.keyboard.press("Control+z");
  await expect(created).toHaveAttribute("data-watermark", "false");
  await expect(created.getByTestId("master-watermark-toggle")).not.toBeChecked();
  await expect(created.getByTestId("master-watermark-badge")).toHaveCount(0);

  await page.keyboard.press("Control+Shift+z");
  await expect(created).toHaveAttribute("data-watermark", "true");
  await expect(created.getByTestId("master-watermark-badge")).toHaveText("Watermark");
});

test("Use assigns the new master, Delete refuses while it is in use, and undo returns the page", async ({
  page,
}) => {
  await openEditor(page);
  await openMastersPanel(page);
  await page.getByTestId("master-create").click();
  const created = page.getByTestId("master-page-item").last();

  await created.getByTestId("master-assign").click();
  await expect(created).toHaveAttribute("data-assigned-here", "true");
  await expect(created.getByTestId("master-usage")).toHaveText("Pages 1");
  await expect(created.getByTestId("master-assign")).toBeDisabled();
  // In use now: Delete is refused and says where, in visible text tied to the button.
  await expect(created.getByTestId("master-delete")).toBeDisabled();
  // The panel's ids are generated, so the reason element is derived from the master's own id.
  const createdId = await created.getAttribute("data-master-id");
  await expect(created.getByTestId("master-delete")).toHaveAttribute(
    "aria-describedby",
    `master-delete-reason-${createdId}`,
  );
  await expect(created.getByTestId("master-delete-reason")).toHaveText(
    "In use on page 1: clear it there first.",
  );
  // The page names one master, so the starter master lost it.
  await expect(masterItem(page, "master_default")).toHaveAttribute("data-assigned-here", "false");

  await blurToPanel(page);
  await page.keyboard.press("Control+z");
  await expect(created).toHaveAttribute("data-assigned-here", "false");
  await expect(created.getByTestId("master-usage")).toHaveText("Not assigned");
  await expect(created.getByTestId("master-delete")).toBeEnabled();
  await expect(created.getByTestId("master-delete-reason")).toHaveCount(0);
  await expect(masterItem(page, "master_default")).toHaveAttribute("data-assigned-here", "true");

  await page.keyboard.press("Control+Shift+z");
  await expect(created).toHaveAttribute("data-assigned-here", "true");
  await expect(created.getByTestId("master-delete")).toBeDisabled();
});

test("Delete removes an unused master, and undo restores it", async ({ page }) => {
  await openEditor(page, "?watermark=1");
  await openMastersPanel(page);

  await expect(page.getByTestId("master-page-count")).toHaveText("2");
  const watermark = masterItem(page, "master_watermark");
  await expect(watermark.getByTestId("master-delete")).toBeEnabled();

  await watermark.getByTestId("master-delete").click();
  await expect(page.getByTestId("master-page-count")).toHaveText("1");
  await expect(masterItem(page, "master_watermark")).toHaveCount(0);

  await blurToPanel(page);
  await page.keyboard.press("Control+z");
  await expect(page.getByTestId("master-page-count")).toHaveText("2");
  await expect(masterItem(page, "master_watermark")).toHaveAttribute("data-watermark", "true");
  await expect(masterItem(page, "master_watermark").getByTestId("master-delete")).toBeEnabled();

  await page.keyboard.press("Control+Shift+z");
  await expect(page.getByTestId("master-page-count")).toHaveText("1");
  await expect(masterItem(page, "master_watermark")).toHaveCount(0);
});
