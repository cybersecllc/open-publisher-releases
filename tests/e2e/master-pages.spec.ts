import { expect, test, type Page } from "@playwright/test";

import { openEditor, openMastersPanel, openStudioTab } from "./helpers";

/**
 * Master pages panel and page-number inspector (#34 UI slice).
 *
 * The starter document carries a "Default" footer master assigned to every page, so these tests can
 * drive the real panel: assignment and clearing (one undo step each), master-edit mode over the
 * Layers list and textarea, the resolved `{{pageNumber}}` preview, and the watermark badges the
 * `?watermark=1` fixture adds as a second, unassigned master.
 *
 * The page-number values below come from the inspector's "Page numbers" section
 * (`PageNumbersSection`): `page-number-resolved` / `-master` / `-template` / `-value` / `-warning`.
 * The panel lives in the left rail (`master-page-*`, `master-unassigned-warning`), the master's own
 * objects in the Layers list (`layer-row`, `layer-select`), and the master-edit selection in the
 * inspector (`inspector-master`, `master-text-editor`, `layers-master-badge`).
 *
 * Chromium cannot launch in the build sandbox; CI runs this file.
 */

/** The master item for `masterId` in the panel. */
function masterItem(page: Page, masterId: string) {
  return page.locator(`[data-testid="master-page-item"][data-master-id="${masterId}"]`);
}

test("shows the assigned master and resolves its page tokens", async ({ page }) => {
  await openEditor(page);
  await openMastersPanel(page);

  await expect(page.getByTestId("master-page-count")).toHaveText("1");
  const item = masterItem(page, "master_default");
  await expect(item.getByTestId("master-page-name")).toHaveText("Default");
  await expect(item.getByTestId("master-usage")).toHaveText("Pages 1");
  await expect(item).toHaveAttribute("data-assigned-here", "true");
  await expect(item.getByTestId("master-assign")).toBeDisabled();
  // The Delete button is disabled while a page uses the master, and says why in plain English.
  await expect(item.getByTestId("master-delete")).toBeDisabled();
  await expect(item.getByTestId("master-delete")).toHaveAttribute(
    "aria-describedby",
    "master-delete-reason-master_default",
  );
  await expect(item.getByTestId("master-delete-reason")).toHaveText(
    "In use on page 1: clear it there first.",
  );
  await expect(item.getByTestId("master-token-summary")).toHaveText(
    "{{pageNumber}} of {{pageCount}}",
  );

  await expect(page.getByTestId("page-number-resolved")).toHaveText("1 of 1");
  await expect(page.getByTestId("page-number-master")).toHaveText("Default");
  await expect(page.getByTestId("page-number-template")).toHaveText(
    "Page {{pageNumber}} of {{pageCount}}",
  );
  await expect(page.getByTestId("page-number-value")).toHaveText("Page 1 of 1");
  await expect(page.getByTestId("page-number-warning")).toHaveCount(0);
});

test("assigns and clears through the panel, one undo step each", async ({ page }) => {
  await openEditor(page, "?pages=3");
  await page.getByTestId("page-thumb").nth(1).click();
  // Selecting a page needs the page strip; its master needs the Pages|Masters sub-switch (#269).
  await openMastersPanel(page);

  await expect(page.getByTestId("page-number-resolved")).toHaveText("2 of 3");
  await expect(page.getByTestId("page-number-value")).toHaveText("Page 2 of 3");

  // Clearing the master leaves the page bare and the panel says so.
  await page.getByTestId("master-clear").click();
  await expect(page.getByTestId("page-number-master")).toHaveText("None");
  await expect(masterItem(page, "master_default")).toHaveAttribute("data-assigned-here", "false");
  await expect(masterItem(page, "master_default").getByTestId("master-usage")).toHaveText(
    "Pages 1, 3",
  );

  // Assigning goes through AssignMasterPage; undo and redo walk the same history.
  await masterItem(page, "master_default").getByTestId("master-assign").click();
  await expect(page.getByTestId("page-number-master")).toHaveText("Default");

  await page.keyboard.press("Control+z");
  await expect(page.getByTestId("page-number-master")).toHaveText("None");

  await page.keyboard.press("Control+Shift+z");
  await expect(page.getByTestId("page-number-master")).toHaveText("Default");
});

