import { expect, test } from "@playwright/test";

import { collectConsoleErrors, openEditor } from "./editor-harness.js";

/**
 * Print stylesheet in a real engine (issue #38).
 *
 * `tests/web-print.test.ts` pins the CSS text; this test proves the browser actually applies it.
 * Emulated print media is what the print dialog renders through, so the assertions are the ones a
 * printed sheet depends on:
 *
 *   - editor chrome (toolbar, pages rail, inspector, status bar, rulers) is not rendered;
 *   - the page stack's pan/zoom transform is gone (`transform: none`), so the printed result is the
 *     document, not the current viewport;
 *   - each sheet is its physical size (letter = 8.5 in = 612 pt = 816 CSS px at 96 dpi) and the
 *     sheets flow down the page instead of overlapping at their absolute screen positions.
 */
test("print media renders sheets, not the editor", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  await expect(page.getByTestId("page").first()).toBeVisible();

  // Narrow to a couple of sheets so the stacking assertion stays cheap.
  const pageCount = await page.getByTestId("page").count();
  expect(pageCount).toBeGreaterThan(0);

  await page.emulateMedia({ media: "print" });

  for (const chrome of [
    "toolbar",
    "pages-rail",
    "inspector",
    "status-bar",
    "ruler-x",
    "ruler-y",
    "quick-format-bar",
    "canvas-mode-banner",
    "toast-host",
    "ruler-corner",
  ]) {
    await expect(page.getByTestId(chrome), `${chrome} is still on the sheet`).toBeHidden();
  }

  const transform = await page
    .getByTestId("page-stack")
    .evaluate((element) => getComputedStyle(element).transform);
  expect(transform).toBe("none");

  // 612 pt of document = 816 CSS px of paper; the sheet is the trim, so it fills that width.
  const sheet = page.getByTestId("page").first();
  const box = await sheet.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeGreaterThan(780);
  // Aspect ratio stays letter (8.5 × 11) rather than the screen's clipped viewport.
  expect(box!.height / box!.width).toBeCloseTo(11 / 8.5, 1);

  if (pageCount > 1) {
    const first = box!;
    const second = await page.getByTestId("page").nth(1).boundingBox();
    expect(second).not.toBeNull();
    // In flow, one below the other: no absolute overlap at their screen coordinates.
    expect(second!.y).toBeGreaterThanOrEqual(first.y + first.height - 1);
  }

  await page.emulateMedia({ media: "screen" });
  await expect(page.getByTestId("toolbar")).toBeVisible();

  expect(errors).toEqual([]);
});
