/**
 * Insert → Icon… end to end (#210).
 *
 * The user path the issue names: open the icon picker, filter for "calendar", insert it, and see a
 * rendered vector `<image>` on the active page — then undo it in one step.
 *
 * The picker is **not** a dialog any more. The UX review on the issue asked for the searchable
 * picker inside the Studio rail, so `Insert → Icon…` focuses the rail's Elements → Icons drawer
 * instead of opening an overlay; the panel only unmounts when that section is left. The rendered
 * element is fed by a `blob:` URL for the `image/svg+xml` asset, exactly like a picked SVG, so the
 * assertion is about the asset reaching the paint layer.
 */
import { expect, test } from "@playwright/test";

import {
  collectConsoleErrors,
  openEditor,
  openStudioTab,
  pageCanvas,
  redo,
  undo,
} from "./editor-harness";

test("inserts a filtered calendar icon from the Insert menu and undoes in one step", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const canvas = pageCanvas(page);
  const images = canvas.locator('[data-testid="image-frame"]');
  await expect(images).toHaveCount(0);

  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-icon").click();

  // The Insert menu entry points the rail at Elements → Icons; no overlay is involved.
  const drawer = page.getByTestId("studio-drawer");
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute("data-active-tab", "elements");
  await expect(page.getByTestId("rail-elements-icons")).toHaveAttribute("aria-pressed", "true");

  const panel = page.getByTestId("icon-panel");
  await expect(panel).toBeVisible();
  // Front of the journey: the drawer section, not a dialog, and search is focused for typing.
  await expect(page.getByTestId("icon-dialog")).toHaveCount(0);
  await expect(page.getByTestId("icon-search")).toBeFocused();

  // The picker is offline and complete before any search: every bundled icon has a thumbnail.
  await expect(page.getByTestId("icon-grid").locator('[role="option"]')).toHaveCount(58);

  await page.getByTestId("icon-search").fill("calendar");
  await expect(page.getByTestId("icon-grid").locator('[role="option"]')).toHaveCount(1);
  await expect(page.getByTestId("icon-option-calendar")).toBeVisible();

  await page.getByTestId("icon-option-calendar").click();
  await expect(page.getByTestId("icon-option-calendar")).toHaveAttribute("aria-selected", "true");
  await page.getByTestId("icon-colour").fill("#1d4ed8");
  await page.getByTestId("icon-insert").click();

  // One frame on the active page, painted from the sanitized vector asset.
  await expect(images).toHaveCount(1);
  await expect(images.first()).toHaveAttribute("href", /^blob:/);
  await expect(page.getByTestId("icon-inserted")).toContainText("Calendar");

  // The picker stays put — it is a drawer section, so the next icon is one click away.
  await expect(panel).toBeVisible();
  await expect(drawer).toHaveAttribute("data-active-tab", "elements");

  // One undo removes the frame and its asset declaration; redo puts the same vector back.
  await undo(page);
  await expect(images).toHaveCount(0);
  await redo(page);
  await expect(images).toHaveCount(1);

  expect(errors).toEqual([]);
});

test("the rail's Elements drawer opens the picker on its own, without the Insert menu", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  await openStudioTab(page, "elements");
  // Elements opens on its insert list; the Icons sub-switch is what mounts the picker.
  await expect(page.getByTestId("icon-panel")).toHaveCount(0);
  await expect(page.getByTestId("rail-element-qr")).toBeVisible();

  await page.getByTestId("rail-elements-icons").click();
  await expect(page.getByTestId("rail-elements-icons")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("icon-panel")).toBeVisible();

  // The insert list's own Icon… entry is the same destination, not a second picker.
  await page.getByTestId("rail-elements-insert").click();
  await expect(page.getByTestId("icon-panel")).toHaveCount(0);
  await page.getByTestId("rail-element-icon").click();
  await expect(page.getByTestId("icon-panel")).toBeVisible();
  await expect(page.getByTestId("rail-elements-icons")).toHaveAttribute("aria-pressed", "true");

  expect(errors).toEqual([]);
});