test("creates a master, enables its watermark flag and assigns it (#219)", async ({ page }) => {
  await openEditor(page);
  await openMastersPanel(page);
  await expect(page.getByTestId("master-page-count")).toHaveText("1");
  // The starter's assigned "Default" master is in use, so it cannot be deleted.
  await expect(masterItem(page, "master_default").getByTestId("master-delete")).toBeDisabled();

  await page.getByTestId("master-create").click();
  await expect(page.getByTestId("master-page-count")).toHaveText("2");

  const created = page.getByTestId("master-page-item").last();
  await expect(created.getByTestId("master-page-name")).toHaveText("Master 1");
  await expect(created).toHaveAttribute("data-watermark", "false");
  await expect(created.getByTestId("master-usage")).toHaveText("Not assigned");
  await expect(created.getByTestId("master-delete")).toBeEnabled();
  // An unused master has nothing to explain, so no reason line.
  await expect(created.getByTestId("master-delete-reason")).toHaveCount(0);

  // The WM checkbox is wired to UpdateMasterPage now, not the read-only slice version.
  await created.getByTestId("master-watermark-toggle").check();
  await expect(created).toHaveAttribute("data-watermark", "true");
  await expect(created.getByTestId("master-watermark-badge")).toHaveText("Watermark");

  await created.getByTestId("master-assign").click();
  await expect(created).toHaveAttribute("data-assigned-here", "true");
  await expect(created.getByTestId("master-usage")).toHaveText("Pages 1");
  // Assigning to a page puts the master in use: delete is refused until the page is cleared.
  await expect(created.getByTestId("master-delete")).toBeDisabled();
  await expect(created.getByTestId("master-delete-reason")).toHaveText(
    "In use on page 1: clear it there first.",
  );
  await expect(masterItem(page, "master_default")).toHaveAttribute("data-assigned-here", "false");

  // Three separate history entries: assignment, flag, creation. Undo walks them in reverse.
  await page.getByTestId("master-page-count").click();
  await page.keyboard.press("Control+z");
  await expect(masterItem(page, "master_default")).toHaveAttribute("data-assigned-here", "true");
  await expect(created).toHaveAttribute("data-assigned-here", "false");

  await page.keyboard.press("Control+z");
  await expect(created).toHaveAttribute("data-watermark", "false");
  await expect(created.getByTestId("master-watermark-badge")).toHaveCount(0);

  await page.keyboard.press("Control+z");
  await expect(page.getByTestId("master-page-count")).toHaveText("1");

  await page.keyboard.press("Control+Shift+z");
  await page.keyboard.press("Control+Shift+z");
  await page.keyboard.press("Control+Shift+z");
  await expect(page.getByTestId("master-page-count")).toHaveText("2");
  await expect(page.getByTestId("master-page-item").last()).toHaveAttribute(
    "data-assigned-here",
    "true",
  );
});

test("deletes an unused master and undo restores it (#219)", async ({ page }) => {
  await openEditor(page, "?watermark=1");
  await openMastersPanel(page);
  await expect(page.getByTestId("master-page-count")).toHaveText("2");

  const watermark = masterItem(page, "master_watermark");
  await expect(watermark.getByTestId("master-delete")).toBeEnabled();
  await expect(watermark.getByTestId("master-delete-reason")).toHaveCount(0);
  await watermark.getByTestId("master-delete").click();
  await expect(page.getByTestId("master-page-count")).toHaveText("1");
  await expect(masterItem(page, "master_watermark")).toHaveCount(0);

  await page.getByTestId("master-page-count").click();
  await page.keyboard.press("Control+z");
  await expect(page.getByTestId("master-page-count")).toHaveText("2");
  await expect(masterItem(page, "master_watermark")).toHaveAttribute("data-watermark", "true");
});

test("warns when a token master is assigned to no page", async ({ page }) => {
  await openEditor(page);
  await openMastersPanel(page);
  await page.getByTestId("master-clear").click();

  const warning = page.getByTestId("page-number-warning");
  await expect(warning).toHaveCount(1);
  await expect(warning).toHaveText(
    "Master “Default” uses {{pageNumber}} / {{pageCount}} but is not assigned to any page.",
  );
  await expect(page.getByTestId("master-unassigned-warning")).toHaveText(
    "Master “Default” uses {{pageNumber}} / {{pageCount}} but is not assigned to any page.",
  );

  await masterItem(page, "master_default").getByTestId("master-assign").click();
  await expect(page.getByTestId("page-number-warning")).toHaveCount(0);
});

