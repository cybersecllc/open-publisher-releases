import { expect, test, type Page } from "@playwright/test";

import { collectConsoleErrors, openEditor, openMastersPanel, openStudioTab } from "./helpers";

/**
 * The left Studio rail and its drawer (#269).
 *
 * Before this shell, `PagesRail` stacked page thumbnails, Layers and Master Pages in one column, so
 * a multi-page document pushed the lower two off-screen. The rail fixes that by hosting each
 * destination behind its own 48px icon and showing exactly one of them in a 220px drawer.
 *
 * These tests pin the shell itself — not the panels, which keep their own specs — and read only
 * what a user sees: which destination's content is mounted, how wide the two columns are, and that
 * the active icon is the collapse/expand gesture.
 */

/** The clickable icon column inside the rail host. */
function railColumn(page: Page) {
  return page.getByTestId("left-studio-rail").locator("nav");
}

test("each rail tab mounts its own drawer content", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  // Pages opens at startup, because page thumbnails are the rail's oldest job.
  await expect(page.getByTestId("studio-drawer")).toHaveAttribute("data-active-tab", "pages");
  await expect(page.getByTestId("pages-rail")).toBeVisible();
  await expect(page.getByTestId("rail-pages-pages")).toHaveAttribute("aria-pressed", "true");

  await openStudioTab(page, "elements");
  await expect(page.getByTestId("rail-element-qr")).toBeVisible();
  await expect(page.getByTestId("rail-element-icon")).toBeVisible();
  await expect(page.getByTestId("rail-element-page-border")).toBeVisible();
  // The gallery dialog shipped: the rail entry point is a live control, not a reserved placeholder.
  await expect(page.getByTestId("rail-element-page-parts")).toBeEnabled();
  // …and it opens the same dialog the top Insert menu does, not a second implementation.
  await page.getByTestId("rail-element-page-parts").click();
  const pageParts = page.getByTestId("page-parts-dialog");
  await expect(pageParts).toBeVisible();
  await expect(page.getByTestId("page-part-gallery")).toBeVisible();
  await page.getByTestId("page-part-cancel").click();
  await expect(pageParts).toBeHidden();
  await expect(page.getByTestId("pages-rail")).toHaveCount(0);

  await openStudioTab(page, "brand");
  await expect(page.getByTestId("brand-kit-panel")).toBeVisible();
  await expect(page.getByTestId("rail-element-qr")).toHaveCount(0);

  await openStudioTab(page, "layers");
  await expect(page.getByTestId("layers-list")).toBeVisible();
  await expect(page.getByTestId("layers-list")).toHaveAccessibleName("Layers");
  await expect(page.getByTestId("brand-kit-panel")).toHaveCount(0);

  await openStudioTab(page, "pages");
  await expect(page.getByTestId("pages-rail")).toBeVisible();

  expect(errors).toEqual([]);
});

test("the rail is 48px wide and the drawer 220px", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const rail = await railColumn(page).boundingBox();
  const drawer = await page.getByTestId("studio-drawer").boundingBox();
  expect(rail).not.toBeNull();
  expect(drawer).not.toBeNull();
  if (rail === null || drawer === null) return;

  expect(rail.width).toBe(48);
  expect(drawer.width).toBe(220);
  // Side by side, not stacked: the drawer starts where the rail ends.
  expect(drawer.x).toBeCloseTo(rail.x + rail.width, 0);

  expect(errors).toEqual([]);
});

test("clicking the active tab collapses the drawer, clicking another expands it", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const drawer = page.getByTestId("studio-drawer");
  const pagesTab = page.getByTestId("rail-tab-pages");
  const layersTab = page.getByTestId("rail-tab-layers");
  await expect(drawer).toBeVisible();
  await expect(pagesTab).toHaveAttribute("aria-expanded", "true");

  // A click on the icon whose drawer is already open gives the canvas its width back.
  await pagesTab.click();
  await expect(drawer).toHaveCount(0);
  await expect(pagesTab).toHaveAttribute("aria-expanded", "false");
  // Pages stays the selected destination; expanding again returns to it (asserted below).

  await pagesTab.click();
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute("data-active-tab", "pages");

  // A click on a *different* icon switches the drawer and opens it.
  await layersTab.click();
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute("data-active-tab", "layers");
  await expect(layersTab).toHaveAttribute("aria-expanded", "true");
  await expect(pagesTab).toHaveAttribute("aria-expanded", "false");

  expect(errors).toEqual([]);
});

test("the Pages|Masters sub-switch swaps the two panels", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  await expect(page.getByTestId("pages-rail")).toBeVisible();
  await expect(page.getByTestId("master-pages-panel")).toHaveCount(0);

  await openMastersPanel(page);
  await expect(page.getByTestId("master-pages-panel")).toBeVisible();
  await expect(page.getByTestId("master-page-count")).toHaveText("1");
  await expect(page.getByTestId("rail-pages-masters")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("pages-rail")).toHaveCount(0);

  await page.getByTestId("rail-pages-pages").click();
  await expect(page.getByTestId("pages-rail")).toBeVisible();
  await expect(page.getByTestId("rail-pages-pages")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("master-pages-panel")).toHaveCount(0);

  expect(errors).toEqual([]);
});
