import { expect, test, type Page } from "@playwright/test";

import { collectConsoleErrors, openEditor } from "./helpers";

/**
 * Issue #204: the compact zoom cluster belongs to the status bar.
 *
 * The toolbar is a fixed `h-12` row that already overflows a narrow window, and it spent ~320 px on
 * six zoom controls — two of which (`zoom-level` and `zoom-100`) did the same thing. The status bar
 * is the conventional home for view state that is not a document edit (it already carries the page
 * count, the unit and the theme toggle).
 *
 * These tests are the relocation contract, not a second copy of the behaviour tests: `keyboard-map`
 * still drives every control, and `editor-shell` still reads the percentage. What is new here is
 * *where* the cluster is — and that the documented zoom gesture (`Mod`+wheel) is untouched.
 */

/** Every test id the zoom cluster has ever exposed; each must appear exactly once, in the bar. */
const ZOOM_TEST_IDS = [
  "zoom-control",
  "zoom-out",
  "zoom-level",
  "zoom-in",
  "zoom-select",
  "zoom-fit-page",
  "zoom-fit-width",
  "zoom-100",
] as const;

/** Wheel at the centre of the pasteboard, the documented `Mod`+wheel zoom gesture. */
async function wheelZoom(page: Page): Promise<void> {
  const board = page.getByTestId("pasteboard");
  const box = await board.boundingBox();
  if (box === null) throw new Error("pasteboard has no bounding box");
  await board.dispatchEvent("wheel", {
    deltaY: -120,
    ctrlKey: true,
    clientX: Math.round(box.x + box.width / 2),
    clientY: Math.round(box.y + box.height / 2),
  });
}

test("the zoom cluster lives in the status bar and nowhere else", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const statusBar = page.getByTestId("status-bar");
  const toolbar = page.getByTestId("toolbar");

  await expect(statusBar.getByTestId("zoom-control")).toBeVisible();

  for (const testId of ZOOM_TEST_IDS) {
    // Exactly one element in the whole shell carries each id — a moved control, never a duplicate.
    await expect(page.getByTestId(testId)).toHaveCount(1);
    // And the one copy is inside the status bar.
    await expect(statusBar.getByTestId(testId)).toHaveCount(1);
    // The toolbar keeps none of them: no zoom readout, no preset dropdown, no buttons.
    await expect(toolbar.getByTestId(testId)).toHaveCount(0);
  }

  // The bar's own readout is the zoom percentage; there is no second, stale readout beside it.
  await expect(statusBar.getByTestId("zoom-level")).toHaveText(/^\d+%$/);
  await expect(page.getByTestId("status-zoom")).toHaveCount(0);

  expect(errors).toEqual([]);
});

test("the status bar zoom cluster drives in, out, 100%, fit page and fit width", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const level = page.getByTestId("zoom-level");

  // Reset to 100%, step out and back in on the same stops.
  await page.getByTestId("zoom-100").click();
  await expect(level).toHaveText("100%");

  await page.getByTestId("zoom-in").click();
  await expect(level).not.toHaveText("100%");
  await page.getByTestId("zoom-out").click();
  await expect(level).toHaveText("100%");

  // The preset select still sets an exact percentage.
  await page.getByTestId("zoom-select").selectOption("200");
  await expect(level).toHaveText("200%");

  // Fit page and fit width are distinct computed scales, and neither is the preset.
  await page.getByTestId("zoom-fit-page").click();
  const fitted = await level.textContent();
  expect(fitted).not.toBe("200%");

  await page.getByTestId("zoom-fit-width").click();
  await expect(level).not.toHaveText(fitted ?? "");

  expect(errors).toEqual([]);
});

test("the documented Mod+wheel zoom gesture is unchanged by the move", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const level = page.getByTestId("zoom-level");
  await page.getByTestId("zoom-100").click();
  await expect(level).toHaveText("100%");

  await wheelZoom(page);
  await expect(level).not.toHaveText("100%");

  expect(errors).toEqual([]);
});