test("master-edit mode edits the master's text through the command engine", async ({ page }) => {
  await openEditor(page);
  await openMastersPanel(page);
  await masterItem(page, "master_default").getByTestId("master-edit").click();

  await expect(page.getByTestId("inspector")).toHaveAttribute("data-master-edit", "true");
  // Master-edit lists the master's own objects in Layers, which is its own rail tab now (#269).
  await openStudioTab(page, "layers");
  await expect(page.getByTestId("layers-master-badge")).toHaveText("Default");
  const rows = page.getByTestId("layer-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAttribute("data-source", "master");

  await page
    .locator('[data-testid="layer-row"][data-object-id="master-footer"]')
    .getByTestId("layer-select")
    .click();
  const editor = page.getByTestId("master-text-editor");
  await expect(editor).toHaveValue("Page {{pageNumber}} of {{pageCount}}");

  await editor.fill("Page {{pageNumber}}");
  // Page numbers live on the Inspector's Page tab (#584); master-edit offers Master | Page | Design.
  await page.getByTestId("inspector-tab-page").click();
  await expect(page.getByTestId("page-number-template")).toHaveText("Page {{pageNumber}}");
  await expect(page.getByTestId("page-number-value")).toHaveText("Page 1");

  // Back to Master so the inline editor is mounted again: the Master panel unmounts when another
  // Inspector tab (#584) is active, and the undo below runs on the document history, not the textarea.
  await page.getByTestId("inspector-tab-master").click();

  // Leave the textarea (it owns native undo) and walk the document history instead. The heading is
  // the neutral target: the Masters panel that hosted `master-page-count` is unmounted while Layers
  // is the active destination, and a heading click neither edits nor selects anything.
  await page.getByTestId("studio-layers").getByRole("heading", { name: "Layers" }).click();
  await expect(editor).not.toBeFocused();
  await page.keyboard.press("Control+z");
  // The template field lives on the Page tab (#584); switch back to read it after the undo.
  await page.getByTestId("inspector-tab-page").click();
  await expect(page.getByTestId("page-number-template")).toHaveText(
    "Page {{pageNumber}} of {{pageCount}}",
  );

  await openMastersPanel(page);
  await masterItem(page, "master_default").getByTestId("master-edit").click();
  await expect(page.getByTestId("inspector")).toHaveAttribute("data-master-edit", "false");
  await openStudioTab(page, "layers");
  await expect(page.getByTestId("layers-master-badge")).toHaveCount(0);
});

test("surfaces the watermark flag in the panel and the Layers badge", async ({ page }) => {
  await openEditor(page, "?watermark=1");
  await openMastersPanel(page);

  await expect(page.getByTestId("master-page-count")).toHaveText("2");
  const watermark = masterItem(page, "master_watermark");
  await expect(watermark).toHaveAttribute("data-watermark", "true");
  await expect(watermark.getByTestId("master-watermark-badge")).toHaveText("Watermark");
  await expect(masterItem(page, "master_default")).toHaveAttribute("data-watermark", "false");

  await watermark.getByTestId("master-edit").click();
  // The master-edit badges live in Layers, a separate rail destination (#269).
  await openStudioTab(page, "layers");
  await expect(page.getByTestId("layers-master-badge")).toHaveText("Confidential");
  await expect(page.getByTestId("layer-watermark-badge")).toHaveText("Watermark layer");
  await expect(page.getByTestId("layer-row")).toHaveCount(1);
  await expect(page.getByTestId("layer-row")).toHaveAttribute("data-watermark", "true");
  await expect(page.getByTestId("layer-object-watermark-badge")).toHaveCount(1);

  await openMastersPanel(page);
  await watermark.getByTestId("master-edit").click();
  await openStudioTab(page, "layers");
  await expect(page.getByTestId("layer-watermark-badge")).toHaveCount(0);
});

test("paints an assigned watermark master behind the page at reduced opacity", async ({ page }) => {
  await openEditor(page, "?watermark=1");
  await openMastersPanel(page);

  const watermark = masterItem(page, "master_watermark");
  await watermark.getByTestId("master-assign").click();
  await expect(watermark).toHaveAttribute("data-assigned-here", "true");

  const canvas = page.getByTestId("page-canvas").first();
  const glyphs = canvas.locator('[data-object-id="master-watermark-text"] text');
  await expect(glyphs).toHaveText("CONFIDENTIAL");
  // `WATERMARK_OPACITY` in apps/web/src/canvas/model.ts — the fade is what makes it a watermark
  // rather than a normal master. A plain master's text paints at 1.
  await expect(glyphs).toHaveAttribute("fill-opacity", "0.15");

  // Paint order is master first: the watermark is behind the page's own title frame.
  const order = await canvas.evaluate((svg) =>
    [...svg.querySelectorAll("[data-object-id]")].map((element) =>
      element.getAttribute("data-object-id"),
    ),
  );
  expect(order.indexOf("master-watermark-text")).toBeLessThan(order.indexOf("title-frame"));

  // The page's own text is not faded with the watermark.
  const title = canvas.locator('[data-object-id="title-frame"] text').first();
  await expect(title).toHaveAttribute("fill-opacity", "1");
});
